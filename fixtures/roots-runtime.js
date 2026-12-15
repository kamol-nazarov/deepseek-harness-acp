// Test-only Cordis plugin for the adapter's real worker in a disposable DSH_HOME.
// A prompt is JSON with a list of tool calls. The scripted model requests them
// one at a time. Harness supplies the agent loop, tools, sandbox and approvals.
import { fromHarness, installation } from '../src/installation.js';
import { installRoots } from '../src/v2/roots.js';

export const name = 'roots-fixture';
export const inject = ['llm', 'agents'];

const text = message => message.content.filter(b => b.type === 'text').map(b => b.text).join('');

export async function apply(ctx) {
  const [{ LlmAdapter }, { JsonRpcLineTransport }] = await Promise.all(
    ['dsh-llm', 'dsh-sdk-protocol'].map(name => fromHarness(installation(), name)));
  // Report on the SDK's own pipe, so each request arrives before its turn ends.
  const events = new JsonRpcLineTransport(process.stdin, process.stdout);

  class ScriptedModel extends LlmAdapter {
    async resolveModel(provider, model) {
      const efforts = ['off', 'low', 'high', 'max'].map(id => ({ id, name: id }));
      return { provider, id: model, name: model, context: { contextWindow: 1_048_576 },
        reasoning: { efforts, defaultEffort: 'high' } };
    }

    async *stream({ messages }) {
      const index = messages.findLastIndex(m => m.role === 'user' && m.source.kind === 'user');
      const { sessionId, calls } = JSON.parse(text(messages[index]));
      events.notify('fixture/request', { sessionId, context: messages
        .filter(m => m.role === 'user' && m.source.kind !== 'user')
        .map(m => ({ kind: m.source.kind, text: text(m) })) });
      const done = messages.slice(index + 1).filter(m => m.role === 'tool').length;
      if (done < calls.length) {
        const [name, args] = calls[done];
        yield { type: 'tool-call-delta', index: 0, id: 'call-' + index + '-' + done, name,
          argumentsDelta: JSON.stringify(args) };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      yield { type: 'text-delta', index: 0, text: 'Done.' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  ctx.llm.registerAdapter(['deepseek-official'], new ScriptedModel());

  const roots = installRoots(ctx);
  const onMessage = async message => {
    if (message?.type !== 'roots') return;
    const { type, key, sessionId, directories } = message;
    const reply = { type, key };
    try { reply.active = await roots(ctx.agents.get(sessionId), directories); }
    catch (error) { reply.error = String(error?.stack ?? error); }
    process.send(reply);
  };
  process.on('message', onMessage);
  ctx.effect(() => () => process.off('message', onMessage));
}
