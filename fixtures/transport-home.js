// A synthetic Harness home for the real command. Both model routes are scripted and
// a server on this computer stands in for DeepSeek. A wrong turn in the adapter then
// fails a test instead of reaching an account, an API or a browser.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';
import { ndJsonStream } from '@agentclientprotocol/sdk';
import { ClientApp } from '@agentclientprotocol/sdk/experimental/v2';
import { accountHome } from './auth-home.js';
import { start } from './client.js';
import { features } from './features-client.js';
import { isolated, offline } from './isolated.js';

const local = path => fileURLToPath(new URL(path, import.meta.url));

// Which of the values does any file in this folder contain? Use it after shutdown.
// Harness compresses its session log, and that holds every prompt it has accepted.
export async function kept(folder, values) {
  const files = [];
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const bytes = await readFile(join(entry.parentPath, entry.name));
    files.push(entry.name.endsWith('.zstd') ? zstdDecompressSync(bytes) : bytes);
  }
  return values.filter(value => files.some(file => file.includes(value)));
}

// auth/status reports nothing for a home that turns off Harness's own model routes.
// `scripted: false` keeps them on and points them at the server here. Send no
// prompt then.
export async function transport(t, { scripted = true } = {}) {
  const box = await accountHome(t);
  const { connect } = features(t);
  const dir = dirname(box.home);
  const cwd = join(dir, 'fixture repo'); // The workspace that client.js uses.
  await mkdir(cwd);

  const contacts = [];
  const server = createServer(({ url }, response) => {
    contacts.push(url);
    response.writeHead(503).end();
  });
  // With launch() this is also the proxy for every other address.
  server.on('connect', ({ url }, socket) => {
    contacts.push(url);
    socket.destroy();
  });
  server.listen(0, '127.0.0.1').unref();
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  box.closing.push(() => server.close());

  await box.patch([
    { id: 'deepseek-account', config: {
      platformOrigin: origin, harnessOrigin: origin, inferenceOrigin: origin, allowLoopbackHttp: true,
    } },
    ...(scripted ? [...offline, { insert: [
      { id: 'fixture-model', name: local('./offline-provider.js') },
      { id: 'fixture-account-model', name: local('./transport-account.js') },
    ] }] : [
      { id: 'llm-deepseek', config: { baseURL: origin } },
      { id: 'llm-deepseek-account', config: { baseURL: origin } },
      { id: 'llm-retry', disabled: true },
    ]),
  ]);

  // Stop each process before the home goes away.
  const stopping = client => {
    box.closing.push(client.shutdown);
    return client;
  };
  const marker = join(box.home, 'deepseek-harness-acp', 'account-only');
  return {
    dir, cwd, contacts, marker,
    connect: async () => stopping(await connect({ dir })),
    connectV1: async () => stopping(await start(t, 1, [], dir, false)),

    // What `dsh web` would save. The API key is there the whole time.
    signIn: () => box.save({ account: true, apiKey: true, issuer: origin }),
    signOut: () => box.save({ apiKey: true }),
    credentials: () => readFile(join(box.home, '.credentials.yaml'), 'utf8'),
    async mark() {
      await mkdir(dirname(marker), { recursive: true });
      await writeFile(marker, '');
    },

    // client.js gives every process the same environment. This adds to it, and uses
    // the official client, which checks each message against ACP's schema.
    async launch(env) {
      const child = spawn(process.execPath, [local('../src/cli.js')], {
        cwd: dir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...isolated({ dir, home: box.home, cwd, server }), HTTP_PROXY: origin, HTTPS_PROXY: origin, ...env },
      });
      const exited = once(child, 'close');
      const errors = [];
      child.stderr.on('data', data => errors.push(data));
      const updates = [];
      let idle;
      const app = new ClientApp().onNotification('session/update', ({ params: { update } }) => {
        updates.push(update);
        if (update.state === 'idle') idle?.resolve();
      });
      const { agent } = app.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
      let stopped;
      return stopping({
        call: (method, params) => agent.request(method, params),
        // Runs one prompt to idle and returns the answer.
        async turn(sessionId, text) {
          updates.length = 0;
          idle = Promise.withResolvers();
          await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
          await idle.promise;
          return updates.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text).join('');
        },
        shutdown: () => stopped ??= (async () => {
          child.stdin.end();
          const guard = setTimeout(() => child.kill(), 10_000);
          const [code] = await exited;
          clearTimeout(guard);
          assert.deepEqual([code, Buffer.concat(errors).toString()], [0, '']);
        })(),
      });
    },
  };
}
