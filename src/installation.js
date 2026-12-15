import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DSH_VERSION = '0.3.0-rc.2';

// Resolve from the npm installation, never from the repository being worked on.
function* candidates() {
  if (process.env.DSH_ACP_ROOT) {
    if (isAbsolute(process.env.DSH_ACP_ROOT)) yield process.env.DSH_ACP_ROOT;
    return;
  }
  const pkg = 'node_modules/@deepseek-ai/dsh';
  if (process.platform === 'win32' && process.env.APPDATA) {
    yield join(process.env.APPDATA, 'npm', pkg);
  }
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    if (process.platform === 'win32' && existsSync(join(dir, 'dsh.cmd'))) yield join(dir, pkg);
    if (existsSync(join(dir, 'dsh'))) {
      yield resolve(dirname(realpathSync(join(dir, 'dsh'))), '..');
    }
  }
}

export function installation() {
  for (const root of candidates()) {
    const manifest = join(root, 'package.json');
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    if (pkg.name !== '@deepseek-ai/dsh') continue;
    if (pkg.version !== DSH_VERSION) throw new Error('Incompatible dsh version');
    return realpathSync(manifest);
  }
  throw new Error('Missing dsh installation');
}

// Cordis, the SDK transport and the profile loader must belong to the same CLI.
export function fromHarness(manifest, name) {
  const path = createRequire(manifest).resolve('@deepseek-ai/' + name);
  return import(pathToFileURL(path).href);
}
