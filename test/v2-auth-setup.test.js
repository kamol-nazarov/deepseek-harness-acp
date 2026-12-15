// Session setup and the sign-in offer. A client that can sign in on this
// computer hears at session/new or session/resume, where it can still offer the
// sign-in, that no session could use an account or API key. Other clients pay
// nothing for this. A test decides how each private process ends, except in the
// last test, where Harness's own account plugin signs in against a loopback
// stand-in for DeepSeek. Nothing here reads a real Harness home, opens a browser
// or sends a request to another computer.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentApp, ClientApp } from '@agentclientprotocol/sdk/experimental/v2';
import { browser, doubles, optIn } from '../fixtures/auth-client.js';
import { accountHome, key } from '../fixtures/auth-home.js';
import { approve, platform } from '../fixtures/auth-platform.js';
import { installation } from '../src/installation.js';
import { directory } from '../src/input.js';
import { admitRoute, createAuth } from '../src/v2/auth.js';

const timeout = 60_000;
const info = { name: 'auth-setup-fixture', version: 'test' };
const link = 'https://platform.deepseek.com/dsh/authorize?id=synthetic';
const approval = { DSH_ACP_ALLOW_API_KEY: '1' };
const signIn = { code: -32000, message: /Sign in with DeepSeek to start a session/ };
const signedOut = { code: -32000, message: /signed out.*DSH_ACP_ALLOW_API_KEY=1/ };
// What a session does once it bills the account. Afterwards the home is account-only.
const useAccount = box => admitRoute(installation(), 'deepseek-account', box.env);

// Waits for the agent's side to get somewhere.
async function until(condition) {
  const end = performance.now() + 10_000;
  while (!condition()) {
    assert.ok(performance.now() < end, 'Timed out: ' + condition);
    await delay(5);
  }
}

// Account handling with sessions that check it first, as src/v2/agent.js uses
// it. A session here is only a note that its setup got past the check.
async function connect(box, { env, capabilities = browser, start, visit = () => 'decline' } = {}) {
  const app = new AgentApp();
  const auth = createAuth(app, { env: { ...box.env, ...env }, start });
  const setups = [];
  app.onRequest('initialize', ({ params }) => {
    const { auth: status, authMethods } = auth.initialize(installation(), params.capabilities);
    return { protocolVersion: 2, info, capabilities: { auth: status }, authMethods };
  });
  const setup = method => async ({ params, signal }) => {
    const cwd = directory(params.cwd);
    const waiting = auth.beforeSession({ cwd, signal });
    const entry = { method, checked: waiting !== undefined };
    setups.push(entry);
    try {
      await waiting;
      entry.result = 'started';
    } catch (error) {
      entry.result = error.code;
      throw error;
    } finally {
      entry.at = performance.now();
    }
    return method === 'session/new' ? { sessionId: randomUUID() } : {};
  };
  app.onRequest('session/new', setup('session/new'));
  app.onRequest('session/resume', setup('session/resume'));

  const wire = [];
  const tap = from => new TransformStream({ transform(message, out) {
    wire.push({ from, ...message });
    out.enqueue(message);
  } });
  const [inbound, outbound] = [tap('client'), tap('agent')];
  const agent = app.connect({ readable: inbound.readable, writable: outbound.writable });
  const client = new ClientApp();
  client.onRequest('elicitation/create', async ({ params, signal }) => ({ action: await visit(params, signal) }));
  client.onNotification('elicitation/complete', () => {});
  client.onNotification('auth/status_update', () => {});
  const connection = client.connect({ readable: outbound.readable, writable: inbound.writable });

  let closing;
  const close = () => closing ??= (async () => {
    connection.close();
    agent.close();
    await auth.dispose();
  })();
  box.closing.push(close);

  const call = (method, params = {}, options) => connection.agent.request(method, params, options);
  const workspace = dirname(box.home);
  const init = await call('initialize', { protocolVersion: 2, info, capabilities });
  return {
    init, wire, setups, call, close,
    create: ({ cwd = workspace, ...options } = {}) => call('session/new', { cwd }, options),
    resume: ({ cwd = workspace, ...options } = {}) => call('session/resume', { sessionId: randomUUID(), cwd }, options),
    login: options => call('auth/login', { methodId: 'deepseek-account' }, options),
    started: () => setups.filter(entry => entry.result === 'started').map(entry => entry.method),
    asked: () => wire.filter(message => message.method === 'elicitation/create'),
  };
}

