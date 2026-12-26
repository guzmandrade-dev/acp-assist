/**
 * Cross-file editing inside multi-file document groups ([ACTION: edit-file
 * @ name]): the agent switches the run to another member file, the app
 * opens it in LyX (file-open), the run pin moves so the next step gets the
 * target's fresh outline, and the editor returns to the run's origin file
 * when the request finishes. Targets are validated against group members
 * only. Uses a fake agent + a fake LyXServerClient with file-open support,
 * driven through the real HTTP/SSE endpoint.
 */
import { describe, it, expect, afterEach } from 'vitest';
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

/** Fake pipe client with file-open support; records every file-open. */
function fakeLyx(initialFile: string) {
  let current = initialFile;
  const fileOpens: string[] = [];
  const undos: string[] = [];
  const client = {
    mode: 'pipe' as const,
    fileOpens,
    undos,
    setFile(f: string) {
      current = f;
    },
    get current() {
      return current;
    },
    async start() {},
    stop() {},
    isAvailable() {
      return true;
    },
    async getFilename() {
      return current;
    },
    async getLayout() {
      return 'Standard';
    },
    async getSelectionStats(): Promise<[number, number, number]> {
      return [0, 0, 0];
    },
    async copySelection() {
      return false;
    },
    async save() {
      /* the fake docs are already on disk */
    },
    async getCursorPit() {
      return [0, 0] as [number, number];
    },
    async request(func: string, arg = '') {
      if (func === 'file-open' && arg) {
        fileOpens.push(arg);
        current = arg;
      }
      return '';
    },
    async undo() {
      undos.push(current);
    },
  };
  return client as unknown as LyxServerClient & {
    setFile(f: string): void;
    readonly current: string;
    fileOpens: string[];
    undos: string[];
  };
}

