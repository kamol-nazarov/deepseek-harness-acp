// Account status, sign-in and sign-out. In the first half a test decides how
// each private process ends. The second half runs Harness's own account plugin
// against a loopback stand-in for DeepSeek. Nothing here reads a real Harness
// home, opens a browser or sends a request to another computer.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { utimes } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { browser, connect, doubles, optIn } from '../fixtures/auth-client.js';
import { accountHome, key, token } from '../fixtures/auth-home.js';
import { approve, platform } from '../fixtures/auth-platform.js';
import { start as startV1 } from '../fixtures/client.js';
import { installation } from '../src/installation.js';
import { admitRoute } from '../src/v2/auth.js';
import { startHost } from '../src/v2/auth/host.js';

const timeout = 60_000;
const link = 'https://platform.deepseek.com/dsh/authorize?id=synthetic';
const note = 'deepseek-harness-acp/account-only';
const approval = { DSH_ACP_ALLOW_API_KEY: '1' };
const update = message => message.method === 'auth/status_update';
const prompt = message => message.method === 'elicitation/create';
const active = ({ accounts }) => accounts.map(({ label, active }) => [label, active]);
const useKey = (box, env) => admitRoute(installation(), 'deepseek-official', { ...box.env, ...env });
const refused = { code: -32000, message: /signed out.*DSH_ACP_ALLOW_API_KEY=1/ };

test('sign-in is offered only after opt-in, to a client that can open a link on this computer', { timeout }, async t => {
  const box = await accountHome(t);
  const { start, started, ran } = doubles({ status: host => host.finish({ account: false, apiKey: false }) });
  for (const [env, capabilities] of [
    [{}, browser],
    [{ DSH_ACP_ACCOUNT_AUTH: 'true' }, browser],
    [optIn, {}],
    [optIn, { elicitation: { form: {} } }],
    [{ ...optIn, SSH_CONNECTION: '192.0.2.1 50000 192.0.2.2 22' }, browser],
  ]) {
    const { init, call, login } = await connect(box, { env, capabilities, start });
    assert.deepEqual([init.capabilities.auth, init.authMethods], [{ status: {} }, []]);
    await assert.rejects(login(), { code: -32601 });
    await assert.rejects(call('auth/logout'), { code: -32601 });
  }
  assert.equal(started.length, 0);

  const { init, call } = await connect(box, { env: optIn, start });
  assert.deepEqual(init.capabilities.auth, { status: {} });
  assert.deepEqual(init.authMethods.map(({ type, methodId }) => [type, methodId]), [['agent', 'deepseek-account']]);
  await assert.rejects(call('auth/login', { methodId: 'api-key' }), { code: -32602 });
  assert.equal(ran('sign-in').length, 0);
  assert.deepEqual(await box.files(), {});
});

test('status names the route that gets billed', { timeout }, async t => {
  const [account, apiKey] = ['DeepSeek account', 'DeepSeek API key'];
  for (const [flags, used, env, state, accounts] of [
    [{ account: false, apiKey: false }, false, {}, 'unauthenticated', []],
    [{ account: true, apiKey: false }, false, {}, 'authenticated', [[account, true]]],
    [{ account: true, apiKey: true }, true, {}, 'authenticated', [[account, true], [apiKey, false]]],
    [{ account: false, apiKey: true }, false, {}, 'authenticated', [[apiKey, true]]],
    [{ account: false, apiKey: true }, true, {}, 'unauthenticated', [[apiKey, false]]],
    [{ account: false, apiKey: true }, true, approval, 'authenticated', [[apiKey, true]]],
  ]) {
    const box = await accountHome(t);
    if (used) admitRoute(installation(), 'deepseek-account', box.env);
    const { call } = await connect(box, { env, ...doubles({ status: host => host.finish(flags) }) });
    const status = await call('auth/status');
    assert.deepEqual([status.state, active(status)], [state, accounts]);
    assert.equal(/ALLOW_API_KEY/.test(JSON.stringify(status)), used && state === 'unauthenticated');
  }
});