// A workspace whose .env file Harness would read. The check never sees it.
async function withEnvFile(box) {
  const cwd = join(dirname(box.home), 'workspace');
  await mkdir(cwd);
  await writeFile(join(cwd, '.env'), '# Synthetic workspace settings\n');
  return cwd;
}

test('setup costs nothing and asks nothing unless this client can sign in here', { timeout }, async t => {
  const box = await accountHome(t);
  const { start, started } = doubles({ status: host => host.finish({ account: false, apiKey: false }) });
  for (const [env, capabilities] of [
    [{}, browser],
    [{ DSH_ACP_ACCOUNT_AUTH: 'true' }, browser],
    [optIn, {}],
    [optIn, { elicitation: { form: {} } }],
    [{ ...optIn, SSH_CONNECTION: '192.0.2.1 50000 192.0.2.2 22' }, browser],
    [{ ...optIn, SSH_TTY: '/dev/pts/1' }, browser],
  ]) {
    const client = await connect(box, { env, capabilities, start });
    assert.deepEqual(client.init.authMethods, []);
    for (let round = 0; round < 2; round++) {
      assert.ok((await client.create()).sessionId);
      assert.deepEqual(await client.resume(), {});
    }
    // Nothing to wait for, so discovery can answer before an immediate EOF.
    assert.deepEqual(client.setups.map(({ checked }) => checked), [false, false, false, false]);
    await client.close();
  }
  assert.equal(started.length, 0);
  assert.deepEqual(await box.files(), {});
});

test('a client that can sign in hears at setup that no session could use an account or API key',
  { timeout }, async t => {
    for (const [flags, used, refused] of [
      [{ account: false, apiKey: false }, false, signIn],
      [{ account: false, apiKey: false }, true, signIn],
      [{ account: false, apiKey: true }, true, signedOut],
    ]) {
      const box = await accountHome(t);
      if (used) useAccount(box);
      const before = await box.files();
      let hold = true;
      const { start, ran } = doubles({ status: host => { if (!hold) host.finish(flags); } });
      const client = await connect(box, { env: optIn, start });
      // Sessions that start together share one check.
      const batch = Promise.allSettled([client.create(), client.create(), client.resume()]);
      await until(() => client.setups.length === 3);
      hold = false;
      ran('status')[0].finish(flags);
      const results = await batch;
      assert.equal(ran('status').length, 1);
      for (const { status, reason } of results) {
        assert.equal(status, 'rejected');
        assert.equal(reason.code, refused.code);
        assert.match(reason.message, refused.message);
        // Nobody is asked to type a secret anywhere.
        if (refused === signIn) assert.doesNotMatch(reason.message, /key|token|password|secret/i);
      }
      // A later session checks again.
      await assert.rejects(client.create(), refused);
      await assert.rejects(client.resume(), refused);
      assert.equal(ran('status').length, 3);

      // The client decides about the sign-in. Billing stays as it was.
      assert.deepEqual([client.started(), ran('sign-in').length, client.asked()], [[], 0, []]);
      assert.deepEqual(await box.files(), before);
    }
  });

