import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { environment, offline, scratch } from '../fixtures/isolated.js';
import { log, redact } from '../src/log.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

async function tempDir(t, prefix = 'log-') {
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(scratch, prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
}

test('logging is disabled unless DSH_ACP_LOG is a fully qualified path', async t => {
  const dir = await tempDir(t);
  const previous = process.env.DSH_ACP_LOG;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_ACP_LOG;
    else process.env.DSH_ACP_LOG = previous;
  });

  delete process.env.DSH_ACP_LOG;
  assert.equal(log.enabled, false);
  log.info('disabled/test', { n: 1 });

  process.env.DSH_ACP_LOG = 'relative.log';
  assert.equal(log.enabled, false);
  log.info('disabled/test', { n: 2 });
  assert.equal(existsSync(join(dir, 'relative.log')), false);
  assert.equal(existsSync(join(process.cwd(), 'relative.log')), false);
});

test('enabled logging appends JSON lines with expected fields', async t => {
  const dir = await tempDir(t);
  const file = join(dir, 'acp.log');
  const previous = process.env.DSH_ACP_LOG;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_ACP_LOG;
    else process.env.DSH_ACP_LOG = previous;
  });
  process.env.DSH_ACP_LOG = file;
  assert.equal(log.enabled, true);

  log.info('adapter/start', { version: '1.2.3', node: process.version });
  log.warn('worker/stderr', { line: 'warning', pid: 42 });
  log.error('worker/fail', Object.assign(new Error('boom api_key=supersecret'), { code: 'EBOOM' }),
    { sessionId: 'session-1' });

  const entries = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(entries.length, 3);
  for (const entry of entries) {
    assert.ok(!Number.isNaN(Date.parse(entry.time)));
    assert.equal(entry.pid, process.pid);
  }
  assert.equal(entries[0].level, 'info');
  assert.equal(entries[0].event, 'adapter/start');
  assert.equal(entries[0].version, '1.2.3');
  assert.equal(entries[0].node, process.version);
  assert.equal(entries[1].level, 'warn');
  assert.equal(entries[1].event, 'worker/stderr');
  assert.equal(entries[1].line, 'warning');
  assert.equal(entries[2].level, 'error');
  assert.equal(entries[2].event, 'worker/fail');
  assert.equal(entries[2].sessionId, 'session-1');
  assert.equal(entries[2].error.name, 'Error');
  assert.equal(entries[2].error.code, 'EBOOM');
  assert.match(entries[2].error.message, /^boom/);
  assert.doesNotMatch(entries[2].error.message, /supersecret/);
  assert.match(entries[2].error.message, /\[redacted\]/);
  if (process.platform !== 'win32') assert.equal(readFileSync(file).length > 0, true);
});

