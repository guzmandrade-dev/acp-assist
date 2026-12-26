/**
 * Save-as history migration tests (LibreOffice): when an untitled document
 * (placeholder key: `(unsaved)` or LibreOffice's `Untitled N` title) is
 * saved under a real file URL (the user's Save As — the app never saves),
 * the conversation must follow the file — keyed under the NEW URL, with the
 * old history file removed. A plain tab switch between saved documents must
 * never migrate, and an existing document's history is never clobbered.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer, type AgentRunner, type AgentSettings } from '../src/server.js';
import { PANEL_CONFIG } from '../src/panel-config.js';
import {
  BridgeClient,
  type BridgeDocument,
  type BridgeDocumentEntry,
  type BridgeStatus,
} from '../src/bridge/client.js';
import { UNSAVED_KEY, loadHistory, saveHistory, type Turn } from '@acp-assist/core';

const API_TOKEN = 'test-api-token';

/** Fake agent: replies [ACTION: none] to every prompt. */
function fakeAgent(): (settings: AgentSettings) => AgentRunner {
  return () => ({
    start: async () => undefined,
    stop: () => undefined,
    createSession: async () => undefined,
    cancel: () => undefined,
    prompt: async () => 'Done.\n[ACTION: none]',
  });
}

/**
 * In-memory bridge whose active document (url/title) the test can change,
 * simulating Save As or a tab switch in LibreOffice.
 */
class MutableBridge extends BridgeClient {
  url: string;
  title: string;
  constructor(url: string, title: string) {
    super({ app: 'test', protocol: 1, pid: process.pid, port: 0, token: 't', startedAt: '' });
    this.url = url;
    this.title = title;
  }
  private statusPayload(): BridgeStatus {
    return {
      active: true,
      module: 'writer',
      title: this.title,
      url: this.url,
      recordChanges: false,
      pid: process.pid,
      port: 0,
      startedAt: '',
    };
  }
  override status(): Promise<BridgeStatus> {
    return Promise.resolve(this.statusPayload());
  }
  override documents(): Promise<{ documents: BridgeDocumentEntry[] }> {
    return Promise.resolve({
      documents: [{ title: this.title, url: this.url, module: 'writer', active: true }],
    });
  }
  override document(): Promise<BridgeDocument> {
    return Promise.resolve({
      active: true,
      module: 'writer',
      title: this.title,
      url: this.url,
      paragraphs: [{ i: 0, text: 'body', style: 'Standard' }],
      selection: null,
      cursorStyle: 'Standard',
      truncated: false,
    });
  }
  override events(since: number): Promise<{ events: { seq: number; type: string; ts: string }[]; last: number }> {
    return new Promise((resolve) =>
      setTimeout(() => resolve({ events: [], last: since }), 25),
    );
  }
  override activate(urlOrTitle: string) {
    this.url = urlOrTitle;
    this.title = path.basename(urlOrTitle);
    return Promise.resolve({ activated: urlOrTitle });
  }
  override undo() {
    return Promise.resolve({ undone: true });
  }
}