test('an account, an API key that sessions may bill, an unclear check or a workspace .env lets the session start',
  { timeout }, async t => {
    const noKey = { account: false, apiKey: false };
    for (const [end, used, env, dotenv, refused] of [
      [host => host.finish({ account: true, apiKey: false }), false, {}, false],
      [host => host.finish({ account: true, apiKey: true }), true, {}, false],
      [host => host.finish({ account: false, apiKey: true }), false, {}, false],
      [host => host.finish({ account: false, apiKey: true }), true, approval, false],
      // A customized setup, or Harness failing for any other reason.
      [host => host.crash(), true, {}, false],
      // A slow answer still counts.
      [host => setTimeout(() => host.finish({ account: true, apiKey: false }), 1_000), true, {}, false],
      [host => setTimeout(() => host.finish(noKey), 1_000), true, {}, false, signIn],
      // Harness would read a key from the workspace, unless the home is account-only.
      [host => host.finish(noKey), false, {}, true],
      [host => host.finish(noKey), true, approval, true],
      [host => host.finish(noKey), true, {}, true, signIn],
      [host => host.finish({ account: false, apiKey: true }), true, {}, true, signedOut],
    ]) {
      const box = await accountHome(t);
      if (used) useAccount(box);
      const cwd = dotenv ? await withEnvFile(box) : dirname(box.home);
      const { start, ran } = doubles({ status: end });
      const client = await connect(box, { env: { ...optIn, ...env }, start });
      if (refused) {
        await assert.rejects(client.create({ cwd }), refused);
        await assert.rejects(client.resume({ cwd }), refused);
      } else {
        assert.ok((await client.create({ cwd })).sessionId);
        assert.deepEqual(await client.resume({ cwd }), {});
      }
      assert.deepEqual(client.setups.map(({ checked }) => checked), [true, true]);
      assert.equal(ran('status').length, 2);
    }
  });

test('a check that takes too long lets the session start, and its late answer changes nothing', { timeout }, async t => {
  const box = await accountHome(t);
  let hold = true;
  const { start, ran } = doubles({ status: host => { if (!hold) host.finish({ account: false, apiKey: false }); } });
  const client = await connect(box, { env: optIn, start });
  const asked = performance.now();
  const [created] = await Promise.all([client.create(), client.resume()]);
  const waited = performance.now() - asked;
  assert.ok(created.sessionId);
  assert.ok(waited < 8_000, 'Waited ' + waited + ' ms');
  assert.equal(ran('status').length, 1);

  hold = false;
  ran('status')[0].finish({ account: false, apiKey: false });
  await delay(50);
  assert.deepEqual(client.started(), ['session/new', 'session/resume']);
  await assert.rejects(client.create(), signIn);
  assert.equal(ran('status').length, 2);
});

test('the retry after a sign-in finds the account, even while a check from before it is still running',
  { timeout }, async t => {
    const box = await accountHome(t);
    let account = false, hold = false;
    const { start, ran } = doubles({
      status: host => { if (!hold) host.finish({ account, apiKey: false }); },
      'sign-in': host => host.open(link),
    });
    const client = await connect(box, { env: optIn, start, visit: () => 'accept' });
    await assert.rejects(client.create(), signIn);

    // A status request starts a check before the sign-in. It answers afterwards.
    hold = true;
    const asking = client.call('auth/status');
    await until(() => ran('status').length === 2);
    hold = false;
    const pending = client.login();
    await until(() => client.asked().length === 1);
    account = true;
    ran('sign-in')[0].finish({ outcome: 'succeeded' });
    assert.deepEqual(await pending, {});

    // The client tries again at once.
    const retry = client.create();
    await until(() => client.setups.length === 2);
    await delay(20);
    ran('status')[1].finish({ account: false, apiKey: false });
    assert.ok((await retry).sessionId);
    assert.equal((await asking).state, 'unauthenticated');
    // One check after the sign-in serves the status update and the retry.
    assert.equal(ran('status').length, 3);
  });

test('a sign-in from another Harness app while setup waits for a check also counts', { timeout }, async t => {
  const box = await accountHome(t);
  await box.save({ apiKey: true });
  useAccount(box);
  let account = false, hold = true;
  const { start, ran } = doubles({ status: host => { if (!hold) host.finish({ account, apiKey: true }); } });
  const client = await connect(box, { env: optIn, start });
  const setup = client.create();
  await until(() => ran('status').length === 1);
  // As `dsh web` would save it.
  account = true;
  await box.save({ account: true, apiKey: true });
  await delay(500);
  hold = false;
  ran('status')[0].finish({ account: false, apiKey: true });
  assert.ok((await setup).sessionId);
  assert.equal(ran('status').length, 2);
});

