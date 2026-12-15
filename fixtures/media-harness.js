import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolated, offline, scratch } from './isolated.js';
import { MODEL } from '../src/harness.js';
import { fromHarness, installation } from '../src/installation.js';

const local = path => fileURLToPath(new URL(path, import.meta.url));

// One session in a disposable home and workspace. Call start() again after
// stop() to reopen the same session in a new process.
export async function mediaHarness(t) {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'media-'));
  const [home, cwd] = ['home', 'workspace'].map(name => join(dir, name));
  await mkdir(home);
  await mkdir(join(cwd, '.git'), { recursive: true });
  await writeFile(join(home, 'cordis.patch.yml'), JSON.stringify([...offline,
    { insert: [{ id: 'media-fixture', name: local('./media-runtime.js') }] }]));
  const { JsonRpcLineTransport } = await fromHarness(installation(), 'dsh-sdk-protocol');
  const sessionId = randomUUID();
  let running;
  let started = false;
  t.after(async () => {
    try { await running?.stop(); }
    finally {
      if (dirname(dir) === scratch) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  async function start() {
    // Checked for each start, because the test can change the home in between.
    const env = isolated({ dir, home, cwd });
    const child = fork(local('../src/worker.js'), [installation()], {
      cwd, env, execArgv: [], windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
    const errors = [];
    child.stderr.on('data', data => errors.push(data));
    const exited = once(child, 'close');
    const rpc = new JsonRpcLineTransport(child.stdout, child.stdin);
    void exited.then(() => rpc.close());
    const reply = async () => {
      const [message] = await Promise.race([once(child, 'message'), exited]);
      assert.equal(typeof message, 'object', Buffer.concat(errors).toString());
      return message;
    };
    let stopped;
    running = {
      // Send SDK input blocks and wait until the scripted model has answered.
      async prompt(contentBlocks) {
        await rpc.request('session/prompt', { sessionId, contentBlocks });
        await rpc.request('session/wait', { sessionId });
      },
      async inspect() {
        child.send({ type: 'media', sessionId });
        return reply();
      },
      stop: () => stopped ??= (async () => {
        const guard = setTimeout(() => child.kill(), 10_000);
        void rpc.request('shutdown', {}).catch(() => child.stdin.end());
        const [code] = await exited;
        clearTimeout(guard);
        assert.equal(code, 0, Buffer.concat(errors).toString());
      })(),
    };
    rpc.start();
    const { provider } = await reply();
    await rpc.request('initialize', { cwd, provider, model: MODEL, approvalRequests: true });
    if (started) await rpc.request('session/resume', { sessionId });
    started = true;
    return running;
  }
  return { home, cwd, start };
}