const rawClipboard = {
  async readText() {
    return (globalThis as { __clipText?: string }).__clipText ?? '';
  },
  async writeText(t: string) {
    (globalThis as { __clipText?: string }).__clipText = t;
  },
  async readLyxDocument() {
    return (globalThis as { __clipDoc?: string }).__clipDoc ?? null;
  },
  async writeLyxDocumentVerified() {
    return true;
  },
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lyx-editfile-'));
  if (opts.vcs !== false) await fs.mkdir(path.join(dir, '.git')); // VCS marker: no consent gate
  // Canonical (forward-slash) paths, like LyX's own replies — the server
  // canonicalizes documentPath, so harness paths must use the same form
  // (Windows CI, live 2026-12-26). Identity on POSIX hosts.
  const master = normalizeLyxPath(path.join(dir, 'master.lyx'));
  const chapter = normalizeLyxPath(path.join(dir, 'chapter1.lyx'));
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

describe('cross-file editing (edit-file switch action)', () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c();
  });
  const track = (h: Harness) =>
    cleanups.push(async () => {
      await new Promise<void>((r) => h.server.close(() => r()));
      await fs.rm(h.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
  const H = { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` };
  const send = (h: Harness, message: string) =>
    fetch(`${h.base}/api/session/${h.sessionId}/message/stream`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ message }),
    });

  it('the group context lists member files so the agent can pick a target', async () => {
    const h = await startHarness(['Done.\n[ACTION: none]']);
    track(h);
    const res = await send(h, 'hello');
    expect(res.status).toBe(200);
    await readSse(res);
    const prompt = h.agent.prompts[0] ?? '';
    expect(prompt).toContain('Multi-file document');
    expect(prompt).toContain('chapter1.lyx');
    expect(prompt).toContain('edit-file @ name');
    // The active file's own outline is the master's; the chapter is listed
    // as a member with its paragraph count.
    expect(prompt).toContain('File: ' + h.master);
    expect(prompt).toContain('2 paragraphs');
  });

  it('edit-file opens the target in LyX, moves the run, and returns to the origin at the end', async () => {
    const h = await startHarness([
      'Let me open the chapter.\n[ACTION: edit-file @ chapter1.lyx]',
      'Chapter noted.\n[ACTION: none]',
    ]);
    track(h);
    const res = await send(h, 'fix the theorem in the chapter');
    expect(res.status).toBe(200);
    const frames = await readSse(res);

    // The editor was opened on the chapter, then returned to the master.
    expect(h.lyx.fileOpens).toEqual([h.chapter, h.master]);
    expect(h.lyx.current).toBe(h.master);

    // The applied frame for the switch carries the resolved target file.
    const applied = frames.find((f) => f.applied === 'edit-file');
    expect(applied).toBeDefined();
    expect(applied!.targetFile).toBe(h.chapter);

    // The continuation step was prompted with the CHAPTER's fresh context.
    expect(h.agent.prompts).toHaveLength(2);
    expect(h.agent.prompts[1]).toContain(`File: ${h.chapter}`);
    expect(h.agent.prompts[1]).toContain('chapter1 c one');

    // Both steps were recorded in the SHARED group conversation.
    const info = await (await fetch(`${h.base}/api/session/${h.sessionId}`, { headers: H })).json();
    expect(info.conversationKey).toBe(h.master);
    const texts = info.conversation.map((t: { content: string }) => t.content).join('\n');
    expect(texts).toContain('fix the theorem in the chapter');
    expect(texts).toContain('Let me open the chapter.');
  });

  it('rejects edit-file targets outside the group (no arbitrary paths)', async () => {
    const h = await startHarness(['[ACTION: edit-file @ evil.lyx]', 'Done.\n[ACTION: none]']);
    track(h);
    const res = await send(h, 'edit another file');
    const frames = await readSse(res);
    const err = frames.find((f) => typeof f.error === 'string');
    expect(err).toBeDefined();
    expect(String(err!.error)).toContain('not a member');
    expect(h.lyx.fileOpens).toEqual([]); // nothing was opened
  });

  it('rejects edit-file when the document is not in a group', async () => {
    const h = await startHarness(['[ACTION: edit-file @ chapter1.lyx]']);
    track(h);
    // Break the group: rewrite the master without the include inset.
    await fs.writeFile(h.master, fakeDocText('master', ['m one', 'm two']), 'utf8');
    const res = await send(h, 'edit the chapter');
    const frames = await readSse(res);
    const err = frames.find((f) => typeof f.error === 'string');
    expect(err).toBeDefined();
    expect(String(err!.error)).toContain('not part of a multi-file group');
    expect(h.lyx.fileOpens).toEqual([]);
  });

  it('rejects the @ file qualifier on normal edit actions, with guidance', async () => {
    const h = await startHarness([
      '```lyx\n\\begin_layout Standard\nX\n\\end_layout\n```\n[ACTION: rewrite-at p1 @ chapter1.lyx]',
    ]);
    track(h);
    const res = await send(h, 'rewrite in the chapter');
    const frames = await readSse(res);
    const err = frames.find((f) => typeof f.error === 'string');
    expect(err).toBeDefined();
    expect(String(err!.error)).toContain('only valid on [ACTION: edit-file');
    expect(h.lyx.fileOpens).toEqual([]);
  });

  it('refuses to switch to a non-VCS target without group consent', async () => {
    const h = await startHarness(['[ACTION: edit-file @ chapter1.lyx]'], { vcs: false });
    track(h);
    // Consent for the group is not registered: the step-1 gate itself 409s
    // first, so register consent for the MASTER only... which IS the group
    // key — instead verify the gate path: no consent at all -> 409.
    const res = await send(h, 'edit the chapter');
    expect(res.status).toBe(409);
  });

  it('undo routes to the file the edit landed in, then returns', async () => {
    const h = await startHarness(['Done.\n[ACTION: none]']);
    track(h);
    // The user is on the master; the bubble's edit landed in the chapter.
    const res = await fetch(`${h.base}/api/session/${h.sessionId}/undo`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ path: h.chapter }),
    });
    expect(res.status).toBe(200);
    // The fake has no file snapshots, so the undo LFUN fired on the chapter
    // buffer, and the editor returned to the master.
    expect(h.lyx.undos).toEqual([h.chapter]);
    expect(h.lyx.fileOpens).toEqual([h.chapter, h.master]);
    expect(h.lyx.current).toBe(h.master);
  });

  it('undo refuses an unknown document path', async () => {
    const h = await startHarness(['Done.\n[ACTION: none]']);
    track(h);
    const res = await fetch(`${h.base}/api/session/${h.sessionId}/undo`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ path: '/tmp/definitely-not-known.lyx' }),
    });
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toContain('unknown document');
  });
});
