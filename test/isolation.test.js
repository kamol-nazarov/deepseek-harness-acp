// Tests must never reach the home, sign-in or API keys of the person who runs
// them. These use made-up folders and values, and none of them starts Harness.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { subscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pkg from '../package.json' with { type: 'json' };
import { start } from '../fixtures/client.js';
import { isolated, offline, scratch } from '../fixtures/isolated.js';
import { mediaHarness } from '../fixtures/media-harness.js';
import { workspace } from '../fixtures/roots-client.js';
import { harness } from '../fixtures/system-prompt-client.js';
import { installation } from '../src/installation.js';

const local = path => fileURLToPath(new URL(path, import.meta.url));
const model = { insert: [{ id: 'model', name: local('../fixtures/offline-provider.js') }] };
const persona = { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'Synthetic persona.', complete: true } };
// Part of every made-up setting of the user.
const marker = 'ambient-417';

// Every process that this file starts.
const started = [];
subscribe('child_process', ({ process: child }) => started.push(child));

// A test folder like the fixtures make, with a stand-in for the user next to it:
// a Harness profile and the settings of an ordinary shell.
async function folder(t) {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'isolation-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const [home, cwd, user] = ['home', 'workspace', 'user'].map(name => join(dir, name));
  for (const path of [home, cwd, join(user, '.dsh')]) await mkdir(path, { recursive: true });
  await writeFile(join(user, '.dsh', 'profile.txt'), marker);
  const patch = rows => writeFile(join(home, 'cordis.patch.yml'), JSON.stringify(rows));
  await patch([...offline, model]);
  const ambient = {
    HOME: user, USERPROFILE: user, DSH_HOME: join(user, '.dsh'), TEMP: user, TMP: user, TMPDIR: user,
    APPDATA: join(user, 'AppData', 'Roaming'), LOCALAPPDATA: join(user, 'AppData', 'Local'),
    DEEPSEEK_API_KEY: marker, DEEPSEEK_BASE_URL: 'https://' + marker + '.invalid', DSH_ACP_ALLOW_API_KEY: '1',
    DSH_PERMISSION_MODE: 'danger-full-access', HTTPS_PROXY: 'http://' + marker + '.invalid', NODE_OPTIONS: '--title=' + marker,
  };
  return { dir, home, cwd, user, patch, ambient };
}

async function withEnv(changes, work) {
  const set = values => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  const before = Object.fromEntries(Object.keys(changes).map(name => [name, process.env[name]]));
  set(changes);
  try { return await work(); } finally { set(before); }
}

// What a plain Node process finds out about its user.
const look = 'const os = require("node:os"); ' +
  'process.stdout.write(JSON.stringify({ home: os.homedir(), temp: os.tmpdir(), env: process.env }))';
const see = async env => JSON.parse((await promisify(execFile)(process.execPath, ['-e', look], { env })).stdout);
// The values that came from the user's own settings.
const foreign = ({ home, temp, env }, { user }) =>
  [home, temp, ...Object.values(env)].filter(value => value.includes(marker) || value.includes(user));

test('a checked environment holds nothing of the user\'s own', async t => {
  const box = await folder(t);
  const seen = await see(await withEnv(box.ambient, () => isolated(box)));
  assert.deepEqual(foreign(seen, box), []);
  // A program looks for its user's files in the test folder.
  assert.deepEqual([seen.home, seen.temp, seen.env.DSH_HOME], [box.dir, box.dir, box.home]);
  if (process.platform === 'win32') assert.equal(seen.env.HOMEDRIVE + seen.env.HOMEPATH, box.dir);
  assert.equal(seen.env.DSH_PERMISSION_MODE, 'read-only');
});

