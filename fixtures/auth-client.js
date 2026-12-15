// An ACP v2 client for the account tests. The SDK checks every message against
// ACP's schema.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { dirname } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { AgentApp, ClientApp, ndJsonStream } from '@agentclientprotocol/sdk/experimental/v2';
import { installation } from '../src/installation.js';
import { createAuth } from '../src/v2/auth.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const info = { name: 'auth-fixture', version: 'test' };
export const browser = { elicitation: { url: {} } };
export const optIn = { DSH_ACP_ACCOUNT_AUTH: '1' };

// An agent in this process that offers nothing but account handling.
function inProcess(stream, env, start) {
  const app = new AgentApp();
  const auth = createAuth(app, { env, start });
  app.onRequest('initialize', ({ params }) => {
    const { auth: status, authMethods } = auth.initialize(installation(), params.capabilities);
    return { protocolVersion: 2, info, capabilities: { auth: status }, authMethods };
  });
  const connection = app.connect(stream);
  return async () => {
    connection.close();
    await auth.dispose();
  };
}

// The whole adapter in a process of its own, as T3 Code starts it.
function onStdio({ readable, writable }, env) {
  const child = spawn(process.execPath, [cli], {
    env: { ...env, DSH_ACP_ROOT: dirname(installation()) }, windowsHide: true,
  });
  const exited = once(child, 'close');
  const errors = [];
  child.stderr.on('data', chunk => errors.push(chunk));
  const lines = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
  for (const [from, to] of [[readable, lines.writable], [lines.readable, writable]]) from.pipeTo(to).catch(() => {});
  return async () => {
    child.stdin.end();
    const [code] = await exited;
    assert.deepEqual([code, Buffer.concat(errors).toString()], [0, '']);
  };
}

// `visit` plays the user who gets the sign-in link and returns the answer.
// `wire` lists all messages of both sides in the order they were sent.
export async function connect(box, { env, capabilities = browser, start, stdio, visit } = {}) {
  const wire = [];
  const waiting = new Set();
  const tap = from => new TransformStream({ transform(message, out) {
    wire.push({ from, ...message });
    for (const check of waiting) check();
    out.enqueue(message);
  } });
  const [inbound, outbound] = [tap('client'), tap('agent')];
  const stop = (stdio ? onStdio : inProcess)(
    { readable: inbound.readable, writable: outbound.writable }, { ...box.env, ...env }, start);

  const client = new ClientApp();
  client.onRequest('elicitation/create', async ({ params, signal }) => ({ action: await visit(params, signal) }));
  client.onNotification('elicitation/complete', () => {});
  client.onNotification('auth/status_update', () => {});
  client.onNotification('session/update', () => {});
  const connection = client.connect({ readable: outbound.readable, writable: inbound.writable });

  let closing;
  const close = () => closing ??= (async () => {
    connection.close();
    await stop();
  })();
  box.closing.push(close);

  const call = (method, params = {}, options) => connection.agent.request(method, params, options);
  const init = await call('initialize', { protocolVersion: 2, info, capabilities });
  return {
    init, wire, call, close,
    login: options => call('auth/login', { methodId: 'deepseek-account' }, options),
    updates: () => wire.filter(m => m.method === 'auth/status_update').map(m => m.params),
    // Resolves with the first message that matches, also if it was sent already.
    sent: match => new Promise(resolve => {
      const check = () => {
        const found = wire.find(match);
        if (!found) return;
        waiting.delete(check);
        resolve(found);
      };
      waiting.add(check);
      check();
    }),
  };
}

// Takes the place of startHost. Each script decides how its operation ends.
export function doubles(scripts) {
  const started = [];
  const start = (manifest, action, { opened }) => {
    const result = Promise.withResolvers();
    const closed = Promise.withResolvers();
    result.promise.catch(() => {});
    const host = {
      action, cancels: 0, open: opened, result: result.promise, closed: closed.promise,
      finish(message) { result.resolve({ type: 'done', ...message }); closed.resolve(); },
      crash() { result.reject(new Error('private-test-detail')); closed.resolve(); },
      cancel() { host.cancels++; host.finish({ outcome: 'cancelled' }); },
      close() { host.crash(); return host.closed; },
    };
    started.push(host);
    scripts[action]?.(host);
    return host;
  };
  return { start, started, ran: action => started.filter(host => host.action === action) };
}
