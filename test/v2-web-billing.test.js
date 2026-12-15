// Web search and fetch billing in a worker that serves the DeepSeek account. The
// choices themselves are pure. The rest runs Harness's installed sdk profile in
// a disposable home and starts no session, so no search, fetch or model call
// happens. A server on this computer stands in for DeepSeek and for every other
// address. Providers, environments and the API key are made up.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isolated, offline, scratch } from '../fixtures/isolated.js';
import { accountBilling, accountSearch, webTools } from '../src/v2/auth/web-billing.js';

const timeout = 120_000;
const local = path => fileURLToPath(new URL(path, import.meta.url));
const account = { provider: 'deepseek-account', env: {} };
const both = { searchBilling: 'account', fetchBilling: 'account' };
const noKey = /^DSH_ACP_ACCOUNT_ONLY_[0-9A-F]{32}$/;
const status = (api, legacy) => ({ 'web-deepseek-api': api, 'web-search-deepseek': legacy });
// Harness reads it from the worker's environment, as it would read a saved key.
// A request that carries it fails the test.
const key = 'synthetic-web-billing-key';

test('only an account worker without DSH_ACP_ALLOW_API_KEY=1 changes automatic billing', () => {
  for (const config of [undefined, null, {}, { searchBilling: 'auto', fetchBilling: 'auto' }]) {
    assert.deepEqual(accountBilling(config, account), both);
  }
  // The API key's route and an explicit approval keep Harness's own choice.
  for (const choice of [
    { provider: 'deepseek-official', env: {} }, { provider: undefined, env: {} },
    { provider: 'deepseek-account', env: { DSH_ACP_ALLOW_API_KEY: '1' } },
  ]) assert.equal(accountBilling(undefined, choice), undefined);
  // Only the exact value approves, as it does for the model route.
  for (const value of ['true', '0', ' 1', '']) {
    assert.deepEqual(accountBilling(undefined, { ...account, env: { DSH_ACP_ALLOW_API_KEY: value } }), both);
  }
  assert.deepEqual([...webTools].sort(), ['web_fetch', 'web_search']);
});

test('explicit billing and own endpoints of the Search and Fetch APIs stay', () => {
  // Harness gives an own endpoint precedence over billing, so it stays as it is.
  const own = Object.freeze({ count: 7, searchBaseURL: 'http://127.0.0.1:9/v1/tools', fetchBilling: 'api-key' });
  const result = accountBilling(own, account);
  assert.deepEqual(result, { ...own, searchBilling: 'account' });
  assert.notEqual(result, own);
  assert.equal(accountBilling({ searchBilling: 'account', fetchBilling: 'api-key' }, account), undefined);
  // A !!js expression is the user's own setting and is not evaluated here.
  const expression = { __jsExpr: '"api-key"' };
  assert.deepEqual(accountBilling({ searchBilling: expression }, account), { searchBilling: expression, fetchBilling: 'account' });
  for (const config of [expression, [], 'auto', 1]) assert.equal(accountBilling(config, account), undefined);
});

test('legacy search loses only its default key reference, and only without an own endpoint', () => {
  const { apiKeyEnv } = accountSearch(undefined, account);
  assert.match(apiKeyEnv, noKey);
  // One reference for the whole worker, so a second pass changes nothing.
  for (const config of [undefined, null, {}, { apiKeyEnv: 'DEEPSEEK_API_KEY' }]) {
    assert.deepEqual(accountSearch(config, account), { apiKeyEnv });
  }
  assert.equal(accountSearch({ apiKeyEnv }, account), undefined);
  const settings = Object.freeze({ apiKeyEnv: 'DEEPSEEK_API_KEY', model: 'deepseek-v4-flash', maxUses: 2 });
  assert.deepEqual(accountSearch(settings, account), { ...settings, apiKeyEnv });
  // The API key's route, an approval, a custom reference, an expression and an own endpoint stay.
  for (const [config, choice] of [
    [undefined, { provider: 'deepseek-official', env: {} }],
    [undefined, { ...account, env: { DSH_ACP_ALLOW_API_KEY: '1' } }],
    [{ apiKeyEnv: 'WEB_BILLING_FIXTURE_REFERENCE' }, account],
    [{ apiKeyEnv: { __jsExpr: '"DEEPSEEK_API_KEY"' } }, account],
    [{ __jsExpr: '({})' }, account],
    [{ baseURL: 'http://127.0.0.1:9/anthropic/v1' }, account],
    [undefined, { ...account, searchBaseURL: 'http://127.0.0.1:9/anthropic/v1' }],
    [undefined, { ...account, searchBaseURL: '' }],
  ]) assert.equal(accountSearch(config, choice), undefined);
});

