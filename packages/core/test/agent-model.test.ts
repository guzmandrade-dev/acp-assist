/**
 * Companion-level exposure of the agent-advertised model: the session-info
 * responses (POST /api/session and GET /api/session/:id) carry `agentModel`
 * when the agent reports one (ACP session config option, category "model")
 * and omit the key entirely when it doesn't — the panel hides the badge
 * rather than guessing.
 */
import { describe, expect, it, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createCompanionServer,
  createPdfBackend,
  type AgentRunner,
} from '../src/index.js';

const API_TOKEN = 'model-test-token';

const panelConfig = {
  appName: 'PDF',
  appTitle: 'PDF Review — ACP Assist',
  fenceRe: 'pdf',
  statusKey: 'pdfMode',
  statusMissing: 'PDF mode needs no editor',
  cursorTerm: 'page',
  hasSaveConsent: false,
  hasInstallFlow: false,
  composerRefreshSelection: false,
  busyText: 'reading the PDF…',
  eventPush: false,
  theme: null,
  pdfMode: true,
};

function fakeAgent(modelInfo?: { value: string; name: string } | null): AgentRunner {
  return {
    start: async () => undefined,
    stop: () => undefined,
    createSession: async () => undefined,
    cancel: () => undefined,
    prompt: async () => 'ok',
    modelInfo,
  } as unknown as AgentRunner;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function startServer(agent: AgentRunner) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'core-agent-model-'));
  cleanups.push(async () => {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const app = createCompanionServer({
    panelConfig,
    historyDir: path.join(tmp, 'history'),
    attachmentsDir: path.join(tmp, 'attachments'),
    logDir: path.join(tmp, 'logs'),
    settingsDir: tmp,
    apiToken: API_TOKEN,
    extractText: async () => 'extracted',
    agentFactory: () => agent,
    backend: createPdfBackend(),
  });
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  cleanups.push(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` };
  return { base, headers };
}

async function postSession(base: string, headers: Record<string, string>) {
  const res = await fetch(`${base}/api/session`, { method: 'POST', headers });
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

describe('agentModel in session-info responses', () => {
  it('includes agentModel in POST /api/session and GET /api/session/:id when the agent reports a model', async () => {
    const { base, headers } = await startServer(
      fakeAgent({ value: 'mistral-5-0-flash', name: 'Mistral 5 Flash (Preview)' }),
    );
    const created = await postSession(base, headers);
    expect(created['agentModel']).toEqual({
      value: 'mistral-5-0-flash',
      name: 'Mistral 5 Flash (Preview)',
    });

    const sessionId = created['sessionId'] as string;
    const res = await fetch(`${base}/api/session/${sessionId}`, { headers });
    expect(res.status).toBe(200);
    const fetched = (await res.json()) as Record<string, unknown>;
    expect(fetched['agentModel']).toEqual({
      value: 'mistral-5-0-flash',
      name: 'Mistral 5 Flash (Preview)',
    });
  });

  it('omits agentModel when the agent reports no model', async () => {
    const { base, headers } = await startServer(fakeAgent(null));
    const created = await postSession(base, headers);
    expect(created).not.toHaveProperty('agentModel');
    expect(created['sessionId']).toBeTruthy();
  });

  it('omits agentModel when the agent has no modelInfo at all', async () => {
    const { base, headers } = await startServer(fakeAgent());
    const created = await postSession(base, headers);
    expect(created).not.toHaveProperty('agentModel');
  });
});
