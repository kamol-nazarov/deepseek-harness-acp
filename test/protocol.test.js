// The adapter's protocol surface, each test against its own CLI process. A process
// gets a complete environment with a disposable home and no route to a model.
// No test here sends a prompt that could reach Harness.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ndJsonStream } from '@agentclientprotocol/sdk';
import { ClientApp } from '@agentclientprotocol/sdk/experimental/v2';
import { environment, offline, scratch } from '../fixtures/isolated.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const timeout = 30_000;

// A test folder with a home and a workspace that holds one file.
async function box(t) {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'protocol-'));
  const [home, cwd] = ['home', 'repo'].map(name => join(dir, name));
  for (const path of [home, cwd]) await mkdir(path);
  await writeFile(join(home, 'cordis.patch.yml'), JSON.stringify(offline));
  await writeFile(join(cwd, 'file.txt'), 'Not a directory');
  const remove = () => dirname(dir) === scratch && rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  return { dir, home, cwd, env: environment({ dir, home }), remove };
}

// Starts the adapter. The test ends it by closing its input, and the adapter has
// to exit cleanly and quietly.
async function adapter(t) {
  const { dir, cwd, env, remove } = await box(t);
  const child = spawn(process.execPath, [cli], { env, cwd: dir, windowsHide: true });
  const exited = once(child, 'close');
  const errors = [];
  child.stderr.on('data', chunk => errors.push(chunk));
  t.after(async () => {
    try {
      if (!child.stdin.writableEnded) child.stdin.end();
      const guard = setTimeout(() => child.kill(), 10_000);
      const [code] = await exited;
      clearTimeout(guard);
      assert.equal(code, 0);
      assert.equal(Buffer.concat(errors).toString(), '');
    } finally {
      await remove();
    }
  });
  return { child, cwd };
}

// One request at a time, each answered before the next one.
async function peer(t) {
  const { child, cwd } = await adapter(t);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const rpc = async (method, params) => {
    const request = { jsonrpc: '2.0', id: ++id, method, params };
    child.stdin.write(JSON.stringify(request) + '\n');
    const { value, done } = await lines.next();
    assert.equal(done, false);
    const reply = JSON.parse(value);
    assert.equal(reply.id, request.id);
    return reply;
  };
  return { rpc, cwd, create: { cwd, mcpServers: [] }, next: async () => JSON.parse((await lines.next()).value) };
}

const v2 = { protocolVersion: 2, info: { name: 'preview', version: '2' }, capabilities: {} };

test('the official preview client parses the v2 command capabilities and typed configuration', { timeout }, async t => {
  const { child, cwd } = await adapter(t);
  const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
  await new ClientApp().connectWith(stream, async agent => {
    const init = await agent.request('initialize', { protocolVersion: 2,
      info: { name: 'sdk-client', version: '2.15.0' }, capabilities: {} });
    assert.equal(init.protocolVersion, 2);
    assert.deepEqual(init.capabilities.session.mcp, { stdio: {}, http: {} });
    const session = await agent.request('session/new', { cwd, mcpServers: [] });
    assert.deepEqual(session.availableCommands, []);
    assert.deepEqual(session.configOptions.map(option => [option.configId, option.type]), [
      ['model', 'select'], ['mode', 'select'], ['thought_level', 'select'],
      ['permissions', 'select'], ['teamwork', 'boolean'],
    ]);
  });
});

test('the T3 provider probe receives an empty command update after the new-session reply', { timeout }, async t => {
  const { rpc, create, next } = await peer(t);
  await rpc('initialize', { ...v2, info: { name: 't3-code-provider-test', version: '0.0.0' },
    capabilities: { elicitation: { url: {} } } });
  const { result } = await rpc('session/new', create);
  assert.deepEqual(result.availableCommands, []);
  const update = await next();
  assert.equal(update.method, 'session/update');
  assert.deepEqual(update.params, {
    sessionId: result.sessionId,
    update: { sessionUpdate: 'available_commands_update', availableCommands: [] },
  });
  assert.deepEqual((await rpc('session/delete', { sessionId: result.sessionId })).result, {});
});

