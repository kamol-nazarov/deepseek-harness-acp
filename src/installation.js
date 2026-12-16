import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// The Harness build this adapter release was tested with.
export const DSH_VERSION = '0.3.0-rc.2';
// Accept the tested build and later 0.3 builds, including prereleases and patches.
// 0.4.0-0 sits below every 0.4.0 prerelease, so nothing from 0.4.0 qualifies.
export const DSH_VERSION_RANGE = `>=${DSH_VERSION} <0.4.0-0`;

// Every internal Harness package the adapter loads via fromHarness/createRequire.
// Keep this list in sync with src/ so an incomplete or changed install fails early.
export const HARNESS_CONTRACT = [
  'dsh/profile-boot',
  'dsh-app-boot',
  'dsh-sdk-protocol',
  'dsh-session-store',
  'dsh-sandbox-policy',
  'dsh-home-paths',
  'dsh-session-title',
  'dsh-agent-instructions',
  'cordis',
  'cordis-plugin-loader',
  'dsh-official-bundles',
  'dsh-launch-environment',
  'dsh-credentials',
  'dsh-credentials-local',
  'dsh-http-proxy',
  'dsh-authorization',
  'dsh-deepseek-account',
  'dsh-host-webserver',
];

export class InstallationError extends Error {
  constructor(message, candidates) {
    super(message);
    this.name = 'InstallationError';
    // Local diagnostics only. The message stays safe to show to a client.
    this.candidates = candidates;
  }
}

function parseVersion(raw) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(String(raw));
  if (!match) return null;
  return { core: match.slice(1, 4).map(Number), pre: match[4] ? match[4].split('.') : [] };
}

function comparePrerelease(left, right) {
  if (!left.length && !right.length) return 0;
  if (!left.length) return 1;
  if (!right.length) return -1;
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    if (i >= left.length) return -1;
    if (i >= right.length) return 1;
    const a = left[i];
    const b = right[i];
    if (a === b) continue;
    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) return Number(a) < Number(b) ? -1 : 1;
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return a < b ? -1 : 1;
  }
  return 0;
}

// Semver 2.0.0 precedence (§11); build metadata does not affect ordering.
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) throw new Error('Invalid semver version');
  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i] < right.core[i] ? -1 : 1;
  }
  return comparePrerelease(left.pre, right.pre);
}

export function versionInRange(version) {
  if (!parseVersion(version)) return false;
  return compareVersions(version, DSH_VERSION) >= 0 && compareVersions(version, '0.4.0-0') < 0;
}

// Resolve from the npm installation, never from the repository being worked on.
function* candidates(env = process.env) {
  if (env.DSH_ACP_ROOT) {
    if (isAbsolute(env.DSH_ACP_ROOT)) yield env.DSH_ACP_ROOT;
    return;
  }
  const pkg = 'node_modules/@deepseek-ai/dsh';
  if (process.platform === 'win32' && env.APPDATA) {
    yield join(env.APPDATA, 'npm', pkg);
  }
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    if (process.platform === 'win32' && existsSync(join(dir, 'dsh.cmd'))) yield join(dir, pkg);
    if (existsSync(join(dir, 'dsh'))) {
      yield resolve(dirname(realpathSync(join(dir, 'dsh'))), '..');
    }
  }
}

function missingContract(manifest) {
  const require = createRequire(manifest);
  for (const name of HARNESS_CONTRACT) {
    const pkg = '@deepseek-ai/' + name;
    try {
      require.resolve(pkg);
    } catch {
      return pkg;
    }
  }
  return null;
}

// Runs the contract check for every accepted build, including the tested one.
// Resolving a handful of internal packages is cheap and catches partial installs
// as well as contract changes in later patches; the escape hatch keeps it too.
export function findInstallation(roots, env = process.env) {
  const allowUntested = env.DSH_ACP_ALLOW_UNTESTED_DSH === '1';
  const seen = new Set();
  const rejected = [];
  for (const root of roots ?? [...candidates(env)]) {
    if (seen.has(root)) continue;
    seen.add(root);
    const path = join(root, 'package.json');
    if (!existsSync(path)) continue;
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      rejected.push({ root, version: null, reason: 'unreadable package.json' });
      continue;
    }
    if (pkg?.name !== '@deepseek-ai/dsh') continue;
    const manifest = realpathSync(path);
    const installedRoot = dirname(manifest);
    const version = typeof pkg.version === 'string' ? pkg.version : String(pkg.version ?? '');
    if (!allowUntested && !versionInRange(version)) {
      rejected.push({ root: installedRoot, version, reason: `version ${version} is outside the supported range` });
      continue;
    }
    const missing = missingContract(manifest);
    if (missing) {
      rejected.push({ root: installedRoot, version, reason: `missing ${missing}` });
      continue;
    }
    return { manifest, root: installedRoot, version, tested: version === DSH_VERSION };
  }
  if (rejected.length) {
    const found = rejected.map(({ version, reason }) =>
      version ? `@deepseek-ai/dsh ${version} (${reason})` : `@deepseek-ai/dsh (${reason})`).join('; ');
    throw new InstallationError(
      `Incompatible dsh version: found ${found}; this adapter supports ${DSH_VERSION} up to 0.3.x. ` +
      `Install @deepseek-ai/dsh@${DSH_VERSION}, or set DSH_ACP_ALLOW_UNTESTED_DSH=1 to try it.`,
      rejected,
    );
  }
  throw new InstallationError(
    `Missing dsh installation: install @deepseek-ai/dsh@${DSH_VERSION} globally or set DSH_ACP_ROOT.`,
    [],
  );
}

export function installationInfo() {
  return findInstallation();
}

export function installation() {
  return installationInfo().manifest;
}

// Cordis, the SDK transport and the profile loader must belong to the same CLI.
export function fromHarness(manifest, name) {
  const path = createRequire(manifest).resolve('@deepseek-ai/' + name);
  return import(pathToFileURL(path).href);
}