test('a start is refused when a setting is missing or leads out of its test folder', async t => {
  const { dir, home, cwd, user, patch } = await folder(t);
  const other = await folder(t);
  const check = changes => isolated({ dir, home, cwd, ...changes });
  check();
  await symlink(join(user, '.dsh'), join(dir, 'linked'), 'junction');
  for (const [changes, reason] of [
    [{ dir: undefined }, { code: 'ERR_INVALID_ARG_TYPE' }],
    [{ cwd: undefined }, { code: 'ERR_INVALID_ARG_TYPE' }],
    [{ home: join(dir, 'missing') }, { code: 'ENOENT' }],
    [{ dir: user }, /Not a test folder/],
    [{ home: join(user, '.dsh') }, /Not a home in the test folder/],
    [{ home: join(dir, 'linked') }, /Not a home in the test folder/],
    [{ home: other.home }, /Not a home in the test folder/],
    [{ cwd: process.cwd() }, /Not a workspace in the test folder/],
    [{ cwd: other.cwd }, /Not a workspace in the test folder/],
    [{ cwd: home }, /The workspace is also the home/],
    [{ temp: other.dir }, /Not a temp folder/],
    [{ temp: join(user, '.dsh') }, /Not a temp folder/],
    [{ mode: 'danger-full-access' }, /Not a permission mode/],
  ]) assert.throws(() => check(changes), reason, JSON.stringify(changes));
  await withEnv({ PATH: undefined }, () => assert.throws(check, /Missing PATH/));

  for (const [rows, reason] of [
    [[model], /llm-deepseek is still on/],
    [[offline[0], model], /llm-deepseek-account is still on/],
    [offline, /No test model/],
    // A later row would switch a route on again, and Harness skips a row for another plugin.
    [[...offline, model, { id: 'llm-deepseek', disabled: false }], /llm-deepseek can reach a real model/],
    [[...offline, model, { id: 'llm-deepseek', name: 'other', disabled: true }], /llm-deepseek can reach a real model/],
    [[...offline, { id: 'llm-deepseek', config: { baseURL: 'https://api.deepseek.com' } }], /can reach a real model/],
    [[...offline, { id: 'llm-deepseek', config: { baseURL: 'http://127.0.0.1.example:80' } }], /can reach a real model/],
    [[...offline, model, { id: 'llm-pi-ai', config: { providers: {} } }], /llm-pi-ai can reach a real model/],
    [[...offline, { insert: [{ id: 'model', name: local('../src/worker.js') }] }], /Not a test plugin/],
    [[...offline, { insert: [{ id: 'other', name: '@deepseek-ai/dsh-llm-deepseek-api-key' }] }], /Not a test plugin/],
    // Harness's persona plugin is no model, and it may not be turned into anything else.
    [[...offline, { insert: [persona] }], /No test model/],
    [[...offline, model, { insert: [{ ...persona, id: 'llm-deepseek' }] }], /Not a test plugin/],
    [[...offline, model, { insert: [{ ...persona, group: true }] }], /Not a test plugin/],
    [[...offline, model, { insert: [{ id: 'search', name: '@deepseek-ai/dsh-web-search-deepseek' }] }], /Not a test plugin/],
  ]) {
    await patch(rows);
    assert.throws(check, reason, JSON.stringify(rows));
  }
  // A test model can bring the persona along, as an admission test does.
  await patch([...offline, model, { insert: [persona] }]);
  check();
  // A loopback server can stand in for DeepSeek.
  await patch([offline[1], { id: 'llm-deepseek', config: { baseURL: 'http://127.0.0.1:4100' } }]);
  check();
  await rm(join(home, 'cordis.patch.yml'));
  assert.throws(check, { code: 'ENOENT' });
});

test('the fixtures check what a test hands them before they start anything', async t => {
  const { user } = await folder(t);
  for (const name of ['home', 'fixture repo']) await mkdir(join(user, name));
  const before = started.length;
  // An earlier client's folder, the one folder that a test hands in.
  await assert.rejects(start(t, 2, [], user, false), /Not a test folder/);
  const roots = await workspace(t);
  await assert.rejects(roots.start({ mode: 'danger-full-access' }), /Not a permission mode/);
  await assert.rejects(roots.start({ patch: [{ id: 'llm-deepseek', disabled: false }] }), /can reach a real model/);
  assert.equal(started.length, before);
  // Harness would have set up its profile in this home.
  assert.deepEqual(await readdir(roots.at('home')), ['cordis.patch.yml']);
  assert.deepEqual(await readdir(join(user, '.dsh')), ['profile.txt']);
});