for (const protocolVersion of [1, 2]) test('v' + protocolVersion + ' discovery survives immediate EOF', { timeout }, async t => {
  const { dir, cwd, env, remove } = await box(t);
  t.after(remove);
  const frames = [
    { id: 1, method: 'initialize', params: { protocolVersion, info: { name: 't3', version: 'test' }, capabilities: {} } },
    { id: 2, method: 'session/new', params: { cwd, mcpServers: [] } },
  ];
  const input = frames.map(frame => JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n').join('');
  const result = spawnSync(process.execPath, [cli], {
    input, encoding: 'utf8', windowsHide: true, timeout: 10_000, env, cwd: dir,
  });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  const responses = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(responses.map(r => r.id), [1, 2]);
  assert.equal(responses[0].result.protocolVersion, protocolVersion);
  assert.ok(responses[1].result.sessionId);
});

test('requires initialization and negotiates a preview and explicit v1 fallback', { timeout }, async t => {
  const { rpc, create } = await peer(t);
  assert.equal((await rpc('session/new', create)).error.code, -32600);
  const incompatible = await rpc('initialize', { protocolVersion: 0 });
  assert.equal(incompatible.error.code, -32022);
  assert.deepEqual(incompatible.error.data, { requested: 0, supported: [1, 2] });
  assert.equal((await rpc('session/new', create)).error.code, -32600);
  assert.equal((await rpc('initialize', { protocolVersion: 2 })).error.code, -32602);
  for (const protocolVersion of [3, 2]) {
    const { result } = await rpc('initialize', { ...v2, protocolVersion });
    assert.equal(result.protocolVersion, 2);
    assert.equal(result.info.name, 'deepseek-harness-acp');
    const { prompt, ...session } = result.capabilities.session;
    assert.deepEqual(session, { mcp: { stdio: {}, http: {} }, title: {}, delete: {}, additionalDirectories: {},
      systemPrompt: { mode: { override: {} } } });
    // Audio depends on the programs that this computer has.
    assert.deepEqual({ ...prompt, audio: {} }, { image: {}, embeddedContext: {}, audio: {} });
    // Status only. Sign-in needs DSH_ACP_ACCOUNT_AUTH=1 and a client that opens links.
    assert.deepEqual([result.capabilities.auth, result.authMethods], [{ status: {} }, []]);
  }
  const { result } = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(result.protocolVersion, 1);
  assert.equal(result.agentInfo.name, 'deepseek-harness-acp');
  assert.deepEqual(result.authMethods, []);
  assert.deepEqual(result.agentCapabilities.sessionCapabilities, { close: {} });
  assert.equal(result.agentCapabilities.loadSession, false);
  assert.ok(Object.values(result.agentCapabilities.promptCapabilities).every(x => !x));
  assert.ok((await rpc('session/new', create)).result.sessionId);
});

test('validates cwd, model and content and leaves unsupported methods unregistered', { timeout }, async t => {
  const { rpc, cwd, create } = await peer(t);
  await rpc('initialize', { protocolVersion: 1 });
  for (const path of ['.', join(cwd, 'file.txt'), join(cwd, 'absent-folder')]) {
    assert.equal((await rpc('session/new', { ...create, cwd: path })).error.code, -32602);
  }
  assert.equal((await rpc('session/new', { ...create, additionalDirectories: [create.cwd] })).error.code, -32602);
  const { result } = await rpc('session/new', {
    ...create, mcpServers: [{ name: 'unused', command: 'unused', args: [], env: [] }],
  });
  const { sessionId, configOptions } = result;
  assert.ok(sessionId);
  assert.equal(result._meta['deepseek-harness-acp/ignoredMcpServers'], 1);
  assert.equal(result.modes, undefined);
  assert.deepEqual(configOptions.map(c => c.category), ['model']);
  const config = { sessionId, configId: 'model', value: 'deepseek-flash' };
  assert.deepEqual((await rpc('session/set_config_option', config)).result, { configOptions });
  assert.equal((await rpc('session/set_config_option', { ...config, value: 'other' })).error.code, -32602);
  for (const method of ['session/set_mode', 'session/set_model', 'session/load', 'session/resume', 'session/list', 'terminal/create']) {
    assert.equal((await rpc(method, { sessionId })).error.code, -32601, method);
  }
  for (const prompt of [
    [], [{ type: 'text', text: '  ' }], [{ type: 'image', mimeType: 'image/png', data: 'YQ==' }],
    [{ type: 'audio', mimeType: 'audio/wav', data: 'YQ==' }],
    [{ type: 'resource', resource: { uri: 'file:///a', text: 'abc' } }],
  ]) {
    assert.equal((await rpc('session/prompt', { sessionId, prompt })).error.code, -32602);
  }
  const second = (await rpc('session/new', create)).result.sessionId;
  assert.notEqual(second, sessionId);
  assert.deepEqual((await rpc('session/close', { sessionId })).result, {});
  assert.deepEqual((await rpc('session/close', { sessionId })).result, {});
  assert.equal((await rpc('session/set_config_option', config)).error.code, -32002);
  assert.deepEqual((await rpc('session/set_config_option', { ...config, sessionId: second })).result, { configOptions });
});

test('a v2 message over 32 MiB gets an error instead of ending the connection', { timeout }, async t => {
  const { rpc, cwd, create } = await peer(t);
  await rpc('initialize', v2);
  const { sessionId } = (await rpc('session/new', create)).result;
  // Its echo would not fit into a client's message either.
  const text = 'x'.repeat(33 * 1024 * 1024);
  const { error } = await rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
  assert.equal(error?.code, -32602);
  assert.ok(!JSON.stringify(error).includes('xxxx'));
  // Nothing was queued, stored or started.
  assert.deepEqual((await rpc('session/list', { cwd })).result.sessions.map(s => s.sessionId), [sessionId]);
  assert.deepEqual((await rpc('session/close', { sessionId })).result, {});
});
