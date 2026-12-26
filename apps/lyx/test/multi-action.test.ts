/**
 * Multi-action run tests: one user message may apply several document
 * edits. The server orchestrates the loop (prompt -> apply -> re-read
 * context -> prompt again) on the SAME ACP session; ACP itself only
 * signals that each single response finished.
 *
 * These tests use a fake agent (scripted replies) and a fake LyXServerClient
 * (in-memory document), driven through the real HTTP/SSE endpoint. They
 * cover: two edits then completion, completion without an edit, and an
 * action error halting the run.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

// The file-first path adds a save-mtime poll + a 400ms watcher settle per
// edit; under parallel load on the Windows CI runner the default 5s is too
// tight (timeouts seen on windows-latest 2026-12-08).
vi.setConfig({ testTimeout: 30_000 });
import type { Server } from 'node:http';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ContentBlock } from '@agentclientprotocol/sdk';
import {
  createServer,
  type AgentRunner,
  buildContinuationPrompt,
  parseAction,
  describeAction,
} from '../src/server.js';
import type { LyxServerClient } from '../src/lyxserver/client.js';
import type { RawClipboard } from '../src/clipboard/lyx-clipboard.js';
import { buildDocumentContext, extractBodyLayouts, findMarkupProblems, normalizeMarkupBlock, splitTopLevelParagraphs } from '../src/lyx/context.js';
import { parse } from '../src/lyx/parser.js';
import { normalizeLyxPath } from '../src/lyx/groups.js';
import { fileURLToPath } from 'node:url';
import { PANEL_CONFIG } from '../src/panel-config.js';

/** LyX panel config for the shared panel. */
const TEST_PANEL_CONFIG = PANEL_CONFIG;

/** Fixed API bearer token for these HTTP-level tests. */
const API_TOKEN = 'test-api-token';

interface FakeDoc {
  file: string;
  dir: string;
  paragraphs: Array<{ layout: string; text: string }>;
}

const fakeDocText = (paragraphs: Array<{ layout: string; text: string }>) =>
  [
    '#LyX 2.5 created this file. For more info see https://www.lyx.org/',
    '\\lyxformat 643',
    '\\begin_document',
    '\\begin_header',
    '\\textclass article',
    '\\end_header',
    '',
    '\\begin_body',
    '',
    paragraphs.filter((p) => p.text !== 'WALKONLY').map((p) => `\\begin_layout ${p.layout}\n${p.text}\n\\end_layout`).join('\n\n'),
    '',
    '\\end_body',
    '\\end_document',
  ].join('\n');

async function writeFakeDoc(
  paragraphs = [
    { layout: 'Title', text: 'placeholder title' },
    { layout: 'Standard', text: 'first body' },
    { layout: 'Standard', text: 'second body' },
  ],
): Promise<FakeDoc> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lyx-multi-'));
  // These tests predate the save-consent gate; their harness documents live
  // in a (marker-only) git working tree, so the disk save is ungated.
  await fs.mkdir(path.join(dir, '.git'));
  // Canonical form, like LyX's replies — the server canonicalizes
  // documentPath and dispatches canonical paths back through file-open,
  // so the fake's state and all comparisons use the same form
  // (Windows CI, live 2026-12-26). Identity on POSIX hosts.
  const file = normalizeLyxPath(path.join(dir, 'doc.lyx'));
  await fs.writeFile(file, fakeDocText(paragraphs), 'utf8');
  return { file, dir, paragraphs };
}

class FakeAgent implements AgentRunner {
  prompts: string[] = [];
  cancelCalls = 0;
  cancelAfterPrompts = Infinity;
  private index = 0;
  constructor(private replies: string[]) {}
  async start() {}
  stop() {}
  async createSession() {}
  cancel() {
    this.cancelCalls += 1;
  }
  async prompt(_sessionId: string, content: ContentBlock[]): Promise<string> {
    const text = content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
    this.prompts.push(text);
    if (this.prompts.length > this.cancelAfterPrompts) {
      // Simulate the user pressing Stop between two edits of one run.
      this.cancel();
    }
    const reply = this.replies[this.index] ?? 'Done.\n[ACTION: none]';
    this.index += 1;
    return reply;
  }
}

/**
 * An agent whose EVERY prompt fails — the step-1 failure case: no turn is
 * recorded, but readStep(1) already saved the user's clipboard text.
 */
