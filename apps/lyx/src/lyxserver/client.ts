/**
 * Client for the LyXServer named pipe (Windows) or FIFO (Unix).
 *
 * Protocol (see AGENTS.md for the full findings):
 *   - handshake: "LYXSRV:<client>:hello"
 *   - request:   "LYXCMD:<client>:<func>:<arg>"  -> "INFO:<client>:<func>:<data>"
 *                                             or  "ERROR:<client>:<func>:<msg>"
 * Windows quirks handled here:
 *   - LyX disconnects each output client after every reply -> auto-reconnect.
 *   - Replies can arrive on a later connection or be duplicated -> we use a
 *     unique client name per process and match replies by client:func.
 *
 * The .in connection is persistent; the .out connection auto-reconnects.
 *
 * Write-only fallback mode: on Windows builds whose zero-length overlapped
 * WriteFile changed semantics (Oct 2026 updates), LyX resets every fresh
 * .out connection at connect (upstream LyX bug; see AGENTS.md "Live-test
 * debugging trail"). Replies can NEVER arrive, but commands via .in still
 * dispatch. When start() detects that signature, the client degrades to
 * fire-and-forget commands and substitutes the read paths:
 *   - getFilename: LyX window title + document candidates + session file
 *   - getSelectionStats/copySelection: clear clipboard, `copy`, inspect
 *   - getLayout: unknown (empty)
 * Command success can no longer be confirmed (no ERROR replies); callers
 * verify effects instead (disk re-read, clipboard comparison).
 */

import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pollUntil } from '@acp-assist/core';
import { TIMINGS } from '../timings.js';
import {
  NEWFILE_PLACEHOLDER_RE,
  discoverLyxEnvironment,
  parseSessionFilePaths,
  parseWindowTitle,
  readLyxWindowTitle,
} from './pipe-config.js';
import { LYX_CLIPBOARD_FORMAT, type RawClipboard } from '../clipboard/lyx-clipboard.js';

export interface LyxServerOptions {
  /** Configured pipe base name, e.g. `\\\\.\\pipe\\lyxpipe` or `~/.lyx/lyxpipe`. */
  pipeBase?: string;
  /** LyX user directory override (normally discovered; used by tests). */
  userDir?: string;
  timeoutMs?: number;
  /**
   * How long start() waits for the hello echo on a fresh .out connection
   * before assuming the pipe is healthy-but-silent (LyX busy). A
   * connection closed with zero bytes within this window (twice in a row)
   * is the deaf-pipe signature.
   */
  deafProbeMs?: number;
  /** Grace period per fire-and-forget command in write-only mode. */
  writeOnlyGraceMs?: number;
  /** Substitutes for the reply-dependent reads in write-only mode. */
  fallbacks?: LyxWriteOnlyFallbacks;
}

/** Read-path substitutes used while the pipe is deaf (see module comment). */
export interface LyxWriteOnlyFallbacks {
  /** Empty the clipboard (all formats). */
  clearClipboard(): Promise<void>;
  /** Overwrite the plain-text flavor (sentinel writes in probeSelection). */
  writeClipboardText(text: string): Promise<void>;
  /** Plain-text clipboard flavor (the selection text after `copy`). */
  readClipboardText(): Promise<string>;
  /** Does the clipboard hold the application/x-lyx format right now? */
  hasClipboardLyxPayload(): Promise<boolean>;
  /** Main-window title of the running LyX process, or null. */
  readLyxWindowTitle(): Promise<string | null>;
  /** Known document paths to resolve window titles against. */
  documentCandidates(): Iterable<string>;
}

/**
 * Standard fallbacks built from the app's native clipboard adapter: the
 * clipboard pieces wrap RawClipboard, the title comes from the LyX
 * process, and candidates come from the caller (the server passes its
 * per-session known-documents set).
 */
export function createWriteOnlyFallbacks(
  clipboard: RawClipboard,
  documentCandidates: () => Iterable<string>,
): LyxWriteOnlyFallbacks {
  return {
    clearClipboard: () => clipboard.clear(),
    writeClipboardText: (text) => clipboard.writeText(text),
    readClipboardText: () => clipboard.readText(),
    hasClipboardLyxPayload: () => clipboard.hasFormat(LYX_CLIPBOARD_FORMAT),
    readLyxWindowTitle,
    documentCandidates,
  };
}

/** Client mode: full pipe protocol, or deaf-pipe fire-and-forget. */
export type LyxClientMode = 'pipe' | 'write-only';

export class LyxPipeError extends Error {}

interface Waiter {
  func: string;
  resolve: (line: string | undefined) => void;
}

export class LyxServerClient extends EventEmitter {
  readonly pipeBase: string;
  readonly clientName: string;
  /** LyX user directory (preferences/session), when discovered. */
  readonly userDir: string | null;
  /** Active mode; decided by start() (pipe until then). */
  mode: LyxClientMode = 'pipe';

