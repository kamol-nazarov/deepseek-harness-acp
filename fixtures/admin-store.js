// Disposable session indexes, and separate processes that use them.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { installation } from '../src/installation.js';
import { SessionIndex } from '../src/v2/store.js';
import { SessionIndex as SessionIndex020 } from './admin-index-0.2.0.js';
import { root } from './client.js';
import { environment } from './isolated.js';

const versions = { current: SessionIndex, '0.2.0': SessionIndex020 };

// Every index opens under DSH_HOME. Point it away from the user's own home
// before any test runs, so that a forgotten sandbox cannot reach real sessions.
if (!import.meta.main) process.env.DSH_HOME = join(root, 'admin-no-home');

export async function sandbox(t) {
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'admin-'));
  const home = join(dir, 'home');
  const file = join(home, 'deepseek-harness-acp', 'index.sqlite');
  await mkdir(home);
  const closing = [];
  t.after(async () => {
    for (const close of closing.reverse()) await close();
    if (dirname(dir) === root) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  const open = (version = 'current') => {
    process.env.DSH_HOME = home;
    const index = new versions[version](installation());
    closing.push(() => { try { index.close(); } catch { /* The test closed it. */ } });
    return index;
  };

  // Use the file itself, without going through the code under test.
  const direct = (use, options = {}) => {
    const db = new DatabaseSync(file, options);
    try { return use(db); } finally { db.close(); }
  };
  const rows = sql => direct(db => db.prepare(sql).all().map(row => ({ ...row })), { readOnly: true });
  const exec = sql => direct(db => db.exec(sql));

  // A second adapter process. It performs only the calls the test sends, and
  // knows nothing of the user but what is in the test folder.
  const peer = async (version = 'current') => {
    const child = fork(fileURLToPath(import.meta.url), [version], {
      env: environment({ dir, home }), windowsHide: true, execArgv: [],
    });
    const closed = once(child, 'close');
    const kill = async () => { child.kill(); await closed; };
    closing.push(kill);
    await once(child, 'message');
    const run = async (calls, at = 0) => {
      const reply = once(child, 'message');
      child.send({ calls, at });
      return (await reply)[0];
    };
    const call = async (...args) => (await run([args]))[0];
    return { pid: child.pid, run, call, kill };
  };
  return { home, file, open, rows, exec, peer };
}

export const session = (sessionId, fields) => ({ sessionId, cwd: 'C:\\work\\one', updatedAt: '2026-12-14T10:00:00.000Z',
  config: { model: 'deepseek-flash', mode: 'default', thought_level: 'high' }, started: true, ...fields });

export const refused = { code: -32600, message: 'Invalid request: Session is already open in another connection.' };
export const unknown = sessionId => ({ code: -32002, data: { sessionId } });

if (import.meta.main) {
  assert.ok(process.env.DSH_HOME.startsWith(root));
  const manifest = installation();
  let index;
  process.on('message', ({ calls, at }) => {
    while (Date.now() < at); // Start in step with the other processes.
    process.send(calls.map(([method, ...args]) => {
      try {
        index ??= new versions[process.argv[2]](manifest);
        return { result: index[method](...args) ?? null };
      } catch ({ code, message, data }) { return { error: { code, message, data } }; }
    }));
  });
  process.send('ready');
}