// Every text file of a Harness home, apart from installed packages.
async function contents(home) {
  const files = {};
  for (const item of await readdir(home, { recursive: true, withFileTypes: true })) {
    const path = join(item.parentPath, item.name);
    const name = relative(home, path);
    if (item.isFile() && !name.split(sep).includes('node_modules')) files[name.replaceAll('\\', '/')] = await readFile(path, 'utf8');
  }
  return files;
}

// Starts the fixture worker in a new home. `rows(origin)` go into the home's own
// patch layer, and `extra(origin)` into the worker's environment.
async function start(t, rows = () => [], extra = () => ({})) {
  const contacts = [];
  const server = createServer((request, response) => {
    const { authorization, 'x-api-key': apiKey } = request.headers;
    contacts.push({ path: request.url, key: [authorization, apiKey].some(value => value?.includes(key)) });
    response.writeHead(503).end();
  });
  // Also the proxy for every other address, and it lets nothing through.
  server.on('connect', ({ url }, socket) => {
    contacts.push({ path: url, outside: true });
    socket.destroy();
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'web-billing-'));
  const [home, cwd] = ['home', 'workspace'].map(name => join(dir, name));
  for (const path of [home, cwd]) await mkdir(path);
  // Harness's own model routes stay off. Only the account route is on, pointing
  // here, so that Harness knows which conversations it bills. The scripted model
  // is never asked. It only makes sure that no other model could be.
  await writeFile(join(home, 'cordis.patch.yml'), JSON.stringify([
    ...offline.filter(({ id }) => id !== 'llm-deepseek-account'),
    { id: 'llm-deepseek-account', config: { baseURL: origin } },
    { insert: [{ id: 'model', name: local('../fixtures/offline-provider.js') }] },
    ...rows(origin),
  ]));

  const env = {
    ...isolated({ dir, home, cwd }), HTTP_PROXY: origin, HTTPS_PROXY: origin, DEEPSEEK_API_KEY: key, ...extra(origin),
  };
  const child = fork(local('../fixtures/web-billing-worker.js'), {
    cwd, env, execArgv: [], windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });
  const closed = once(child, 'close');
  const errors = [];
  child.stderr.on('data', chunk => errors.push(chunk));
  child.stdout.resume();
  // Ask the worker to end. Disconnecting first could keep Node on Windows from
  // ever reporting the closed process.
  let stopped;
  const stop = () => stopped ??= (async () => {
    const guard = setTimeout(() => child.kill(), 15_000);
    if (child.connected) child.send({ action: 'close' }, () => {});
    const [code] = await closed;
    clearTimeout(guard);
    return code;
  })();
  t.after(async () => {
    try { await stop(); } finally {
      server.close();
      server.closeAllConnections();
      if (dirname(dir) === scratch) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  const ended = closed.then(() => ({ error: 'The worker ended: ' + Buffer.concat(errors) }));
  const ready = await Promise.race([once(child, 'message').then(([message]) => message), ended]);
  assert.ok(ready?.ready, ready?.error);
  const replies = new Map();
  child.on('message', message => replies.get(message?.key)?.(message));
  async function call(action, value) {
    const id = randomUUID();
    const reply = await Promise.race([new Promise(resolve => {
      replies.set(id, resolve);
      child.send({ key: id, action, value });
    }), ended]);
    replies.delete(id);
    if (reply.error) throw new Error(reply.error);
    return reply.result;
  }
  return { call, stop, contacts, files: () => contents(home), stderr: () => Buffer.concat(errors).toString() };
}

// Neither Harness nor the guard sent anything that matters: no web call, and
// never the made-up key.
function quiet(contacts) {
  assert.deepEqual(contacts.filter(contact => contact.key || /tools|messages|deepseek\.com/.test(contact.path)), []);
}

test('an account worker stops both web plugins from falling back to the saved key, in memory only', { timeout }, async t => {
  const worker = await start(t);
  const stock = await worker.call('state');
  // Harness's own composition. Its Search and Fetch API row has no settings.
  assert.equal(stock.api.name, '@deepseek-ai/dsh-web-deepseek-api');
  assert.equal(stock.api.configured, false);
  assert.deepEqual(stock.api.live, { searchBilling: 'auto', fetchBilling: 'auto', count: 10 });
  assert.equal(stock.legacy.name, '@deepseek-ai/dsh-web-search-deepseek');
  assert.deepEqual(stock.legacy.raw, { apiKeyEnv: 'DEEPSEEK_API_KEY' });
  // No search provider is set, so a DeepSeek route searches with legacy search. Fetch is local.
  assert.deepEqual(stock.web, { fetchProvider: 'http' });
  for (const id of ['deepseek-official', 'deepseek-search-api']) assert.ok(stock.search.includes(id), id);
  for (const id of ['http', 'deepseek-fetch-api']) assert.ok(stock.fetch.includes(id), id);
  // No sign-in, but a key: Harness offers the account's conversation web search and would bill the key.
  assert.deepEqual(await worker.call('ready', 'deepseek-account'), { search: true, fetch: true, kind: 'account' });
  const files = await worker.files();

  // The API key's route and an explicit approval keep that.
  for (const choice of [{ provider: 'deepseek-official', env: {} }, { ...account, env: { DSH_ACP_ALLOW_API_KEY: '1' } }]) {
    assert.deepEqual(await worker.call('guard', choice), status('unchanged', 'unchanged'));
  }
  assert.deepEqual(await worker.call('state'), stock);

  assert.deepEqual(await worker.call('guard', account), status('changed', 'changed'));
  const guarded = await worker.call('state');
  assert.deepEqual(guarded.api.raw, both);
  assert.deepEqual(guarded.api.live, { ...stock.api.live, ...both });
  assert.match(guarded.legacy.raw.apiKeyEnv, noKey);
  assert.deepEqual(guarded.legacy.live, guarded.legacy.raw);
  // The running plugins took the change. Their providers stayed registered.
  assert.deepEqual([guarded.api.fiber, guarded.legacy.fiber], [stock.api.fiber, stock.legacy.fiber]);
  assert.deepEqual([guarded.search, guarded.fetch], [stock.search, stock.fetch]);
  // Web search now needs the account. Local fetch needs no credential.
  assert.deepEqual(await worker.call('ready', 'deepseek-account'), { search: false, fetch: true, kind: 'account' });
  assert.deepEqual(await worker.call('guard', account), status('unchanged', 'unchanged'));

  // A profile reload restores Harness's composition, and the next guard applies again.
  await worker.call('reload');
  assert.deepEqual(await worker.call('state'), stock);
  assert.deepEqual(await worker.call('ready', 'deepseek-account'), { search: true, fetch: true, kind: 'account' });
  assert.deepEqual(await worker.call('guard', account), status('changed', 'changed'));
  assert.equal((await worker.call('state')).legacy.raw.apiKeyEnv, guarded.legacy.raw.apiKeyEnv);
  assert.deepEqual(await worker.call('ready', 'deepseek-account'), { search: false, fetch: true, kind: 'account' });

  // Nothing went to disk, during the run or at shutdown.
  assert.deepEqual(await worker.files(), files);
  assert.equal(await worker.stop(), 0);
  const saved = await worker.files();
  for (const name of Object.keys(files).filter(name => name.endsWith('.yml'))) assert.equal(saved[name], files[name], name);
  assert.equal(Object.values(saved).some(text => /searchBilling|DSH_ACP_ACCOUNT_ONLY/.test(text)), false);
  quiet(worker.contacts);
  assert.equal(worker.stderr(), '');
});

test('own web settings stay, and only automatic billing and the default key change', { timeout }, async t => {
  // Fetch has its own endpoint, where Harness sends the key whatever the billing.
  // Legacy search gets its own endpoint from Harness's launch environment.
  const worker = await start(t, origin => [
    { id: 'web', config: { searchProvider: 'deepseek-search-api', fetchProvider: 'deepseek-fetch-api' } },
    { id: 'web-deepseek-api', config: { count: 7, fetchBaseURL: origin + '/v1/tools' } },
  ], origin => ({ DEEPSEEK_SEARCH_BASE_URL: origin + '/anthropic/v1' }));
  const before = await worker.call('state');
  assert.deepEqual(before.legacy.raw, { apiKeyEnv: 'DEEPSEEK_API_KEY' });
  assert.deepEqual(await worker.call('ready', 'deepseek-account'), { search: true, fetch: true, kind: 'account' });

  assert.deepEqual(await worker.call('guard', account), status('changed', 'unchanged'));
  const after = await worker.call('state');
  assert.deepEqual(after.api.raw, { ...before.api.raw, ...both });
  assert.deepEqual(after.api.live, { ...before.api.live, ...both });
  assert.equal(after.api.live.count, 7);
  assert.deepEqual(after.legacy, before.legacy);
  assert.equal(after.api.fiber, before.api.fiber);
  // The Search API now needs the account. The own Fetch endpoint keeps its key.
  assert.deepEqual(await worker.call('ready', 'deepseek-account'), { search: false, fetch: true, kind: 'account' });

  const files = await worker.files();
  assert.equal(await worker.stop(), 0);
  const saved = await worker.files();
  for (const name of Object.keys(files).filter(name => name.endsWith('.yml'))) assert.equal(saved[name], files[name], name);
  assert.equal(Object.values(saved).some(text => /searchBilling|DSH_ACP_ACCOUNT_ONLY/.test(text)), false);
  quiet(worker.contacts);
  assert.equal(worker.stderr(), '');
});