class FailingAgent implements AgentRunner {
  prompts: string[] = [];
  async start() {}
  stop() {}
  async createSession() {}
  cancel() {}
  async prompt(_sessionId: string, content: ContentBlock[]): Promise<string> {
    this.prompts.push(content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'));
    throw new Error('agent connection lost');
  }
}

/**
 * In-memory LyXServerClient stand-in. Only the LFUNs the message loop uses
 * are implemented; verification reads go through the raw clipboard stub.
 */
function fakeLyx(
  doc: FakeDoc,
  hooks: { onPaste?: () => Promise<void>; failGoto?: boolean; writeOnly?: boolean; noPaste?: boolean; saveDelayMs?: number; emptyCopyTimes?: number; misalignGoto?: number; mangleDoubledBackslashes?: boolean; staleWholeDocCopyTimes?: number; staleCopyTimes?: number; failReload?: boolean; blockReload?: boolean; rejectPaste?: boolean; rawDoc?: string; initialCursor?: number; noFileOpen?: boolean; onGotoFlip?: () => Promise<void>; emptyCopyWhenFlipped?: boolean } = {},
) {
  let cursor = hooks.initialCursor ?? 0;
  let reloaded = false;
  let selection: { p: number; start: number; end: number } | null = null;
  let fileOverride: string | null = null;
  const clip = { text: '' };
  const client = {
    calls: { save: 0, paste: 0, copy: 0, undo: 0, goto: 0, begin: 0, reload: 0 },
    mode: hooks.writeOnly ? 'write-only' : 'pipe',
    /** Test hook: simulate the user focusing another LyX window mid-run. */
    setFile(f: string | null) {
      fileOverride = f;
    },
    async start() {},
    stop() {},
    isAvailable() {
      return true;
    },
    async getFilename() {
      return fileOverride ?? doc.file;
    },
    async getLayout() {
      return doc.paragraphs[cursor]?.layout ?? 'Standard';
    },
    async getSelectionStats(): Promise<[number, number, number]> {
      if (!selection) return [0, 0, 0];
      const text = doc.paragraphs[selection.p].text.slice(selection.start, selection.end);
      return [text.split(/\s+/).filter(Boolean).length, text.length, text.length];
    },
    async save() {
      client.calls.save += 1;
      // Test hook: simulate the blind buffer-write landing late on disk.
      if (hooks.saveDelayMs) await new Promise((r) => setTimeout(r, hooks.saveDelayMs));
      // After a reload the fake buffer mirrors the file (the fake's paragraphs
      // are preview-only and would drop insets), so save preserves disk content.
      const content = reloaded ? await fs.readFile(doc.file, 'utf8') : hooks.rawDoc ?? fakeDocText(doc.paragraphs);
      await fs.writeFile(doc.file, content, 'utf8');
    },
    async copySelection() {
      client.calls.copy += 1;
      if (!selection) return false;
      // Test hook: while the active buffer is flipped to another file, the
      // copy-verify read comes back empty (the copy hit the wrong buffer /
      // the clipboard is contended — the live 2026-12-19 signature).
      if (hooks.emptyCopyWhenFlipped && fileOverride !== null && fileOverride !== doc.file) {
        (globalThis as { __clipDoc?: string }).__clipDoc = '';
        (globalThis as { __clipText?: string }).__clipText = '';
        return true;
      }
      // Test hook: simulate a contended/clobbered clipboard — the copy
      // "succeeds" but the clipboard read comes back empty this many times
      // (live-found 2026-11-22: "landed on \"\"" signature).
      if (hooks.emptyCopyTimes && hooks.emptyCopyTimes > 0) {
        hooks.emptyCopyTimes -= 1;
        (globalThis as { __clipDoc?: string }).__clipDoc = '';
        (globalThis as { __clipText?: string }).__clipText = '';
        return true;
      }
      // Test hook: simulate a stale WHOLE-DOCUMENT payload on the clipboard
      // (leftover paste payload that LyX's copy did not displace — live-found
      // 2026-12 Linux, verifier reported the file header as "landed on").
      if (hooks.staleWholeDocCopyTimes && hooks.staleWholeDocCopyTimes > 0) {
        hooks.staleWholeDocCopyTimes -= 1;
        (globalThis as { __clipDoc?: string }).__clipDoc = fakeDocText(doc.paragraphs);
        return true;
      }
      // Test hook: the copy "succeeds" but the clipboard still holds the
      // PREVIOUS payload (LyX's copy has not displaced the old owner yet) —
      // a stale NON-EMPTY single-paragraph read, which must not be accepted.
      if (hooks.staleCopyTimes && hooks.staleCopyTimes > 0) {
        hooks.staleCopyTimes -= 1;
        return true;
      }
      const para = doc.paragraphs[selection.p];
      const copied = fakeDocText([
        { layout: para.layout, text: para.text.slice(selection.start, selection.end) },
      ]);
      clip.text = copied;
      // The server's LyxClipboard reads the copied selection through the
      // RAW clipboard stub (not this closure), so mirror it there too.
      (globalThis as { __clipDoc?: string }).__clipDoc = copied;
      return true;
    },
    async beginOfDocument() {
      client.calls.begin += 1;
      cursor = 0;
      selection = null;
      return true;
    },
    async getCursorPit() {
      return [cursor, 0] as [number, number];
    },
    getCursor: () => cursor,
    async paragraphGoto(pit: number) {
      client.calls.goto += 1;
      // Test hook: force the direct jump to be rejected (unknown LFUN) so
      // the serial-walk fallback is exercised.
      if (hooks.failGoto) return false;
      if (pit < 0 || pit >= doc.paragraphs.length) return false;
      // Test hook: simulate pit ids NOT lining up with row indices (insets
      // owning paragraphs, live-verified 2026-11-22) — the jump "succeeds"
      // but lands on the wrong paragraph.
      cursor = hooks.misalignGoto ? Math.min(pit + hooks.misalignGoto, doc.paragraphs.length - 1) : pit;
      selection = null;
      // Test hook: simulate the active buffer flipping to another file
      // mid-choreography (the agent opened another chapter in LyX while
      // thinking — live-found 2026-12-19).
      if (hooks.onGotoFlip) await hooks.onGotoFlip();
      return true;
    },
    async paragraphDown() {
      // Live-verified 2026-11-23 on LyX 2.5: `paragraph-down` does NOT stop on
      // a truly empty paragraph — it skips to the next non-empty one. The
      // walk must reproduce that, otherwise the fake walk and the outline
      // disagree about empty shells exactly like the real run did.
      let next = cursor + 1;
      // Rows marked SKIPROW simulate blocks the live walk never lands on
      // (beamer frame/inset rows, live-found 2026-12: Diapositivas Candidatura
      // p153 landed on p147) — the outline counts them, the walk skips them,
      // producing a systematic offset that persists across re-walks.
      while (next < doc.paragraphs.length && doc.paragraphs[next].text === '') next += 1;
      if (next >= doc.paragraphs.length) return false;
      cursor = next;
      selection = null;
      return true;
    },
    async paragraphUp() {
      let prev = cursor - 1;
      while (prev > 0 && doc.paragraphs[prev].text === '') prev -= 1;
      if (prev < 0) return false;
      cursor = prev;
      selection = null;
      return true;
    },
    async walkBulk(func: 'paragraph-down' | 'paragraph-up', count: number) {
      // In-memory equivalent of the one-write bulk walk.
      for (let i = 0; i < count; i++) {
        const step = func === 'paragraph-down' ? client.paragraphDown : client.paragraphUp;
        if (!(await step())) return false;
      }
      return true;
    },
    async paragraphDownBulk(count: number) {
      return client.walkBulk('paragraph-down', count);
    },
    async paragraphSelect() {
      selection = { p: cursor, start: 0, end: doc.paragraphs[cursor].text.length };
      return true;
    },
    async collapseSelectionForward() {
      if (selection) cursor = selection.p;
      selection = null;
      return true;
    },
    async collapseSelection() {
      selection = null;
    },
    async breakParagraph() {
      return true;
    },
    async paste() {
      client.calls.paste += 1;
      // Test hook: mid-choreography seam (the paste LFUN is in flight).
      if (hooks.onPaste) await hooks.onPaste();
      // Test hook: simulate LyX rejecting the paste outright ("Command
      // disabled" — LyX sees an empty/unusable clipboard; live-found
      // 2026-12-07 on KDE when the x-lyx MIME is not visible to LyX).
      if (hooks.rejectPaste) throw new Error('Command disabled');
      // Test hook: simulate a lost paste (nothing lands in the document).
      if (hooks.noPaste) return;
      // LyX reads the x-lyx payload through the OS clipboard (the raw stub
      // in this test), not through this closure: use the global payload.
      const payload = (globalThis as { __clipDoc?: string }).__clipDoc ?? clip.text;
      // Extract the first TOP-LEVEL block (nested insets own inner
      // \end_layout lines — a plain regex would truncate at those).
      const pastedBody = extractBodyLayouts(payload);
      const first = pastedBody ? splitTopLevelParagraphs(pastedBody)[0] : undefined;
      const blockLines = first?.split('\n') ?? [];
      const layout = /^\\begin_layout (\S+)/.exec(blockLines[0] ?? '')?.[1] ?? 'Standard';
      let text = blockLines.length > 2 ? blockLines.slice(1, -1).join('\n') : '';
      // Test hook: simulate LyX eating a doubled backslash inside a
      // Formula inset on paste (\\ is a line break in math, so the
      // command name lands as literal letters).
      if (hooks.mangleDoubledBackslashes) text = text.replace(/\\\\/g, '');
      if (selection) {
        doc.paragraphs[selection.p] = { layout, text };
        selection = null;
      } else {
        doc.paragraphs.splice(cursor, 0, { layout, text });
      }
    },
    async request(func: string, arg = '') {
      // file-open activates an already-open buffer: the fake switches its
      // active file (unless the test disables switch-back via noFileOpen).
      if (func === 'file-open' && arg && !hooks.noFileOpen) fileOverride = arg;
      return 'INFO:fake:cmd:';
    },
    async tryRequest() {
      return '';
    },
    async clearSelection() {
      selection = null;
    },
    async deleteSelection() {
      if (!selection) return false;
      doc.paragraphs[selection.p].text = '';
      selection = null;
      return true;
    },
    async mergeAwayParagraph() {
      // No-op for these tests (delete-at is not exercised).
    },
    async mergeWithNextParagraph() {
      return true;
    },
    async undo() {
      client.calls.undo += 1;
    },
    async clearExternalModification() {},
    async reloadFromDisk() {
      client.calls.reload += 1;
      // Test hook: the "changed on disk" banner blocks the LFUN queue —
      // the reload is not executed (no reply), but nothing throws.
      if (hooks.blockReload) return false;
      // Test hook: simulate LyX refusing the reload (modal busy / deaf pipe).
      if (hooks.failReload) throw new Error('buffer-reload rejected');
      // Model the reload: the buffer (and thus the fake document) now
      // reflects the file on disk, which is what the file-first path wrote.
      const raw = await fs.readFile(doc.file, 'utf8');
      reloaded = true;
      doc.paragraphs = buildDocumentContext(raw).outline.map((o) => ({ layout: o.layout, text: o.preview }));
      return true;
    },
  };
  // Keep the fake-specific props (calls, setFile, mode) visible to tests
  // while still relating the client to LyxServerClient at the factory seam.
  return { client: client as unknown as Partial<LyxServerClient> & typeof client, clip };
}

const rawClipboard: RawClipboard = {
  async hasFormat() {
    return true;
  },
  async readFormat() {
    return Buffer.from((globalThis as { __clipDoc?: string }).__clipDoc ?? '', 'utf8');
  },
  async write(formats) {
    const clip = formats['application/x-lyx'];
    (globalThis as { __clipDoc?: string }).__clipDoc =
      typeof clip === 'string' ? clip : clip?.toString('utf8');
  },
  async readText() {
    return (globalThis as { __clipText?: string }).__clipText ?? '';
  },
  async writeText(text) {
    (globalThis as { __clipText?: string }).__clipText = text;
    // Observability for the B4 restore tests: count restore writes.
    const g = globalThis as { __clipTextWrites?: number };
    g.__clipTextWrites = (g.__clipTextWrites ?? 0) + 1;
  },
  async clear() {
    (globalThis as { __clipDoc?: string }).__clipDoc = '';
    (globalThis as { __clipText?: string }).__clipText = '';
  },
};

interface Harness {
  base: string;
  sessionId: string;
  agent: FakeAgent;
  lyx: ReturnType<typeof fakeLyx>;
  doc: FakeDoc;
  server: Server;
}

async function startHarness(
  replies: string[],
  lyxHooks: { onPaste?: () => Promise<void>; failGoto?: boolean; writeOnly?: boolean; noPaste?: boolean; saveDelayMs?: number; emptyCopyTimes?: number; misalignGoto?: number; mangleDoubledBackslashes?: boolean; staleWholeDocCopyTimes?: number; staleCopyTimes?: number; failReload?: boolean; blockReload?: boolean; rejectPaste?: boolean; rawDoc?: string; initialCursor?: number; noFileOpen?: boolean; onGotoFlip?: () => Promise<void>; emptyCopyWhenFlipped?: boolean } = {},
  agentOverride?: AgentRunner,
  extraOptions: { settingsDir?: string; paragraphs?: Array<{ layout: string; text: string }>; rawDoc?: string } = {},
): Promise<Harness> {
  const doc = await writeFakeDoc(extraOptions.paragraphs);
  if (extraOptions.rawDoc) await fs.writeFile(doc.file, extraOptions.rawDoc, 'utf8');
  const lyx = fakeLyx(doc, lyxHooks);
  const agent = agentOverride ?? new FakeAgent(replies);
  const app = createServer({
    apiToken: API_TOKEN, panelConfig: PANEL_CONFIG,
    clipboard: rawClipboard,
    historyDir: doc.dir,
    lyxFactory: () => lyx.client as unknown as LyxServerClient,
    agentFactory: () => agent,
    ...(extraOptions.settingsDir ? { settingsDir: extraOptions.settingsDir } : {}),
  });
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('no address');
  const base = `http://127.0.0.1:${address.port}`;
  const res = await fetch(`${base}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
    body: JSON.stringify({ agent: { command: 'fake', args: [] } }),
  });
  if (!res.ok) throw new Error(`session create failed: ${res.status}`);
  const info = await res.json();
  // Tests only read .prompts off harness.agent, and only on runs built with
  // FakeAgent/FailingAgent (both expose it); agent overrides never do.
  return { base, sessionId: info.sessionId, agent: agent as FakeAgent, lyx, doc, server };
}

async function readSse(res: Response) {
  const frames: Record<string, unknown>[] = [];
  const text = await res.text();
  for (const raw of text.split('\n\n')) {
    const frame = raw.trim();
    if (!frame.startsWith('data: ')) continue;
    try {
      frames.push(JSON.parse(frame.slice(6)));
    } catch {
      /* ignore */
    }
  }
  return frames;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

describe('multi-action runs over the message stream', () => {
  it('restores the user clipboard text after the run', async () => {
    const harness = await startHarness(['Just prose, no edit.\n[ACTION: none]']);
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    // The user had text on the clipboard before sending the message; the
    // choreography clobbers it (selection reads), and the run must restore
    // it before the stream closes.
    (globalThis as { __clipText?: string }).__clipText = 'user copied this';
    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'chat only' }),
    });
    await readSse(res);
    expect((globalThis as { __clipText?: string }).__clipText).toBe('user copied this');
  });

  it('restores the user clipboard text when the agent fails before the first turn', async () => {
    // Regression: readStep(1) saves the clipboard text BEFORE the first
    // agent prompt. A step-1 agent failure records no turn; the restore
    // must still run (it used to be gated on the recorded turn).
    const harness = await startHarness([], {}, new FailingAgent());
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    (globalThis as { __clipText?: string }).__clipText = 'user copied this';
    (globalThis as { __clipTextWrites?: number }).__clipTextWrites = 0;
    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + API_TOKEN },
      body: JSON.stringify({ message: 'chat only' }),
    });
    const frames = await readSse(res);
    expect(frames.some((f) => typeof f.error === 'string' && f.error.includes('agent connection lost'))).toBe(true);
    // The document was untouched and no choreography ran — the only
    // clipboard write is the end-of-run restore.
    expect((globalThis as { __clipTextWrites?: number }).__clipTextWrites).toBe(1);
    expect((globalThis as { __clipText?: string }).__clipText).toBe('user copied this');
  });

  it('applies two edits in one request, then continues to completion', async () => {
    const harness = await startHarness([
      'Fixing the title.\n```lyx\n\\begin_layout Title\nReal title\n\\end_layout\n```\n[ACTION: rewrite-at p1]',
      'Fixing the first body.\n```lyx\n\\begin_layout Standard\nfirst body rewritten\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
      'All sections filled.\n[ACTION: none]',
    ]);
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'fill the template' }),
    });
    const frames = await readSse(res);

    expect(harness.doc.paragraphs[0].text).toBe('Real title');
    expect(harness.doc.paragraphs[1].text).toBe('first body rewritten');
    expect(harness.doc.paragraphs[2].text).toBe('second body');
    expect(harness.agent.prompts).toHaveLength(3);
    // The continuation prompt carries the refreshed context and the
    // completed steps so the agent does not repeat them.
    expect(harness.agent.prompts[1]).toContain('Steps already done');
    expect(harness.agent.prompts[1]).toContain('[ACTION: rewrite-at p1]');
    const applied = frames.filter((f) => typeof f.applied === 'string');
    expect(applied.map((f) => f.applied)).toEqual(['rewrite-at', 'rewrite-at']);
    expect(frames.filter((f) => f.appliedStep).map((f) => f.appliedStep)).toEqual([1, 2]);
    expect(frames.at(-1)).toEqual({ done: true });
    expect(frames.some((f) => f.stopped === 'none')).toBe(true);
  });

  it('refuses to edit when LyX switches active document mid-run and cannot switch back', async () => {
    // Regression 2026-11-08: the user focused another LyX window while the
    // agent was thinking; the pipe then reached THAT buffer and the run
    // failed with "Could not copy the selected paragraph for verification"
    // (or worse, could have edited the wrong document). When the editor
    // cannot be switched back to the run's document (noFileOpen simulates a
    // file-open that does not activate the buffer), the run must abort with
    // a clear error and paste nothing.
    let lyxRef: ReturnType<typeof fakeLyx> | null = null;
    const agent = new FakeAgent([
        'Rewriting p2.\n```lyx\n\\begin_layout Standard\nrewritten\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
      'Done.\n[ACTION: none]',
    ]);
    const origPrompt = agent.prompt.bind(agent);
    agent.prompt = async (sid: string, content: ContentBlock[]) => {
      // Simulate the focus change happening while the agent "thinks".
      lyxRef?.client.setFile('C:/Users/guzma/Git/tesis-unam/Poster Beamer PLEE.lyx');
      return origPrompt(sid, content);
    };
    const harness = await startHarness([], { noFileOpen: true }, agent);
    lyxRef = harness.lyx;
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite p2' }),
    });
    const frames = await readSse(res);

    expect(frames.some((f) => typeof f.error === 'string' && f.error.includes('active document changed mid-run'))).toBe(true);
    // The message tells the user the session has switched and to re-send.
    expect(frames.some((f) => typeof f.error === 'string' && f.error.includes('re-send your message'))).toBe(true);
    expect(frames.some((f) => typeof f.applied === 'string')).toBe(false);
    expect(harness.doc.paragraphs[1].text).toBe('first body');
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('switches the editor back to the run document when it moved mid-run and applies the edit there', async () => {
    // Live-found 2026-12-18 (thesis master + chapters, AppImage): the agent
    // opened chapter 1 in the editor to check bibliographic references while
    // a run on chapter 5 was in flight. The run is pinned to chapter 5, so
    // instead of aborting, the app file-opens the run's document (activating
    // its buffer) and applies the edit THERE — opening another file to read
    // must not retarget the run.
    let lyxRef: ReturnType<typeof fakeLyx> | null = null;
    let switched = false;
    const agent = new FakeAgent([
      'Rewriting p2.\n```lyx\n\\begin_layout Standard\nrewritten\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
      'Done.\n[ACTION: none]',
    ]);
    const origPrompt = agent.prompt.bind(agent);
    agent.prompt = async (sid: string, content: ContentBlock[]) => {
      // Simulate the agent opening another file of the multi-file document
      // in the editor while it "thinks" (once, before the first action).
      if (!switched) {
        switched = true;
        lyxRef?.client.setFile('C:/Users/guzma/Git/tesis-unam/Poster Beamer PLEE.lyx');
      }
      return origPrompt(sid, content);
    };
    const harness = await startHarness([], {}, agent);
    lyxRef = harness.lyx;
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite p2' }),
    });
    const frames = await readSse(res);

    // No mid-run abort: the app switched the editor back to the run document.
    expect(frames.some((f) => typeof f.error === 'string')).toBe(false);
    expect(await harness.lyx.client.getFilename()).toBe(harness.doc.file);
    // The edit landed on the RUN's document.
    expect(frames.some((f) => f.applied === 'rewrite-at')).toBe(true);
    expect(harness.doc.paragraphs[1].text).toBe('rewritten');
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('recovers when the active buffer flips mid-choreography: switches back, retries targeting, and tells the agent', async () => {
    // Live-found 2026-12-19: the agent opened capitulo02 in LyX while
    // thinking; the flip landed DURING the p70 walk (after applyAction's
    // entry check), the copy-verify read the wrong buffer, and every
    // delete-at failed. gotoParagraph now detects the move, switches the
    // editor back, retries the targeting once, and the next context block
    // carries a note telling the agent to read other files with its file
    // tools instead of opening them in the editor.
    let lyxRef: ReturnType<typeof fakeLyx> | null = null;
    let flippedOnce = false;
    const other = '/tmp/other-chapter.lyx';
    const harness = await startHarness(
      [
        'Rewriting p2.\n```lyx\n\\begin_layout Standard\nrewritten\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
        'Done.\n[ACTION: none]',
      ],
      {
        emptyCopyWhenFlipped: true,
        onGotoFlip: async () => {
          if (flippedOnce) return;
          flippedOnce = true;
          lyxRef?.client.setFile(other);
        },
      },
    );
    lyxRef = harness.lyx;
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite p2' }),
    });
    const frames = await readSse(res);

    expect(frames.some((f) => typeof f.error === 'string')).toBe(false);
    expect(frames.some((f) => f.applied === 'rewrite-at')).toBe(true);
    expect(harness.doc.paragraphs[1].text).toBe('rewritten');
    expect(await harness.lyx.client.getFilename()).toBe(harness.doc.file);
    // The agent was told in-band why the editor moved and to use file tools
    // (or the edit-file switch action) instead of opening files itself.
    expect(harness.agent.prompts[1] ?? '').toContain('switched the editor back');
    expect(harness.agent.prompts[1] ?? '').toContain('do NOT open files in the LyX editor');
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('the direct-file fallback pins the write to the run document when documentPath flipped mid-run', async () => {
    // Live-found 2026-12-19 latent bug: panel /documents polls re-resolve
    // documentPath mid-run, and the fallback used to splice whatever
    // documentPath said — potentially another chapter's file. It now writes
    // the run's pinned document and never dispatches clear+reload into a
    // different buffer (reloadBlocked note instead).
    let lyxRef: ReturnType<typeof fakeLyx> | null = null;
    let href: { base: string; sessionId: string } | null = null;
    let otherRef: string | null = null;
    let flippedOnce = false;
    const harness = await startHarness(
      [
        'Rewriting p2.\n```lyx\n\\begin_layout Standard\nrewritten\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
        'Done.\n[ACTION: none]',
      ],
      {
        noFileOpen: true, // the editor cannot be switched back
        emptyCopyWhenFlipped: true,
        onGotoFlip: async () => {
          if (flippedOnce || !otherRef || !href) return;
          flippedOnce = true;
          lyxRef?.client.setFile(otherRef);
          // Simulate the panel's /documents poll re-resolving documentPath
          // to the other file while the run is in flight.
          await fetch(`${href.base}/api/session/${href.sessionId}/documents`, {
            headers: { authorization: `Bearer ${API_TOKEN}` },
          });
        },
      },
    );
    lyxRef = harness.lyx;
    href = { base: harness.base, sessionId: harness.sessionId };
    const other = normalizeLyxPath(path.join(harness.doc.dir, 'other.lyx'));
    const otherOriginal = fakeDocText([
      { layout: 'Standard', text: 'other one' },
      { layout: 'Standard', text: 'other two' },
      { layout: 'Standard', text: 'other three' },
    ]);
    await fs.writeFile(other, otherOriginal, 'utf8');
    otherRef = other;
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite p2' }),
    });
    const frames = await readSse(res);

    // The edit landed on the RUN's document, on disk (reload blocked: the
    // editor stayed on the other file and could not be switched back).
    expect(frames.some((f) => f.applied === 'rewrite-at')).toBe(true);
    expect(frames.some((f) => typeof f.note === 'string' && (f.note as string).includes('reload'))).toBe(true);
    expect(await fs.readFile(harness.doc.file, 'utf8')).toContain('rewritten');
    // The other file was NOT touched (the old code would have spliced it).
    expect(await fs.readFile(other, 'utf8')).toBe(otherOriginal);
    // The next step refuses cleanly because the editor cannot switch back.
    expect(frames.some((f) => typeof f.error === 'string' && (f.error as string).includes('could not be switched back'))).toBe(true);
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('mid-run staleness guard: aborts the edit when the document changed on disk since the context was read', async () => {
    // Live 2026-12-26: the user edited/saved in LyX while the agent worked
    // from an older outline. Verification checks the CURRENT file, so a
    // stale-address edit could otherwise land in the wrong paragraph.
    // readStep stamps the run document (path + mtime) when it builds the
    // context; applyAction refuses when the file changed in between.
    const prompts: string[] = [];
    let fileRef = '';
    const agent: AgentRunner = {
      async start() {},
      stop() {},
      async createSession() {},
      cancel() {},
      async prompt(_sessionId: string, content: ContentBlock[]): Promise<string> {
        prompts.push(content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'));
        if (prompts.length === 1) {
          // The user edits + saves in LyX while the agent is thinking.
          const current = await fs.readFile(fileRef, 'utf8');
          await fs.writeFile(fileRef, current.replace('second body', 'second body EDITED BY USER'), 'utf8');
          // Force a clearly different mtime (same-millisecond writes could
          // otherwise compare equal).
          const future = new Date(Date.now() + 60_000);
          await fs.utimes(fileRef, future, future);
        }
        return 'Rewriting p2.\n```lyx\n\\begin_layout Standard\nrewritten by agent\n\\end_layout\n```\n[ACTION: rewrite-at p2]';
      },
    };
    const harness = await startHarness([], {}, agent);
    fileRef = harness.doc.file;
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite p2' }),
    });
    const frames = await readSse(res);

    expect(frames.some((f) => typeof f.error === 'string' && (f.error as string).includes('changed on disk'))).toBe(true);
    expect(frames.some((f) => typeof f.applied === 'string')).toBe(false);
    const onDisk = await fs.readFile(harness.doc.file, 'utf8');
    expect(onDisk).toContain('EDITED BY USER');
    expect(onDisk).not.toContain('rewritten by agent');
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('write-only mode: verifies the paste in the buffer via clipboard, not the file', async () => {
    // Deaf pipe: gotoParagraph skips the copy-verify for paste actions and
    // applyAction verifies post-paste (save -> re-parse -> block match).
    const harness = await startHarness(
      [
        'Rewriting p2.\n```lyx\n\\begin_layout Standard\nsecond body rewritten\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
        'Done.\n[ACTION: none]',
      ],
      { writeOnly: true, saveDelayMs: 600 },
    );
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite p2' }),
    });
    const frames = await readSse(res);

    expect(harness.doc.paragraphs[1].text).toBe('second body rewritten');
    expect(frames.filter((f) => typeof f.applied === 'string').map((f) => f.applied)).toEqual(['rewrite-at']);
    // The pre-paste probe is skipped; the post-paste buffer verify copies once. No undo ran.
    expect(harness.lyx.client.calls.undo).toBe(0);
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('write-only mode: a lost paste is detected from the file and undone', async () => {
    // noPaste simulates the blind paste not landing: post-paste verification
    // must fail, undo must run, and the run must report the error.
    const harness = await startHarness(
      [
        'Rewriting p2.\n```lyx\n\\begin_layout Standard\nsecond body rewritten\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
        'Should not be reached.\n[ACTION: none]',
      ],
      { writeOnly: true, noPaste: true },
    );
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite p2' }),
    });
    const frames = await readSse(res);

    expect(frames.some((f) => typeof f.error === 'string' && f.error.includes('Paste verification failed'))).toBe(true);
    expect(harness.lyx.client.calls.undo).toBe(1);
    expect(harness.doc.paragraphs[1].text).toBe('first body');
    expect(frames.some((f) => typeof f.applied === 'string')).toBe(false);
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('pipe mode: targeted edits are clipboard-first; the file write is only the fallback (2026-12-08 revert)', async () => {
    // Clipboard-first (as in 1.20.11, which worked live): the paste path
    // runs and no file splice/reload happens when the clipboard works.
    const harness = await startHarness(
      [
        'Rewriting p2.\n```lyx\n\\begin_layout Standard\nsecond body rewritten\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
        'Done.\n[ACTION: none]',
      ],
      {},
    );
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite p2' }),
    });
    const frames = await readSse(res);

    expect(harness.lyx.client.calls.paste).toBe(1);
    expect(harness.lyx.client.calls.reload).toBe(0);
    expect(frames.filter((f) => typeof f.applied === 'string').map((f) => f.applied)).toEqual(['rewrite-at']);
    expect(harness.doc.paragraphs[1]!.text).toBe('second body rewritten');
    expect(frames.some((f) => typeof f.error === 'string')).toBe(false);
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('pipe mode: a rejected paste (Command disabled) falls back to direct file write + reload', async () => {
    // Live-found 2026-12-07 on KDE: LyX rejects the paste LFUN itself because
    // the wl-copy x-lyx selection is not visible to it. The rejection must
    // route into the same recovery chain as a lost paste, not abort the run.
    const harness = await startHarness(
      [
        'Rewriting p2.\n```lyx\n\\\\begin_layout Standard\nsecond body rewritten\n\\\\end_layout\n```\n[ACTION: rewrite-at p2]',
        'Done.\n[ACTION: none]',
      ],
      { rejectPaste: true },
    );
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite p2' }),
    });
    const frames = await readSse(res);

    expect(frames.filter((f) => typeof f.applied === 'string').map((f) => f.applied)).toEqual(['rewrite-at']);
    expect(harness.lyx.client.calls.reload).toBe(1);
    expect(frames.some((f) => typeof f.error === 'string')).toBe(false);
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('pipe mode: the file-write fallback works on an EMPTY document (insert-top into a fresh beamer file)', async () => {
    // Live-found (AppImage run): a fresh document's body holds only a truly
    // empty shell, which both the outline and the splice scan skip — the
    // fallback used to fail with "target [p0] is out of range (document has
    // 0 paragraphs)" exactly when the clipboard paste was also broken
    // (KDE/klipper). It must splice right after \\begin_body instead.
    const emptyBeamer = [
      '#LyX 2.5 created this file.',
      '\\lyxformat 643',
      '\\begin_document',
      '\\begin_header',
      '\\textclass beamer',
      '\\end_header',
      '',
      '\\begin_body',
      '',
      '\\begin_layout Frame',
      '\\end_layout',
      '',
      '\\end_body',
      '\\end_document',
    ].join('\n');
    const harness = await startHarness(
      [
        'Adding a frame.\n```lyx\n\\\\\\\\begin_layout Frame\nSlide title\n\\\\\\\\end_layout\n```\n[ACTION: insert-top]',
        'Done.\n[ACTION: none]',
      ],
      { rejectPaste: true, rawDoc: emptyBeamer },
      undefined,
      { paragraphs: [], rawDoc: emptyBeamer },
    );
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'add a slide' }),
    });
    const frames = await readSse(res);

    expect(frames.filter((f) => typeof f.applied === 'string').map((f) => f.applied)).toEqual(['insert-top']);
    expect(harness.lyx.client.calls.reload).toBe(1);
    expect(frames.some((f) => typeof f.error === 'string')).toBe(false);
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('pipe mode: the file-write fallback splices beamer frames with nested layouts correctly (live-found 2026-12-07)', async () => {
    // Beamer docs nest \begin_layout inside \begin_deeper inside a Frame
    // layout. The fallback's splice must track layout depth (a naive scan
    // closes the block at the first nested \end_layout) and the outline's
    // `line` is 0-based — both broke the splice on the real beamer file.
    const beamer = [
      '#LyX 2.5 created this file.',
      '\\lyxformat 643',
      '\\begin_document',
      '\\begin_header',
      '\\textclass beamer',
      '\\end_header',
      '',
      '\\begin_body',
      '',
      '\\begin_layout Frame',
      '\\begin_inset Argument 1',
      '\\end_inset',
      'Frame Title',
      '\\end_layout',
      '',
      '\\begin_layout Standard',
      '\\begin_deeper',
      '\\begin_layout Itemize',
      'First item',
      '\\end_layout',
      '',
      '\\begin_layout Itemize',
      'Second item with \\begin_inset Formula $x^2$',
      '\\end_inset',
      ' inside',
      '\\end_layout',
      '\\end_deeper',
      '\\end_layout',
      '',
      '\\begin_layout Standard',
      'After frame',
      '\\end_layout',
      '',
      '\\end_body',
      '\\end_document',
    ].join('\n');
    const harness = await startHarness(
      [
        'Rewriting p2.\n```lyx\n\\begin_layout Standard\nrewritten frame body\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
        'Done.\n[ACTION: none]',
      ],
      { emptyCopyTimes: 99, rawDoc: beamer },
    );
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite p2' }),
    });
    const frames = await readSse(res);
    // Contention during targeting -> direct file write on the beamer file.
    expect(frames.filter((f) => typeof f.applied === 'string').map((f) => f.applied)).toEqual(['rewrite-at']);
    expect(harness.lyx.client.calls.reload).toBe(1);
    expect(frames.some((f) => typeof f.error === 'string')).toBe(false);
    // The fallback's internal from-disk verification already guarantees the
    // spliced file parses and contains the expected paragraphs (a wrong
    // splice — e.g. closing at a nested \end_layout — fails verification
    // and would surface as an error frame here). The fake's later save()
    // rewrites the original raw doc, so disk content is not asserted.
    expect(frames.at(-1)).toEqual({ done: true });
  }, 30_000);

  it('pipe mode: delete-at falls back to a verified file splice when copy-verify reads come back empty (Wayland contention, live 2026-12-26)', async () => {
    const harness = await startHarness(
      ['Deleting p2.\n[ACTION: delete-at p2]', 'Done.\n[ACTION: none]'],
      { emptyCopyTimes: 99 },
    );
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'delete p2' }),
    });
    const frames = await readSse(res);
    // Cursor targeting could not be verified (empty copy reads), so the
    // delete went through the verified file splice instead of hard-failing.
    expect(frames.filter((f) => typeof f.applied === 'string').map((f) => f.applied)).toEqual(['delete-at']);
    expect(frames.some((f) => typeof f.error === 'string')).toBe(false);
    // The paragraph is gone from the FILE (the fake's post-reload save
    // preserves disk content).
    const after = await fs.readFile(harness.doc.file, 'utf8');
    expect(after).not.toContain('first body');
    expect(after).toContain('placeholder title');
    expect(after).toContain('second body');
    // Undo restores the pre-delete snapshot.
    const undo = await fetch(`${harness.base}/api/session/${harness.sessionId}/undo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: '{}',
    });
    expect(undo.status).toBe(200);
    const restored = await fs.readFile(harness.doc.file, 'utf8');
    expect(restored).toContain('first body');
  }, 60_000);

  it('pipe mode: the file-write fallback reload restores the cursor instead of jumping to the top (live-reported 2026-12-08)', async () => {
    // buffer-reload drops the cursor at the document start and every LFUN
    // snaps the view to the cursor — the user saw the view jump to the top
    // after every edit. The reload must capture server-get-xy and restore
    // the cursor with paragraph-goto afterwards.
    const harness = await startHarness(
      [
        'Rewriting p2.\n```lyx\n\\begin_layout Standard\nsecond body rewritten\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
        'Done.\n[ACTION: none]',
      ],
      { initialCursor: 2, noPaste: true },
    );
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite p2' }),
    });
    const frames = await readSse(res);
    expect(frames.filter((f) => typeof f.applied === 'string').map((f) => f.applied)).toEqual(['rewrite-at']);
    // Cursor was at pit 2 (p3) before the edit and must be back there after
    // the reload, not at the top:
    expect((harness.lyx.client as unknown as { getCursor: () => number }).getCursor()).toBe(2);
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('pipe mode: a blocked reload never lets the next save clobber the fallback edit (live-found 2026-12-09 cascade)', async () => {
    // With the "changed on disk" banner up, buffer-reload is not executed:
    // the fallback edit lives only on disk and LyX's buffer is stale. The
    // next step's saveDocument must NOT buffer-write over it — otherwise the
    // edit is silently reverted and later [pN] targets go invalid mid-run.
    const harness = await startHarness(
      [
        'First edit.\n```lyx\n\\begin_layout Standard\nfirst body rewritten\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
        'Second edit.\n```lyx\n\\begin_layout Standard\nsecond body rewritten\n\\end_layout\n```\n[ACTION: rewrite-at p3]',
        'Done.\n[ACTION: none]',
      ],
      { noPaste: true, blockReload: true },
    );
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite both' }),
    });
    const frames = await readSse(res);
    expect(frames.filter((f) => typeof f.applied === 'string')).toHaveLength(2);
    expect(frames.some((f) => typeof f.error === 'string')).toBe(false);
    // The reload was blocked, so each applied frame must carry the
    // "reload the document in the editor" note (live-reported 2026-12-12:
    // the panel claimed success while the editor still showed the old buffer).
    const appliedFrames = frames.filter((f) => typeof f.applied === 'string');
    expect(appliedFrames.every((f) => typeof f.note === 'string' && f.note.includes('reload the document in LyX'))).toBe(true);
    // Both edits are on disk — the second step's save did not clobber the first:
    const onDisk = await fs.readFile(harness.doc.file, 'utf8');
    expect(onDisk).toContain('first body rewritten');
    expect(onDisk).toContain('second body rewritten');
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('pipe mode: Undo edit restores file-first edits step by step via file snapshots (not the undo LFUN)', async () => {
    // File-first edits go through buffer-reload, which may clear LyX's undo
    // stack — so the app keeps its own stack of pre-edit file snapshots and
    // the undo route restores them one at a time.
    const harness = await startHarness([
      'First edit.\n```lyx\n\\begin_layout Standard\nfirst body rewritten\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
      'Second edit.\n```lyx\n\\begin_layout Standard\nsecond body rewritten\n\\end_layout\n```\n[ACTION: rewrite-at p3]',
      'Done.\n[ACTION: none]',
    ], { noPaste: true });
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite both' }),
    });
    const frames = await readSse(res);
    expect(frames.filter((f) => typeof f.applied === 'string')).toHaveLength(2);
    expect(harness.doc.paragraphs[1]!.text).toBe('first body rewritten');
    expect(harness.doc.paragraphs[2]!.text).toBe('second body rewritten');

    const undo = () =>
      fetch(`${harness.base}/api/session/${harness.sessionId}/undo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      });
    await undo();
    expect(harness.doc.paragraphs[1]!.text).toBe('first body rewritten');
    expect(harness.doc.paragraphs[2]!.text).toBe('second body');
    await undo();
    expect(harness.doc.paragraphs[1]!.text).toBe('first body');
    expect(harness.doc.paragraphs[2]!.text).toBe('second body');
    // The two undo-LFUN calls were the lost-paste cleanups in the clipboard
    // path; the actual reverts were file restores, not LyX undos.
    expect(harness.lyx.client.calls.undo).toBe(2);
  });

  it('pipe mode: a lost paste with a failing file fallback is reported honestly', async () => {
    // Same KDE Wayland scenario, but LyX also refuses the reload — nothing
    // landed anywhere, so the run must undo and report, not fake success.
    const harness = await startHarness(
      [
        'Rewriting p2.\n```lyx\n\\\\begin_layout Standard\nsecond body rewritten\n\\\\end_layout\n```\n[ACTION: rewrite-at p2]',
        'Should not be reached.\n[ACTION: none]',
      ],
      { noPaste: true, failReload: true },
    );
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite p2' }),
    });
    const frames = await readSse(res);

    expect(frames.some((f) => typeof f.error === 'string' && f.error.includes('Paste verification failed'))).toBe(true);
    expect(frames.some((f) => typeof f.error === 'string' && f.error.includes('direct file-write fallback'))).toBe(true);
    expect(harness.lyx.client.calls.undo).toBe(1);
    expect(frames.some((f) => typeof f.applied === 'string')).toBe(false);
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('write-only mode: a Formula mangled by the paste (doubled backslashes) is detected and undone', async () => {
    // The agent emitted a formula with doubled backslashes; the fake LyX
    // eats them on paste (as real LyX does). The post-paste buffer verify
    // must catch the formula-content change, undo, and report — the preview
    // comparison alone cannot see this (previews drop formula content).
    const harness = await startHarness(
      [
        'Rewriting p2.\n```lyx\n\\begin_layout Standard\nLa funci\u00f3n \n\\begin_inset Formula $P:Fm\\\\mapsto\\\\mathbb{R}$\n\\end_inset\n.\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
        // The corrective retry re-emits the same mistake (the retry is
        // advisory and runs once):
        'Rewriting p2.\n```lyx\n\\begin_layout Standard\nLa funci\u00f3n \n\\begin_inset Formula $P:Fm\\\\mapsto\\\\mathbb{R}$\n\\end_inset\n.\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
        'Done.\n[ACTION: none]',
      ],
      { writeOnly: true, mangleDoubledBackslashes: true },
    );
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite p2' }),
    });
    const frames = await readSse(res);

    expect(
      frames.some((f) => typeof f.error === 'string' && f.error.includes('Formula inset was altered')),
    ).toBe(true);
    expect(harness.lyx.client.calls.undo).toBe(1);
    // The fake's undo is a no-op counter, so the mangled paste is still
    // visible in the fake document — proof the mangle hook fired:
    expect(harness.doc.paragraphs[1].text).toContain('Fmmapstomathbb{R}');
    expect(frames.some((f) => typeof f.applied === 'string')).toBe(false);
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('falls back to the serial walk when paragraph-goto is rejected', async () => {
    // failGoto simulates an older LyX without the paragraph-goto LFUN (or
    // a rejected jump): gotoParagraph must still address [pN] correctly
    // via buffer-begin + paragraph-down, verified as usual.
    const harness = await startHarness(
      [
        'Rewriting the first body.\n```lyx\n\\begin_layout Standard\nfirst body rewritten\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
        'Done.\n[ACTION: none]',
      ],
      { failGoto: true, failReload: true },
    );
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite the first body' }),
    });
    const frames = await readSse(res);

    expect(harness.doc.paragraphs[0].text).toBe('placeholder title');
    expect(harness.doc.paragraphs[1].text).toBe('first body rewritten');
    expect(frames.filter((f) => typeof f.applied === 'string').map((f) => f.applied)).toEqual(['rewrite-at']);
    // A rejected jump gives no landing info, so the walk re-anchors at the top.
    expect(harness.lyx.client.calls.begin).toBeGreaterThan(0);
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('skips the direct paragraph-goto jump once a mis-landing is detected (jump probe)', async () => {
    // misalignGoto simulates pit ids NOT lining up with row indices (insets
    // owning paragraphs, live-verified 2026-11-22): the first jump "succeeds"
    // but lands on the wrong paragraph, verification catches it, and the bulk
    // walk applies the edit correctly. The probe is remembered per document
    // for the session, so the SECOND action does not pay for a doomed jump.
    const paragraphs = Array.from({ length: 8 }, (_, i) => ({
      layout: i === 0 ? 'Title' : 'Standard',
      text: `para ${i + 1}`,
    }));
    const harness = await startHarness(
      [
        'Rewriting p6.\n```lyx\n\\begin_layout Standard\npara 6 rewritten\n\\end_layout\n```\n[ACTION: rewrite-at p6]',

        'Rewriting p6 again.\n```lyx\n\\begin_layout Standard\npara 6 rewritten twice\n\\end_layout\n```\n[ACTION: rewrite-at p6]',

        'Done.\n[ACTION: none]',

      ],
      { misalignGoto: 2, failReload: true },
      undefined,
      { paragraphs },
    );
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite p6 twice' }),
    });
    const frames = await readSse(res);

    // Both edits landed on p6 (the walk recovered from the misaligned jump).
    expect(harness.doc.paragraphs[5].text).toBe('para 6 rewritten twice');
    expect(frames.filter((f) => typeof f.applied === 'string').length).toBe(2);
    // The jump was attempted exactly once (step 1); step 2 skipped it.
    expect(harness.lyx.client.calls.goto).toBe(1);
    // Step 1's mis-landing was identifiable (p8), so the delta walk
    // (paragraph-up x2) recovered WITHOUT re-anchoring at the top; step 2
    // (jump skipped by the probe, no landing info) used the from-top bulk
    // walk — exactly one buffer-begin across the run.
    expect(harness.lyx.client.calls.begin).toBe(1);
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('retries the verification copy when the clipboard holds a stale whole-document payload (live-found 2026-12 Linux)', async () => {
    // First copy read returns a whole-document payload (stale paste
    // payload); the verifier must treat it like an empty read (clear +
    // retry) instead of reporting the file header as a mis-landing.
    const harness = await startHarness(
      [
        'Rewriting the first body.\n```lyx\n\\begin_layout Standard\nfirst body rewritten\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
        'Done.\n[ACTION: none]',
      ],
      { staleWholeDocCopyTimes: 1 },
    );
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite the first body' }),
    });
    const frames = await readSse(res);

    expect(harness.doc.paragraphs[1].text).toBe('first body rewritten');
    expect(frames.filter((f) => typeof f.applied === 'string').map((f) => f.applied)).toEqual(['rewrite-at']);
    expect(frames.some((f) => typeof f.error === 'string' && f.error.includes('targeting failed'))).toBe(false);
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('reports clipboard contention (not a mis-landing) when the stale payload persists (live-found 2026-12 Linux)', async () => {
    // Persistent stale whole-document payload on every copy: the verifier
    // must fail with the clipboard-contention error, not "landed on <header>".
    const harness = await startHarness(
      [
        'Rewriting the first body.\n```lyx\n\\begin_layout Standard\nfirst body rewritten\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
        'Done.\n[ACTION: none]',
      ],
      { staleWholeDocCopyTimes: 99, failReload: true },
    );
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite the first body' }),
    });
    const frames = await readSse(res);

    const err = frames.find((f) => typeof f.error === 'string')?.error ?? '';
    expect(err).toContain('could not be verified');
    expect(err).not.toContain('landed on');
    expect(harness.doc.paragraphs[1].text).not.toBe('first body rewritten');
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('clears the clipboard before the verification copy so a persistent stale payload reports contention, not a mis-landing (live-found 2026-12 Linux)', async () => {
    // Every copy read returns a stale SINGLE-block payload that matches no
    // outline row (passes the whole-doc check). Without a clear-before-copy,
    // the verifier would report 'landed on <stale text>'; with it, the read
    // is empty after the clear, so the run fails with the honest
    // clipboard-contention error and pastes nothing.
    const paragraphs = [
      { layout: 'Title', text: 'slides' },
      { layout: 'Standard', text: 'first body' },
      { layout: 'Standard', text: 'second body' },
    ];
    const harness = await startHarness(
      [
        'Rewriting the first body.\n```lyx\n\\begin_layout Standard\nfirst body rewritten\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
        'Done.\n[ACTION: none]',
      ],
      { staleCopyTimes: 99, failReload: true },
      undefined,
      { paragraphs },
    );
    // Seed the clipboard with a stale single-block payload (matches no outline row).
    (globalThis as { __clipDoc?: string }).__clipDoc = fakeDocText([{ layout: 'Standard', text: 'STALE-ORPHAN' }]);
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite the first body' }),
    });
    const frames = await readSse(res);

    const err = frames.find((f) => typeof f.error === 'string')?.error ?? '';
    expect(err).toContain('could not be verified');
    expect(err).not.toContain('landed on');
    expect(harness.doc.paragraphs[1].text).not.toBe('first body rewritten');
    expect(frames.at(-1)).toEqual({ done: true });
  }, 20_000);

  it('recovers a systematic outline-vs-walk offset via delta correction (beamer, live-found 2026-12)', async () => {
    // WALKONLY rows exist in the live paragraph walk but are not in the saved
    // file (beamer frame-title/inset rows), so the file outline counts fewer
    // rows than the walk: 152 downs for [p153] landed on [p147] in the real
    // Diapositivas Candidatura run. The walk must identify the landing and
    // walk the delta instead of failing the targeting.
    const paragraphs = [
      { layout: 'Title', text: 'slides' },
      ...Array.from({ length: 6 }, () => ({ layout: 'Standard', text: 'WALKONLY' })),
      ...Array.from({ length: 10 }, (_, i) => ({ layout: 'Standard', text: `body ${i + 1}` })),
    ];
    // Outline (file) rows: p1 title, p2..p11 = body 1..10. Walk rows include
    // the 6 WALKONLY rows, so [p10] (= body 9, walk row 15) needs 9 downs but
    // 9 downs from row 0 land on walk row 9 = outline p4 (body 3): off by 6.
    const harness = await startHarness(
      [
        'Rewriting p10.\n```lyx\n\\begin_layout Standard\nbody 9 rewritten\n\\end_layout\n```\n[ACTION: rewrite-at p10]',
        'Done.\n[ACTION: none]',
      ],
      { failGoto: true, failReload: true },
      undefined,
      { paragraphs },
    );
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite p10' }),
    });
    const frames = await readSse(res);

    // body 9 is walk row 15 = paragraphs[15]; the edit must land there, not on
    // body 3 (paragraphs[9], where the raw walk landed).
    expect(harness.doc.paragraphs[15].text).toBe('body 9 rewritten');
    expect(harness.doc.paragraphs[9].text).toBe('body 3');
    expect(frames.filter((f) => typeof f.applied === 'string').map((f) => f.applied)).toEqual(['rewrite-at']);
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('keeps [pN] targeting aligned when delete-at leaves an empty shell (live-found 2026-11-23)', async () => {
    // Regression for the 2026-11-23 PLEE run: delete-at emptied a paragraph
    // and the merge-away did not remove it, leaving an empty shell in the
    // saved file. LyX's paragraph-down walk SKIPS empty paragraphs but the
    // outline counted them, so every [pN] past the shell was off by one
    // ("[pN] should start with … but the cursor landed on <next paragraph>").
    // The outline now skips empty paragraphs too, so p2 after the delete is
    // 'second body' again and the rewrite lands there — not in the shell.
    const harness = await startHarness([
      'Deleting the first body.\n[ACTION: delete-at p2]',
      'Rewriting p2 (now the old second body).\n```lyx\n\\begin_layout Standard\nsecond body rewritten\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
      'Done.\n[ACTION: none]',
    ], { failReload: true });
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'delete p2, then rewrite the new p2' }),
    });
    const frames = await readSse(res);

    // No targeting failure anywhere in the run.
    expect(frames.some((f) => typeof f.error === 'string' && String(f.error).includes('Paragraph targeting failed'))).toBe(false);
    expect(frames.filter((f) => typeof f.applied === 'string').map((f) => f.applied)).toEqual(['delete-at', 'rewrite-at']);
    // The shell stays empty (merge-away is a no-op here) but is harmless:
    // the rewrite landed on the paragraph AFTER it.
    expect(harness.doc.paragraphs[1].text).toBe('');
    expect(harness.doc.paragraphs[2].text).toBe('second body rewritten');
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('stops immediately when the agent has nothing to edit', async () => {
    const harness = await startHarness(['Just prose.\n[ACTION: none]']);
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'explain the intro' }),
    });
    const frames = await readSse(res);
    expect(harness.doc.paragraphs[0].text).toBe('placeholder title');
    expect(harness.agent.prompts).toHaveLength(1);
    expect(frames.some((f) => f.action === 'none')).toBe(true);
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('retries the copy-verify once when the clipboard read comes back empty', async () => {
    // Live-found 2026-11-22: with a contended clipboard the copy "succeeds"
    // but the read after it returns nothing (the "landed on \"\"" signature).
    // The first read is empty here; the retry delivers the payload and the
    // edit lands.
    const harness = await startHarness(
      ['Rewriting p2.\n```lyx\n\\begin_layout Standard\nsecond body rewritten\n\\end_layout\n```\n[ACTION: rewrite-at p2]',],
      { emptyCopyTimes: 1, failReload: true },
    );
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite p2' }),
    });
    const frames = await readSse(res);
    expect(harness.doc.paragraphs[1]!.text).toBe('second body rewritten');
    expect(frames.some((f) => f.applied === 'rewrite-at')).toBe(true);
    // The retry happened: copy ran more than once for the targeting.
    expect(harness.lyx.client.calls.copy).toBeGreaterThanOrEqual(2);
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('clipboard contention during targeting falls back to direct file write + reload (live-found 2026-12-07 KDE)', async () => {
    // The copy-verify read stays empty (clipboard busy between LyX's copy
    // and the read), so the cursor landing spot cannot be verified. A
    // paragraph-targeted edit does not need the cursor: it must be applied
    // via the direct file write + reload instead of failing.
    const harness = await startHarness(
      ['Rewriting p2.\n```lyx\n\\\\begin_layout Standard\nsecond body rewritten\n\\\\end_layout\n```\n[ACTION: rewrite-at p2]', 'Done.\n[ACTION: none]'],
      { emptyCopyTimes: 99 },
    );
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite p2' }),
    });
    const frames = await readSse(res);
    expect(frames.filter((f) => typeof f.applied === 'string').map((f) => f.applied)).toEqual(['rewrite-at']);
    expect(harness.lyx.client.calls.reload).toBe(1);
    expect(frames.some((f) => typeof f.error === 'string')).toBe(false);
    expect(frames.at(-1)).toEqual({ done: true });
  }, 30_000);

  it('fails with the clipboard-contention message when the read stays empty', async () => {
    const harness = await startHarness(
      ['Rewriting p2.\n```lyx\n\\begin_layout Standard\nx\n\\end_layout\n```\n[ACTION: rewrite-at p2]',],
      { emptyCopyTimes: 99, failReload: true },
    );
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite p2' }),
    });
    const frames = await readSse(res);
    // Nothing was pasted (p2 is the second paragraph, 'first body').
    expect(harness.doc.paragraphs[1]!.text).toBe('first body');
    const err = frames.find((f) => typeof f.error === 'string');
    expect(typeof err?.error).toBe('string');
    expect(String(err?.error)).toContain('could not be verified');
    expect(String(err?.error)).toContain('clipboard read after copy came back empty');
    expect(String(err?.error)).toContain('Nothing was pasted');
    expect(frames.at(-1)).toEqual({ done: true });
    // Two targeting passes (jump + walk), each with its own retry poll.
  }, 20_000);

  it('stops the run when an action fails (no automatic retry of the edit)', async () => {
    const harness = await startHarness([
      'Trying a bad target.\n```lyx\n\\begin_layout Standard\nx\n\\end_layout\n```\n[ACTION: rewrite-at p999]',
      'This should not be reached.\n```lyx\n\\begin_layout Standard\ny\n\\end_layout\n```\n[ACTION: rewrite-at p1]',
    ]);
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite everything' }),
    });
    const frames = await readSse(res);
    expect(harness.doc.paragraphs[0].text).toBe('placeholder title');
    expect(harness.agent.prompts).toHaveLength(1);
    expect(frames.some((f) => typeof f.error === 'string' && f.error.includes('p999'))).toBe(true);
    expect(frames.some((f) => f.stopped === 'error')).toBe(true);
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('stops between edits when the user cancels the run', async () => {
    // The user presses Stop while the first edit is being applied: the
    // cancel endpoint flips session.cancelRequested mid-choreography (the
    // paste LFUN is in flight), so the loop must finish that edit and not
    // issue a second prompt. Fired from the fake paste seam to be
    // deterministic — a fixed sleep raced the (now faster) choreography.
    let cancelMidPaste: () => Promise<void> = async () => {};
    const harness = await startHarness(
      [
        'First edit.\n```lyx\n\\begin_layout Title\nReal title\n\\end_layout\n```\n[ACTION: rewrite-at p1]',
        'This should not be reached.\n```lyx\n\\begin_layout Standard\ny\n\\end_layout\n```\n[ACTION: rewrite-at p2]',
      ],
      { onPaste: () => cancelMidPaste(), failReload: true },
    );
    cancelMidPaste = async () => {
      await fetch(`${harness.base}/api/session/${harness.sessionId}/cancel`, { method: 'POST', headers: { authorization: 'Bearer ' + API_TOKEN } });
    };
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const streamPromise = fetch(
      `${harness.base}/api/session/${harness.sessionId}/message/stream`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
        body: JSON.stringify({ message: 'fill the template' }),
      },
    );
    const frames = await readSse(await streamPromise);

    expect(harness.doc.paragraphs[0].text).toBe('Real title');
    expect(harness.doc.paragraphs[1].text).toBe('first body'); // 2nd edit NOT applied
    expect(harness.agent.prompts).toHaveLength(1); // loop stopped before a 2nd prompt
    expect(frames.some((f) => f.cancelled === true)).toBe(true);
    expect(frames.some((f) => f.stopped === 'cancelled')).toBe(true);
  });

  it('stops at the safety limit after 10 applied edits', async () => {
    const edit = (n: number) =>
      `Edit ${n}.\n\`\`\`lyx\n\\begin_layout Standard\nedit ${n}\n\\end_layout\n\`\`\`\n[ACTION: rewrite-at p2]`;
    const replies = Array.from({ length: 12 }, (_, i) => edit(i + 1));
    const harness = await startHarness(replies);
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite the body 20 times' }),
    });
    const frames = await readSse(res);
    expect(harness.doc.paragraphs[1].text).toBe('edit 10'); // 10th edit, cap hit
    expect(harness.agent.prompts).toHaveLength(10); // never an 11th prompt
    expect(frames.filter((f) => typeof f.applied === 'string')).toHaveLength(10);
    expect(frames.some((f) => f.stopped === 'limit')).toBe(true);
    expect(frames.some((f) => typeof f.text === 'string' && f.text.includes('safety limit'))).toBe(true);
  });

  it('honors the user-configured max edits per message (settingsDir)', async () => {
    const edit = (n: number) =>
      `Edit ${n}.\n\`\`\`lyx\n\\begin_layout Standard\nedit ${n}\n\\end_layout\n\`\`\`\n[ACTION: rewrite-at p2]`;
    const replies = Array.from({ length: 8 }, (_, i) => edit(i + 1));
    const settingsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lyx-settings-'));
    await fs.writeFile(
      path.join(settingsDir, 'agent-settings.json'),
      JSON.stringify({ maxActionsPerMessage: 3 }),
      'utf8',
    );
    const harness = await startHarness(replies, {}, undefined, { settingsDir });
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await fs.rm(settingsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite the body many times' }),
    });
    const frames = await readSse(res);
    expect(harness.doc.paragraphs[1].text).toBe('edit 3'); // 3rd edit, configured cap hit
    expect(harness.agent.prompts).toHaveLength(3); // never a 4th prompt
    expect(frames.filter((f) => typeof f.applied === 'string')).toHaveLength(3);
    expect(frames.some((f) => f.stopped === 'limit')).toBe(true);
    expect(
      frames.some((f) => typeof f.text === 'string' && f.text.includes('Stopped after 3 document edits')),
    ).toBe(true);
    // The continuation prompt tells the agent the configured limit.
    expect(harness.agent.prompts[1]).toContain('safety limit of 3');
  });
});

