import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { root } from '../fixtures/client.js';
import {
  DSH_VERSION, HARNESS_CONTRACT, InstallationError, compareVersions, findInstallation,
  installation, installationInfo, versionInRange,
} from '../src/installation.js';

// Make a throwaway package folder under the shared test scratch root.
async function fakePackage(t, version, { contracts = true, name = '@deepseek-ai/dsh' } = {}) {
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'install-'));
  t.after(async () => {
    if (dirname(dir) === root) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version }));
  if (!contracts) return dir;
  const scope = join(dir, 'node_modules', '@deepseek-ai');
  for (const pkgName of HARNESS_CONTRACT) {
    if (pkgName.startsWith('dsh/')) {
      const pkg = join(scope, 'dsh');
      await mkdir(pkg, { recursive: true });
      await writeFile(join(pkg, 'package.json'), JSON.stringify({
        name: '@deepseek-ai/dsh', version, exports: { ['./' + pkgName.slice(4)]: './' + pkgName.slice(4) + '.js' },
      }));
      await writeFile(join(pkg, pkgName.slice(4) + '.js'), '');
    } else {
      const pkg = join(scope, pkgName);
      await mkdir(pkg, { recursive: true });
      await writeFile(join(pkg, 'package.json'), JSON.stringify({
        name: '@deepseek-ai/' + pkgName, version: '0.0.0', main: 'index.js',
      }));
      await writeFile(join(pkg, 'index.js'), '');
    }
  }
  return dir;
}