describe('save-as history migration (LibreOffice)', () => {
  let httpServer: Server;
  let baseUrl: string;
  let bridge: MutableBridge;
  let tmpRoot: string;
  let historyDir: string;

  const auth = { authorization: `Bearer ${API_TOKEN}` } as Record<string, string>;

  async function createSession(): Promise<string> {
    const res = await fetch(`${baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { sessionId: string }).sessionId;
  }

  async function sendMessage(sessionId: string, message: string): Promise<void> {
    const res = await fetch(`${baseUrl}/api/session/${sessionId}/message/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ message }),
    });
    expect(res.status).toBe(200);
    await res.text(); // drain the SSE stream (runs to {"done":true}, flushing history)
  }

  async function refreshDocuments(sessionId: string): Promise<{ active: string | null }> {
    const res = await fetch(`${baseUrl}/api/session/${sessionId}/documents`, { headers: auth });
    expect(res.status).toBe(200);
    return (await res.json()) as { active: string | null };
  }

  async function sessionInfo(sessionId: string): Promise<{ documentPath: string | null; conversation: Turn[] }> {
    const res = await fetch(`${baseUrl}/api/session/${sessionId}`, { headers: auth });
    expect(res.status).toBe(200);
    return (await res.json()) as { documentPath: string | null; conversation: Turn[] };
  }

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lo-saveas-test-'));
    const publicDir = path.join(tmpRoot, 'public');
    historyDir = path.join(tmpRoot, 'history');
    await fs.mkdir(publicDir, { recursive: true });
    await fs.writeFile(path.join(publicDir, 'index.html'), '<html></html>', 'utf8');
    bridge = new MutableBridge('', 'Untitled 1'); // a fresh Writer document
    const app = createServer({
      apiToken: API_TOKEN,
      publicDir,
      panelConfig: PANEL_CONFIG,
      historyDir,
      agentFactory: fakeAgent(),
      bridgeFactory: () => bridge,
    });
    httpServer = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => httpServer.on('listening', r));
    const addr = httpServer.address();
    if (typeof addr === 'object' && addr) baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    httpServer.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('migrates the conversation from the Untitled placeholder to the saved file URL', async () => {
    const sessionId = await createSession();
    await sendMessage(sessionId, 'help me draft this document');
    // The chat so far is keyed under the placeholder title.
    expect((await loadHistory(historyDir, 'Untitled 1')).length).toBe(2);
    expect((await loadHistory(historyDir, UNSAVED_KEY)).length).toBe(0);

    // The user completes Save As: the file appears on disk, the bridge now
    // reports the real URL.
    const savedFile = path.join(tmpRoot, 'CV.odt');
    await fs.writeFile(savedFile, 'fake odt bytes', 'utf8');
    const savedUrl = pathToFileURL(savedFile).href;
    bridge.url = savedUrl;
    bridge.title = 'CV.odt';

    const docs = await refreshDocuments(sessionId);
    expect(docs.active).toBe(savedUrl);

    // The conversation followed the file; the placeholder history is gone.
    expect(await loadHistory(historyDir, 'Untitled 1')).toEqual([]);
    const migrated = await loadHistory(historyDir, savedUrl);
    expect(migrated.length).toBe(2);
    expect(migrated[0]!.role).toBe('user');
    const info = await sessionInfo(sessionId);
    expect(info.documentPath).toBe(savedUrl);
    expect(info.conversation.length).toBe(2);
  });

  it('never migrates on a plain switch between two saved documents', async () => {
    const fileA = path.join(tmpRoot, 'A.odt');
    const fileB = path.join(tmpRoot, 'B.odt');
    await fs.writeFile(fileA, 'a', 'utf8');
    await fs.writeFile(fileB, 'b', 'utf8');
    // Both files are OLD (saved long ago) — not a just-completed save-as.
    const old = new Date(Date.now() - 60 * 60_000);
    await fs.utimes(fileA, old, old);
    await fs.utimes(fileB, old, old);
    const urlA = pathToFileURL(fileA).href;
    const urlB = pathToFileURL(fileB).href;

    const sessionId = await createSession();
    bridge.url = urlA;
    bridge.title = 'A.odt';
    await sendMessage(sessionId, 'chat about A');
    expect((await loadHistory(historyDir, urlA)).length).toBe(2);

    // Switch to document B (old file — no fresh save evidence).
    bridge.url = urlB;
    bridge.title = 'B.odt';
    const docs = await refreshDocuments(sessionId);
    expect(docs.active).toBe(urlB);
    expect((await loadHistory(historyDir, urlA)).length).toBe(2); // untouched
    expect(await loadHistory(historyDir, urlB)).toEqual([]); // nothing migrated
  });

  it('does not clobber an existing history of the save-as target', async () => {
    // Fresh untitled buffer again (earlier tests moved the shared fake).
    bridge = new MutableBridge('', 'Untitled 1');
    const sessionId = await createSession();
    expect(bridge.url).toBe('');
    await sendMessage(sessionId, 'chat on untitled');
    const placeholderTurns = await loadHistory(historyDir, bridge.title || UNSAVED_KEY);
    expect(placeholderTurns.length).toBe(2);

    // The target document already has its own history.
    const target = path.join(tmpRoot, 'Existing.odt');
    await fs.writeFile(target, 'x', 'utf8');
    const targetUrl = pathToFileURL(target).href;
    const existing: Turn[] = [
      { role: 'user', content: 'earlier chat about Existing', timestamp: new Date().toISOString() },
      { role: 'assistant', content: 'earlier reply', timestamp: new Date().toISOString() },
    ];
    await saveHistory(historyDir, targetUrl, existing);

    bridge.url = targetUrl;
    bridge.title = 'Existing.odt';
    await refreshDocuments(sessionId);

    // The target keeps ITS OWN history; the placeholder is left alone.
    const after = await loadHistory(historyDir, targetUrl);
    expect(after.length).toBe(2);
    expect(after[0]!.content).toBe('earlier chat about Existing');
    expect((await loadHistory(historyDir, 'Untitled 1')).length).toBe(2);
  });
});