describe('multi-action prompt helpers', () => {
  it('builds a continuation prompt with fresh context and completed edits', () => {
    const prompt = buildContinuationPrompt(
      'Document context\n[p1] New first',
      { hasSelection: false, lyxBody: null, text: null, layout: null },
      'fill the template',
      ['[ACTION: rewrite-at p3]', '[ACTION: rewrite-at p4]'],
    );
    expect(prompt).toContain('Original user request:');
    expect(prompt).toContain('fill the template');
    expect(prompt).toContain('[ACTION: rewrite-at p3]');
    expect(prompt).toContain('[ACTION: rewrite-at p4]');
    expect(prompt).toContain('FRESH');
    expect(prompt).toContain('If the request is now complete');
    expect(prompt).toContain('[ACTION: none]');
    expect(prompt).toContain('safety limit of 10');
  });

  it('parses continue as a non-edit action without a body', () => {
    const out = parseAction('More to do, continuing.\n[ACTION: continue]');
    expect(out.action).toBe('continue');
    expect(out.body).toBeNull();
  });

  it('describes an applied action compactly', () => {
    expect(describeAction({ action: 'move', body: null, target: 3, target2: 1, targetFile: null })).toBe(
      '[ACTION: move p3 p1]',
    );
    expect(describeAction({ action: 'insert-top', body: null, target: null, target2: null, targetFile: null })).toBe(
      '[ACTION: insert-top]',
    );
  });
});

