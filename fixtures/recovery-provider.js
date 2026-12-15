// Test-only Cordis plugin, loaded from a disposable DSH_HOME next to
// offline-provider.js, which stays the model. A prompt "recovery:<how>:<label>"
// fails once after Harness admitted it and before step/start: "pre-step" and
// "assemble" throw in agent/pre-step or system-prompt/assemble, and "exit" ends
// the worker at once. A file in the test folder records each failure, so a
// later worker runs the same prompt like any other.
import { createHash } from 'node:crypto';
import { realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { scratch } from './isolated.js';

export const name = 'recovery-test-hooks';
export const inject = ['sessions'];

const textOf = message => message.source?.kind === 'user' ? message.content.map(block => block.text ?? '').join('') : '';

export function apply(ctx) {
  const folder = realpathSync.native(dirname(process.env.DSH_HOME));
  if (dirname(folder) !== realpathSync.native(scratch)) throw new Error('Not a test folder: ' + folder);
  // True only the first time any worker of this test claims such a prompt.
  const first = (how, messages) => messages.map(textOf).some(text => {
    if (!text.startsWith(`recovery:${how}:`)) return false;
    const file = join(folder, 'recovery-' + createHash('sha256').update(text).digest('hex').slice(0, 16));
    try {
      writeFileSync(file, text, { flag: 'wx' });
      return true;
    } catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
  });

  // Harness claims the prompt, assembles the system prompt, then runs agent/pre-step.
  const claimed = new WeakMap();
  ctx.on('agent/inbox/claimed', ({ agent, message }) => claimed.set(agent, [...claimed.get(agent) ?? [], message]));
  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const messages = claimed.get(context?.agent) ?? [];
    claimed.delete(context?.agent);
    if (first('assemble', messages)) throw new Error('Synthetic system-prompt/assemble failure');
    return next();
  });
  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    if (first('pre-step', messages)) throw new Error('Synthetic agent/pre-step failure');
    if (first('exit', messages)) {
      // The claim is on disk, as after a crash between two later log writes.
      await ctx.sessions.flush(agent.session);
      process.kill(process.pid, 'SIGKILL');
      await new Promise(() => {});
    }
    return next();
  });
}
