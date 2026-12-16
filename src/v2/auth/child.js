// Private child process for one account operation. It mounts Harness's own
// credential and account plugins and nothing else. Keys, tokens, codes and
// PKCE secrets stay inside those plugins. This file only handles presence
// flags, the public authorization link and the outcome.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fromHarness } from '../../installation.js';

const [, , manifest, action] = process.argv;

// "cancel" ends a sign-in, and the adapter waits for its outcome. "close" means
// that the adapter itself is closing, and a lost connection that it is gone.
// A plugin that hangs while stopping must not keep this process alive.
const stop = new AbortController();
const deadline = () => setTimeout(() => process.exit(1), 3_000).unref();
let closing = false;
function close() {
  closing = true;
  stop.abort();
  deadline();
}
process.on('message', message => { if (message === 'close') close(); else stop.abort(); });
process.once('disconnect', close);
if (!process.connected) process.exit(0);

const [{ Context }, { interpolate }, app, bundles, paths, launch, credentials] = await Promise.all(
  ['cordis', 'cordis-plugin-loader', 'dsh-app-boot', 'dsh-official-bundles', 'dsh-home-paths',
    'dsh-launch-environment', 'dsh-credentials'].map(name => fromHarness(manifest, name)));

// Harness creates a missing profile when it loads one. Asking for the status
// must change nothing, so read the stock bundles in that case.
function stockProfile(dir) {
  const layers = bundles.PROFILE_TEMPLATES.sdk.bundles.map(packageName => {
    const root = app.resolveBundleDir('dsh', packageName, manifest, dir);
    const { bundle } = app.readProfileManifest('dsh', root).dsh;
    return { packageName, patches: app.bundlePatchPaths(root, bundle).flatMap(path => app.loadOverlayPatches('dsh', path)) };
  });
  return { dir, patchPath: join(dir, app.PROFILE_PATCH_FILENAME), layers, patches: [] };
}

// Read the profile that sessions use. The account plugin deletes a sign-in
// issued by another platform, so it must never run with a default config.
const environment = app.loadLayeredEnv('dsh');
const profileDir = app.resolveProfileDir('sdk');
const profile = action === 'status' && !existsSync(join(profileDir, 'package.json'))
  ? stockProfile(profileDir) : app.loadProfile('dsh', 'sdk', manifest);
const profileContext = {
  name: 'sdk', dir: profile.dir, patchPath: profile.patchPath, installAnchor: manifest,
  startedBundles: profile.layers.map(layer => layer.packageName), overlayPaths: [],
  cwd: process.cwd(), home: paths.resolveDshHome(),
};
const rows = app.composeEntries([app.readProfilePatches('dsh', profileContext, profile)]);

// A profile may replace or disable these rows and route models its own way.
// Stop instead of guessing what its sessions would use.
const config = Object.fromEntries(Object.entries({
  credentials: 'dsh-credentials-local',
  authorization: 'dsh-authorization',
  'deepseek-account': 'dsh-deepseek-account',
  'llm-deepseek-account': 'dsh-llm-deepseek-account',
  'llm-deepseek': 'dsh-llm-deepseek-api-key',
}).map(([id, name]) => {
  const row = rows.find(row => row.id === id);
  if (row?.name !== '@deepseek-ai/' + name || row.disabled) throw new Error('Customized account setup');
  return [id, row.config];
}));

const ctx = new Context();
ctx.provide('dshHomePath', paths.dshHomePath);
ctx.provide('dshPath', paths.dshPath);
ctx.provide('profileContext', profileContext);
ctx.provide(launch.DSH_LAUNCH_ENVIRONMENT_KEY, environment);

const mounted = [];
async function mount(name, options) {
  const { default: plugin } = await fromHarness(manifest, name);
  mounted.unshift(ctx.plugin(plugin, interpolate(ctx, options)));
  await mounted[0];
}
const send = message => new Promise(resolve => process.send(message, resolve));
const signedIn = async () => (await ctx.get('credentials').describeRecord(
  credentials.credentialKey('deepseek-account-platform', 'default'))).configured;

async function openAccount() {
  // Node's fetch ignores proxy settings until Harness installs them.
  const { installProxyFromEnvironment } = await fromHarness(manifest, 'dsh-http-proxy');
  await installProxyFromEnvironment(environment, () => {});
  await mount('dsh-authorization', config.authorization);
  await mount('dsh-deepseek-account', config['deepseek-account']);
  const client = {
    version: JSON.parse(readFileSync(manifest, 'utf8')).version,
    locale: Intl.DateTimeFormat().resolvedOptions().locale,
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  };
  return { account: ctx.get('deepseekAccount'), client };
}

const actions = {
  async status() {
    const name = config['llm-deepseek']?.apiKeyEnv ?? 'DEEPSEEK_API_KEY';
    return {
      account: await signedIn(),
      apiKey: await credentials.credentialRefConfigured(ctx, credentials.credentialRef(name)),
    };
  },

  async 'sign-in'() {
    // The browser returns to Harness through this loopback server. Harness
    // checks the one-time state and answers only its own callback path.
    await mount('dsh-host-webserver', { host: '127.0.0.1', port: 0 });
    const { account, client } = await openAccount();
    if (stop.signal.aborted) return { outcome: 'cancelled' };
    const { attempt: { id } } = await account.startSignIn(client, ctx.get('webServer').getOrigin(), 'web');
    const cancel = () => { void account.cancelSignIn(id); };
    stop.signal.addEventListener('abort', cancel);
    if (stop.signal.aborted) cancel();
    let opened = false;
    for await (const { state: { attempt } } of account.watch(new AbortController().signal)) {
      // Another Harness process may sign out again at any moment.
      if (!attempt) return { outcome: 'failed' };
      if (attempt.phase === 'waiting-browser' && !opened) {
        opened = true;
        void send({ type: 'open', url: attempt.authorizeUrl });
      }
      if (['succeeded', 'cancelled', 'expired', 'failed'].includes(attempt.phase)) return { outcome: attempt.phase };
    }
  },

  async 'sign-out'() {
    const { account, client } = await openAccount();
    const revoking = await signedIn();
    await account.signOut(client);
    // Harness revokes the token in the background, does not say when it is
    // done and stops when its process ends. Give the first attempts a moment.
    if (revoking) await delay(3_000, undefined, { signal: stop.signal }).catch(() => {});
  },
};

await mount('dsh-credentials-local', config.credentials);
const result = await actions[action]();
deadline();
await send({ type: 'done', ...result });
// Harness also withdraws a cancelled link at DeepSeek in the background.
if (result?.outcome === 'cancelled' && !closing) await delay(1_000);
// Cordis would stop all plugins at once. In reverse order, the web server
// outlives the account plugin, which waits for the browser's last response.
for (const plugin of mounted) await plugin.dispose();
process.exit(0);
