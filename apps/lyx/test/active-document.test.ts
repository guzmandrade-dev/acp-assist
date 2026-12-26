/**
 * Active-document tracking across a multi-file (master + included chapters)
 * LyX document: the pipe follows the editor's ACTIVE buffer, so navigating to
 * a chapter via the editor's outline must make the session follow the
 * chapter file — the next message runs on it, and the stream announces the
 * run's document as its first frame so the panel can sync.
 *
 * Uses a fake agent (scripted replies) and a fake LyXServerClient with a
 * switchable active file, driven through the real HTTP/SSE endpoint.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });
import type { Server } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ContentBlock } from '@agentclientprotocol/sdk';
import { createServer, type AgentRunner } from '../src/server.js';
import { normalizeLyxPath } from '../src/lyx/groups.js';
import type { LyxServerClient } from '../src/lyxserver/client.js';
import type { RawClipboard } from '../src/clipboard/lyx-clipboard.js';
import { PANEL_CONFIG } from '../src/panel-config.js';

const API_TOKEN = 'test-api-token';

const fakeDocText = (marker: string, paragraphs: string[], includes: string[] = []) =>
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
    paragraphs.map((t) => `\\begin_layout Standard\n${marker} ${t}\n\\end_layout`).join('\n\n'),
    ...includes.map((name) =>
      [
        '\\begin_layout Standard',
        '\\begin_inset CommandInset include',
        'LatexCommand include',
        `filename "${name}"`,
        'literal "true"',
        '',
        '\\end_inset',
        '\\end_layout',
      ].join('\n'),
    ),
    '',
    '\\end_body',
    '\\end_document',
  ].join('\n');

class FakeAgent implements AgentRunner {
  prompts: string[] = [];
  constructor(private replies: string[]) {}
  async start() {}
  stop() {}
  async createSession() {}
  cancel() {}
  async prompt(_sid: string, content: ContentBlock[]): Promise<string> {
    this.prompts.push(content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'));
    return this.replies.shift() ?? 'Done.\n[ACTION: none]';
  }
}

/** Fake pipe client whose active file can be switched mid-test (setFile). */
function fakeLyx(initialFile: string) {
  let current = initialFile;
  const client = {
    mode: 'pipe' as const,
    setFile(f: string) { current = f; },
    async start() {},
    stop() {},
    isAvailable() { return true; },
    async getFilename() { return current; },
    async getLayout() { return 'Standard'; },
    async getSelectionStats(): Promise<[number, number, number]> { return [0, 0, 0]; },
    async copySelection() { return false; },
    async save() { /* the fake docs are already on disk */ },
    async getCursorPit() { return [0, 0] as [number, number]; },
  };
  return client as unknown as LyxServerClient & { setFile(f: string): void };
}

const rawClipboard = {
  async readText() { return (globalThis as { __clipText?: string }).__clipText ?? ''; },
  async writeText(t: string) { (globalThis as { __clipText?: string }).__clipText = t; },
  async readLyxDocument() { return (globalThis as { __clipDoc?: string }).__clipDoc ?? null; },
  async writeLyxDocumentVerified() { return true; },
  async clear() {},
} as unknown as RawClipboard;

async function readSse(res: Response) {
  const text = await res.text();
  return text
    .split('\n\n')
    .filter((f) => f.startsWith('data: '))
    .map((f) => JSON.parse(f.slice(6)) as Record<string, unknown>);
}

interface Harness {
  base: string;
  sessionId: string;
  agent: FakeAgent;
  lyx: ReturnType<typeof fakeLyx>;
  dir: string;
  master: string;
  chapter: string;
  server: Server;
}

