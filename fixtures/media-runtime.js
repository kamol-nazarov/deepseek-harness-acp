// Test-only Cordis plugin for the adapter's real worker in a disposable DSH_HOME.
// Only the model is scripted. Harness itself checks, stores and returns images.
import { fromHarness, installation } from '../src/installation.js';
import { replayPrompts } from '../src/v2/images.js';

export const name = 'media-fixture';
export const inject = ['llm', 'agents', 'attachments'];

export async function apply(ctx) {
  const { LlmAdapter } = await fromHarness(installation(), 'dsh-llm');
  let received = [];

  class ScriptedModel extends LlmAdapter {
    async resolveModel(provider, model) {
      const efforts = ['off', 'low', 'high', 'max'].map(id => ({ id, name: id }));
      return { provider, id: model, name: model, context: { contextWindow: 1_048_576 },
        inputModalities: ['text', 'image'], reasoning: { efforts, defaultEffort: 'high' } };
    }

    async *stream({ messages }) {
      received = messages.map(({ role, source, content }) => ({ role, kind: source?.kind, content }));
      yield { type: 'text-delta', index: 0, text: 'Done.' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  ctx.llm.registerAdapter(['deepseek-official'], new ScriptedModel());

  // Report the last model request and this session's prompts, oldest first.
  const onMessage = async message => {
    if (message?.type !== 'media') return;
    const { session } = ctx.agents.get(message.sessionId);
    const prompts = await replayPrompts(await session.readEvents(), ctx.get('attachments'));
    const ordered = [...prompts].sort(([a], [b]) => a - b).map(([, content]) => content);
    process.send({ type: 'media', received, prompts: ordered });
  };
  process.on('message', onMessage);
  ctx.effect(() => () => process.off('message', onMessage));
}
