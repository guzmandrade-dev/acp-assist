// Fixture ACP agent for acp-client.test.ts: on session/prompt it streams
// thought chunks, tool-call lifecycle patches, usage and message chunks,
// then ends the turn. Spawned as a real child process by AcpClient.
// It also advertises a model session config option (ACP config options) so
// the client's model capture can be tested; FIXTURE_NO_MODEL=1 hides it and
// FIXTURE_SWITCH_MODEL=1 makes the prompt push a config_option_update that
// switches the current model mid-turn.
import { Readable, Writable } from 'node:stream';
import { agent, ndJsonStream } from '@agentclientprotocol/sdk';

const app = agent({ name: 'thought-agent-fixture' });

const MODEL_OPTIONS = [
  { value: 'test-model-1', name: 'Test Model One' },
  { value: 'test-model-2', name: 'Test Model Two' },
];

const modelConfigOption = (currentValue) => ({
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  currentValue,
  options: MODEL_OPTIONS,
});

app.onRequest('session/new', () => {
  if (process.env.FIXTURE_NO_MODEL) return { sessionId: 'fixture-session' };
  return {
    sessionId: 'fixture-session',
    configOptions: [modelConfigOption('test-model-1')],
  };
});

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
  if (process.env.FIXTURE_SWITCH_MODEL) {
    await send({
      sessionUpdate: 'config_option_update',
      configOptions: [modelConfigOption('test-model-2')],
    });
  }
  await send({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Here is ' },
  });
  await send({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'the reply.' },
  });
  return { stopReason: 'end_turn' };
});

app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
