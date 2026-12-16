import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { environment, offline, scratch } from '../fixtures/isolated.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const checks = ['node', 'harness', 'harness-home', 'billing', 'sign-in', 'worker', 'audio', 'index', 'logging'];
const secretPatterns = [
  /sk-[A-Za-z0-9_-]{16,}/,
  /Bearer\s+\S+/i,
  /eyJ[\w-]+\.[\w-]+\.[\w-]+/,
  /(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*\S+/i,
];

test('doctor prints one line per check and an exit code consistent with failures', { timeout: 90_000 }, async t => {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, 'doctor-'));
  const [home, temp] = ['.dsh', 'temp'].map(name => join(dir, name));
  await mkdir(home);
  await mkdir(temp);
  await writeFile(join(home, 'cordis.patch.yml'), JSON.stringify(offline));
  const env = environment({ dir, home, temp });
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

  const child = spawn(process.execPath, [cli, '--doctor'], { env, cwd: dir, windowsHide: true });
  const stdout = [];
  const stderr = [];
  child.stdout.on('data', chunk => stdout.push(chunk));
  child.stderr.on('data', chunk => stderr.push(chunk));
  const guard = setTimeout(() => child.kill(), 85_000);
  t.after(() => clearTimeout(guard));
  const [code] = await once(child, 'close');
  clearTimeout(guard);

  const output = Buffer.concat(stdout).toString();
  const lines = output.trim().split('\n');
  assert.equal(lines.length, checks.length, output);
  assert.equal(Buffer.concat(stderr).toString(), '');
  const found = [];
  for (const line of lines) {
    const match = /^(OK|WARN|FAIL) +(\S+) {2}/.exec(line);
    assert.ok(match, 'Bad doctor line: ' + line);
    found.push(match[2]);
  }
  assert.deepEqual(found, checks);
  const hasFail = lines.some(line => line.startsWith('FAIL'));
  assert.equal(code, hasFail ? 1 : 0, output);

  const worker = lines.find(line => /^(OK|WARN|FAIL) +worker  /.test(line));
  if (worker.startsWith('OK')) assert.match(worker, /provider \S+/);
  else assert.ok(worker.replace(/^(OK|WARN|FAIL) +worker  /, '').length > 0);

  for (const pattern of secretPatterns) assert.doesNotMatch(output, pattern);
});