async function startHarness(replies: string[], opts: { vcs?: boolean } = {}): Promise<Harness> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lyx-activedoc-'));
  if (opts.vcs !== false) await fs.mkdir(path.join(dir, '.git')); // VCS marker: no consent gate
  // Canonical (forward-slash) paths, like LyX's own replies — the server
  // canonicalizes documentPath, so harness paths must use the same form
  // (Windows CI, live 2026-12-26). Identity on POSIX hosts.
  const master = normalizeLyxPath(path.join(dir, 'master.lyx'));
  const chapter = normalizeLyxPath(path.join(dir, 'chapter1.lyx'));
  // A REAL multi-file document: the master includes the chapter, so both
  // files form one group (shared conversation keyed under the master).
  await fs.writeFile(master, fakeDocText('master', ['m one', 'm two'], ['chapter1.lyx']), 'utf8');
  await fs.writeFile(chapter, fakeDocText('chapter1', ['c one', 'c two']), 'utf8');
  const lyx = fakeLyx(master);
  const agent = new FakeAgent(replies);
  const app = createServer({
    apiToken: API_TOKEN,
    panelConfig: PANEL_CONFIG,
    clipboard: rawClipboard,
    historyDir: dir,
    attachmentsDir: path.join(dir, 'attachments'),
    logDir: dir,
    lyxFactory: () => lyx,
    agentFactory: () => agent,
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
  return { base, sessionId: info.sessionId, agent, lyx, dir, master, chapter, server };
}

describe('active document tracking (multi-file master/chapter)', () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c();
  });
  const track = (h: Harness) =>
    cleanups.push(async () => {
      await new Promise<void>((r) => h.server.close(() => r()));
      await fs.rm(h.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

  it('the stream announces the run document; a message sent after switching to a chapter runs on the chapter', async () => {
    const h = await startHarness(['It is a short chapter.\n[ACTION: none]']);
    track(h);
    const H = { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` };

    // Session started with the master open.
    const created = await fetch(`${h.base}/api/session`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ agent: { command: 'fake', args: [] } }),
    });
    // (a second session on the same server is fine — the first one idles out)
    expect(created.ok).toBe(true);

    // The user navigates to the included chapter via the editor's outline:
    // the pipe now reports the chapter as the active buffer.
    h.lyx.setFile(h.chapter);

    const docs = await (await fetch(`${h.base}/api/session/${h.sessionId}/documents`, { headers: H })).json();
    expect(docs.active).toBe(h.chapter);
    expect(docs.documents).toContain(h.master);
    expect(docs.documents).toContain(h.chapter);

    const res = await fetch(`${h.base}/api/session/${h.sessionId}/message/stream`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ message: 'summarize this chapter' }),
    });
    expect(res.status).toBe(200);
    const frames = await readSse(res);

    // First frame announces the document the run is pinned to (the active
    // FILE) plus the conversation key (the GROUP key — master + chapter
    // share one conversation).
    expect(frames[0]).toEqual({ document: h.chapter, conversationKey: h.master });
    expect(frames.at(-1)).toEqual({ done: true });
    expect(frames.some((f) => typeof f.error === 'string')).toBe(false);

    // The agent was prompted with the CHAPTER's context, not the master's.
    const prompt = h.agent.prompts[0] ?? '';
    expect(prompt).toContain(`File: ${h.chapter}`);
    expect(prompt).toContain('chapter1 c one');
    expect(prompt).not.toContain('master m one');

    // The turn was recorded under the GROUP's conversation (keyed by the
    // master), which the chapter now shares.
    const info = await (await fetch(`${h.base}/api/session/${h.sessionId}`, { headers: H })).json();
    expect(info.documentPath).toBe(h.chapter);
    expect(info.conversationKey).toBe(h.master);
    expect(info.conversation.length).toBeGreaterThanOrEqual(2);
  });

  it('without a switch, the stream announces the session-start document', async () => {
    const h = await startHarness(['Hi.\n[ACTION: none]']);
    track(h);
    const H = { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` };
    const res = await fetch(`${h.base}/api/session/${h.sessionId}/message/stream`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ message: 'hello' }),
    });
    const frames = await readSse(res);
    expect(frames[0]).toEqual({ document: h.master, conversationKey: h.master });
    expect(frames.at(-1)).toEqual({ done: true });
  });

  it('an attachment queued before a document switch goes with the next message on the NEW document', async () => {
    const h = await startHarness(['It says c one.\n[ACTION: none]']);
    track(h);
    const H = { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` };

    // Attach a file while the MASTER is active (chips queue on the session).
    const att = await fetch(`${h.base}/api/session/${h.sessionId}/attachments`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({
        name: 'notes.txt',
        mime: 'text/plain',
        data: Buffer.from('notes about chapter1 c one', 'utf8').toString('base64'),
      }),
    });
    expect(att.ok).toBe(true);

    // Then navigate to the chapter via the editor's outline and send.
    h.lyx.setFile(h.chapter);
    const res = await fetch(`${h.base}/api/session/${h.sessionId}/message/stream`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ message: 'what do the notes say about this chapter?' }),
    });
    expect(res.status).toBe(200);
    const frames = await readSse(res);
    expect(frames[0]).toEqual({ document: h.chapter, conversationKey: h.master });
    expect(frames.at(-1)).toEqual({ done: true });

    // The prompt carries BOTH the chapter's context and the attachment text.
    const prompt = h.agent.prompts[0] ?? '';
    expect(prompt).toContain(`File: ${h.chapter}`);
    expect(prompt).toContain('chapter1 c one');
    expect(prompt).toContain('notes.txt');
    expect(prompt).toContain('notes about chapter1 c one');
    expect(prompt).not.toContain('master m one');
  });

  it('logs active-document changes to app.log (a mid-run change aborts the run — the log says who moved)', async () => {
    const h = await startHarness(['Done.\n[ACTION: none]']);
    track(h);
    const H = { authorization: `Bearer ${API_TOKEN}` };
    // Switch the active buffer (outline navigation to a chapter) and read
    // the document list, which re-resolves the filename server-side.
    h.lyx.setFile(h.chapter);
    await fetch(`${h.base}/api/session/${h.sessionId}/documents`, { headers: H });
    // The logger appends async (mkdir + appendFile) — poll briefly.
    const logFile = path.join(h.dir, 'app.log');
    let log = '';
    for (let i = 0; i < 50 && !log.includes('active document:'); i++) {
      await new Promise((r) => setTimeout(r, 50));
      log = await fs.readFile(logFile, 'utf8').catch(() => '');
    }
    expect(log).toContain('active document:');
    expect(log).toContain(`${h.master} -> ${h.chapter}`);
  });

  it('a consent refusal (409) does NOT consume a pending attachment — it waits for the accepted re-send', async () => {
    // No .git marker: the document is outside version control.
    const h = await startHarness(['Done.\n[ACTION: none]'], { vcs: false });
    track(h);
    const H = { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` };

    h.lyx.setFile(h.chapter);
    const att = await fetch(`${h.base}/api/session/${h.sessionId}/attachments`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({
        name: 'refs.bib',
        mime: 'text/plain',
        data: Buffer.from('\\bibitem{k1} Chapter one ref.', 'utf8').toString('base64'),
      }),
    });
    expect(att.ok).toBe(true);

    // First send is refused by the save-consent gate BEFORE the run starts.
    const res1 = await fetch(`${h.base}/api/session/${h.sessionId}/message/stream`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ message: 'use the refs' }),
    });
    expect(res1.status).toBe(409);
    const body1 = await res1.json();
    expect(body1.code).toBe('save-consent-required');
    expect(body1.documentPath).toBe(h.chapter);
    // Consent is per GROUP: the refusal names the group key (the master).
    expect(body1.conversationKey).toBe(h.master);
    expect(h.agent.prompts).toHaveLength(0); // the agent was never prompted

    // The user accepts via the modal's POST, then re-sends the same message.
    const consent = await fetch(`${h.base}/api/session/${h.sessionId}/save-consent`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ path: h.chapter }),
    });
    expect(consent.ok).toBe(true);
    // The server registered the consent under the GROUP key.
    expect((await consent.json()).key).toBe(h.master);
    const res2 = await fetch(`${h.base}/api/session/${h.sessionId}/message/stream`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ message: 'use the refs' }),
    });
    expect(res2.status).toBe(200);
    const frames = await readSse(res2);
    expect(frames[0]).toEqual({ document: h.chapter, conversationKey: h.master });
    expect(frames.at(-1)).toEqual({ done: true });

    // The attachment survived the 409 and reached the agent with the chapter.
    expect(h.agent.prompts).toHaveLength(1);
    const prompt = h.agent.prompts[0];
    expect(prompt).toContain('refs.bib');
    expect(prompt).toContain('Chapter one ref.');
    expect(prompt).toContain(`File: ${h.chapter}`);
  });

  it('master and chapter share ONE conversation (the group key)', async () => {
    const h = await startHarness(['Master reply.\n[ACTION: none]', 'Chapter reply.\n[ACTION: none]']);
    track(h);
    const H = { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` };

    // Message on the master.
    const res1 = await fetch(`${h.base}/api/session/${h.sessionId}/message/stream`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ message: 'question on the master' }),
    });
    expect(res1.status).toBe(200);
    await readSse(res1);

    // Switch to the chapter: the SAME conversation is served (group key),
    // including the turn recorded while the master was active.
    h.lyx.setFile(h.chapter);
    const info = await (await fetch(`${h.base}/api/session/${h.sessionId}`, { headers: H })).json();
    expect(info.documentPath).toBe(h.chapter);
    expect(info.conversationKey).toBe(h.master);
    const texts = info.conversation.map((t: { content: string }) => t.content).join('\n');
    expect(texts).toContain('question on the master');
    expect(texts).toContain('Master reply.');

    // The documents list carries the group summary for the panel.
    const docs = await (await fetch(`${h.base}/api/session/${h.sessionId}/documents`, { headers: H })).json();
    expect(docs.conversationKey).toBe(h.master);
    expect(docs.group?.master).toBe(h.master);
    expect(docs.group?.members.map((m: { path: string }) => m.path).sort()).toEqual(
      [h.master, h.chapter].sort(),
    );

    // A message sent on the chapter lands in the same shared conversation.
    const res2 = await fetch(`${h.base}/api/session/${h.sessionId}/message/stream`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ message: 'question on the chapter' }),
    });
    expect(res2.status).toBe(200);
    await readSse(res2);
    const info2 = await (await fetch(`${h.base}/api/session/${h.sessionId}`, { headers: H })).json();
    const texts2 = info2.conversation.map((t: { content: string }) => t.content).join('\n');
    expect(texts2).toContain('question on the master');
    expect(texts2).toContain('question on the chapter');
  });

  it('group consent covers every member file (approve once on the chapter, send on the master)', async () => {
    // No .git marker: outside version control, so the consent gate applies.
    const h = await startHarness(['Done.\n[ACTION: none]'], { vcs: false });
    track(h);
    const H = { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` };

    // Approve from the CHAPTER.
    h.lyx.setFile(h.chapter);
    const res1 = await fetch(`${h.base}/api/session/${h.sessionId}/message/stream`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ message: 'chapter message' }),
    });
    expect(res1.status).toBe(409);
    const consent = await fetch(`${h.base}/api/session/${h.sessionId}/save-consent`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ path: h.chapter }),
    });
    expect(consent.ok).toBe(true);

    // Switch to the MASTER: the group consent already covers it — no 409.
    h.lyx.setFile(h.master);
    const res2 = await fetch(`${h.base}/api/session/${h.sessionId}/message/stream`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ message: 'master message' }),
    });
    expect(res2.status).toBe(200);
    const frames = await readSse(res2);
    expect(frames.some((f) => typeof f.error === 'string')).toBe(false);
  });
});
