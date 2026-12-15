// Test-only Cordis plugin. It answers on the route of a signed-in DeepSeek account,
// while offline-provider.js answers on the API key's route. The text of an answer
// therefore shows which of the two would have been billed.
import { fromHarness, installation } from '../src/installation.js';

export const name = 'transport-account-model';
export const inject = ['llm'];
export const answer = 'Billed to the account';

export async function apply(ctx) {
  const { LlmAdapter } = await fromHarness(installation(), 'dsh-llm');

  class AccountModel extends LlmAdapter {
    async resolveModel(provider, model) {
      const efforts = ['off', 'low', 'high', 'max'].map(id => ({ id, name: id }));
      return { provider, id: model, name: model, context: { contextWindow: 1_048_576 },
        inputModalities: ['text'], reasoning: { efforts, defaultEffort: 'high' } };
    }

    async *stream() {
      yield { type: 'text-delta', index: 0, text: answer };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  ctx.llm.registerAdapter(['deepseek-account'], new AccountModel());
}