  private readonly timeoutMs: number;
  private readonly deafProbeMs: number;
  private readonly writeOnlyGraceMs: number;
  private readonly fallbacks: LyxWriteOnlyFallbacks | null;

  private inPath: string;
  private outPath: string;

  private shuttingDown = false;
  private waiters = new Set<Waiter>();
  /** Per-func request serialization (see request()). */
  private requestQueue = new Map<string, Promise<unknown>>();

  private inFd: number | null = null;
  private helloPending = false;
  /**
   * Pending teardown of the .out reader that last delivered a reply, if
   * any. LyX closes the .out connection right after every reply, so any
   * dispatched line implies this reader may be about to cycle; the next
   * command must wait for its fd to close before leaving (see
   * awaitOutCycle) or a fast server's reply can be swallowed by the
   * dying reader.
   */
  private dyingOut: { promise: Promise<void>; resolve: () => void } | null = null;

  constructor(options: LyxServerOptions = {}) {
    super();
    const env = discoverLyxEnvironment();
    // Resolution order: explicit option > LYX_PIPE env > LyX preferences
    // (discovered; see pipe-config.ts) > platform default.
    this.pipeBase = options.pipeBase ?? process.env.LYX_PIPE ?? env.pipeBase;
    this.userDir = options.userDir ?? env.userDir;
    this.clientName = `lyx-acp-${process.pid}`;
    this.timeoutMs = options.timeoutMs ?? TIMINGS.pipeTimeoutMs;
    this.deafProbeMs = options.deafProbeMs ?? TIMINGS.deafProbeMs;
    this.writeOnlyGraceMs = options.writeOnlyGraceMs ?? TIMINGS.writeOnlyGraceMs;
    this.fallbacks = options.fallbacks ?? null;
    this.inPath = `${this.pipeBase}.in`;
    this.outPath = `${this.pipeBase}.out`;
  }

