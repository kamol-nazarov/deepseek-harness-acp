import assert from 'node:assert/strict';
import { test } from 'node:test';
import { png } from '../fixtures/media-images.js';
import { Harness } from '../src/harness.js';
import { Session } from '../src/v2/session.js';
import { V2Turn } from '../src/v2/turn.js';

function stubPermissionQuery(t) {
  t.mock.method(Harness.prototype, 'permissions', async selection => {
    assert.equal(selection, undefined, 'opening a worker must not grant a preset');
    return { current: 'read-only', isDefault: true, full: false,
      available: ['read-only', 'workspace-write', 'danger-full-access'] };
  });
}

test('only the user append matching this enqueue receipt inserts the prompt, in either order', () => {
  for (const early of [true, false]) {
    const messages = [];
    const turn = new V2Turn({ insert(item, id) { messages.push(id); item.inserted = true; } }, {});
    const append = (id, kind = 'user', surfaceOp = 'append') => turn.event('session.event', {
      event: { type: 'user/message', surfaceOp, data: { id, source: { kind } } },
    });
    append('previous');
    append('own', 'runtime-context');
    append('own', 'user', 'replace');
    assert.deepEqual(messages, []);
    if (early) append('own');
    assert.deepEqual(messages, []);
    turn.receipt('own');
    assert.deepEqual(messages, early ? ['own'] : []);
    append('different');
    append('own');
    append('own');
    assert.deepEqual(messages, ['own']);
  }
});

test('a lost worker can never leave the session running after a permission, plan review or form', async () => {
  for (const kind of ['permission', 'plan', 'form']) {
    for (const duringDrain of [false, true]) {
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const states = [];
      const question = { id: 'q', question: 'Which file?', options: [{ label: 'A' }, { label: 'B' }] };
      const tool = { toolCallId: 'call:1', status: 'in_progress', rawInput: { questions: [question] },
        name: { permission: 'write', plan: 'exit_plan_mode', form: 'ask_user_question' }[kind] };
      const session = {
        sessionId: 'fixture', state: state => states.push(state),
        transcript: {
          call: () => tool, snapshot: () => [{ sessionUpdate: 'tool_call_update', ...tool }], finish() {},
        },
        async drain() {
          if (duringDrain) { entered.resolve(); await release.promise; }
        },
        client: {
          initialized: Promise.resolve({ request: { capabilities: { elicitation: { form: {} } } } }),
          async request(method, params, { cancellationSignal }) {
            entered.resolve();
            await new Promise(resolve => cancellationSignal.addEventListener('abort', resolve, { once: true }));
            throw new Error('cancelled');
          },
        },
      };
      const turn = new V2Turn(session, { inserted: true });
      let waiting;
      if (kind === 'permission') {
        const data = { id: '1', callId: 'call', toolName: tool.name };
        turn.event('session.event', { event: { type: 'approval/asked', data } });
        waiting = turn.permission(data);
      } else {
        const intent = { kind: 'plan-review', callId: 'call', approve: 'A' };
        waiting = turn.question({ requestId: '1', questions: [kind === 'form' ? question : { ...question, intent }] });
      }
      await entered.promise;
      assert.equal(turn.finish(new Error('worker closed')).stopReason, 'error');
      session.state('idle');
      release.resolve();
      assert.deepEqual(await waiting, kind === 'permission' ? { outcome: 'cancelled' } : { cancelled: true });
      assert.deepEqual(states, ['requires_action', 'idle'], kind);
    }
  }
});