test('a slow check answers unknown at first, and the client hears the result once', { timeout }, async t => {
  const box = await accountHome(t);
  let end;
  const { start, started } = doubles({ status: host => end?.(host) });
  const { call, sent, updates } = await connect(box, { start });
  const asked = performance.now();
  assert.deepEqual(await Promise.all([call('auth/status'), call('auth/status')]), [{ state: 'unknown' }, { state: 'unknown' }]);
  assert.ok(performance.now() - asked < 4_000);
  assert.equal(started.length, 1);

  started[0].finish({ account: true, apiKey: false });
  assert.equal((await sent(update)).params.state, 'authenticated');
  end = host => host.finish({ account: true, apiKey: false });
  assert.equal((await call('auth/status')).state, 'authenticated');
  end = host => host.crash();
  assert.deepEqual(await call('auth/status'), { state: 'unknown' });
  assert.equal(updates().length, 1);
});

test('sign-in gives the client a link, waits for Harness and then reports the account', { timeout }, async t => {
  const box = await accountHome(t);
  let account = false;
  const { start, ran } = doubles({
    status: host => host.finish({ account, apiKey: true }),
    'sign-in': host => host.open(link),
  });
  const { wire, call, login, sent } = await connect(box, { env: optIn, start, visit: () => 'accept' });
  assert.deepEqual(active(await call('auth/status')), [['DeepSeek API key', true]]);

  const pending = login();
  const { id, params } = await sent(prompt);
  const { message, elicitationId, ...rest } = params;
  assert.deepEqual(rest, { mode: 'url', url: link, requestId: wire.find(m => m.method === 'auth/login').id });
  assert.match(message, /other apps.*account instead of a saved API key/);
  // The user agreed to open the page. They have not signed in yet.
  await sent(m => m.from === 'client' && m.id === id && m.result?.action === 'accept');
  assert.equal(await Promise.race([pending, delay(50, 'waiting')]), 'waiting');

  account = true;
  ran('sign-in')[0].finish({ outcome: 'succeeded' });
  assert.deepEqual(await pending, {});
  assert.equal(ran('sign-in')[0].cancels, 0);
  assert.deepEqual((await sent(m => m.method === 'elicitation/complete')).params, { elicitationId });
  assert.deepEqual(active((await sent(update)).params), [['DeepSeek account', true], ['DeepSeek API key', false]]);
  assert.throws(() => useKey(box), refused);
});

test('a failed sign-in leaves the billing route as it was and keeps Harness diagnostics private', { timeout }, async t => {
  const declined = /Sign-in was cancelled/;
  const incomplete = /could not complete the sign-in.*dsh web/;
  for (const [visit, end, message] of [
    [() => 'decline', undefined, declined],
    [() => 'cancel', undefined, declined],
    [() => 'an answer from a later version', undefined, declined],
    [() => { throw new Error('No browser'); }, undefined, declined],
    [() => 'accept', host => host.finish({ outcome: 'expired' }), /expired/],
    [() => 'accept', host => host.finish({ outcome: 'failed' }), incomplete],
    [() => 'accept', host => host.crash(), incomplete],
  ]) {
    for (const used of [false, true]) {
      const box = await accountHome(t);
      if (used) admitRoute(installation(), 'deepseek-account', box.env);
      const before = await box.files();
      const { start, ran } = doubles({
        status: host => host.finish({ account: false, apiKey: true }),
        'sign-in': host => host.open(link),
      });
      const { wire, call, login, sent, updates } = await connect(box, { env: optIn, start, visit });
      const { state } = await call('auth/status');
      assert.equal(state, used ? 'unauthenticated' : 'authenticated');
      const pending = login();
      await sent(prompt);
      end?.(ran('sign-in')[0]);
      await assert.rejects(pending, { code: -32000, message });
      assert.equal(ran('sign-in')[0].cancels, end ? 0 : 1);

      if (used) assert.throws(() => useKey(box), refused);
      else useKey(box);
      assert.equal((await call('auth/status')).state, state);
      assert.deepEqual([updates(), await box.files()], [[], before]);
      assert.ok(!JSON.stringify(wire).includes('private-test-detail'));
    }
  }
});

