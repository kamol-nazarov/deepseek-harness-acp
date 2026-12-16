// Harness does not stop when a setting is missing. It goes on with the home,
// sign-in and model of the person who runs the tests. Windows even hands a child
// the real USERPROFILE if its environment has none. So get the environment for
// every start here. This throws unless the process can only use the test's own.
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { installation } from '../src/installation.js';

const windows = process.platform === 'win32';
// Follows links, as Harness would, and throws if nothing is there.
const real = path => realpathSync.native(path);

// Every test folder is directly in here. It is not a temp folder, because Harness
// can always write to those.
// Physical, because the adapter reports real paths: on macOS /var/tmp is a link
// to /private/var/tmp.
export const scratch = windows ? join(userInfo().homedir, '.cache', 'deepseek-harness-acp-tests') : real('/var/tmp');

// Rows for the cordis.patch.yml of a test home. The first two switch off Harness's
// own routes to DeepSeek.
const routes = ['llm-deepseek', 'llm-deepseek-account'];
export const offline = [...routes, 'llm-retry'].map(id => ({ id, disabled: true }));

// Programs need these to start. Nothing else comes from the user's environment.
const system = windows ? ['PATH', 'SystemRoot', 'ComSpec'] : ['PATH'];

// Everything a process gets to know about its user is in the test folder `dir`.
export function environment({ dir, home, temp = dir, mode = 'read-only' }) {
  const own = real(dir);
  assert.equal(dirname(own), real(scratch), 'Not a test folder: ' + dir);
  assert.equal(dirname(real(home)), own, 'Not a home in the test folder: ' + home);
  assert.ok([real(temp), dirname(real(temp))].includes(own), 'Not a temp folder in the test folder: ' + temp);
  // In its third mode Harness approves every request by itself.
  assert.ok(['read-only', 'workspace-write'].includes(mode), 'Not a permission mode for tests: ' + mode);
  const env = {
    ...Object.fromEntries(system.map(name => [name, process.env[name]])),
    DSH_HOME: home, DSH_ACP_ROOT: dirname(installation()),
    DSH_PERMISSION_MODE: mode, DSH_TELEMETRY_DISABLED: '1',
    HOME: dir, USERPROFILE: dir, TEMP: temp, TMP: temp,
    ...(windows && { HOMEDRIVE: dir.slice(0, 2), HOMEPATH: dir.slice(2),
      APPDATA: join(dir, 'AppData', 'Roaming'), LOCALAPPDATA: join(dir, 'AppData', 'Local') }),
    // Nothing listens here, so a request to another computer fails. Harness
    // never uses a proxy for loopback.
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9',
    // The Harness canary in CI tests builds outside the supported range. This
    // switch names no route, home or credential, so it may pass through.
    ...(process.env.DSH_ACP_ALLOW_UNTESTED_DSH === '1' && { DSH_ACP_ALLOW_UNTESTED_DSH: '1' }),
  };
  for (const [name, value] of Object.entries(env)) assert.ok(value, 'Missing ' + name);
  return env;
}

// A provider row that only points the provider at a server on this computer.
const loopback = row => /^http:\/\/127\.0\.0\.1:\d+$/.test(row.config?.baseURL) &&
  isDeepStrictEqual(row, { id: row.id, config: { baseURL: row.config.baseURL } });

// The address of a test's own model server, which only this computer can reach.
function origin(server) {
  const { address, port } = server.address() ?? {};
  assert.equal(address, '127.0.0.1', 'Not a server on 127.0.0.1');
  return 'http://127.0.0.1:' + port;
}

// The one plugin of Harness's own that a test may add. It only adds text to the
// system prompt, so it is no model.
const persona = row => isDeepStrictEqual(row, { id: 'persona', name: '@deepseek-ai/dsh-persona', config: row.config });

// The same for a process that runs sessions. They need a workspace in the test
// folder, and a model from a plugin in this folder or from a loopback server.
// A test that runs such a server hands it in, and may then use no other one.
// Call it for each start, because a test can change its home in between.
export function isolated({ cwd, server, ...box }) {
  const env = environment(box);
  assert.equal(dirname(real(cwd)), real(box.dir), 'Not a workspace in the test folder: ' + cwd);
  assert.notEqual(real(cwd), real(box.home), 'The workspace is also the home: ' + cwd);
  const own = server === undefined ? undefined : origin(server);

  const rows = JSON.parse(readFileSync(join(box.home, 'cordis.patch.yml'), 'utf8'));
  for (const id of routes) assert.ok(rows.some(row => row.id === id), id + ' is still on');
  // The last row for an ID wins, and Harness skips a row that does not fit. So
  // a model provider may have no other kind of row.
  const providers = rows.filter(({ id }) => id?.startsWith('llm-'));
  for (const row of providers) {
    assert.ok(isDeepStrictEqual(row, { id: row.id, disabled: true }) || loopback(row), row.id + ' can reach a real model');
    if (own && loopback(row)) assert.equal(row.config.baseURL, own, row.id + ' can reach another server');
  }
  // Every other plugin comes from this folder and stands in for the model.
  const plugins = rows.flatMap(({ insert }) => insert ?? []).filter(row => !persona(row));
  const here = real(import.meta.dirname);
  for (const { name } of plugins) {
    assert.ok(typeof name === 'string' && isAbsolute(name) && dirname(real(name)) === here, 'Not a test plugin: ' + name);
  }
  assert.ok(plugins.length || providers.some(loopback), 'No test model in ' + box.home);
  return env;
}