test('redact scrubs credentials, truncates long strings and bounds error details', () => {
  const key = 'sk-' + 'A'.repeat(24);
  const jwt = 'eyJ' + 'a'.repeat(10) + '.' + 'b'.repeat(10) + '.' + 'c'.repeat(10);
  for (const secret of [key, jwt, 'Bearer token-123', 'hunter2', 'supersecret', 'abc123']) {
    const input = [
      `key ${key}`,
      `Authorization: Bearer token-123`,
      `jwt ${jwt}`,
      `api_key=supersecret`,
      `token: abc123`,
      `password = hunter2`,
      `secret: supersecret`,
    ].join('\n');
    const out = redact(input);
    assert.doesNotMatch(out, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(out, /\[redacted\]/);
  }
  const long = redact('x'.repeat(5000));
  assert.ok(long.length <= 4000);
  assert.ok(long.length > 3900);

  const error = new Error('failed token=topsecret', {
    cause: new Error('cause-1', {
      cause: new Error('cause-2', { cause: new Error('cause-3', { cause: new Error('cause-4') }) }),
    }),
  });
  error.code = 'EFAIL';
  error.stack = Array.from({ length: 40 }, (_, i) => `    at frame ${i}`).join('\n');
  const out = redact(error);
  assert.equal(out.name, 'Error');
  assert.equal(out.code, 'EFAIL');
  assert.doesNotMatch(out.message, /topsecret/);
  assert.equal(out.stack.split('\n').length, 20);
  assert.equal(out.cause.message, 'cause-1');
  assert.equal(out.cause.cause.message, 'cause-2');
  assert.equal(out.cause.cause.cause.message, 'cause-3');
  assert.equal(out.cause.cause.cause.cause, undefined);

  const cyclic = {};
  cyclic.self = cyclic;
  assert.doesNotThrow(() => redact(cyclic));
  assert.equal(redact(cyclic).self, '[circular]');
});

test('redact finds credentials in nested JSON, escaped quotes and auth headers, and keeps the rest', () => {
  const nested = value => JSON.stringify(JSON.stringify(value));
  const cases = [
    // JSON inside a JSON string, as Harness stderr or an error message can carry it.
    [nested({ apiKey: 'opaque-secret-value', ok: 1 }), ['opaque-secret-value'], ['ok']],
    [JSON.stringify(nested({ password: 'tr1ple-level' })), ['tr1ple-level'], []],
    // An escaped quote inside the value must not end it early.
    [JSON.stringify({ password: 'abc"def-suffix', next: 'visible' }), ['def-suffix'], ['visible']],
    [nested({ password: 'abc"def-suffix2', next: 'visible2' }), ['def-suffix2'], ['visible2']],
    ['Authorization: Bearer tok-abc123 trailing', ['tok-abc123'], ['trailing']],
    ['authorization: Basic dXNlcjpwYXNz next', ['dXNlcjpwYXNz'], ['next']],
    [JSON.stringify({ authorization: 'Bearer tok-xyz', keep: 'me' }), ['tok-xyz'], ['keep', 'me']],
    ["token='s3cr3t with space' after", ['s3cr3t', 'with space'], ['after']],
    ['{"secret":"never-closed', ['never-closed'], []],
    ['inputTokens: 512 outputTokens=40', [], ['inputTokens: 512', 'outputTokens=40']],
  ];
  for (const [input, hidden, kept] of cases) {
    const out = redact(input);
    for (const secret of hidden) assert.ok(!out.includes(secret), `${input} -> ${out}`);
    for (const text of kept) assert.ok(out.includes(text), `${input} -> ${out}`);
    assert.ok(!out.includes(']]'), `${input} -> ${out}`);
  }
});

test('log rotates at the configured size and replaces the older backup', async t => {
  const dir = await tempDir(t);
  const file = join(dir, 'acp.log');
  const previous = process.env.DSH_ACP_LOG;
  const previousMax = log.maxBytes;
  t.after(() => {
    log.maxBytes = previousMax;
    if (previous === undefined) delete process.env.DSH_ACP_LOG;
    else process.env.DSH_ACP_LOG = previous;
  });
  process.env.DSH_ACP_LOG = file;
  log.maxBytes = 250;
  for (let i = 0; i < 12; i++) log.info('rotate/test', { i, pad: 'x'.repeat(40) });

  assert.equal(existsSync(file), true);
  assert.equal(existsSync(file + '.1'), true);
  const current = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const older = readFileSync(file + '.1', 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(current.at(-1).i, 11);
  assert.ok(older[0].i > 0, 'the backup was replaced after later rotations');
  assert.ok([...current, ...older].every(entry => entry.event === 'rotate/test' && entry.level === 'info'));
});

test('logging failures never throw, never create parent folders, and disable logging', async t => {
  const dir = await tempDir(t);
  const previous = process.env.DSH_ACP_LOG;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_ACP_LOG;
    else process.env.DSH_ACP_LOG = previous;
  });
  process.env.DSH_ACP_LOG = join(dir, 'missing', 'acp.log');
  const fresh = await import(new URL('../src/log.js', import.meta.url).href + '?failure=' + Date.now());
  assert.equal(fresh.log.enabled, true);
  for (let i = 0; i < 5; i++) assert.doesNotThrow(() => fresh.log.info('failure/test', { i }));
  assert.equal(existsSync(join(dir, 'missing')), false);
  assert.equal(fresh.log.enabled, false);
});

test('server stdout stays pure JSON-RPC when logging is enabled', { timeout: 30_000 }, async t => {
  const dir = await tempDir(t, 'log-server-');
  const home = join(dir, 'home');
  await mkdir(home);
  await writeFile(join(home, 'cordis.patch.yml'), JSON.stringify(offline));
  const logPath = join(dir, 'acp.log');
  const env = { ...environment({ dir, home }), DSH_ACP_LOG: logPath };
  const child = spawn(process.execPath, [cli], { env, cwd: dir, windowsHide: true });
  const exited = once(child, 'close');
  const stdout = [];
  const stderr = [];
  child.stdout.on('data', chunk => stdout.push(chunk));
  child.stderr.on('data', chunk => stderr.push(chunk));
  let stopped = false;
  t.after(async () => {
    if (!stopped) {
      stopped = true;
      if (!child.stdin.writableEnded) child.stdin.end();
      const guard = setTimeout(() => child.kill(), 10_000);
      try { await exited; } finally { clearTimeout(guard); }
    }
  });

  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: 2, info: { name: 'preview', version: '2' }, capabilities: {} },
  }) + '\n');
  const first = await lines.next();
  assert.equal(first.done, false, 'Premature ACP EOF');
  assert.equal(JSON.parse(first.value).id, 1);

  child.stdin.end();
  const guard = setTimeout(() => child.kill(), 10_000);
  const [code] = await exited;
  clearTimeout(guard);
  stopped = true;
  assert.equal(code, 0);
  assert.equal(Buffer.concat(stderr).toString(), '');

  const output = Buffer.concat(stdout).toString().trim().split('\n');
  assert.ok(output.length >= 1);
  for (const line of output) {
    const message = JSON.parse(line);
    assert.equal(message.jsonrpc, '2.0');
  }
  const entries = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(entries.some(entry => entry.event === 'adapter/start' && entry.level === 'info'));
  assert.ok(entries.some(entry => entry.event === 'adapter/stop' && entry.level === 'info'));
});