describe('fixture round-trip battery (test/fixtures/roundtrip.lyx through the SSE loop)', () => {
const fixturePath = fileURLToPath(new URL('./fixtures/roundtrip.lyx', import.meta.url));
const fixtureText = readFileSync(fixturePath, 'utf8');
const fixtureBody = extractBodyLayouts(fixtureText)!;
const fixtureBlocks = splitTopLevelParagraphs(fixtureBody);
const fixtureParagraphs = fixtureBlocks.map((block) => {
  const lines = block.split('\n');
  return {
    layout: /^\\begin_layout (\S+)/.exec(lines[0]!)![1]!,
    text: lines.slice(1, -1).join('\n'),
  };
});
  const noteIdx = fixtureParagraphs.findIndex((p) => p.text.includes('Note Note'));
  const noteBlock = fixtureBlocks[noteIdx]!;

  it('the fixture itself lints clean (valid LyX must not be flagged)', () => {
    expect(findMarkupProblems(fixtureBody)).toEqual([]);
  });

  it('idempotent rewrite-at of the TODO-note paragraph leaves the saved file identical', async () => {
    // Copy/paste the note paragraph onto itself: the saved file must keep
    // the nested Formula inset byte-identical (this is the case that lost
    // equation format when rewritten as raw $...$).
    const reply =
      'Rewriting the note unchanged.\n```lyx\n' + noteBlock + '\n```\n[ACTION: rewrite-at p' + (noteIdx + 1) + ']';
    const harness = await startHarness([reply, 'Done.\n[ACTION: none]'], {}, undefined, {
      paragraphs: fixtureParagraphs,
    });
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'rewrite the note' }),
    });
    const frames = await readSse(res);
    expect(frames.filter((f) => typeof f.applied === 'string').map((f) => f.applied)).toEqual(['rewrite-at']);
    const saved = await fs.readFile(harness.doc.file, 'utf8');
    expect(() => parse(saved)).not.toThrow();
    const savedBlocks = splitTopLevelParagraphs(extractBodyLayouts(saved)!);
    expect(savedBlocks).toHaveLength(fixtureBlocks.length);
    expect(normalizeMarkupBlock(savedBlocks[noteIdx]!)).toBe(normalizeMarkupBlock(noteBlock));
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('integrating the TODO note into the body keeps the equation a real Formula inset', async () => {
    // The exact scenario that lost format: the note is removed and its
    // formula moves into the body — it must stay a \begin_inset Formula,
    // never raw $...$ text.
    const reply =
      'Integrating the note.\n```lyx\n\\begin_layout Standard\nThe formula \n\\begin_inset Formula $x^2 + y^2$\n\\end_inset\n is now in the body.\n\\end_layout\n```\n[ACTION: rewrite-at p' + (noteIdx + 1) + ']';
    const harness = await startHarness([reply, 'Done.\n[ACTION: none]'], {}, undefined, {
      paragraphs: fixtureParagraphs,
    });
    cleanups.push(async () => {
      await new Promise<void>((resolve) => harness.server.close(() => resolve()));
      await fs.rm(harness.doc.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const res = await fetch(`${harness.base}/api/session/${harness.sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
      body: JSON.stringify({ message: 'integrate the note into the body' }),
    });
    const frames = await readSse(res);
    expect(frames.filter((f) => typeof f.applied === 'string').map((f) => f.applied)).toEqual(['rewrite-at']);
    const saved = await fs.readFile(harness.doc.file, 'utf8');
    expect(() => parse(saved)).not.toThrow();
    const savedBody = extractBodyLayouts(saved)!;
    const savedBlocks = splitTopLevelParagraphs(savedBody);
    expect(savedBlocks).toHaveLength(fixtureBlocks.length);
    const replaced = savedBlocks[noteIdx]!;
    expect(replaced).toContain('\\begin_inset Formula $x^2 + y^2$');
    expect(replaced).not.toContain('Note Note');
    // The whole saved body must still lint clean: no literal $...$ text,
    // no doubled backslashes.
    expect(findMarkupProblems(savedBody)).toEqual([]);
    expect(frames.at(-1)).toEqual({ done: true });
  });
});
