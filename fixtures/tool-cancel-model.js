// Test-only Cordis plugin loaded from a disposable DSH_HOME. A prompt is a JSON
// list of shell arguments, and the scripted model requests all of them in one
// step. Harness supplies the agent loop, shell tool, sandbox and jobs.
import { fromHarness, installation } from '../src/installation.js';

export const name = 'tool-cancel-model';
export const inject = ['llm'];

const shell = process.platform === 'win32' ? 'pwsh' : 'bash';
const text = message => message.content.map(block => block.text).join('');

export async function apply(ctx) {
  const { LlmAdapter } = await fromHarness(installation(), 'dsh-llm');

  class ScriptedModel extends LlmAdapter {
    async resolveModel(provider, model) {
      const efforts = ['off', 'low', 'high', 'max'].map(id => ({ id, name: id }));
      return { provider, id: model, name: model, context: { contextWindow: 1_048_576 },
        reasoning: { efforts, defaultEffort: 'high' } };
    }

    async *stream({ messages }) {
      const prompt = messages.findLastIndex(m => m.role === 'user' && m.source.kind === 'user');
      const results = messages.slice(prompt + 1).filter(m => m.role === 'tool');
      if (results.length) {
        // Answer with the results that the model received.
        yield { type: 'text-delta', index: 0, text: JSON.stringify(results.map(text)) };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      // Every prompt reuses these call IDs, which Harness allows.
      for (const [index, args] of JSON.parse(text(messages[prompt])).entries()) {
        yield { type: 'tool-call-delta', index, id: 'call-' + index, name: shell,
          argumentsDelta: JSON.stringify({ description: 'Run a synthetic test command', ...args }) };
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
    }
  }
  ctx.llm.registerAdapter(['deepseek-official'], new ScriptedModel());
}