test('after signing out here, the next setup asks again, and an approved API key lets it start', { timeout }, async t => {
  const box = await accountHome(t);
  let account = true;
  const { start, ran } = doubles({
    status: host => host.finish({ account, apiKey: true }),
    'sign-out'(host) {
      account = false;
      host.finish();
    },
  });
  const client = await connect(box, { env: optIn, start });
  assert.ok((await client.create()).sessionId);
  assert.deepEqual(await client.call('auth/logout'), {});
  await assert.rejects(client.create(), signedOut);
  await assert.rejects(client.resume(), signedOut);
  assert.equal(ran('sign-out').length, 1);

  const approved = await connect(box, { env: { ...optIn, ...approval }, start });
  assert.ok((await approved.create()).sessionId);
  assert.deepEqual(await approved.resume(), {});
});

test('setup goes on while a sign-in runs, because its answer could change any moment', { timeout }, async t => {
  const box = await accountHome(t);
  let hold = true;
  const { start, ran } = doubles({
    status: host => { if (!hold) host.finish({ account: false, apiKey: false }); },
    'sign-in': host => host.open(link),
  });
  const client = await connect(box, { env: optIn, start, visit: () => 'accept' });
  // This check is running when the sign-in starts.
  const early = client.create();
  await until(() => ran('status').length === 1);
  const pending = client.login();
  await until(() => client.asked().length === 1);

  // During the sign-in, setup checks nothing.
  assert.ok((await client.create()).sessionId);
  assert.equal(ran('status').length, 1);
  ran('status')[0].finish({ account: false, apiKey: false });
  assert.ok((await early).sessionId);

  hold = false;
  ran('sign-in')[0].finish({ outcome: 'expired' });
  await assert.rejects(pending, { code: -32000, message: /expired/ });
  await assert.rejects(client.create(), signIn);
  assert.deepEqual(client.setups.map(({ checked }) => checked), [true, false, true]);
});

test('a setup that is still waiting ends with its request or with the connection, and starts nothing',
  { timeout }, async t => {
    const box = await accountHome(t);
    // Harness never answers here.
    const { start, started } = doubles({});
    const client = await connect(box, { env: optIn, start });
    const abort = new AbortController();
    const asked = performance.now();
    const cancelled = client.create({ cancellationSignal: abort.signal });
    await until(() => started.length === 1);
    abort.abort();
    await assert.rejects(cancelled, { code: -32800 });
    assert.ok(performance.now() - asked < 2_000);

    const waiting = client.resume();
    await until(() => client.setups.length === 2);
    const closed = performance.now();
    await client.close();
    await assert.rejects(waiting);
    await until(() => client.setups.every(({ at }) => at));
    assert.deepEqual(client.setups.map(({ result }) => result), [-32800, -32800]);
    assert.ok(client.setups[1].at - closed < 1_000);
    await delay(100);
    assert.deepEqual(started.map(({ action }) => action), ['status']);
  });

test('after Harness signs in, the retry starts at once, and signing out asks again', { timeout }, async t => {
  const box = await accountHome(t);
  await box.save({ apiKey: true });
  useAccount(box);
  const site = await platform(box);
  const visits = [];
  const client = await connect(box, {
    env: { ...optIn, ...site.env },
    visit({ url }) {
      visits.push(approve(url));
      return 'accept';
    },
  });
  const timed = async (label, operation) => {
    const since = performance.now();
    try { return await operation(); } finally {
      t.diagnostic(label + ' ' + Math.round(performance.now() - since) + ' ms');
    }
  };
  await timed('first setup', () => assert.rejects(client.create(), signedOut));
  assert.deepEqual(await client.login(), {});
  assert.ok((await timed('retry after sign-in', () => client.create())).sessionId);
  assert.deepEqual(await timed('resume', () => client.resume()), {});

  assert.deepEqual(await client.call('auth/logout'), {});
  await timed('setup after sign-out', () => assert.rejects(client.create(), signedOut));
  await assert.rejects(client.resume(), signedOut);
  await Promise.all(visits);

  assert.equal(site.called('logout').length, 1);
  const secrets = [key, ...site.secrets()];
  assert.equal(secrets.length, 6);
  for (const secret of secrets) assert.ok(!JSON.stringify(client.wire).includes(secret));
  assert.deepEqual(site.outside, []);
});