test('cancelling sign-in withdraws the link first, and a sign-in that Harness already saved still counts', { timeout }, async t => {
  const visit = async (_, signal) => {
    if (!signal.aborted) await once(signal, 'abort');
    return 'cancel';
  };
  for (const saved of [false, true]) {
    const box = await accountHome(t);
    const { start, ran } = doubles({
      status: host => host.finish({ account: saved, apiKey: false }),
      'sign-in'(host) {
        if (saved) host.cancel = () => host.finish({ outcome: 'succeeded' });
        host.open(link);
      },
    });
    const { wire, login, sent } = await connect(box, { env: optIn, start, visit });
    const abort = new AbortController();
    const pending = login({ cancellationSignal: abort.signal });
    const { id } = await sent(prompt);
    abort.abort();
    if (saved) assert.deepEqual(await pending, {});
    else await assert.rejects(pending, { code: -32800 });
    assert.equal(note in await box.files(), saved);
    assert.equal(ran('sign-in').length, 1);

    const request = wire.find(m => m.method === 'auth/login').id;
    const agent = wire.filter(m => m.from === 'agent');
    const withdrawn = agent.findIndex(m => m.method === '$/cancel_request' && m.params.requestId === id);
    const ended = agent.findIndex(m => !m.method && m.id === request);
    assert.ok(withdrawn >= 0 && withdrawn < ended, JSON.stringify(agent));
  }
});

test('only one sign-in or sign-out runs at a time', { timeout }, async t => {
  const box = await accountHome(t);
  const { start, ran } = doubles({
    status: host => host.finish({ account: true, apiKey: false }),
    'sign-in': host => host.open(link),
    'sign-out': host => host.finish(),
  });
  const { call, login, sent } = await connect(box, { env: optIn, start, visit: () => 'accept' });
  const pending = login();
  await sent(prompt);
  await assert.rejects(login(), { code: -32600, message: /still running/ });
  await assert.rejects(call('auth/logout'), { code: -32600, message: /still running/ });
  assert.deepEqual(await box.files(), {});
  assert.deepEqual([ran('sign-in').length, ran('sign-in')[0].cancels, ran('sign-out').length], [1, 0, 0]);
  ran('sign-in')[0].finish({ outcome: 'succeeded' });
  await pending;
  assert.deepEqual(await call('auth/logout'), {});
});

test('signing out never moves sessions to the API key, even if it fails halfway', { timeout }, async t => {
  for (const end of ['finish', 'crash']) {
    const box = await accountHome(t);
    let account = true, noted;
    const { start } = doubles({
      status: host => host.finish({ account, apiKey: true }),
      'sign-out'(host) {
        noted = existsSync(join(box.home, note));
        account = false;
        host[end]();
      },
    });
    const { call, sent } = await connect(box, { env: optIn, start });
    assert.equal((await call('auth/status')).state, 'authenticated');
    useKey(box);
    if (end === 'finish') assert.deepEqual(await call('auth/logout'), {});
    else await assert.rejects(call('auth/logout'), { code: -32603, message: /could not sign out.*dsh web/ });
    assert.equal(noted, true);

    // Clients such as T3 Code sign out from a process of their own, so the
    // next session asks on another connection.
    const { params } = await sent(update);
    assert.deepEqual([params.state, active(params)], ['unauthenticated', [['DeepSeek API key', false]]]);
    assert.throws(() => useKey(box), refused);
    useKey(box, approval);
    admitRoute(installation(), 'deepseek-account', box.env);
    assert.throws(() => useKey(box), refused);
  }
});

test('closing the connection ends the private processes and starts no more', { timeout }, async t => {
  const box = await accountHome(t);
  const { start, started } = doubles({ 'sign-in': host => host.open(link) });
  const { call, close, login, sent } = await connect(box, { env: optIn, start, visit: () => 'accept' });
  const pending = Promise.allSettled([call('auth/status'), login()]);
  await sent(prompt);
  await close();
  assert.deepEqual((await pending).map(({ status }) => status), ['rejected', 'rejected']);
  await Promise.all(started.map(host => host.closed));
  await delay(50);
  assert.deepEqual(started.map(host => host.action), ['status', 'sign-in']);
});

