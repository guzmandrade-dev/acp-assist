/**
 * Integration tests for LyxServerClient against the mock LyXServer: the
 * full LFUN choreography used by the app's paragraph-addressed actions,
 * exercised over real pipes (with LyX's reply-then-disconnect quirk).
 * The mock transport is PowerShell named pipes on Windows and Node FIFOs
 * on Linux/macOS, so the suite runs everywhere.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { LyxServerClient, LyxPipeError } from '../src/lyxserver/client.js';
import { MockLyxServer } from './mock-lyx-server.js';

// Integration suites drive dozens of real pipe round-trips (each ends the
// connection and reconnects, like live LyX); under parallel test load the
// default 5s can be too tight.
vi.setConfig({ testTimeout: 20_000 });

const activeMocks: Array<{ mock: MockLyxServer; client: LyxServerClient }> = [];

async function startMock(paragraphs?: Array<{ layout: string; text: string }>) {
  const mock = new MockLyxServer({ paragraphs });
  await mock.start();
  // Small probe window: the mock never echoes the hello, so a healthy
  // start() always waits it out (the deaf case resolves instantly).
  // Generous round-trip budget: the transport's pipe pairing lags on a
  // busy CI runner while all test files start in parallel.
  const client = new LyxServerClient({ pipeBase: mock.pipeBase, deafProbeMs: 60, timeoutMs: 30_000 });
  activeMocks.push({ mock, client });
  await client.start();
  return { mock, client };
}

  it('a dead pipe fails with a clean "connection lost" error, not a raw EPIPE (live-found 2026-12-08: LyX crashed mid-run)', async () => {
    const { mock, client } = await startMock();
    await mock.stop(); // simulate LyX crashing: the pipe disappears
    activeMocks.pop(); // already stopped
    await expect(client.request('server-get-filename', '', 2_000)).rejects.toThrow(LyxPipeError);
    await expect(client.request('server-get-filename', '', 2_000)).rejects.toThrow(/connection lost/);
  });

afterEach(async () => {
  for (const { mock, client } of activeMocks.splice(0)) {
    client.stop();
    await mock.stop();
  }
});

// The named-pipe/FIFO transport suites are skippable via LYX_SKIP_PIPE_MOCK
// (set for the windows-latest CI job: the PowerShell named-pipe transport has
// repeatedly wedged that job — see AGENTS.md 'CI hang on windows-latest').
// The wire protocol stays covered on ubuntu CI (FIFO transport) and on local
// Windows runs.
const describePipe = process.env.LYX_SKIP_PIPE_MOCK ? describe.skip : describe;

describePipe('LyXServerClient against mock LyX', () => {
  it('handshakes and round-trips filename and layout', async () => {
    const { client } = await startMock([{ layout: 'Standard', text: 'Hello mock' }]);
    expect(client.mode).toBe('pipe');
    expect(await client.getFilename()).toBe('C:/mock/doc.lyx');
    expect(await client.getLayout()).toBe('Standard');
  });

  it('stop() closes the cycle reader fd so a torn-down client stops consuming pipe replies (live-found 2026-12-26)', async () => {
    // Regression: stop() used to close only .in, leaving the .out reader
    // open. On the Linux shared FIFO that leaked reader kept consuming
    // (and dropping) replies addressed to other clients — a torn-down
    // session stole the live session's server-get-filename replies and
    // caused 8s-timeout storms that survived Reconnects. The cycled
    // (Unix) reader is an O_NONBLOCK fd polled with synchronous reads, so
    // no read() is ever in flight and closing it is theft-free. Driven at
    // the fd level (openCycleFd simulates an in-flight cycle) so the test
    // cannot race the mock's reply timing. The second client connects
    // FIRST and survives the teardown — the mock transport's .in reader
    // ends when the last writer disconnects, so sequential clients are
    // not supported; this is also the realistic app-vs-lyx-mcp shape.
    const { mock, client } = await startMock([{ layout: 'Standard', text: 'Hello mock' }]);
    const second = new LyxServerClient({ pipeBase: mock.pipeBase, deafProbeMs: 60, timeoutMs: 5000 });
    const priv = client as unknown as {
      outFd: number | null;
      openCycleFd(): number | null;
    };
    try {
      await second.start();
      const fd = priv.openCycleFd(); // simulate an in-flight cycle's reader
      expect(fd).not.toBeNull();
      expect(priv.outFd).toBe(fd);
      client.stop(); // torn down mid-cycle
      expect(priv.outFd).toBeNull();
      // The fd was closed synchronously: fstat on it now fails with EBADF.
      expect(() => fs.fstatSync(fd!)).toThrow();
      // stop() is idempotent (afterEach stops again).
      client.stop();
      // The torn-down client's reader is gone: the surviving client on the
      // same pipe round-trips cleanly (nothing is stealing its replies).
      expect(await second.getFilename()).toBe('C:/mock/doc.lyx');
    } finally {
      second.stop();
    }
  });

  it('serializes overlapping same-func requests', async () => {
    // Replies match by client:func only; without per-func serialization
    // two overlapping same-func requests cross-resolve (one reply releases
    // both waiters' race, the other times out). Default 8s budget: each
    // round-trip ends the .out connection, which can lag on a slow
    // CI runner.
    const { client } = await startMock([{ layout: 'Standard', text: 'Hello mock' }]);
    const [a, b] = await Promise.all([
      client.request('server-get-filename'),
      client.request('server-get-filename'),
    ]);
    expect(a).toContain('INFO:');
    expect(b).toContain('INFO:');
  });

  it('reports empty selection stats and tolerates a disabled copy', async () => {
    const { client } = await startMock([{ layout: 'Standard', text: 'Hello mock' }]);
    expect(await client.getSelectionStats()).toEqual([0, 0, 0]);
    // No selection: LyX replies "Command disabled"; copySelection -> false.
    expect(await client.copySelection()).toBe(false);
  });

  it('paragraph-goto jumps directly to a pit id and rejects out-of-range', async () => {
    const { mock, client } = await startMock([
      { layout: 'Title', text: 'Doc title' },
      { layout: 'Standard', text: 'First body' },
      { layout: 'Standard', text: 'Second body' },
    ]);
    // Direct jump to pit 2 (=[p3]) without the buffer-begin + 2x down walk.
    expect(await client.paragraphGoto(2, 0)).toBe(true);
    expect(await client.paragraphSelect()).toBe(true);
    expect(await client.copySelection()).toBe(true);
    expect(mock.clipboardText).toBe('Second body');
    // Out-of-range pit is rejected by LyX ("Command disabled") -> false.
    expect(await client.paragraphGoto(99, 0)).toBe(false);
  });

  // retry: 2 with a fresh mock per attempt — on a saturated CI runner a
  // single reply-then-reconnect cycle over the FIFO pipe transport can
  // stretch past any fixed budget (CI 2026-12-15 runs 49464854945 and
  // 49661810053 both failed inside this test), and a wedged pipe state
  // must not carry into the next attempt. startMock mints a fresh pipe
  // base per call, so each retry gets clean transports.
  it(
    'paragraphDownBulk dispatches the whole walk in one write and lands on the target row',
    { timeout: 300_000, retry: 2 },
    async () => {
      const { mock, client } = await startMock(
        Array.from({ length: 12 }, (_, i) => ({ layout: 'Standard', text: `Para ${i + 1}` })),
      );
      expect(await client.beginOfDocument()).toBe(true);
      // 6 downs in ONE pipe write: the cursor lands on the 7th paragraph.
      // Explicit per-call budget: walkBulk's default is max(timeoutMs=30s,
      // count*50+2s) — on a saturated CI runner each reply-then-reconnect
      // cycle over the FIFO transport can stretch to seconds even though
      // the replies were re-queued, not lost. Kept small on purpose: fewer
      // bulk commands = fewer reply cycles = less exposure to runner load.
      expect(await client.paragraphDownBulk(6, 60_000)).toBe(true);
      expect(await client.paragraphSelect()).toBe(true);
      expect(await client.copySelection()).toBe(true);
      expect(mock.clipboardText).toBe('Para 7');
      // count 0 is a no-op success.
      expect(await client.paragraphDownBulk(0)).toBe(true);
      // Walking back up with paragraph-up in one write lands two rows up.
      expect(await client.walkBulk('paragraph-up', 2, 60_000)).toBe(true);
      expect(await client.paragraphSelect()).toBe(true);
      expect(await client.copySelection()).toBe(true);
      expect(mock.clipboardText).toBe('Para 5');
      // Overshooting the last row gets an ERROR reply -> false.
      expect(await client.paragraphDownBulk(13, 60_000)).toBe(false);
    },
  );

  it('executes the insert-after pN choreography', async () => {
    const { mock, client } = await startMock([
      { layout: 'Title', text: 'Doc title' },
      { layout: 'Standard', text: 'First body' },
      { layout: 'Standard', text: 'Second body' },
    ]);

    // Walk: buffer-begin -> cursor at p0; paragraph-down -> p1.
    expect(await client.beginOfDocument()).toBe(true);
    expect(await client.paragraphDown()).toBe(true);
    // Select + copy the paragraph for verification.
    expect(await client.paragraphSelect()).toBe(true);
    expect(await client.copySelection()).toBe(true);
    expect(mock.clipboardText).toBe('First body');
    // Collapse to the end of the selection, then break a fresh paragraph.
    expect(await client.collapseSelectionForward()).toBe(true);
    expect(await client.breakParagraph()).toBe(true);
    // Paste lands in the fresh empty paragraph below 'First body'.
    mock.clipboardText = 'NEW SECTION';
    await client.paste();
    expect(mock.paragraphs.map((p) => p.text)).toEqual([
      'Doc title',
      'First body',
      'NEW SECTION',
      'Second body',
    ]);
  });

  it('executes the insert-before pN choreography (fresh paragraph above pN)', async () => {
    const { mock, client } = await startMock([
      { layout: 'Standard', text: 'First body' },
      { layout: 'Section', text: 'Second body' },
      { layout: 'Standard', text: 'Third body' },
    ]);

    // insert-before p3 reuses insert-after on p2: walk to p2 (buffer-begin
    // sits on p1, one paragraph-down -> p2), select + copy it for
    // verification, collapse to its end, break a fresh paragraph below
    // p2 — i.e. above p3 — and paste there.
    await client.beginOfDocument();
    expect(await client.paragraphDown()).toBe(true);
    expect(await client.paragraphSelect()).toBe(true);
    expect(await client.copySelection()).toBe(true);
    expect(mock.clipboardText).toBe('Second body');
    expect(await client.collapseSelectionForward()).toBe(true);
    expect(await client.breakParagraph()).toBe(true);
    mock.clipboardText = 'NEW INTRO';
    await client.paste();
    expect(mock.paragraphs.map((p) => p.text)).toEqual([
      'First body',
      'Second body',
      'NEW INTRO',
      'Third body',
    ]);
  });

  it('executes the rewrite choreography: paste replaces the selection', async () => {
    const { mock, client } = await startMock([
      { layout: 'Standard', text: 'old text' },
      { layout: 'Standard', text: 'keep me' },
    ]);
    await client.beginOfDocument();
    await client.paragraphSelect();
    mock.clipboardText = 'new text';
    await client.paste();
    expect(mock.paragraphs.map((p) => p.text)).toEqual(['new text', 'keep me']);
  });

  it('insert-top: break at buffer-begin leaves an empty paragraph above', async () => {
    const { mock, client } = await startMock([{ layout: 'Standard', text: 'body text' }]);
    await client.beginOfDocument();
    await client.breakParagraph();
    mock.clipboardText = 'TITLE';
    await client.paste();
    expect(mock.paragraphs.map((p) => p.text)).toEqual(['TITLE', 'body text']);
  });

  it('paragraph-down at the last paragraph is disabled', async () => {
    const { client } = await startMock([{ layout: 'Standard', text: 'only' }]);
    await client.beginOfDocument();
    expect(await client.paragraphDown()).toBe(false);
  });

  it('undo tolerates "Command disabled" (nothing to undo)', async () => {
    const { mock, client } = await startMock([{ layout: 'Standard', text: 'only' }]);
    mock.nextUndoDisabled = true;
    await client.undo(); // must not throw
    await client.undo(); // normal reply also fine
  });

  it('selection stats reflect the active selection', async () => {
    const { client } = await startMock([{ layout: 'Standard', text: 'one two three' }]);
    await client.beginOfDocument();
    await client.paragraphSelect();
    const [words] = await client.getSelectionStats();
    expect(words).toBe(3);
  });

  it('executes the merge pN pM choreography (select, collapse, delete-forward)', async () => {
    const { mock, client } = await startMock([
      { layout: 'Standard', text: 'alpha' },
      { layout: 'Standard', text: 'beta' },
      { layout: 'Standard', text: 'third' },
    ]);
    // Walk to p2, select, collapse to the end of p2, delete-forward
    // merges p3's text into p2.
    await client.beginOfDocument();
    expect(await client.paragraphDown()).toBe(true);
    expect(await client.paragraphSelect()).toBe(true);
    expect(await client.collapseSelectionForward()).toBe(true);
    expect(await client.mergeWithNextParagraph()).toBe(true);
    expect(mock.paragraphs.map((p) => p.text)).toEqual(['alpha', 'betathird']);
    // Merging at the very end of the document is disabled (the cursor must
    // sit at the END of the paragraph: select + collapse puts it there).
    const { client: c2 } = await startMock([{ layout: 'Standard', text: 'only' }]);
    await c2.beginOfDocument();
    expect(await c2.paragraphSelect()).toBe(true);
    expect(await c2.collapseSelectionForward()).toBe(true);
    expect(await c2.mergeWithNextParagraph()).toBe(false);
  });

  it('executes the delete-at pN choreography', async () => {
    const { mock, client } = await startMock([
      { layout: 'Standard', text: 'first' },
      { layout: 'Standard', text: 'delete me' },
      { layout: 'Standard', text: 'third' },
    ]);
    // Walk to p2, select, delete the text, merge the empty paragraph away.
    await client.beginOfDocument();
    expect(await client.paragraphDown()).toBe(true);
    expect(await client.paragraphSelect()).toBe(true);
    expect(await client.deleteSelection()).toBe(true);
    expect(mock.paragraphs.map((p) => p.text)).toEqual(['first', '', 'third']);
    await client.mergeAwayParagraph();
    expect(mock.paragraphs.map((p) => p.text)).toEqual(['first', 'third']);
    // Deleting the FIRST paragraph merges it into the next one instead.
    const { mock: m2, client: c2 } = await startMock([
      { layout: 'Standard', text: 'gone' },
      { layout: 'Standard', text: 'kept' },
    ]);
    await c2.beginOfDocument();
    await c2.paragraphSelect();
    await c2.deleteSelection();
    await c2.mergeAwayParagraph();
    expect(m2.paragraphs.map((p) => p.text)).toEqual(['kept']);
  });

  it('executes the move pN pM choreography (p3 -> after p1)', async () => {
    const { mock, client } = await startMock([
      { layout: 'Standard', text: 'alpha' },
      { layout: 'Standard', text: 'beta' },
      { layout: 'Section', text: 'gamma' }, // moves to after p1
    ]);
    // 1. Walk to p3, select, copy (verification/capture).
    await client.beginOfDocument();
    expect(await client.paragraphDown()).toBe(true);
    expect(await client.paragraphDown()).toBe(true);
    expect(await client.paragraphSelect()).toBe(true);
    expect(await client.copySelection()).toBe(true);
    expect(mock.clipboardText).toBe('gamma');
    // 2. Delete p3 (delete-at choreography).
    expect(await client.deleteSelection()).toBe(true);
    await client.mergeAwayParagraph();
    expect(mock.paragraphs.map((p) => p.text)).toEqual(['alpha', 'beta']);
    // 3. Destination adjusted for the removal: after old p1 = new p1
    //    (buffer-begin already sits on it). Select, verify, collapse,
    //    break a fresh paragraph below it.
    await client.beginOfDocument();
    expect(await client.paragraphSelect()).toBe(true);
    expect(await client.copySelection()).toBe(true); // verification copy
    expect(await client.collapseSelectionForward()).toBe(true);
    expect(await client.breakParagraph()).toBe(true);
    // 4. Paste the captured paragraph there.
    mock.clipboardText = 'gamma';
    await client.paste();
    expect(mock.paragraphs.map((p) => p.text)).toEqual(['alpha', 'gamma', 'beta']);
    // (Layout preservation is exercised only against live LyX: the mock's
    // clipboard is text-only, while the real paste carries application/x-lyx.)
  });

  it('executes the move-to-top choreography (p2 -> p0)', async () => {
    const { mock, client } = await startMock([
      { layout: 'Standard', text: 'alpha' },
      { layout: 'Title', text: 'beta' },
    ]);
    // Select + copy p2, delete it, then re-insert at the top.
    await client.beginOfDocument();
    expect(await client.paragraphDown()).toBe(true);
    expect(await client.paragraphSelect()).toBe(true);
    expect(await client.copySelection()).toBe(true);
    expect(await client.deleteSelection()).toBe(true);
    await client.mergeAwayParagraph();
    expect(mock.paragraphs.map((p) => p.text)).toEqual(['alpha']);
    // insert-top choreography: buffer-break leaves an empty paragraph above.
    await client.beginOfDocument();
    expect(await client.breakParagraph()).toBe(true);
    mock.clipboardText = 'beta';
    await client.paste();
    expect(mock.paragraphs.map((p) => p.text)).toEqual(['beta', 'alpha']);
  });
});
describe('LyxServerClient reply dispatch (no pipes needed)', () => {
  it('reports replies addressed to a different client name (throttled); drops own-name and malformed lines', () => {
    // Live-found 2026-12-26: on the Linux shared .out FIFO, a reply for
    // another client name arriving on this reader means a second process
    // holds the pipe open and readers are stealing each other's replies.
    // These must be surfaced via onForeignReply instead of dropped
    // silently (they were undiagnosable in errors.log before).
    const seen: string[] = [];
    const client = new LyxServerClient({
      pipeBase: '/nonexistent-pipe-base',
      onForeignReply: (line) => seen.push(line),
    });
    const dispatch = (line: string) =>
      (client as unknown as { dispatch(l: string): void }).dispatch(line);

    dispatch('INFO:lyx-acp-99999:server-get-filename:/tmp/other.lyx');
    expect(seen).toEqual(['INFO:lyx-acp-99999:server-get-filename:/tmp/other.lyx']);

    // Own client name with no matching waiter: a stale/duplicate broadcast
    // (normal on Windows) — deliberately NOT reported as foreign.
    dispatch(`INFO:${client.clientName}:server-get-filename:/tmp/own.lyx`);
    expect(seen).toHaveLength(1);

    // Malformed line and foreign hello echo: not INFO/ERROR replies, not
    // reported.
    dispatch('garbage without structure');
    dispatch('LYXSRV:lyx-acp-99999:hello');
    expect(seen).toHaveLength(1);

    // Throttle: a second foreign reply within 5s is not reported again.
    dispatch('ERROR:lyx-acp-99999:paste:Command disabled');
    expect(seen).toHaveLength(1);
  });

  it('never reports foreign replies when no onForeignReply callback is wired', () => {
    const client = new LyxServerClient({ pipeBase: '/nonexistent-pipe-base' });
    // Must not throw.
    (client as unknown as { dispatch(l: string): void }).dispatch(
      'INFO:lyx-acp-99999:server-get-filename:/tmp/other.lyx',
    );
  });
});

// The cycle lock is the Unix (shared-FIFO) path; Windows named pipes
// broadcast per-client buffers and need no serialization.
const describeUnix = process.platform === 'win32' ? describe.skip : describe;

describeUnix('shared-FIFO cycle lock (live-found 2026-12-26 reply-stealing storm)', () => {
  it('two clients on one pipe take turns: interleaved requests each get their own reply', async () => {
    // The regression test for the storm that broke the user's session:
    // before the cycle lock, two LyxServerClient instances on one FIFO
    // stole each other's replies — each reply's bytes go to exactly one
    // reader, the loser dropped the line (client-name mismatch) and timed
    // out after 8s. Proven live with lyx-mcp stealing the app's replies.
    const mock = new MockLyxServer({ paragraphs: [{ layout: 'Standard', text: 'Hello mock' }] });
    await mock.start();
    const a = new LyxServerClient({ pipeBase: mock.pipeBase, deafProbeMs: 60, timeoutMs: 10_000 });
    const b = new LyxServerClient({ pipeBase: mock.pipeBase, deafProbeMs: 60, timeoutMs: 10_000 });
    // Distinct names so each reply is attributable (same-process clients
    // would otherwise share the pid-based default name).
    (a as unknown as { clientName: string }).clientName = 'cycle-test-a';
    (b as unknown as { clientName: string }).clientName = 'cycle-test-b';
    try {
      await a.start();
      await b.start();
      // Concurrent pairs: the lock serializes the cycles.
      for (let i = 0; i < 5; i++) {
        const [ra, rb] = await Promise.all([
          a.request('server-get-filename'),
          b.request('server-get-filename'),
        ]);
        expect(ra).toContain('INFO:cycle-test-a:server-get-filename:');
        expect(rb).toContain('INFO:cycle-test-b:server-get-filename:');
      }
      // Alternating, which is how the companion app and lyx-mcp interleave.
      for (let i = 0; i < 3; i++) {
        expect(await a.request('server-get-layout')).toContain('INFO:cycle-test-a:server-get-layout:');
        expect(await b.request('server-get-filename')).toContain('INFO:cycle-test-b:server-get-filename:');
      }
    } finally {
      a.stop();
      b.stop();
      await mock.stop();
    }
  });

  it('overlapping different-func requests on ONE client share the held lock without deadlock', async () => {
    // Intra-client cycles overlap on the single held OS lock (shared
    // dispatch namespace) — this is the panel-poll-during-a-run case.
    const { client } = await startMock([{ layout: 'Standard', text: 'Hello mock' }]);
    const [a, b] = await Promise.all([
      client.request('server-get-filename'),
      client.request('server-get-layout'),
    ]);
    expect(a).toContain('INFO:');
    expect(b).toContain('INFO:');
    expect(a).toContain('server-get-filename');
    expect(b).toContain('server-get-layout');
  });

  it('clears a stale lock left behind by a dead process', async () => {
    const mock = new MockLyxServer({ paragraphs: [{ layout: 'Standard', text: 'Hello mock' }] });
    await mock.start();
    // Simulate a crashed holder: lock file naming a pid that has exited.
    const child = spawn(process.execPath, ['-e', '']);
    await new Promise((r) => child.on('exit', r));
    fs.writeFileSync(`${mock.pipeBase}.lock`, `${child.pid}\n`);
    const client = new LyxServerClient({ pipeBase: mock.pipeBase, deafProbeMs: 60, timeoutMs: 5000 });
    try {
      await client.start(); // the probe takes the lock — must clear the stale one
      expect(await client.getFilename()).toBe('C:/mock/doc.lyx');
    } finally {
      client.stop();
      await mock.stop();
    }
  });

  it('fails with a clear "pipe busy" error when another live client holds the lock past the budget', async () => {
    const mock = new MockLyxServer({ paragraphs: [{ layout: 'Standard', text: 'Hello mock' }] });
    await mock.start();
    // Hold the lock ourselves with a live pid (this process).
    const lockFd = fs.openSync(`${mock.pipeBase}.lock`, 'wx');
    fs.writeSync(lockFd, `${process.pid}\n`);
    const client = new LyxServerClient({ pipeBase: mock.pipeBase, deafProbeMs: 60, timeoutMs: 500 });
    try {
      await expect(client.start()).rejects.toThrow(/pipe busy/);
    } finally {
      fs.closeSync(lockFd);
      fs.rmSync(`${mock.pipeBase}.lock`, { force: true });
      client.stop();
      await mock.stop();
    }
  });
});