function saveEnv(t, names) {
  const original = Object.fromEntries(names.map(name => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

const realRoot = dir => dirname(realpathSync(join(dir, 'package.json')));

test('semver order follows §11', () => {
  const ordered = ['0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0', '0.3.1', '0.4.0-0'];
  for (let i = 0; i < ordered.length - 1; i++) {
    assert.equal(compareVersions(ordered[i], ordered[i + 1]), -1, `${ordered[i]} < ${ordered[i + 1]}`);
    assert.equal(compareVersions(ordered[i + 1], ordered[i]), 1, `${ordered[i + 1]} > ${ordered[i]}`);
  }
  assert.equal(compareVersions('0.3.0-rc.10', '0.3.0-rc.2'), 1);
  assert.equal(compareVersions('0.3.0-1', '0.3.0-alpha'), -1);
  assert.equal(compareVersions('0.3.0+build.1', '0.3.0'), 0);
  assert.equal(compareVersions('0.3.0-alpha', '0.3.0-alpha'), 0);
});

test('the supported range is the tested 0.3 line up to 0.4.0-0', () => {
  for (const version of ['0.3.0-rc.2', '0.3.0-rc.10', '0.3.0', '0.3.1', '0.3.99']) {
    assert.equal(versionInRange(version), true, version);
  }
  for (const version of [
    '0.3.0-rc.1', '0.3.0-beta.1', '0.2.9', '0.4.0-0', '0.4.0-alpha.1',
    '0.4.0', '0.4.1', '1.0.0', 'not-a-version',
  ]) {
    assert.equal(versionInRange(version), false, version);
  }
});

test('DSH_ACP_ALLOW_UNTESTED_DSH=1 accepts an out-of-range build only after the contract check', async t => {
  saveEnv(t, ['DSH_ACP_ROOT', 'DSH_ACP_ALLOW_UNTESTED_DSH']);
  const future = await fakePackage(t, '0.4.1');
  process.env.DSH_ACP_ROOT = future;
  delete process.env.DSH_ACP_ALLOW_UNTESTED_DSH;
  assert.throws(installation, error => {
    assert.ok(error instanceof InstallationError);
    assert.match(error.message, /Incompatible dsh version: found @deepseek-ai\/dsh 0\.4\.1/);
    return true;
  });
  process.env.DSH_ACP_ALLOW_UNTESTED_DSH = 'true';
  assert.throws(installation, /Incompatible dsh version/);
  process.env.DSH_ACP_ALLOW_UNTESTED_DSH = '1';
  const info = installationInfo();
  assert.equal(info.version, '0.4.1');
  assert.equal(info.tested, false);
  assert.equal(installation(), info.manifest);

  const broken = await fakePackage(t, '0.4.1', { contracts: false });
  process.env.DSH_ACP_ROOT = broken;
  assert.throws(installation, error => {
    assert.ok(error instanceof InstallationError);
    assert.match(error.message, /Incompatible dsh version/);
    assert.match(error.message, /missing @deepseek-ai\//);
    return true;
  });

  const wrongName = await fakePackage(t, '0.4.1', { name: '@deepseek-ai/other' });
  process.env.DSH_ACP_ROOT = wrongName;
  assert.throws(installation, /Missing dsh installation/);
});

test('an incomplete package root is refused with the missing package name', async t => {
  const dir = await fakePackage(t, DSH_VERSION, { contracts: false });
  assert.throws(() => findInstallation([dir], {}), error => {
    assert.ok(error instanceof InstallationError);
    assert.match(error.message, /Incompatible dsh version/);
    assert.match(error.message, /missing @deepseek-ai\/dsh\/profile-boot/);
    assert.equal(error.candidates.length, 1);
    assert.equal(error.candidates[0].root, realRoot(dir));
    assert.equal(error.candidates[0].version, DSH_VERSION);
    assert.match(error.candidates[0].reason, /@deepseek-ai\/dsh\/profile-boot/);
    return true;
  });
});

test('installationInfo reports the selected build and whether it is the tested one', async t => {
  saveEnv(t, ['DSH_ACP_ROOT', 'DSH_ACP_ALLOW_UNTESTED_DSH']);
  delete process.env.DSH_ACP_ALLOW_UNTESTED_DSH;
  const tested = await fakePackage(t, DSH_VERSION);
  process.env.DSH_ACP_ROOT = tested;
  const exact = installationInfo();
  assert.deepEqual(exact, {
    manifest: realpathSync(join(tested, 'package.json')),
    root: realRoot(tested),
    version: DSH_VERSION,
    tested: true,
  });
  assert.equal(installation(), exact.manifest);

  const patch = await fakePackage(t, '0.3.1');
  process.env.DSH_ACP_ROOT = patch;
  const newer = installationInfo();
  assert.equal(newer.version, '0.3.1');
  assert.equal(newer.tested, false);
  assert.equal(newer.root, realRoot(patch));
});

test('findInstallation keeps searching past an incompatible candidate', async t => {
  const wrong = await fakePackage(t, '0.4.1');
  const good = await fakePackage(t, '0.3.1');
  const info = findInstallation([wrong, good], {});
  assert.equal(info.version, '0.3.1');
  assert.equal(info.tested, false);
  assert.equal(info.root, realRoot(good));

  const old = await fakePackage(t, '0.2.0');
  assert.throws(() => findInstallation([wrong, old], {}), error => {
    assert.ok(error instanceof InstallationError);
    assert.deepEqual(error.candidates.map(candidate => candidate.version), ['0.4.1', '0.2.0']);
    assert.ok(!error.message.includes(root));
    assert.ok(!error.message.includes(wrong));
    assert.ok(!error.message.includes(old));
    return true;
  });
});

test('incompatible installation messages are client-safe and name what was found', async t => {
  saveEnv(t, ['DSH_ACP_ROOT', 'DSH_ACP_ALLOW_UNTESTED_DSH']);
  delete process.env.DSH_ACP_ALLOW_UNTESTED_DSH;
  const dir = await fakePackage(t, '0.4.1');
  process.env.DSH_ACP_ROOT = dir;
  assert.throws(installation, error => {
    assert.ok(error instanceof InstallationError);
    assert.match(error.message, /^Incompatible dsh version: found @deepseek-ai\/dsh 0\.4\.1/);
    assert.match(error.message, /this adapter supports 0\.3\.0-rc\.2 up to 0\.3\.x/);
    assert.match(error.message, /DSH_ACP_ALLOW_UNTESTED_DSH=1/);
    assert.ok(!error.message.includes(dir));
    assert.ok(!error.message.includes(root));
    assert.equal(error.candidates.length, 1);
    assert.equal(error.candidates[0].root, realRoot(dir));
    assert.equal(error.candidates[0].version, '0.4.1');
    assert.equal(typeof error.candidates[0].reason, 'string');
    return true;
  });
});
