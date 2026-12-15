import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isolated, offline, scratch } from './isolated.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const provider = fileURLToPath(new URL('../fixtures/offline-provider.js', import.meta.url));
export const root = scratch;

export async function start(t, version = 1, servers = [], existing, create = true) {
  await mkdir(root, { recursive: true });
  const dir = existing ?? await mkdtemp(join(root, 'acp-'));
  const home = join(dir, 'home');
  const cwd = join(dir, 'fixture repo');
  if (!existing) {
    await mkdir(home);
    await mkdir(cwd);
    await writeFile(join(cwd, 'sample.txt'), 'orchard-617 🥝\n');
    await writeFile(join(home, 'cordis.patch.yml'), JSON.stringify([...offline,
      { insert: [{ id: 'fixture-model', name: provider }] }]));
  }
  // Also checks an earlier client's folder, which the test hands in.
  const env = isolated({ dir, home, cwd });
  const child = spawn(process.execPath, [cli], { env, cwd: dir, windowsHide: true });
  const exited = once(child, 'close');
  const errors = [];
  child.stderr.on('data', chunk => errors.push(chunk));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = data => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
  const next = async () => {
    const line = await lines.next();
    assert.equal(line.done, false, 'Premature ACP EOF');
    const message = JSON.parse(line.value);
    assert.equal(message.jsonrpc, '2.0');
    return message;
  };
  let stopped = false;
  const shutdown = async () => {
    if (stopped) return;
    stopped = true;
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 10_000);
    const [code] = await exited;
    clearTimeout(timer);
    assert.equal(code, 0);
    assert.equal(Buffer.concat(errors).toString(), '');
  };
  t.after(async () => {
    await shutdown();
    if (!existing && dirname(dir) === root) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  send({ id: 0, method: 'initialize', params: {
    protocolVersion: version, info: { name: 't3-code', version: 'test' }, capabilities: {},
    clientInfo: { name: 't3-code', version: 'test' }, clientCapabilities: { terminal: true },
  } });
  const init = await next();
  assert.equal(init.result?.protocolVersion, version, JSON.stringify(init));
  if (version === 1) assert.equal(init.result?.agentCapabilities.loadSession, false);
  const common = { send, next, init: init.result, dir, cwd, home, shutdown };
  if (!create) return common;
  send({ id: 1, method: 'session/new', params: { cwd, mcpServers: servers } });
  const session = await next();
  const sessionId = session.result?.sessionId;
  assert.ok(sessionId, JSON.stringify(session));
  assert.equal(session.result.modes, undefined);
  const prompt = (id, text) => send({
    id, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text }] },
  });
  const cancel = () => send({ method: 'session/cancel', params: { sessionId } });
  return { ...common, prompt, cancel, sessionId, options: session.result.configOptions };
}