  /** True if the pipe appears to exist right now (LyX running, server enabled). */
  isAvailable(): boolean {
    try {
      fs.accessSync(this.outPath);
      fs.accessSync(this.inPath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Start reading replies and register with LyX. Throws if the pipe is not
   * available. Detects the deaf-pipe condition (see module comment) and
   * degrades to write-only mode instead of failing every request.
   */
  async start(): Promise<void> {
    if (!this.isAvailable()) {
      throw new LyxPipeError(
        `LyXServer pipe not found at ${this.inPath}. Is LyX running with a ` +
          'document open, and is Preferences -> Paths -> LyXServer pipe configured?',
      );
    }
    this.shuttingDown = false;
    // Open .in up front with a BOUNDED async open. A synchronous open of a
    // named pipe blocks the event loop until a server instance accepts; if
    // the pool is momentarily exhausted (ghost probe connections under CI
    // load), that block has no timeout and wedges the whole process (observed
    // as a multi-hour CI hang in the pipe-mock suite, 2026-11-26). The async
    // open pends in the kernel and can be raced against a timer.
    this.inFd = await this.openPipeWriteBounded(this.inPath, 10_000);
    const probe = await this.probeOut();
    if (probe.deaf) {
      // Deaf pipe: hello still went out via .in (commands dispatch; LyX
      // registers clients from the .in hello alone), but no echo can ever
      // arrive. Assume registered so stop() sends the freeing "bye"
      // (LyX's client list caps at 10, leaked slots are permanent).
      this.mode = 'write-only';
      this.helloPending = false;
      this.emit('write-only');
      return;
    }
    this.mode = 'pipe';
    // A healthy probe connection is handed over as the initial readLoop
    // stream (never destroyed mid-flight: a dying connection can swallow
    // one reply — the server-side write succeeds into the buffer of a
    // client that is about to close). It is null when data arrived but
    // the connection was already reset (reply-then-close).
    this.readLoop(probe.stream ?? undefined);
  }

  /**
   * Open the .in pipe for writing with a hard timeout. A pipe open pends
   * in the kernel when no server instance is listening; racing it keeps a
   * pool exhaustion from blocking the event loop forever (CI hang,
   * 2026-11-26). If the open completes after the timeout, the fd is closed
   * immediately.
   */
  private async openPipeWriteBounded(pipePath: string, timeoutMs: number): Promise<number> {
    // Callback-style fs.open returns a RAW fd (no FileHandle): the fd then has
    // exactly one owner (closeSync in stop()) — a FileHandle GC-closing it later
    // would double-close (uv_fs_close abort, CI 2026-11-26).
    let timer: NodeJS.Timeout | undefined;
    const opened = new Promise<number>((resolve, reject) => {
      fs.open(pipePath, 'w', (err, fd) => (err ? reject(err) : resolve(fd)));
    });
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new LyxPipeError(`Timed out opening ${pipePath} for writing`)), timeoutMs);
    });
    try {
      return await Promise.race([opened, timeout]);
    } catch (e) {
      // Late-completing open: close the raw fd as soon as it arrives.
      opened.then((fd) => { try { fs.closeSync(fd); } catch { /* gone */ } }).catch(() => undefined);
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Probe .out health while handshaking: open a fresh .out connection,
   * send hello via .in, and watch it.
   *   - any data (the hello echo)          -> healthy
   *   - closed with zero bytes, TWICE      -> deaf pipe (reset-at-connect)
   *   - silent but alive after deafProbeMs -> healthy (LyX busy; requests
   *     then fail with their own timeouts, exactly like before)
   * Returns `deaf: true` for the deaf pipe; otherwise the live probe
   * connection (or null when data arrived but the connection was already
   * reset — the caller then starts a fresh readLoop).
   */
  private async probeOut(): Promise<{ deaf: boolean; stream: fs.ReadStream | null }> {
    let helloSent = false;
    type Verdict = 'data' | 'empty-close' | 'timeout';
    const attempt = (): Promise<{ verdict: Verdict; stream: fs.ReadStream | null }> =>
      new Promise((resolve) => {
        let stream: fs.ReadStream;
        try {
          stream = fs.createReadStream(this.outPath, { encoding: 'utf8' });
        } catch {
          resolve({ verdict: 'empty-close', stream: null });
          return;
        }
        let bytes = 0;
        let settled = false;
        let buf = '';
        let timer: NodeJS.Timeout | undefined;
        const done = (verdict: Verdict) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (verdict === 'empty-close') {
            // The server reset this connection itself; nothing to deliver.
            stream.destroy();
            resolve({ verdict, stream: null });
          } else {
            resolve({ verdict, stream });
          }
        };
        stream.on('open', () => {
          if (helloSent) return;
          helloSent = true;
          void this.send(`LYXSRV:${this.clientName}:hello\n`)
            .then(() => {
              this.helloPending = true;
            })
            .catch(() => {
              /* .in broken: requests will fail with their own errors */
            });
        });
        stream.on('data', (chunk: string) => {
          bytes += chunk.length;
          buf += chunk;
          let idx: number;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (line) this.dispatch(line);
          }
          done('data');
        });
        // The deaf pipe closes the connection instantly; a reply-then-close
        // (LyX's resetPipe) still delivered data first, so bytes decides.
        const onClosed = () => {
          if (settled) return;
          if (bytes > 0) {
            // Data was dispatched before the close (reply-then-reset): the
            // connection is dead, so hand over nothing — start() opens a
            // fresh readLoop stream. Close the fd synchronously so a fast
            // server cannot pair its next reply with this dying reader.
            settled = true;
            clearTimeout(timer);
            try {
              const fd = (stream as { fd?: number }).fd;
              if (typeof fd === 'number') {
                fs.closeSync(fd);
                (stream as { fd?: number | null }).fd = null; // no double close
              }
            } catch {
              /* already closed */
            }
            stream.destroy();
            this.dyingOut?.resolve();
            this.dyingOut = null;
            resolve({ verdict: 'data', stream: null });
          } else {
            done('empty-close');
          }
        };
        stream.on('error', onClosed);
        stream.on('end', onClosed);
        stream.on('close', onClosed);
        timer = setTimeout(() => done('timeout'), this.deafProbeMs);
      });