test('a start that hands in its own model server may use no other one', async t => {
  const { dir, home, cwd, patch } = await folder(t);
  const server = createServer();
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => server.close());
  const { port } = server.address();
  const route = (id, port) => ({ id, config: { baseURL: 'http://127.0.0.1:' + port } });
  const check = changes => isolated({ dir, home, cwd, server, ...changes });
  await patch([offline[1], route('llm-deepseek', port)]);
  check();
  for (const rows of [
    [offline[1], route('llm-deepseek', port + 1)],
    // A later row wins, and any route could carry the test's key.
    [offline[1], route('llm-deepseek', port), route('llm-deepseek', port + 1)],
    [offline[1], route('llm-deepseek', port), route('llm-deepseek-account', port + 1)],
  ]) {
    await patch(rows);
    assert.throws(check, /can reach another server/, JSON.stringify(rows));
  }
  // The server listens, and only this computer can reach it.
  await patch([offline[1], route('llm-deepseek', port)]);
  for (const address of [null, { address: '0.0.0.0', port }, { address: '::', port }]) {
    assert.throws(() => check({ server: { address: () => address } }), /Not a server on 127\.0\.0\.1/, JSON.stringify(address));
  }
  assert.throws(() => check({ server: null }), TypeError);
});

test('the system prompt and media fixtures check their home before each start', async t => {
  const before = started.length;
  // These tests run Harness's own DeepSeek adapter, with a made-up key for the fixture's server.
  for (const [patch, reason] of [
    [[{ id: 'llm-deepseek', config: { baseURL: 'http://127.0.0.1:9' } }], /llm-deepseek can reach another server/],
    [[{ id: 'llm-deepseek', disabled: false }], /llm-deepseek can reach a real model/],
    [[{ insert: [{ id: 'search', name: '@deepseek-ai/dsh-web-search-deepseek' }] }], /Not a test plugin/],
  ]) await assert.rejects((await harness(t, patch))(), reason, JSON.stringify(patch));
  // A test can change the home between two starts.
  const media = await mediaHarness(t);
  await writeFile(join(media.home, 'cordis.patch.yml'), JSON.stringify(offline));
  await assert.rejects(media.start(), /No test model/);
  assert.equal(started.length, before);
});

test('npm test runs the tests through the launcher', () => {
  assert.match(pkg.scripts.test, /^node scripts\/offline-tests\.js(?: |$)/);
});

test('the launcher gives node --test a new home with no route to a model, and removes it', async t => {
  const box = await folder(t);
  const [script, report] = ['seen.test.mjs', 'seen.json'].map(name => join(box.dir, name));
  await writeFile(script, `import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

test('looks around', () => {
  // Like a worker that a test starts without an environment of its own.
  const seen = JSON.parse(execFileSync(process.execPath, ['-e', ${JSON.stringify(look)}]));
  seen.rows = JSON.parse(readFileSync(join(seen.env.DSH_HOME, 'cordis.patch.yml'), 'utf8'));
  writeFileSync(${JSON.stringify(report)}, JSON.stringify(seen));
});
test('fails', () => { throw new Error('expected'); });
`);
  const whisper = join(box.dir, 'whisper.bin');
  const shell = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
    DSH_ACP_ROOT: dirname(installation()), DSH_ACP_WHISPER_MODEL: whisper, ...box.ambient };
  const launch = (args, changes) => promisify(execFile)(process.execPath, [local('../scripts/offline-tests.js'), ...args],
    { env: { ...shell, ...changes } }).then(() => 0, error => error.code);

  assert.equal(await launch(['--test-name-pattern=looks around', script]), 0);
  const seen = JSON.parse(await readFile(report, 'utf8'));
  assert.deepEqual(foreign(seen, box), []);
  const run = seen.home;
  assert.equal(dirname(run), scratch);
  assert.equal(existsSync(run), false);
  // Harness's own choice of home, with every route to a model switched off.
  assert.equal(seen.env.DSH_HOME, join(run, '.dsh'));
  assert.deepEqual(seen.rows, offline);
  assert.ok(seen.temp.startsWith(run + sep));
  assert.equal(seen.env.DSH_PERMISSION_MODE, 'read-only');
  assert.equal(seen.env.DSH_ACP_WHISPER_MODEL, whisper);

  // Without the filter the second test fails, and so does the run. Its folder goes too.
  assert.equal(await launch([script]), 1);
  const failed = JSON.parse(await readFile(report, 'utf8')).home;
  assert.notEqual(failed, run);
  assert.equal(existsSync(failed), false);
  // Nothing runs without the installed Harness.
  await rm(report);
  assert.equal(await launch([script], { DSH_ACP_ROOT: join(box.dir, 'missing') }), 1);
  assert.equal(existsSync(report), false);
  assert.deepEqual(await readdir(join(box.user, '.dsh')), ['profile.txt']);
});