test('a partially applied resume retires the worker and preserves the last accepted setup', async t => {
  stubPermissionQuery(t);
  const original = { servers: [{ name: 'old-server' }], additionalDirectories: ['old-root'],
    systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'old-instruction' }] } };
  const replacement = { servers: [], additionalDirectories: [], systemPrompt: undefined };
  const workers = [], closed = [], updates = [];
  const stub = (method, fn) => t.mock.method(Harness.prototype, method, fn);
  t.mock.getter(Harness.prototype, 'usable', function () { return !closed.includes(this); });
  stub('prepare', async function (resume, config, servers, additionalDirectories, systemPrompt) {
    workers.push({ worker: this, setup: { servers, additionalDirectories, systemPrompt } });
    return 0;
  });
  stub('title', async () => ({ title: null }));
  stub('configure', async () => { throw new Error('private setup diagnostic'); });
  stub('close', async function () { closed.push(this); });
  const client = { initialized: Promise.resolve({ request: {} }), async notify(_, message) { updates.push(message); } };
  // No manifest is supplied, so the stub cannot launch a real worker.
  const session = new Session({ sessionId: 'fixture', cwd: process.cwd(), client, setup: original });
  await session.open();
  await assert.rejects(session.resume(replacement, true), {
    code: -32603, message: 'Harness could not apply the session setup.',
  });
  await session.drain();
  assert.deepEqual(updates, []);
  assert.deepEqual(session.info().additionalDirectories, original.additionalDirectories);
  assert.deepEqual(closed, [workers[0].worker]);
  await session.open();
  assert.notEqual(workers[1].worker, workers[0].worker);
  assert.deepEqual(workers.map(w => w.setup), [original, original]);
  await session.close();
});

test('only T3 gets extra context for a sandbox escalation, and a full access request is a warning', async t => {
  stubPermissionQuery(t);
  // No real permission or shell. Supply the two reason formats produced by
  // the installed Harness sandbox to an isolated session with a stub worker.
  t.mock.method(Harness.prototype, 'prepare', async () => 0);
  t.mock.method(Harness.prototype, 'title', async () => ({ title: null }));
  const reason = 'escalate sandbox to danger-full-access on test-host in test-dir: Synthetic only';
  const write = 'escalate sandbox to workspace-write: Synthetic only';
  for (const name of ['t3-code', 'another-client']) {
    const messages = [];
    const client = { initialized: Promise.resolve({ request: { info: { name } } }),
      async notify(_, { update }) { messages.push(update); } };
    const session = new Session({ sessionId: 'fixture', cwd: process.cwd(), client });
    await session.open();
    session.sandboxNotice('Any other approval reason');
    session.sandboxNotice('escalate sandbox to workspace-write-invalid: Unknown');
    session.sandboxNotice(write);
    session.sandboxNotice(reason);
    await session.close();
    assert.deepEqual(messages, name === 't3-code' ? [
      { sessionUpdate: 'notice', title: 'Harness requests workspace write access', severity: 'info', description: write },
      { sessionUpdate: 'notice', title: 'Harness requests full access', severity: 'warning', description: reason },
    ] : []);
  }
});

test('an image that Harness is decoding keeps its vision model through the first step', async t => {
  stubPermissionQuery(t);
  // Stop exactly between SDK submission and the first committed user message.
  // No installation manifest is supplied, so the stub cannot launch a worker.
  const decoding = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const events = [];
  const stub = (method, fn) => t.mock.method(Harness.prototype, method, fn);
  t.mock.getter(Harness.prototype, 'usable', () => true);
  stub('prepare', async () => 0);
  stub('title', async () => ({ title: null }));
  stub('inputModalities', async () => ['image', 'text']);
  stub('configure', async ({ model }) => events.push(model));
  stub('run', async (turn, blocks) => {
    assert.equal(blocks[0].type, 'image');
    decoding.resolve();
    await proceed.promise;
    turn.receipt('accepted');
    turn.event('session.event', { event: { seq: 1, type: 'user/message', surfaceOp: 'append',
      data: { id: 'accepted', source: { kind: 'user' } } } });
    events.push('inserted');
    turn.event('session.event', { event: { seq: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } } });
  });
  const index = { save() {}, remember() {}, release() {} };
  const client = { initialized: Promise.resolve({ request: {} }), async notify() {} };
  const session = new Session({ sessionId: 'fixture', cwd: process.cwd(), client, index: () => index });
  const prompt = [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }];
  const pending = session.prompt({ prompt }, new AbortController().signal);
  await Promise.race([decoding.promise, pending]);
  const change = session.configure({ configId: 'model', type: 'id', value: 'deepseek-v4-pro' });
  await new Promise(resolve => setImmediate(resolve));
  proceed.resolve();
  assert.deepEqual(await pending, { messageId: 'accepted' });
  await change;
  await session.close();
  assert.deepEqual(events, ['inserted', 'deepseek-v4-pro']);
});
