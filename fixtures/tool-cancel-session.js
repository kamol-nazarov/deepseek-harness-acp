import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolated, offline, scratch } from './isolated.js';
import { fromHarness, installation } from '../src/installation.js';
import { Transcript } from '../src/v2/transcript.js';
import { V2Turn } from '../src/v2/turn.js';

const file = path => fileURLToPath(new URL(path, import.meta.url));

// One session in the adapter's real worker, with a scripted model and a
// disposable home. The worker gets a complete environment of its own. An
// inherited one would lead Harness to the user's real profile.
export async function openSession(t) {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'cancel-'));
  const [home, cwd] = ['home', 'repo'].map(name => join(dir, name));
  let shutdown;
  t.after(async () => {
    try { await shutdown?.(); }
    finally {
      if (dirname(dir) === scratch) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
  for (const path of [home, cwd]) await mkdir(path);
  await writeFile(join(home, 'cordis.patch.yml'), JSON.stringify([...offline,
    { insert: [{ id: 'tool-cancel-model', name: file('./tool-cancel-model.js') }] }]));

  const env = isolated({ dir, home, cwd });
  const manifest = installation();
  const { JsonRpcLineTransport } = await fromHarness(manifest, 'dsh-sdk-protocol');
  const child = fork(file('../src/worker.js'), [manifest, 'v2'], {
    cwd, env, execArgv: [], windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });
  const exited = once(child, 'close');
  const errors = [];
  child.stderr.on('data', chunk => errors.push(chunk));
  const rpc = new JsonRpcLineTransport(child.stdout, child.stdin);
  void exited.then(() => rpc.close());
  shutdown = async () => {
    const guard = setTimeout(() => child.kill(), 10_000);
    void rpc.request('shutdown', {}).catch(() => child.stdin.end());
    const [code] = await exited;
    clearTimeout(guard);
    assert.equal(code, 0, Buffer.concat(errors).toString());
  };

  const updates = [];
  const waiting = new Set();
  const transcript = new Transcript(cwd, update => {
    updates.push(update);
    for (const check of waiting) check();
  });
  const sessionId = randomUUID();
  // The parts of a session that a turn needs to route events and report its end.
  const session = { transcript, insert: submission => { submission.inserted = true; } };
  let turn;
  rpc.onNotification((method, params) => {
    if (method === 'acp/job') transcript.job(params);
    else turn?.event(method, params);
  });
  rpc.onRequest(async () => ({ outcome: 'cancelled' }));
  rpc.start();

  const replies = new Map();
  child.on('message', reply => replies.get(reply.key)?.(reply));
  const [ready] = await Promise.race([once(child, 'message'), exited]);
  assert.equal(ready?.type, 'ready', Buffer.concat(errors).toString());
  await rpc.request('initialize', { cwd, provider: ready.provider, model: 'deepseek-flash',
    reasoningEffort: 'high', approvalRequests: true, capabilities: { userQuestions: true } });
  await rpc.request('session/working-directory/get', { sessionId });

  return {
    transcript, updates,

    // Resolves with the first truthy result, checked after every update.
    until: find => new Promise(resolve => {
      const check = () => {
        const found = find();
        if (!found) return;
        waiting.delete(check);
        resolve(found);
      };
      waiting.add(check);
      check();
    }),

    // Runs the commands in one step and resolves when the turn ends.
    async run(commands) {
      turn = new V2Turn(session, {});
      const receipt = await rpc.request('session/prompt', {
        sessionId, contentBlocks: [{ type: 'text', text: JSON.stringify(commands) }],
      });
      turn.receipt(receipt.messageId);
      await rpc.request('session/wait', { sessionId });
      return turn.finish(false).stopReason;
    },

    // The worker control that Harness.stopJob() sends.
    async stopJob(jobId, reason) {
      const key = randomUUID();
      const reply = new Promise(resolve => replies.set(key, resolve));
      child.send({ type: 'control', key, action: 'stopJob', sessionId, jobId, reason });
      const { result, failed } = await reply;
      replies.delete(key);
      assert.ok(!failed, 'The worker could not stop this job');
      return result;
    },
  };
}