test('Harness reports what it has saved, and asking changes nothing', { timeout }, async t => {
  for (const [prepare, env, expected] of [
    [() => {}, {}, ['unauthenticated', []]],
    [() => {}, { DEEPSEEK_API_KEY: key }, ['authenticated', [['DeepSeek API key', true]]]],
    [box => box.save({ apiKey: true }), {}, ['authenticated', [['DeepSeek API key', true]]]],
    [box => box.save({ account: true, apiKey: true }), {},
      ['authenticated', [['DeepSeek account', true], ['DeepSeek API key', false]]]],
    // Mounting the account plugin would delete this one.
    [box => box.save({ account: true, issuer: 'https://staging.example.com' }), {},
      ['authenticated', [['DeepSeek account', true]]]],
    [box => box.patch([{ id: 'llm-deepseek', disabled: true }]), {}, ['unknown']],
    [box => box.write('.credentials.yaml', 'version: 9\n'), {}, ['unknown']],
  ]) {
    const box = await accountHome(t);
    await prepare(box);
    const before = [existsSync(box.home), await box.files()];
    const { wire, call, close } = await connect(box, { env });
    const status = await call('auth/status');
    assert.deepEqual([status.state, ...(status.accounts ? [active(status)] : [])], expected);
    await close();
    assert.deepEqual([existsSync(box.home), await box.files()], before);
    for (const secret of [key, token]) assert.ok(!JSON.stringify(wire).includes(secret));
  }
});

test('a sign-in from another Harness app reaches the client after a single check', { timeout }, async t => {
  const box = await accountHome(t);
  await box.save({ apiKey: true });
  // Windows notes a new access time when the check reads this file. That must
  // not look like a change.
  await utimes(join(box.home, '.credentials.yaml'), 0, new Date());
  let checks = 0;
  const { call, sent } = await connect(box, { start(...args) {
    checks++;
    return startHost(...args);
  } });
  assert.deepEqual(active(await call('auth/status')), [['DeepSeek API key', true]]);
  await delay(500);
  assert.equal(checks, 1);
  await box.save({ account: true, apiKey: true });
  assert.deepEqual(active((await sent(update)).params), [['DeepSeek account', true], ['DeepSeek API key', false]]);
  await delay(500);
  assert.equal(checks, 2);
});

test('Harness signs in through the browser and out again, and ACP never carries a secret', { timeout }, async t => {
  const box = await accountHome(t);
  await box.save({ apiKey: true });
  const site = await platform(box);
  let visited;
  const { wire, call, login } = await connect(box, {
    env: { ...optIn, ...site.env },
    visit({ url }) {
      visited = approve(url);
      return 'accept';
    },
  });
  assert.deepEqual(await login(), {});
  // Harness's process ends right after the sign-in. The browser must still get
  // its way back to DeepSeek.
  assert.deepEqual((await visited).map(({ status, url }) => [status, url.split('?')[0]]), [
    [302, site.origin + '/dsh/authorize'], [302, site.callback()], [200, site.origin + '/dsh/authorized'],
  ]);
  const saved = (await box.files())['.credentials.yaml'];
  assert.ok(saved.includes(token) && saved.includes(key));
  assert.deepEqual(active(await call('auth/status')), [['DeepSeek account', true], ['DeepSeek API key', false]]);

  assert.deepEqual(await call('auth/logout'), {});
  assert.deepEqual(site.called('logout').map(call => call.token), [token]);
  const left = (await box.files())['.credentials.yaml'];
  assert.ok(!left.includes(token) && left.includes(key));
  assert.equal((await call('auth/status')).state, 'unauthenticated');
  assert.throws(() => useKey(box), refused);
  assert.deepEqual(await call('auth/logout'), {});

  const secrets = [key, ...site.secrets()];
  assert.equal(secrets.length, 6);
  for (const secret of secrets) assert.ok(!JSON.stringify(wire).includes(secret));
  assert.deepEqual(site.outside, []);
});

test('a sign-in that cannot reach DeepSeek changes nothing', { timeout }, async t => {
  const box = await accountHome(t);
  await box.save({ apiKey: true });
  const site = await platform(box);
  site.down = true;
  const { call, login } = await connect(box, { env: { ...optIn, ...site.env } });
  const saved = (await box.files())['.credentials.yaml'];
  await assert.rejects(login(), { code: -32000, message: /could not complete the sign-in/ });
  const files = await box.files();
  assert.deepEqual([files['.credentials.yaml'], files[note]], [saved, undefined]);
  assert.deepEqual(active(await call('auth/status')), [['DeepSeek API key', true]]);
  useKey(box);
});

