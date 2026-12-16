import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pkg from '../package.json' with { type: 'json' };
import { nodeSupported } from '../src/cli-info.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const run = promisify(execFile);

test('nodeSupported matches the declared Node engine range', () => {
  assert.equal(nodeSupported('v24.22.2'), false);
  assert.equal(nodeSupported('v24.22.3'), true);
  assert.equal(nodeSupported('v24.24.0'), true);
  assert.equal(nodeSupported('v25.0.0'), false);
  assert.equal(nodeSupported('v26.13.0'), false);
  assert.equal(nodeSupported('v26.13.1'), true);
  assert.equal(nodeSupported('v27.0.0'), true);
  assert.equal(nodeSupported('invalid'), false);
});

test('CLI flags print version, help, T3 config and reject unknown arguments', async () => {
  const version = await run(process.execPath, [cli, '--version'], { windowsHide: true });
  assert.equal(version.stdout.trim(), pkg.version);
  assert.equal(version.stderr, '');

  const help = await run(process.execPath, [cli, '--help'], { windowsHide: true });
  assert.match(help.stdout, /--print-config/);
  assert.match(help.stdout, /--doctor/);
  assert.equal(help.stderr, '');

  const config = await run(process.execPath, [cli, '--print-config'], { windowsHide: true });
  assert.match(config.stdout, new RegExp(`DeepSeek Harness ACP v${pkg.version.replaceAll('.', '\\.')}`));
  assert.match(config.stdout, /Display Name\s*:\s*DeepSeek Harness/);
  assert.match(config.stdout, /Executable\s*:\s*.+/);
  assert.match(config.stdout, /Arguments\s*:\s*.+cli\.js/);
  assert.match(config.stdout, /Harness CLI\s*:\s*@deepseek-ai\/dsh@\S+\s+-\s+OK/);
  assert.equal(config.stderr, '');

  await assert.rejects(
    run(process.execPath, [cli, '--not-a-flag'], { windowsHide: true }),
    error => error.code === 2 && /Unknown arguments/.test(error.stderr),
  );
});
