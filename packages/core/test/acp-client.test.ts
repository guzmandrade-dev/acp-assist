/**
 * AcpClient against a real (fixture) agent process speaking ACP over
 * stdio: proves the prompt loop classifies agent_thought_chunk updates
 * into onThought and agent_message_chunk text into onChunk.
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpClient } from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, 'fixtures', 'thought-agent.mjs');

describe('AcpClient prompt loop (fixture agent over stdio)', () => {
  it('streams thoughts, merged tool lifecycle updates and text chunks', async () => {
    const client = new AcpClient({
      appName: 'acp-client-test',
      writerName: 'Test',
      command: process.execPath,
      args: [fixture],
      env: {},
    });
    await client.start();
    try {
      await client.createSession('test-session');
      const thoughts: string[] = [];
      const chunks: string[] = [];
      const tools = [];
      const reply = await client.prompt('test-session', [{ type: 'text', text: 'hi' }], {
        onChunk: (c) => chunks.push(c),
        onThought: (c) => thoughts.push(c),
        onToolCall: (tool) => tools.push(tool),
        timeoutMs: 20_000,
      });
      expect(thoughts).toEqual(['Reading the prompt. ', 'Deciding on the reply.']);
      expect(chunks).toEqual(['Here is ', 'the reply.']);
      expect(reply).toBe('Here is the reply.');
      expect(tools).toEqual([
        { id: 'read-document', title: 'Reading document', kind: 'read', status: 'pending' },
        { id: 'read-document', title: 'Reading document', kind: 'read', status: 'completed' },
        { id: 'update-only', title: 'update-only', kind: 'execute', status: 'failed' },
      ]);
    } finally {
      client.stop();
    }
  });

  it('forwards usage_update snapshots to onUsage', async () => {
    const client = new AcpClient({
      appName: 'acp-client-test',
      writerName: 'Test',
      command: process.execPath,
      args: [fixture],
      env: {},
    });
    await client.start();
    try {
      await client.createSession('test-session');
      const usages = [];
      await client.prompt('test-session', [{ type: 'text', text: 'hi' }], {
        onUsage: (u) => usages.push(u),
        timeoutMs: 20_000,
      });
      expect(usages).toEqual([{ used: 12345, size: 200000, cost: { amount: 0.0123, currency: 'USD' } }]);
    } finally {
      client.stop();
    }
  });

  it('forwards activity before the agent completes its prompt request', async () => {
    // Deterministic, no cross-process race: prompt() drains the update
    // queue concurrently with the request and settles only at end-of-turn
    // (see AcpClient.prompt), so any onThought/onChunk fired while
    // promptResolved is still false proves activity arrived mid-turn. The
    // old variant raced a completion FILE the fixture wrote just before
    // returning — under load the client processed the batched notifications
    // only after the file existed and the test flaked.
    const client = new AcpClient({
      appName: 'acp-client-test',
      writerName: 'Test',
      command: process.execPath,
      args: [fixture],
      env: {},
    });
    await client.start();
    try {
      await client.createSession('test-session');
      let promptResolved = false;
      let activityWhileRunning = false;
      const result = client.prompt('test-session', [{ type: 'text', text: 'hi' }], {
        onThought: () => {
          activityWhileRunning ||= !promptResolved;
        },
        onChunk: () => {
          activityWhileRunning ||= !promptResolved;
        },
        timeoutMs: 20_000,
      });
      const reply = await result;
      promptResolved = true;
      expect(activityWhileRunning).toBe(true);
      expect(reply).toBe('Here is the reply.');
    } finally {
      client.stop();
    }
  });
});
