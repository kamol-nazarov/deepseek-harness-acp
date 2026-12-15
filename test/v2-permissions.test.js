import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { v2, updates } from '../fixtures/v2-client.js';
import { permissionState } from '../src/v2/permissions.js';

const timeout = 60_000;
const picker = options => options.find(o => o.configId === 'permissions');
const current = options => picker(options)?.currentValue;
const presets = ['default', 'read-only', 'workspace-write', 'danger-full-access'];
const absent = file => assert.rejects(readFile(file), { code: 'ENOENT' });
const fullTitle = 'Allow Harness full access for this turn?';

test('only the native presets matching the advertised sandbox and approval are selectable', () => {
  const calls = [];
  const service = {
    defaultPreset: 'read-only',
    resolve(name) {
      if (name === 'read-only') return { sandbox: 'read-only', approval: 'ask' };
      if (name === 'workspace-write') return { sandbox: 'danger-full-access', approval: 'never' };
      throw new Error('missing');
    },
    current() { return 'read-only'; },
    set(session, name) { calls.push([session, name]); },
  };
  const session = {};
  assert.deepEqual(permissionState(service, session).available, ['read-only']);
  for (const selection of ['workspace-write', 'danger-full-access', 'unknown', '__proto__']) {
    assert.throws(() => permissionState(service, session, selection));
  }
  assert.throws(() => permissionState(undefined, session, 'workspace-write'));
  assert.deepEqual(calls, []);
  permissionState(service, session, 'default');
  assert.deepEqual(calls, [[session, 'read-only']]);
});

test('the T3 permissions picker changes native file approvals separately from plan mode and survives restart',
  { timeout }, async t => {
    const c = await v2(t);
    const profile = join(c.home, 'cordis.patch.yml');
    const original = await readFile(profile);
    assert.equal(current(c.options), 'default');
    assert.equal(picker(c.options).name, 'Harness permissions');
    assert.equal(picker(c.options).category, '_permissions');
    assert.deepEqual(picker(c.options).options.map(o => o.value), presets);
    c.request(2, 'session/set_config_option', { type: 'id', configId: 'permissions', value: 'auto' });
    assert.equal((await c.next()).error.code, -32602);
    const read = await c.configure(3, 'permissions', 'read-only');
    assert.deepEqual(picker(read).options.map(o => o.value), presets);
    const refused = await c.turn(4, 'write-locked', { permission: 'reject-once' });
    assert.ok(refused.messages.some(u => u.status === 'failed'));
    await absent(join(c.cwd, 'write-locked.txt'));
    const workspace = await c.configure(5, 'permissions', 'workspace-write');
    assert.equal(workspace.find(o => o.configId === 'mode').currentValue, 'default');
    const allowed = await c.turn(6, 'write-workspace');
    assert.ok(allowed.messages.some(u => u.status === 'completed'));
    assert.equal(await readFile(join(c.cwd, 'write-workspace.txt'), 'utf8'), 'Created after approval.');
    assert.equal(current(await c.configure(7, 'mode', 'plan')), 'workspace-write');
    assert.equal(current(await c.configure(8, 'mode', 'default')), 'workspace-write');
    assert.equal(current(await c.configure(9, 'thought_level', 'low')), 'workspace-write');
    await c.shutdown();

    const reopened = await v2(t, [], c);
    assert.equal(current((await reopened.resume(10)).configOptions), 'workspace-write');
    await reopened.turn(11, 'write-resumed');
    assert.equal(await readFile(join(c.cwd, 'write-resumed.txt'), 'utf8'), 'Created after approval.');
    await reopened.configure(12, 'permissions', 'default');
    const reset = await reopened.turn(13, 'write-reset', { permission: 'reject-once' });
    assert.equal(reset.frames.filter(f => f.method === 'session/request_permission').length, 1);
    await absent(join(c.cwd, 'write-reset.txt'));
    await reopened.shutdown();
    assert.deepEqual(await readFile(profile), original);
  });

test('the client can veto a full-access turn before insertion, cancel it, and select a narrower preset',
  { timeout }, async t => {
    const c = await v2(t);
    const full = await c.configure(2, 'permissions', 'danger-full-access');
    assert.equal(current(full), 'danger-full-access');
    c.submit(3, 'write-not-allowed');
    const isGate = f => f.method === 'session/request_permission' && f.params.title === fullTitle;
    const gate = (await c.collect(isGate)).at(-1);
    c.answer(gate.id, 'reject-once');
    const denied = await c.collect((f, all) => all.some(r => r.id === 3 && !r.method) &&
      all.some(r => r.params?.update?.state === 'idle'));
    assert.equal(denied.find(f => f.id === 3).error.code, -32600);
    assert.ok(!updates(denied).some(u => u.sessionUpdate === 'user_message' || u.sessionUpdate === 'tool_call'));
    await absent(join(c.cwd, 'write-not-allowed.txt'));
    const allowed = await c.turn(4, 'config', { permission: params => {
      assert.equal(params.title, fullTitle);
      assert.equal(params.subject, undefined);
      return 'allow-once';
    } });
    assert.equal(allowed.text, 'Answer deepseek-flash/high');
    assert.equal(allowed.frames.filter(isGate).length, 1);
    await c.shutdown();

    const reopened = await v2(t, [], c);
    assert.equal(current((await reopened.resume(5)).configOptions), 'danger-full-access');
    reopened.submit(6, 'write-stop');
    const pending = (await reopened.collect(isGate)).at(-1);
    reopened.request(7, 'session/set_config_option', { type: 'id', configId: 'permissions', value: 'read-only' });
    assert.equal((await reopened.untilResponse(7)).at(-1).error.code, -32600);
    reopened.send({ method: 'session/cancel', params: { sessionId: reopened.sessionId } });
    const stopped = await reopened.collect((f, all) => all.some(r => r.id === 6 && !r.method) &&
      all.some(r => r.params?.update?.state === 'idle'));
    assert.ok(stopped.some(r => r.method === '$/cancel_request' && r.params.requestId === pending.id));
    assert.equal(stopped.find(f => f.id === 6).error.code, -32800);
    reopened.answer(pending.id, 'allow-once');
    await reopened.configure(8, 'permissions', 'read-only');
    assert.equal((await reopened.turn(9, 'config')).text, 'Answer deepseek-flash/high');
    await absent(join(c.cwd, 'write-stop.txt'));
    await reopened.shutdown();
  });
