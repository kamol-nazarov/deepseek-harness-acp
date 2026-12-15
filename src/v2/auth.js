// Account status, sign-in and sign-out for ACP v2. Harness does all of the
// work in a private process. This module sees presence flags, a public link
// and an outcome. It never receives a key, token, code or password.
import { randomUUID } from 'node:crypto';
import { existsSync, statSync, watch } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '@agentclientprotocol/sdk/experimental/v2';
import { admitRoute, Billing, harnessHome } from './auth/billing.js';
import { startHost } from './auth/host.js';

export { admitRoute };

const keyLabel = 'DeepSeek API key';

// How long a new or resumed session waits for the account check. A slower
// check lets the session start, as it would without the sign-in offer.
const setupWait = 5_000;

const ended = signal => new Promise(resolve => {
  if (signal.aborted) resolve();
  else signal.addEventListener('abort', () => resolve(), { once: true });
});

const browserSignIn = {
  type: 'agent',
  methodId: 'deepseek-account',
  name: 'Sign in with DeepSeek',
  description: 'Opens DeepSeek in your browser. Harness saves the sign-in for every app that uses it on this computer.',
};

const failures = {
  cancelled: 'Sign-in was cancelled.',
  expired: 'The sign-in page expired. Try again.',
};

// Registers the auth handlers on a v2 AgentApp. Call initialize() while
// answering initialize, beforeSession() while setting up a session, and
// dispose() when the connection ends.
export function createAuth(app, { env = process.env, start = startHost } = {}) {
  const hosts = new Set();
  const closing = new AbortController();
  let manifest, client, checking, checkedFrom, sent, watcher;
  let methods = [], busy = false, disposed = false;
  // Account changes that this connection knows of: its own sign-in or
  // sign-out, and Harness replacing its credentials file.
  let changes = 0;

  function open(action, opened) {
    if (disposed) throw new Error('Connection closed');
    const host = start(manifest, action, { env, opened });
    hosts.add(host);
    void host.closed.then(() => hosts.delete(host));
    return host;
  }

  async function probe() {
    try {
      const host = open('status');
      observe();
      const { account, apiKey } = await host.result;
      const billed = !account && apiKey && new Billing(manifest, env).allowsKey;
      return {
        state: account || billed ? 'authenticated' : 'unauthenticated',
        accounts: [
          ...(account ? [{ label: 'DeepSeek account', description: 'Signed in through Harness', active: true }] : []),
          ...(apiKey ? [{
            label: keyLabel, active: billed,
            description: account || billed ? 'Configured in Harness' : 'Set DSH_ACP_ALLOW_API_KEY=1 to use it',
          }] : []),
        ],
      };
    } catch {
      return { state: 'unknown' };
    }
  }
  const check = () => {
    if (!checking) {
      checkedFrom = changes;
      checking = probe().finally(() => { checking = undefined; });
    }
    return checking;
  };

  async function publish(status) {
    if (disposed || isDeepStrictEqual(status, sent)) return;
    sent = status;
    await client.notify('auth/status_update', status).catch(() => {});
  }

  async function refresh() {
    // A check that is already running may have read the state before this change.
    await checking;
    await publish(await check());
  }

  // Harness replaces this file when any of its processes signs in or out. Only
  // its modification time is used here. The file is never opened.
  function observe() {
    if (watcher) return;
    const home = harnessHome(manifest, env);
    const file = '.credentials.yaml';
    const modified = () => {
      try { return statSync(join(home, file)).mtimeMs; } catch { /* Absent, or being replaced. */ }
    };
    let last = modified();
    try {
      watcher = watch(home, { persistent: false }, (_, name) => {
        if (name !== file) return;
        // On Windows a check that reads the file can raise an event as well.
        const previous = last;
        last = modified();
        if (last === previous) return;
        changes++;
        if (!busy) void refresh();
      });
      watcher.on('error', () => {
        watcher.close();
        watcher = undefined;
      });
    } catch { /* Harness has no home yet. The next check tries again. */ }
  }

  async function status() {
    const result = check();
    const known = await Promise.race([result, delay(2_000, undefined, { ref: false })]);
    if (!known) void result.then(publish);
    return sent = known ?? { state: 'unknown' };
  }

  // Sign-in and sign-out change one shared account, so run them one at a time
  // and report the new status after the request has been answered.
  async function exclusive(method, operation) {
    if (!methods.length) throw RequestError.methodNotFound(method);
    if (busy) throw RequestError.invalidRequest(undefined, 'Another sign-in or sign-out is still running.');
    busy = true;
    try { return await operation(); } finally {
      busy = false;
      changes++;
      void refresh();
    }
  }

  // The answer of a check that started after the last change this connection
  // knows of, or nothing once `signal` aborts.
  async function current(signal) {
    for (;;) {
      // A check that is already running may have read the state before a change.
      while (checking && checkedFrom !== changes) await checking;
      if (signal.aborted) return;
      const from = changes;
      const status = await check();
      if (signal.aborted) return;
      if (from === changes) return status;
    }
  }

  // A session bills the account, or an API key that it may use. A client that
  // can sign in here hears before the session starts that it has neither, and
  // its retry after the sign-in sees the new account.
  async function admit(cwd, signal) {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), setupWait);
    const stop = AbortSignal.any([timeout.signal, closing.signal, ...(signal ? [signal] : [])]);
    let status;
    try {
      status = await Promise.race([current(stop), ended(stop)]);
    } finally {
      clearTimeout(timer);
      timeout.abort();
    }
    if (disposed || signal?.aborted) throw RequestError.requestCancelled();
    // Without a clear answer, or while a sign-in or sign-out may change it, the
    // session starts. The worker still checks its route before any prompt.
    if (status?.state !== 'unauthenticated' || busy) return;
    if (status.accounts.some(({ label }) => label === keyLabel)) {
      // The worker's own error, while sessions may not bill this key.
      admitRoute(manifest, 'deepseek-official', env);
      return;
    }
    // Harness also reads a key from the .env file of the workspace, which the
    // check cannot see.
    if (cwd && existsSync(join(cwd, '.env')) && new Billing(manifest, env).allowsKey) return;
    throw RequestError.authRequired(undefined, 'Sign in with DeepSeek to start a session.');
  }

  async function signIn({ client, signal, requestId }) {
    const prompt = new AbortController();
    const elicitationId = randomUUID();
    let host, answered, outcome;
    const cancel = () => host.cancel();
    const ask = async url => {
      const { action } = await client.request('elicitation/create', {
        mode: 'url', requestId, elicitationId, url,
        message: 'Sign in to DeepSeek in a browser on the computer that runs this agent. Harness saves the sign-in ' +
          'there, and other apps that use Harness share it. New sessions use the account instead of a saved API key.',
      }, { cancellationSignal: prompt.signal, stopWaitingOnCancel: true }).catch(() => ({}));
      // Accepting only opens the page. Harness reports when it is done.
      if (action !== 'accept' && !prompt.signal.aborted) cancel();
    };
    try {
      host = open('sign-in', url => { answered = ask(url); });
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      ({ outcome } = await host.result);
    } catch { /* Harness diagnostics stay private. */ }
    signal.removeEventListener('abort', cancel);
    // The protocol wants the prompt withdrawn before this request ends.
    prompt.abort();
    await answered;
    if (outcome !== 'succeeded') {
      if (signal.aborted) throw RequestError.requestCancelled();
      throw RequestError.authRequired(undefined,
        failures[outcome] ?? 'Harness could not complete the sign-in. Try again or use dsh web.');
    }
    // If this fails, admitRoute records the account before any session bills it.
    try { new Billing(manifest, env).requireAccount(); } catch { /* Signed in anyway. */ }
    await client.notify('elicitation/complete', { elicitationId }).catch(() => {});
    return {};
  }

  async function signOut() {
    try {
      // Written first. Even if this process dies midway, no later session may
      // bill the API key only because the account is gone.
      new Billing(manifest, env).requireAccount();
      await open('sign-out').result;
      return {};
    } catch {
      throw RequestError.internalError(undefined, 'Harness could not sign out. Check the account in dsh web.');
    }
  }

  app.onConnect(connection => { client = connection.client; });
  app.onRequest('auth/status', status);
  app.onRequest('auth/login', context => exclusive('auth/login', () => {
    if (!methods.some(method => method.methodId === context.params.methodId)) {
      throw RequestError.invalidParams(undefined, 'Unknown sign-in method.');
    }
    return signIn(context);
  }));
  app.onRequest('auth/logout', () => exclusive('auth/logout', signOut));

  return {
    initialize(root, capabilities) {
      manifest = root;
      // Over SSH the browser runs elsewhere and cannot reach Harness's
      // loopback callback, so the flow could never finish.
      const reachable = capabilities?.elicitation?.url && !env.SSH_CONNECTION && !env.SSH_TTY;
      methods = env.DSH_ACP_ACCOUNT_AUTH === '1' && reachable ? [browserSignIn] : [];
      return { auth: { status: {} }, authMethods: methods };
    },
    // Call for session/new and session/resume once their parameters are valid,
    // before anything is set up. `cwd` is the session's workspace and `signal`
    // the request's. Returns nothing unless this connection offers sign-in.
    // Otherwise the promise rejects with -32000 if Harness has neither an
    // account nor an API key that the session may bill, so that the client can
    // sign in and try again. It rejects with -32800 once the request or the
    // connection has ended.
    beforeSession({ cwd, signal } = {}) {
      if (methods.length && !busy) return admit(cwd, signal);
    },
    async dispose() {
      disposed = true;
      closing.abort();
      watcher?.close();
      await Promise.all([...hosts].map(host => host.close()));
    },
  };
}
