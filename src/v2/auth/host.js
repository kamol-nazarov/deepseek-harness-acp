import { fork } from 'node:child_process';
import { dirname } from 'node:path';

// Starts one private Harness process for one operation: status, sign-in or
// sign-out. Harness prints account diagnostics, so its output is discarded.
// Only the small IPC messages in child.js come back.
export function startHost(manifest, action, { env, opened }) {
  const child = fork(new URL('./child.js', import.meta.url), [manifest, action], {
    // Harness loads .env from its working directory. Use one that belongs to
    // no project, because this answer covers the whole connection.
    cwd: dirname(manifest), env, windowsHide: true, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const { promise: result, resolve, reject } = Promise.withResolvers();
  result.catch(() => {});
  let guard, ended = false;
  const limit = ms => {
    clearTimeout(guard);
    if (!ended) guard = setTimeout(() => child.kill(), ms);
  };
  limit(45_000);
  const closed = new Promise(settle => {
    child.once('close', settle);
    child.on('error', settle);
  }).then(() => {
    ended = true;
    clearTimeout(guard);
    reject(new Error('Harness account process ended early'));
  });
  child.on('message', message => {
    if (message?.type === 'open') {
      // The user may take a while. Harness enforces its own deadline now.
      clearTimeout(guard);
      opened(message.url);
    } else if (message?.type === 'done') resolve(message);
  });
  return {
    result,
    closed,
    // Harness finishes a sign-in it is already saving, so wait for the result.
    cancel() {
      limit(10_000);
      child.send('cancel', () => {});
    },
    // Do not disconnect here. Node would then never report the process as closed.
    close() {
      limit(4_000);
      child.send('close', () => {});
      return closed;
    },
  };
}
