// Fixture ACP agent for acp-client.test.ts: on session/prompt it streams
// thought chunks, tool-call lifecycle patches, usage and message chunks,
// then ends the turn. Spawned as a real child process by AcpClient.
import { Readable, Writable } from 'node:stream';
import { writeFile } from 'node:fs/promises';
import { agent, ndJsonStream } from '@agentclientprotocol/sdk';

const app = agent({ name: 'thought-agent-fixture' });

app.onRequest('session/new', () => ({ sessionId: 'fixture-session' }));

app.onRequest('session/prompt', async (ctx) => {
  const { sessionId } = ctx.params;
  const send = (update) => ctx.client.notify('session/update', { sessionId, update });
  await send({
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'Reading the prompt. ' },
  });
  await send({
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'Deciding on the reply.' },
  });
  await send({
    sessionUpdate: 'tool_call',
    toolCallId: 'read-document',
    title: 'Reading document',
    kind: 'read',
    status: 'pending',
  });
  await send({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'read-document',
    status: 'completed',
  });
  await send({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'update-only',
    status: 'failed',
  });
  await send({
    sessionUpdate: 'usage_update',
    used: 12345,
    size: 200000,
    cost: { amount: 0.0123, currency: 'USD' },
  });
  await send({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Here is ' },
  });
  await send({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'the reply.' },
  });
  if (process.env.ACP_TEST_COMPLETION_FILE) {
    await writeFile(process.env.ACP_TEST_COMPLETION_FILE, 'complete');
  }
  return { stopReason: 'end_turn' };
});

app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
