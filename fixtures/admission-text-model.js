// Test-only Cordis plugin: the offline model on a route that takes text only. An
// account can offer fewer input types than Harness's built-in model list says.
import * as offline from './offline-provider.js';

export const name = 'admission-text-model';
export const { inject } = offline;

export async function apply(ctx) {
  function registerAdapter(providers, adapter) {
    const resolveModel = adapter.resolveModel.bind(adapter);
    adapter.resolveModel = async (...route) => ({ ...await resolveModel(...route), inputModalities: ['text'] });
    return ctx.llm.registerAdapter(providers, adapter);
  }
  // Only the offline model gets this stand-in. Harness keeps its own service.
  await offline.apply(ctx.extend({ llm: { registerAdapter } }));
}
