// Runs node --test with the given arguments. Fixtures set up an environment for
// each process they start. Test code that forgets to, or that runs the adapter
// itself, gets this one: an empty Harness home without any route to a model.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { environment, offline, scratch } from '../fixtures/isolated.js';

await mkdir(scratch, { recursive: true });
const dir = await mkdtemp(join(scratch, 'run-'));
try {
  // Harness picks this name itself, so a process that loses DSH_HOME ends up here too.
  const [home, temp] = ['.dsh', 'temp'].map(name => join(dir, name));
  for (const path of [home, temp]) await mkdir(path);
  await writeFile(join(home, 'cordis.patch.yml'), JSON.stringify(offline));
  const env = environment({ dir, home, temp });
  // One test asks for this path to a local speech model. It is the only other setting passed on.
  const { DSH_ACP_WHISPER_MODEL } = process.env;
  const child = spawn(process.execPath, ['--test', ...process.argv.slice(2)],
    { env: { ...env, DSH_ACP_WHISPER_MODEL }, stdio: 'inherit' });
  // Ctrl+C reaches the test runner as well. Stay until it has ended, then clean up.
  process.on('SIGINT', () => {});
  process.on('SIGTERM', () => child.kill());
  const [code] = await once(child, 'close');
  process.exitCode = code ?? 1;
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
