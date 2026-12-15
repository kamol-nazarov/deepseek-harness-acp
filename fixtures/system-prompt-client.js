import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolated, scratch } from './isolated.js';
import { fromHarness, installation } from '../src/installation.js';

const worker = fileURLToPath(new URL('./system-prompt-worker.js', import.meta.url));
// Harness's own DeepSeek adapter needs a key. This made-up one may only go to
// the server below, which checks that it is the key it gets.
const key = 'offline-fixture';

const usage = { input_tokens: 1, output_tokens: 1 };
const reply = [
  { type: 'message_start', message: { id: 'fixture', type: 'message', role: 'assistant', content: [], usage } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done.' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage },
  { type: 'message_stop' },
].map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join('');

// A disposable Harness home whose DeepSeek endpoint is this process. Requests
// are exactly what Harness's own DeepSeek adapter puts on the wire.
export async function harness(t, patch = []) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    // Only whether it is the made-up key, so that no other key can end up in a report.
    const synthetic = request.headers['x-api-key'] === key;
    requests.push({ path: request.url, synthetic, body: JSON.parse(Buffer.concat(chunks)) });
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'prompt-'));
  const [home, cwd] = ['home', 'workspace'].map(name => join(dir, name));
  for (const path of [home, cwd]) await mkdir(path);
  const running = [];
  t.after(async () => {
    try { for (const stop of running) await stop(); }
    finally {
      server.close();
      if (dirname(dir) === scratch) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
  await writeFile(join(home, 'cordis.patch.yml'), JSON.stringify([
    { id: 'llm-deepseek', config: { baseURL: 'http://127.0.0.1:' + server.address().port } },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'llm-retry', disabled: true },
    ...patch,
  ]));

  // Start it again after stop() to reopen the sessions saved in this home.
  return async function start() {
    // Also checks the rows that the test added. The model is this server, and only it.
    const env = { ...isolated({ dir, home, cwd, server }), DEEPSEEK_API_KEY: key };
    const { JsonRpcLineTransport } = await fromHarness(installation(), 'dsh-sdk-protocol');
    const child = fork(worker, {
      cwd, env, execArgv: [], windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
    const exited = once(child, 'close');
    const errors = [];
    child.stderr.on('data', chunk => errors.push(chunk));
    const rpc = new JsonRpcLineTransport(child.stdout, child.stdin);
    void exited.then(() => rpc.close());
    let stopped;
    const stop = () => stopped ??= (async () => {
      const guard = setTimeout(() => child.kill(), 10_000);
      void rpc.request('shutdown', {}).catch(() => child.stdin.end());
      const [code] = await exited;
      clearTimeout(guard);
      assert.equal(code, 0);
      // Harness reports diagnostics here. None may quote a prompt, or appear at all.
      assert.equal(Buffer.concat(errors).toString(), '');
    })();
    running.push(stop);
    rpc.start();

    const replies = new Map();
    child.on('message', message => replies.get(message.key)?.(message));
    const [ready] = await Promise.race([once(child, 'message'), exited]);
    assert.ok(ready?.ready, Buffer.concat(errors).toString());
    await rpc.request('initialize', { cwd, provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' });

    async function open(sessionId = randomUUID(), resume = false) {
      await rpc.request(resume ? 'session/resume' : 'session/working-directory/get', { sessionId });
      const control = action => async value => {
        const key = randomUUID();
        const { result, error } = await new Promise(resolve => {
          replies.set(key, resolve);
          child.send({ key, action, sessionId, value });
        });
        replies.delete(key);
        if (error) throw new Error(error);
        return result;
      };
      return {
        sessionId,
        ...Object.fromEntries(['apply', 'overlap', 'plan', 'compact', 'events'].map(action => [action, control(action)])),
        // Sends one user message and returns the model request it caused.
        async turn(text) {
          const start = requests.length;
          await rpc.request('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text }] });
          await rpc.request('session/wait', { sessionId });
          const [request, ...others] = requests.slice(start);
          assert.deepEqual(others, []);
          assert.equal(request?.path, '/v1/messages');
          assert.equal(request.synthetic, true, 'The model request carried another key');
          return request.body;
        },
      };
    }
    return { open, resume: sessionId => open(sessionId, true), stop };
  };
}
