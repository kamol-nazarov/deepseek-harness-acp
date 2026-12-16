import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DSH_VERSION, InstallationError, installationInfo } from './installation.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

function parseNodeVersion(raw) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(raw ?? '').trim());
  if (!match) return null;
  return match.slice(1).map(Number);
}

export function nodeSupported(version) {
  const parsed = parseNodeVersion(version);
  if (!parsed) return false;
  const [major, minor, patch] = parsed;
  if (major === 24) return minor > 22 || (minor === 22 && patch >= 3);
  if (major === 26) return minor > 13 || (minor === 13 && patch >= 1);
  return major > 26;
}

function resolveNode() {
  if (process.platform === 'win32' && process.arch === 'x64') {
    try {
      const bundled = createRequire(import.meta.url).resolve('node-win-x64/bin/node.exe');
      if (existsSync(bundled)) {
        const version = execFileSync(bundled, ['-v'], { encoding: 'utf8', windowsHide: true }).trim();
        return { path: bundled, version, bundled: true };
      }
    } catch { /* Fall back to the active Node runtime. */ }
  }
  return { path: process.execPath, version: 'v' + process.versions.node, bundled: false };
}

function checkHarness() {
  try {
    const info = installationInfo();
    const bin = join(info.root, 'lib', 'bin.js');
    return { ok: true, ...info, bin: existsSync(bin) ? bin : null };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
      candidates: error instanceof InstallationError ? error.candidates : [],
    };
  }
}

export function runCliCommand(args, cliUrl) {
  const [flag, ...rest] = args;
  if (rest.length === 0 && (flag === '--version' || flag === '-v')) {
    process.stdout.write(pkg.version + '\n');
    return 0;
  }
  if (rest.length === 0 && (flag === '--help' || flag === '-h')) {
    process.stdout.write([
      `DeepSeek Harness ACP v${pkg.version}`,
      '',
      'Usage:',
      '  deepseek-harness-acp                 Start the ACP v2/v1 stdio server (for T3 Code / ACP clients)',
      '  deepseek-harness-acp --print-config  Print copy-pasteable T3 Code Local ACP settings and check setup',
      '  deepseek-harness-acp --doctor        Check Harness, sign-in, worker startup, audio and logging',
      '  deepseek-harness-acp --version       Print adapter version',
      '  deepseek-harness-acp --help          Show this help message',
      '',
    ].join('\n'));
    return 0;
  }
  if (rest.length === 0 && (flag === '--print-config' || flag === 'print-config' || flag === '--t3-config')) {
    const cliPath = fileURLToPath(cliUrl);
    const node = resolveNode();
    const nodeOk = nodeSupported(node.version);
    const currentNodeOk = nodeSupported(process.versions.node);
    const harness = checkHarness();
    const harnessLines = harness.ok
      ? [`  Harness CLI  : @deepseek-ai/dsh@${harness.version} - ${
        harness.tested ? 'OK' : `OK (untested build; verified with ${DSH_VERSION})`} (${harness.root})`]
      : [
          '  Harness CLI  : MISSING or wrong version',
          ...harness.candidates.map(candidate => `                 ${candidate.version
            ? `@deepseek-ai/dsh@${candidate.version}: ` : ''}${candidate.reason} (${candidate.root})`),
          ...(harness.candidates.length === 0 ? [`                 ${harness.reason}`] : []),
        ];
    const lines = [
      `DeepSeek Harness ACP v${pkg.version}`,
      '',
      'Add in T3 Code:',
      '  Settings -> Providers -> Add provider -> Show more -> Local ACP command',
      '',
      '  Display Name : DeepSeek Harness',
      `  Executable   : ${node.path}`,
      `  Arguments    : ${cliPath}`,
      '',
      'Checks:',
      `  Node runtime : ${node.version}${node.bundled ? ' (bundled)' : ''} - ${nodeOk ? 'OK' : 'UNSUPPORTED (requires Node ^24.22.3 || >=26.13.1)'}`,
      ...harnessLines,
    ];
    if (!harness.ok) {
      lines.push(`                 Install with: npm install -g @deepseek-ai/dsh@${DSH_VERSION}`);
    }
    if (process.platform === 'win32' && node.bundled && !currentNodeOk && harness.ok && harness.bin) {
      lines.push('', 'First-time sign-in (PowerShell — run once, then close after signing in):');
      lines.push(`  & "${node.path}" "${harness.bin}" web --host 127.0.0.1`);
    } else {
      lines.push('', 'First-time sign-in (run once in a terminal, then close after signing in):');
      lines.push('  dsh web');
    }
    process.stdout.write(lines.join('\n') + '\n');
    return 0;
  }
  process.stderr.write(`Unknown arguments: ${args.join(' ')}\nRun "deepseek-harness-acp --help" for usage.\n`);
  return 2;
}