test('cancelling stops Harness before it saves anything', { timeout }, async t => {
  const box = await accountHome(t);
  const site = await platform(box);
  const abort = new AbortController();
  const { close, login } = await connect(box, {
    env: { ...optIn, ...site.env },
    async visit(_, signal) {
      abort.abort();
      if (!signal.aborted) await once(signal, 'abort');
      return 'cancel';
    },
  });
  await assert.rejects(login({ cancellationSignal: abort.signal }), { code: -32800 });
  await close();
  assert.equal(site.called('auth_cancel').length, 1);
  await assert.rejects(fetch(site.callback()));
  const files = await box.files();
  assert.deepEqual([files['.credentials.yaml'], files[note]], [undefined, undefined]);
  assert.deepEqual(site.outside, []);
});

test('Harness does not outlive the adapter', { timeout }, async t => {
  const box = await accountHome(t);
  const site = await platform(box);
  const child = fork(new URL('../src/v2/auth/child.js', import.meta.url), [installation(), 'sign-in'], {
    env: { ...box.env, ...site.env }, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
  });
  box.closing.push(() => { child.kill(); });
  await once(child, 'message');
  // Without the one-time state from DeepSeek, Harness turns the request down.
  assert.equal((await fetch(site.callback())).status, 400);
  // The connection also breaks when the adapter gets killed. Windows would then
  // end this process anyway, but other systems leave it running.
  child.disconnect();
  await once(child, 'exit', { signal: AbortSignal.timeout(5_000) });
  await assert.rejects(fetch(site.callback()));
});

test('the whole adapter signs in and out, and then bills the API key only with approval', { timeout }, async t => {
  const box = await accountHome(t);
  await box.save({ apiKey: true });
  const site = await platform(box);
  // T3 Code also starts a process for each of these steps.
  const adapter = env => connect(box, {
    stdio: true, env: { ...optIn, ...site.env, ...env },
    visit({ url }) {
      void approve(url);
      return 'accept';
    },
  });
  const cwd = dirname(box.home);
  const ask = async ({ call }) => {
    const { sessionId } = await call('session/new', { cwd });
    return { sessionId, ...await call('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Hello' }] }) };
  };

  let client = await adapter();
  assert.deepEqual(client.init.capabilities.auth?.status, {}, 'The adapter must support auth/status');
  assert.deepEqual(await client.login(), {});
  await client.close();

  client = await adapter();
  assert.deepEqual(active(await client.call('auth/status')), [['DeepSeek account', true], ['DeepSeek API key', false]]);
  assert.deepEqual(await client.call('auth/logout'), {});
  await client.close();

  // The client hears it while it sets up the session, where T3 Code offers the
  // sign-in. Its retry finds the account at once, and signing out asks again.
  client = await adapter();
  await assert.rejects(client.call('session/new', { cwd }), refused);
  assert.deepEqual(await client.login(), {});
  assert.ok((await client.call('session/new', { cwd })).sessionId);
  assert.deepEqual(await client.call('auth/logout'), {});
  await assert.rejects(client.call('session/new', { cwd }), refused);
  await client.close();
  assert.deepEqual(site.called('messages'), []);

  client = await adapter(approval);
  const { sessionId, messageId } = await ask(client);
  assert.ok(messageId);
  await client.sent(m => m.params?.update?.state === 'idle');
  assert.equal(site.called('messages')[0].key, key);
  await client.close();

  // Without the approval, resuming that session asks for the account as well.
  const billed = site.called('messages').length;
  client = await adapter();
  await assert.rejects(client.call('session/resume', { sessionId, cwd }), refused);
  await client.close();
  assert.equal(site.called('messages').length, billed);
  assert.deepEqual(site.outside, []);

  // ACP v1 starts the same worker.
  const v1 = await startV1(t);
  admitRoute(installation(), 'deepseek-account', { DSH_HOME: v1.home });
  v1.prompt(2, 'Hello');
  const { error } = await v1.next();
  assert.equal(error.code, -32000);
  assert.match(error.message, refused.message);
});