    const first = await attempt();
    if (first.verdict !== 'empty-close') return { deaf: false, stream: first.stream };
    const second = await attempt();
    return second.verdict === 'empty-close'
      ? { deaf: true, stream: null }
      : { deaf: false, stream: second.stream };
  }

  stop(): void {
    this.shuttingDown = true;
    // Deregister from LyX's client list (LyX registers every "hello" and
    // only frees the slot on an explicit "bye"; the list caps at 10
    // clients, after which LyX silently ignores further handshakes for
    // the lifetime of the LyX process). Best-effort: a failing write
    // (LyX gone) must not block teardown.
    if (this.inFd !== null && !this.helloPending) {
      void this.send(`LYXSRV:${this.clientName}:bye\n`).catch(() => {
        /* pipe gone — nothing to deregister from */
      });
    }
    if (this.inFd !== null) {
      try {
        fs.closeSync(this.inFd);
      } catch {
        /* already closed */
      }
      this.inFd = null;
    }
    for (const w of this.waiters) w.resolve(undefined);
    this.waiters.clear();
    this.dyingOut?.resolve();
    this.dyingOut = null;
  }

  /** Send an LFUN and wait for its INFO/ERROR reply. Returns the reply line. */
  async request(func: string, arg = '', timeoutMs?: number): Promise<string> {
    if (this.mode === 'write-only') {
      await this.send(`LYXCMD:${this.clientName}:${func}:${arg}\n`);
      await sleep(this.graceFor(func));
      // Synthetic empty success: replies can never arrive on a deaf pipe.
      // Callers that need data (filename, layout, statistics) use the
      // overridden wrappers below instead.
      return `INFO:${this.clientName}:${func}:`;
    }
    // Replies match by client:func ONLY (the wire protocol has
    // no request id), so two overlapping same-func requests would
    // cross-resolve — one reply would release the wrong waiter and the
    // other would time out. Serialize per func; different funcs still
    // overlap freely (their wait keys differ).
    const tail = this.requestQueue.get(func) ?? Promise.resolve();
    const run = tail.then(() => this.roundTrip(func, arg, timeoutMs));
    this.requestQueue.set(func, run.catch(() => undefined));
    return run;
  }

  private async roundTrip(func: string, arg: string, timeoutMs?: number): Promise<string> {
    const timeout = timeoutMs ?? this.timeoutMs;
    // Note: do NOT consume previously-unmatched replies here. The Windows
    // pipe broadcasts duplicates, and stale duplicates of earlier requests
    // would be mistaken for fresh replies. Waiters are registered before
    // the request is sent, so genuine replies always reach the waiter.

    // Do not send while the previous .out reader is dying: LyX closes the
    // connection right after each reply, and a reply written into a
    // reader that has seen EOF but not yet closed is silently discarded
    // (the write lands in the kernel buffer; closing the fd drops it).
    // Waiting for the cycle is what makes the next round-trip race-free.
    await this.awaitOutCycle();

    const promise = new Promise<string | undefined>((resolve) => {
      const waiter: Waiter = { func, resolve };
      this.waiters.add(waiter);
      setTimeout(() => {
        this.waiters.delete(waiter);
        resolve(undefined);
      }, timeout);
    });

    try {
      await this.send(`LYXCMD:${this.clientName}:${func}:${arg}\n`);
    } catch (e) {
      // Do not leave the waiter registered: it would linger until timeout.
      for (const w of this.waiters) if (w.func === func) this.waiters.delete(w);
      throw e;
    }
    const reply = await promise;
    if (reply === undefined) {
      throw new LyxPipeError(
        `No reply from LyX for "${func}" within ${timeout}ms (LyX busy or modal open?).`,
      );
    }
    if (reply.startsWith('ERROR:')) {
      throw new LyxPipeError(`LyX rejected "${func}": ${replyData(reply)}`);
    }
    return reply;
  }

  /** Like request(), but resolves errors/timeouts to null. */
  async tryRequest(func: string, arg = '', timeoutMs?: number): Promise<string | null> {
    try {
      const reply = await this.request(func, arg, timeoutMs);
      return replyData(reply);
    } catch {
      return null;
    }
  }

  // --- Reply stream ------------------------------------------------------

  /**
   * Read replies from .out, reconnecting after LyX's post-reply resets.
   * `existing` is a probe connection whose data handler is already wired
   * (probeOut dispatches its lines); only the reopen handlers are added.
   */
  private readLoop(existing?: fs.ReadStream): void {
    if (this.shuttingDown) return;
    let stream: fs.ReadStream;
    if (existing) {
      stream = existing;
    } else {
      try {
        stream = fs.createReadStream(this.outPath, { encoding: 'utf8' });
      } catch {
        setTimeout(() => this.readLoop(), 250);
        return;
      }

      let buf = '';
      stream.on('data', (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) this.dispatch(line);
        }
      });
    }

    let reopened = false;
    const cycle = () => {
      if (reopened) return; // only one retry per stream
      reopened = true;
      // Close the fd synchronously: fs streams close asynchronously via
      // the thread pool, and while the fd is still open a server's
      // writer-open can pair with this dying reader — its reply would
      // be discarded when the fd finally closes.
      try {
        const fd = (stream as { fd?: number }).fd;
        if (typeof fd === 'number') {
          fs.closeSync(fd);
          // Detach: stream.destroy() would close the same fd again via the
          // threadpool — a double close aborts Node (uv_fs_close assertion,
          // CI 2026-11-26) or corrupts a reused fd.
          (stream as { fd?: number | null }).fd = null;
        }
      } catch {
        /* already closed */
      }
      stream.destroy();
      this.dyingOut?.resolve();
      this.dyingOut = null;
      if (!this.shuttingDown) setTimeout(() => this.readLoop(), 50);
    };
    // Post-reply disconnects (normal on Windows) surface as error/end/close.
    stream.on('error', cycle);
    stream.on('end', cycle);
    stream.on('close', cycle);
  }

  /**
   * Wait until the .out reader that last delivered a reply finished
   * closing (see roundTrip). Bounded: a server that keeps its .out
   * connection open never cycles, so a hard wait would stall forever.
   */
  private async awaitOutCycle(): Promise<void> {
    const dying = this.dyingOut;
    if (dying) await Promise.race([dying.promise, sleep(250)]);
  }

  /** Mark the current .out reader as possibly dying (see dispatch()). */
  private markOutDying(): void {
    if (this.dyingOut) return;
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    this.dyingOut = { promise, resolve };
  }

  private dispatch(line: string): void {
    // Any reply implies LyX may close the .out connection right after
    // (reply-then-close): from now on, sends wait for this reader's fd
    // to close instead of racing a reply into it.
    this.markOutDying();
    this.emit('message', line);
    if (this.helloPending && line === `LYXSRV:${this.clientName}:hello`) {
      this.helloPending = false;
      this.emit('hello');
      return;
    }
    const m = /^(?:INFO|ERROR):([^:]+):([^:]*):?/.exec(line);
    if (m && m[1] === this.clientName) {
      for (const w of this.waiters) {
        if (w.func === m[2]) {
          this.waiters.delete(w);
          w.resolve(line);
          return;
        }
      }
    }
    // Unmatched lines are deliberately dropped: stale/duplicated broadcasts
    // must never be mistaken for fresh replies (see AGENTS.md), and the
    // 'message' event above already surfaced the line to any listener.
  }

  private async send(line: string): Promise<void> {
    // The .in fd is opened (bounded) in start(); a sync open here could
    // block the event loop forever when the pipe pool is exhausted (CI hang,
    // 2026-11-26) — fail the command instead. If the write fails (EPIPE:
    // LyX crashed or closed — live-reported 2026-12-08), try ONE transparent
    // re-open in case the pipe was re-created, then fail cleanly.
    if (this.inFd === null) {
      if (!this.isAvailable()) {
        throw new LyxPipeError(
          `LyX connection lost: ${this.inPath} is gone — LyX was closed or crashed. ` +
            'Restart LyX with the document open, then retry.',
        );
      }
      this.inFd = await this.openPipeWriteBounded(this.inPath, 2_000);
    }
    try {
      fs.writeSync(this.inFd, line);
    } catch (e) {
      try { fs.closeSync(this.inFd); } catch { /* already closed */ }
      this.inFd = null;
      if ((e as NodeJS.ErrnoException).code === 'EPIPE' && this.isAvailable()) {
        this.inFd = await this.openPipeWriteBounded(this.inPath, 2_000);
        fs.writeSync(this.inFd, line);
      } else {
        throw new LyxPipeError(
          `LyX connection lost while sending (${(e as NodeJS.ErrnoException).code ?? 'write error'}) — ` +
            'LyX was closed or crashed. Restart LyX with the document open, then retry.',
        );
      }
    }
    this.emit('sent', line.trim());
  }

  // --- Write-only fallback internals --------------------------------------

  private requireFallbacks(): LyxWriteOnlyFallbacks {
    if (!this.fallbacks) {
      throw new LyxPipeError('write-only fallbacks are not configured for this client');
    }
    return this.fallbacks;
  }

  /** Grace before a blind command counts as done (file ops need more). */
  private graceFor(func: string): number {
    const slow = func === 'buffer-write' || func === 'file-open' || func === 'paste';
    return slow ? this.writeOnlyGraceMs * 4 : this.writeOnlyGraceMs;
  }

  /**
   * Write-only substitute for selection queries: clear the clipboard, send
   * `copy`, wait, then inspect what landed. Without the clear, a rejected
   * copy (no selection) would leave a stale payload indistinguishable from
   * a fresh selection. Always probes fresh — a cached result would defeat
   * the paragraph-verification copies in the paste flows.
   */
  private async probeSelection(): Promise<{
    hasSelection: boolean;
    stats: [number, number, number];
  }> {
    const f = this.requireFallbacks();
    // Sentinel instead of Clear: a rejected copy (no selection) leaves the
    // sentinel in place, a successful one overwrites it. Clear is the slow,
    // heavily contended op on some machines (measured live: copies land in
    // 5-400ms after a plain write but take 1.2s+ after a Clear), which made
    // probeSelection misread a slow copy as "no selection".
    const sentinel = `__acp_probe_${Date.now()}_${Math.floor(Math.random() * 1e9)}__`;
    await f.writeClipboardText(sentinel);
    // Let the sentinel write settle before the copy, and RETRY the copy:
    // on a deaf pipe the first copy can be lost or land late (measured up
    // to ~5s), so one poll window is not enough.
    await sleep(250);
    let text = '';
    let hasLyx = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.send(`LYXCMD:${this.clientName}:copy:\n`);
      await pollUntil(
        async () => {
          if (await f.hasClipboardLyxPayload()) return true;
          const t = (await f.readClipboardText()).trim();
          return t.length > 0 && t !== sentinel;
        },
        { timeoutMs: 2_500, intervalMs: TIMINGS.pollIntervalMs },
      );
      hasLyx = await f.hasClipboardLyxPayload();
      text = (await f.readClipboardText()).trim();
      if (hasLyx || (text.length > 0 && text !== sentinel)) break;
    }
    const hasSelection = hasLyx || (text.length > 0 && text !== sentinel);
    const stats: [number, number, number] = hasSelection
      ? [
          text.split(/\s+/).filter(Boolean).length,
          text.replace(/\s/g, '').length,
          text.length,
        ]
      : [0, 0, 0];
    return { hasSelection, stats };
  }

  /**
   * Write-only substitute for `server-get-filename`: the LyX window title
   * names the active document, often with a directory hint
   * ("doc.lyx (~\Documents) - LyX"). Resolve it via the hint, then against
   * known documents (app history + LyX's session file). Returns '' when
   * unresolvable — callers treat that like LyX's empty reply for an
   * unsaved buffer. Untitled-buffer titles ("newfileN.lyx" without a dir
   * hint) are placeholders and also return '' — they must never resolve
   * to a same-named file on disk.
   */
  private async resolveFilenameFallback(): Promise<string> {
    const f = this.requireFallbacks();
    const title = await f.readLyxWindowTitle();
    const parsed = title ? parseWindowTitle(title) : null;
    if (!parsed || !parsed.fileName) return '';
    // An unsaved buffer is titled "newfileN.lyx" with NO directory hint:
    // that is a placeholder, not a real path — never match it against
    // known documents / the session file (a saved document shows the hint
    // unless it sits in LyX's CWD; see AGENTS.md). Without this, an unsaved
    // new buffer aliases a same-named file on disk and the conversation
    // would be keyed (and saved) under that other document's path.
    if (!parsed.dirHint && NEWFILE_PLACEHOLDER_RE.test(parsed.fileName)) return '';
    const home = process.env.USERPROFILE ?? process.env.HOME ?? '';

    // 1. Directory hint from the title ("~\Documents" -> <home>\Documents).
    const hint = parsed.dirHint;
    if (hint && !hint.includes('...')) {
      const base = hint.startsWith('~') ? home : '';
      const dir = hint.replace(/^~/, '');
      const resolved = this.existingPath(path.join(base, dir, parsed.fileName));
      if (resolved) return resolved;
    }

    // 2. Match the file name against known documents, then LyX's session.
    const candidates = [...f.documentCandidates(), ...(await this.sessionFilePaths())];
    for (const candidate of candidates) {
      if (path.basename(candidate).toLowerCase() === parsed.fileName.toLowerCase()) {
        const resolved = this.existingPath(candidate);
        if (resolved) return resolved;
      }
    }
    return '';
  }

  /** Verify existence; normalize to LyX's forward-slash reply format. */
  private existingPath(candidate: string): string | null {
    try {
      if (!fs.existsSync(candidate)) return null;
      return process.platform === 'win32' ? candidate.replace(/\\/g, '/') : candidate;
    } catch {
      return null;
    }
  }

  /** Document paths from LyX's session file (see pipe-config.ts). */
  private async sessionFilePaths(): Promise<string[]> {
    if (!this.userDir) return [];
    try {
      return parseSessionFilePaths(
        await fs.promises.readFile(path.join(this.userDir, 'session'), 'utf8'),
      );
    } catch {
      return [];
    }
  }

  // --- Convenience wrappers ----------------------------------------------

  /** Absolute path of the document in the active LyX view. */
  async getFilename(): Promise<string> {
    if (this.mode === 'write-only') return this.resolveFilenameFallback();
    const reply = await this.request('server-get-filename');
    return replyData(reply);
  }

  /** Layout of the paragraph at the cursor (e.g. "Standard"). */
  async getLayout(): Promise<string> {
    if (this.mode === 'write-only') return ''; // cursor position is unknown without replies
    return replyData(await this.request('server-get-layout'));
  }

  /** "words chars chars-with-spaces" of the current selection; "0 0 0" if none. */
  async getSelectionStats(): Promise<[number, number, number]> {
    if (this.mode === 'write-only') return (await this.probeSelection()).stats;
    const raw = replyData(await this.request('server-get-statistics'));
    const parts = raw.split(' ').map((n) => Number.parseInt(n, 10));
    if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) {
      throw new LyxPipeError(`Unexpected statistics reply: ${raw}`);
    }
    return parts as [number, number, number];
  }

  async hasSelection(): Promise<boolean> {
    const [words] = await this.getSelectionStats();
    return words > 0;
  }

  /** Save the current buffer. Only safe for already-saved files (no dialogs). */
  async save(): Promise<void> {
    try {
      await this.request('buffer-write');
    } catch (e) {
      // "Command disabled" means there is nothing to save: not an error.
      if (e instanceof LyxPipeError && e.message.includes('Command disabled')) return;
      throw e;
    }
  }

  /**
   * Copy the current selection to the clipboard (keeps the selection active).
   * Returns false when LyX rejected the copy ("Command disabled"), i.e. there
   * is no usable selection — the caller must then treat it as no selection,
   * since the clipboard may still hold a previous copy.
   */
  async copySelection(): Promise<boolean> {
    if (this.mode === 'write-only') return (await this.probeSelection()).hasSelection;
    try {
      await this.request('copy');
      return true;
    } catch (e) {
      if (e instanceof LyxPipeError && e.message.includes('Command disabled')) return false;
      throw e;
    }
  }

  /** Paste the clipboard at the cursor, replacing the active selection. */
  async paste(): Promise<void> {
    await this.request('paste');
  }

  /** Clear the "modified externally" flag so a reload from disk is accepted. */
  async clearExternalModification(): Promise<void> {
    await this.tryRequest('buffer-external-modification-clear');
  }

  /**
   * Current cursor position as [pit, pos] via `server-get-xy`, or null when
   * the pipe cannot answer (deaf pipe / modal busy). Used to restore the
   * cursor after a buffer-reload, which otherwise drops it at the document
   * start and yanks the view to the top (live-reported 2026-12-08).
   */
  async getCursorPit(): Promise<[number, number] | null> {
    const reply = await this.tryRequest('server-get-xy');
    if (!reply) return null;
    const m = /(\d+)\s+(\d+)/.exec(reply);
    if (!m) return null;
    return [Number(m[1]), Number(m[2])];
  }

  /**
   * Reload the buffer from its file on disk. Returns false when LyX did not
   * answer (deaf pipe / modal busy) — the caller must verify the effect from
   * the file, not from this return value.
   */
  async reloadFromDisk(): Promise<boolean> {
    return (await this.tryRequest('buffer-reload')) !== null;
  }

  /** Type plain text at the cursor, replacing the active selection. */
  async insertText(text: string): Promise<void> {
    await this.request('self-insert', text);
  }

  /** Move the cursor to the very beginning of the document. */
  async beginOfDocument(): Promise<boolean> {
    return (await this.tryRequest('buffer-begin')) !== null;
  }

  /**
   * Split the paragraph at the cursor. At buffer-begin this leaves an empty
   * paragraph above the former first paragraph, so a paste merges into it
   * instead of into the existing text (which would discard the pasted layout).
   */
  async breakParagraph(): Promise<boolean> {
    try {
      await this.request('paragraph-break');
      return true;
    } catch (e) {
      if (e instanceof LyxPipeError && e.message.includes('Command disabled')) return false;
      throw e;
    }
  }

  /**
   * Jump DIRECTLY to a paragraph by its pit id (0-based index in the
   * buffer's paragraph vector) at a position within it — one LFUN instead
   * of buffer-begin + N x paragraph-down. LyX snaps its view to the cursor
   * on EVERY dispatched LFUN (live-verified 2026-10-09), so the serial walk
   * visibly scrolled through each paragraph on the way; the jump snaps
   * once. Callers MUST still verify the landing spot (the copy-and-compare
   * check in gotoParagraph): pit ids need not line up with a file outline
   * when insets own paragraphs. Returns false when LyX rejects the LFUN.
   */
  async paragraphGoto(pit: number, pos = 0): Promise<boolean> {
    return (await this.tryRequest('paragraph-goto', `${pit} ${pos}`)) !== null;
  }

  /** Move the cursor to the beginning of the next paragraph. */
  async paragraphDown(): Promise<boolean> {
    try {
      await this.request('paragraph-down');
      return true;
    } catch (e) {
      if (e instanceof LyxPipeError && e.message.includes('Command disabled')) return false;
      throw e;
    }
  }

  /** Move the cursor to the beginning of the previous paragraph. */
  async paragraphUp(): Promise<boolean> {
    try {
      await this.request('paragraph-up');
      return true;
    } catch (e) {
      if (e instanceof LyxPipeError && e.message.includes('Command disabled')) return false;
      throw e;
    }
  }

  /**
   * Dispatch `count` identical movement commands (`paragraph-down` /
   * `paragraph-up`) in ONE pipe write, instead of one round-trip per row
   * (the serial walk to a late paragraph costs N round-trips and LyX snaps
   * its view to the cursor on every dispatched LFUN, so it visibly scrolls
   * through the whole document).
   *
   * The wire protocol has no request id, so same-func replies can only be
   * COUNTED, not attributed — and Windows broadcasts duplicate replies —
   * so an early/late count is possible. Callers MUST therefore verify the
   * landing spot (gotoParagraph does) and be prepared to re-walk serially.
   * Returns false on timeout or when any reply is an ERROR.
   */
  async walkBulk(func: 'paragraph-down' | 'paragraph-up', count: number, timeoutMs?: number): Promise<boolean> {
    if (count <= 0) return true;
    const lines = Array.from({ length: count }, () => `LYXCMD:${this.clientName}:${func}:\n`).join('');
    if (this.mode === 'write-only') {
      // Deaf pipe: no replies can arrive; fire the batch and give LyX's
      // dispatch queue one grace period for the whole batch.
      await this.send(lines);
      await sleep(Math.min(Math.max(this.graceFor(func), count * 4), 5_000));
      return true;
    }
    const timeout = timeoutMs ?? Math.max(this.timeoutMs, count * 50 + 2_000);
    await this.awaitOutCycle();
    const waiters = this.waiters;
    return await new Promise<boolean>((resolve) => {
      let remaining = count;
      let settled = false;
      let timer: NodeJS.Timeout;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        waiters.delete(waiter);
        resolve(ok);
      };
      const waiter: Waiter = {
        func,
        resolve: (line?: string) => {
          if (settled) return;
          if (line === undefined || line.startsWith('ERROR:')) return finish(false);
          remaining -= 1;
          if (remaining <= 0) return finish(true);
          // dispatch() removes a waiter per reply — re-register for the next.
          waiters.add(waiter);
        },
      };
      timer = setTimeout(() => finish(false), timeout);
      waiters.add(waiter);
      void this.send(lines).catch(() => {
        clearTimeout(timer);
        waiters.delete(waiter);
        finish(false);
      });
    });
  }

  /** Bulk `paragraph-down` walk (see walkBulk). */
  paragraphDownBulk(count: number, timeoutMs?: number): Promise<boolean> {
    return this.walkBulk('paragraph-down', count, timeoutMs);
  }

  /** Select the entire paragraph the cursor is in. */
  async paragraphSelect(): Promise<boolean> {
    return (await this.tryRequest('paragraph-select')) !== null;
  }

  /** Collapse an active selection, moving the cursor to its end. */
  async collapseSelectionForward(): Promise<boolean> {
    return (await this.tryRequest('char-forward')) !== null;
  }

  /** Collapse an active selection around the current cursor position. */
  async collapseSelection(): Promise<void> {
    await this.tryRequest('char-forward');
    await this.tryRequest('char-backward');
  }

  /**
   * Delete the active selection (LyX's delete LFUNs remove the selection
   * first). Tolerates "Command disabled" as a no-op.
   */
  async deleteSelection(): Promise<boolean> {
    try {
      await this.request('char-delete-forward', 'confirm');
      return true;
    } catch (e) {
      if (e instanceof LyxPipeError && e.message.includes('Command disabled')) return false;
      throw e;
    }
  }

  /**
   * Merge an EMPTY paragraph at the cursor away: backspace merges it into
   * the previous paragraph; if it is the first paragraph, delete merges it
   * with the next. Either way the paragraph break disappears (LyX's
   * backspace/delete at a paragraph boundary).
   */
  async mergeAwayParagraph(): Promise<void> {
    // tryRequest resolves successful replies with empty data to '' (falsy),
    // so compare against null, like all other tryRequest wrappers.
    if ((await this.tryRequest('char-delete-backward')) !== null) return;
    await this.tryRequest('char-delete-forward');
  }

  /**
   * Merge the paragraph AFTER the cursor into it: with the cursor at the
   * END of a paragraph, `char-delete-forward` deletes the paragraph break
   * (LyX's delete key), appending the next paragraph's text into this one.
   */
  async mergeWithNextParagraph(): Promise<boolean> {
    return (await this.tryRequest('char-delete-forward')) !== null;
  }

  /**
   * Collapse any active selection (moving the cursor collapses it).
   * Selections persist across pipe commands, so failures must clean up.
   */
  async clearSelection(): Promise<void> {
    await this.tryRequest('buffer-begin');
  }

  async undo(): Promise<void> {
    try {
      await this.request('undo');
    } catch (e) {
      // "Command disabled" means there is nothing to undo: not an error.
      if (e instanceof LyxPipeError && e.message.includes('Command disabled')) return;
      throw e;
    }
  }
}

/** Extract <data> from "INFO:<client>:<func>:<data>" / ERROR replies. */
function replyData(reply: string): string {
  const first = reply.indexOf(':');
  const second = reply.indexOf(':', first + 1);
  const third = reply.indexOf(':', second + 1);
  return third >= 0 ? reply.slice(third + 1) : '';
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}