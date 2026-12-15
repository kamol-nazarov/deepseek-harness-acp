// Runs Harness's installed sdk profile with the adapter's overlays, as
// src/worker.js does, and starts no session. IPC applies the web billing guard
// with a provider and environment that the test makes up. It reports what the
// running web plugins hold, and whether Harness would offer web_search and
// web_fetch on a route. For that Harness only checks that a credential exists.
import { fileURLToPath } from 'node:url';
import { fromHarness, installation } from '../src/installation.js';
import { guardWebBilling } from '../src/v2/auth/web-billing.js';

const [boot, app] = await Promise.all(
  ['dsh/profile-boot', 'dsh-app-boot'].map(name => fromHarness(installation(), name)));
const { ctx, shutdown } = await boot.runProfile({
  profile: 'sdk',
  args: [],
  patchFiles: ['../src/profile.yml', '../src/v2/profile.yml'].map(path => fileURLToPath(new URL(path, import.meta.url))),
  environment: app.loadLayeredEnv('dsh'),
});
// The test asks with 'close'. A lost channel means that the test is gone.
process.once('disconnect', () => shutdown.interrupt(0));

const entry = id => [...ctx.get('loader').entries()].find(({ options }) => options.id === id);
// Fields worth reporting. No key or other secret is among them.
const plugins = {
  api: { entry: entry('web-deepseek-api'), fields: ['searchBilling', 'fetchBilling', 'count', 'fetchBaseURL'] },
  legacy: { entry: entry('web-search-deepseek'), fields: ['apiKeyEnv', 'baseURL'] },
};
// What Harness composed from the layers. A profile reload would restore it.
for (const plugin of Object.values(plugins)) plugin.composed = structuredClone(plugin.entry.options.config);

const pick = (config, fields, read) => Object.fromEntries(fields
  .filter(field => config?.[field] !== undefined).map(field => [field, read(config[field])]));
const report = ({ entry, fields }) => ({
  name: entry.options.name,
  fiber: entry.fiber?.uid,
  configured: entry.options.config !== undefined,
  raw: pick(entry.options.config, fields, value => value),
  // The values the plugin reads for its next operation.
  live: pick(entry.fiber.effectiveConfig, fields, value => value.get()),
});

const web = ctx.get('web');
const actions = {
  guard: ({ provider, env }) => guardWebBilling(ctx, provider, env),
  reload: () => Promise.all(Object.values(plugins)
    .map(({ entry, composed }) => entry.update({ config: structuredClone(composed) }))),
  async state() {
    const { search, fetch } = await web.listProviders();
    return {
      api: report(plugins.api),
      legacy: report(plugins.legacy),
      search: search.map(({ id }) => id),
      fetch: fetch.map(({ id }) => id),
      web: entry('web').options.config,
    };
  },
  // Whether Harness would give a model request on this route each tool, and
  // which credential kind bills the route's own model calls.
  ready: async route => ({
    search: await web.searchReady(route), fetch: await web.fetchReady(route),
    kind: ctx.get('deepseekAuth').routeKind(route) ?? 'none',
  }),
};

process.on('message', async ({ key, action, value }) => {
  if (action === 'close') return shutdown.interrupt(0);
  const reply = { key };
  try { reply.result = await actions[action](value); }
  catch (error) { reply.error = String(error?.stack ?? error); }
  process.send(reply);
});
process.send({ ready: true });
