import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolated, offline, scratch } from './isolated.js';
import { fromHarness, installation } from '../src/installation.js';

const worker = fileURLToPath(new URL('../src/worker.js', import.meta.url));
const plugin = fileURLToPath(new URL('./roots-runtime.js', import.meta.url));

// A disposable folder tree. Keys are relative file paths, values their contents.
export async function workspace(t, files = {}) {
  await mkdir(scratch, { recursive: true });
  const parent = await realpath(scratch);
  const dir = await realpath(await mkdtemp(join(parent, 'roots-')));
  const running = [];
  t.after(async () => {
    try { for (const stop of running) await stop(); }
    finally {
      if (dirname(dir) === parent) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
  const at = (...path) => join(dir, ...path);
  const write = async (path, content) => {
    await mkdir(dirname(at(path)), { recursive: true });
    await writeFile(at(path), content);
  };
  for (const [path, content] of Object.entries(files)) await write(path, content);
  return { dir, at, write, start: options => start(dir, running, options) };
}

// Run the adapter's worker with Harness's installed sdk profile. File tools may
// always write to the temp area, so keep it away from the directories under test.
// Like some clients, spell the drive of cwd in lower case.
async function start(dir, running, { mode = 'workspace-write', patch = [] } = {}) {
  const [home, primary, temp] = ['home', 'primary', 'temp'].map(name => join(dir, name));
  for (const path of [home, temp, join(primary, '.git')]) await mkdir(path, { recursive: true });
  const cwd = primary.replace(/^[A-Z](?=:)/, drive => drive.toLowerCase());
  await writeFile(join(home, 'cordis.patch.yml'), JSON.stringify([...offline, ...patch,
    { insert: [{ id: 'roots-fixture', name: plugin }] }]));
  // Also checks the mode and rows that the test asked for.
  const env = isolated({ dir, home, cwd, temp, mode });
  const { JsonRpcLineTransport } = await fromHarness(installation(), 'dsh-sdk-protocol');
  const child = fork(worker, [installation(), 'v2'], {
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
    assert.equal(code, 0, Buffer.concat(errors).toString());
  })();
  running.push(stop);

  const turns = new Map();
  rpc.onNotification((method, params) => {
    const turn = turns.get(params.sessionId);
    if (!turn) return;
    if (method === 'fixture/request') turn.requests.push(params.context);
    if (method !== 'session.event') return;
    const { type, data, surfaceOp } = params.event;
    if (type === 'turn/end') turn.reason = data.reason;
    if (type === 'tool/result' && surfaceOp === 'append') {
      const { content, isError } = data.message;
      turn.results.push({ isError: !!isError, text: content.map(block => block.text).join('') });
    }
  });
  rpc.onRequest(async (method, params) => {
    const turn = turns.get(params.sessionId);
    if (method !== 'approval/request' || !turn) return { outcome: 'cancelled' };
    turn.approvals.push(params);
    return { outcome: turn.outcome };
  });
  rpc.start();

  const replies = new Map();
  child.on('message', reply => replies.get(reply.key)?.(reply));
  const [ready] = await Promise.race([once(child, 'message'), exited]);
  assert.equal(ready?.type, 'ready', Buffer.concat(errors).toString());
  await rpc.request('initialize', { cwd, provider: ready.provider, model: 'deepseek-flash',
    reasoningEffort: 'high', approvalRequests: true, capabilities: { userQuestions: true } });

  async function open(sessionId = randomUUID(), resume = false) {
    await rpc.request(resume ? 'session/resume' : 'session/working-directory/get', { sessionId });
    return {
      sessionId,
      async roots(directories) {
        const key = randomUUID();
        const reply = await new Promise(resolve => {
          replies.set(key, resolve);
          child.send({ type: 'roots', key, sessionId, directories });
        });
        replies.delete(key);
        assert.equal(reply.error, undefined);
        return reply.active;
      },
      // Each call is [tool name, arguments]. The outcome answers every approval.
      async run(calls = [], outcome = 'cancelled') {
        const turn = { outcome, results: [], approvals: [], requests: [] };
        turns.set(sessionId, turn);
        await rpc.request('session/prompt', { sessionId,
          contentBlocks: [{ type: 'text', text: JSON.stringify({ sessionId, calls }) }] });
        await rpc.request('session/wait', { sessionId });
        turns.delete(sessionId);
        assert.equal(turn.reason?.kind, 'completed', JSON.stringify(turn.reason));
        assert.equal(turn.results.length, calls.length);
        return turn;
      },
    };
  }
  return { cwd, home, open, stop };
}
