// A disposable Harness home for the account tests. Every value in it is made up.
import { mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { environment, scratch as root } from './isolated.js';

export const key = 'synthetic-api-key-5d1f';
export const token = 'synthetic-account-token-93be';

// What Harness stores for an API key and for a signed-in account.
const saved = (account, apiKey, issuer) => JSON.stringify({
  version: 1,
  ...(apiKey && { refs: { DEEPSEEK_API_KEY: key } }),
  ...(account && { records: { 'deepseek-account-platform/default': {
    kind: 'grant', payload: { version: 1, token, issuer },
  } } }),
});

export async function accountHome(t) {
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'auth-'));
  const home = join(dir, 'home');
  const closing = [];
  // Without a limit, a process that does not end would block the whole test run.
  t.after(async () => {
    try { for (const close of closing.reverse()) await close(); } finally {
      if (dirname(dir) === root) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, { timeout: 20_000 });

  // Validate the physical home before handing it to a child. The status
  // tests also cover a first run where Harness has no profile directory.
  await mkdir(home);
  const env = environment({ dir, home });
  await rmdir(home);

  const write = async (name, content) => {
    await mkdir(home, { recursive: true });
    // Harness replaces the whole file as well.
    await writeFile(join(dir, 'next'), content);
    await rename(join(dir, 'next'), join(home, name));
  };
  return {
    home,
    closing,
    write,
    save: ({ account, apiKey, issuer = 'https://platform.deepseek.com' }) =>
      write('.credentials.yaml', saved(account, apiKey, issuer)),
    patch: rows => write('cordis.patch.yml', JSON.stringify(rows)),
    async files() {
      const entries = await readdir(home, { recursive: true, withFileTypes: true }).catch(() => []);
      return Object.fromEntries(await Promise.all(entries.filter(entry => entry.isFile()).map(async entry => {
        const path = join(entry.parentPath, entry.name);
        return [relative(home, path).replaceAll('\\', '/'), await readFile(path, 'utf8')];
      })));
    },
    env,
  };
}
