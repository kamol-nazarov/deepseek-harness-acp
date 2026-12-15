import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { DSH_VERSION, installation } from '../src/installation.js';
import { root, start } from '../fixtures/client.js';

test('matches the installed Harness version and refuses a different release', async t => {
  const actual = JSON.parse(await readFile(installation(), 'utf8'));
  assert.equal(actual.name, '@deepseek-ai/dsh');
  assert.equal(actual.version, DSH_VERSION);
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'version-'));
  const original = process.env.DSH_ACP_ROOT;
  t.after(async () => {
    if (original === undefined) delete process.env.DSH_ACP_ROOT;
    else process.env.DSH_ACP_ROOT = original;
    if (dirname(dir) === root) await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: actual.name, version: '0.0.0' }));
  process.env.DSH_ACP_ROOT = dir;
  assert.throws(installation, /Incompatible dsh version/);
});

test('real SDK, live deltas, native read, permissions, cancellation and second turns', { timeout: 45_000 }, async t => {
  const { send, next, prompt, cancel, sessionId, cwd } = await start(t);
  const update = async type => {
    const frame = await next();
    assert.equal(frame.method, 'session/update', JSON.stringify(frame));
    assert.equal(frame.params.sessionId, sessionId);
    assert.equal(frame.params.update.sessionUpdate, type);
    return frame.params.update;
  };
  const done = async (id, stopReason = 'end_turn') => {
    assert.deepEqual(await next(), { jsonrpc: '2.0', id, result: { stopReason } });
  };
  const ids = new Set();
  for (const [i, answer] of ['allow-once', 'reject-once', 'cancel'].entries()) {
    prompt(i + 2, 'read');
    assert.equal((await update('agent_thought_chunk')).content.text, 'Checking ');
    assert.equal((await update('agent_thought_chunk')).content.text, 'fixture.');
    assert.equal((await update('agent_message_chunk')).content.text, 'Opening file.\n');
    const tool = await update('tool_call');
    assert.equal(tool.kind, 'read');
    assert.equal(tool.status, 'pending');
    assert.equal(tool.rawInput.file_path, 'sample.txt');
    assert.deepEqual(tool.locations, [{ path: join(cwd, 'sample.txt') }]);
    assert.ok(!ids.has(tool.toolCallId));
    ids.add(tool.toolCallId);
    const permission = await next();
    assert.equal(permission.method, 'session/request_permission');
    assert.equal(permission.params.toolCall.toolCallId, tool.toolCallId);
    assert.match(permission.params.toolCall.title, /Fixture permission/);
    assert.deepEqual(permission.params.options.map(o => o.kind), ['allow_once', 'reject_once']);
    if (answer === 'cancel') {
      cancel();
      const withdraw = await next();
      assert.equal(withdraw.method, '$/cancel_request');
      assert.equal(withdraw.params.requestId, permission.id);
      // A stale grant must not execute the tool.
      send({ id: permission.id, result: { outcome: { outcome: 'selected', optionId: 'allow-once' } } });
    } else {
      send({ id: permission.id, result: { outcome: { outcome: 'selected', optionId: answer } } });
    }
    if (answer === 'allow-once') {
      const running = await update('tool_call_update');
      assert.equal(running.toolCallId, tool.toolCallId);
      assert.equal(running.status, 'in_progress');
    }
    const result = await update('tool_call_update');
    assert.equal(result.toolCallId, tool.toolCallId);
    assert.equal(result.status, answer === 'allow-once' ? 'completed' : 'failed');
    if (answer === 'allow-once') assert.match(result.rawOutput, /orchard-617 🥝/);
    else assert.doesNotMatch(result.rawOutput, /orchard-617/);
    if (answer !== 'cancel') {
      assert.equal((await update('agent_message_chunk')).content.text, 'Answer ');
      assert.match((await update('agent_message_chunk')).content.text, i ? /refused/ : /orchard-617/);
    }
    await done(i + 2, answer === 'cancel' ? 'cancelled' : 'end_turn');
  }
  prompt(5, 'slow');
  assert.equal((await update('agent_message_chunk')).content.text, 'started');
  prompt(6, 'busy');
  assert.equal((await next()).error.code, -32600);
  cancel();
  await done(5, 'cancelled');
  prompt(7, 'limit');
  assert.equal((await update('agent_message_chunk')).content.text, 'Answer ');
  assert.equal((await update('agent_message_chunk')).content.text, 'limit');
  await done(7, 'max_tokens');
  send({ id: 8, method: 'session/close', params: { sessionId } });
  assert.deepEqual((await next()).result, {});
  prompt(9, 'gone');
  assert.equal((await next()).error.code, -32002);
});

test('Harness asks before granting a file write and never reuses a one-time grant', { timeout: 35_000 }, async t => {
  const { send, next, prompt, cwd } = await start(t);
  for (const [i, optionId] of ['reject-once', 'allow-once', 'reject-once'].entries()) {
    const file = join(cwd, 'write-' + i + '.txt');
    prompt(i + 2, 'write-' + i);
    const tool = (await next()).params.update;
    assert.equal(tool.kind, 'edit');
    assert.equal(tool.status, 'pending');
    assert.equal((await next()).params.update.status, 'in_progress');
    const permission = await next();
    assert.equal(permission.method, 'session/request_permission', JSON.stringify(permission));
    assert.equal(permission.params.toolCall.toolCallId, tool.toolCallId);
    assert.match(permission.params.toolCall.title, /Create a disposable test file/);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
    send({ id: permission.id, result: { outcome: { outcome: 'selected', optionId } } });
    const final = (await next()).params.update;
    assert.equal(final.toolCallId, tool.toolCallId);
    if (optionId === 'allow-once') {
      assert.equal(final.status, 'completed', final.rawOutput);
      assert.equal(await readFile(file, 'utf8'), 'Created after approval.');
    } else {
      assert.equal(final.status, 'failed');
      await assert.rejects(readFile(file), { code: 'ENOENT' });
    }
    assert.equal((await next()).params.update.content.text, 'Answer ');
    assert.equal((await next()).params.update.sessionUpdate, 'agent_message_chunk');
    assert.equal((await next()).result.stopReason, 'end_turn');
  }
});

test('cancels during startup, keeps context between prompts and suppresses raw model errors', { timeout: 35_000 }, async t => {
  const { send, next, prompt, cancel, sessionId } = await start(t);
  prompt(2, 'slow');
  cancel();
  assert.deepEqual((await next()).result, { stopReason: 'cancelled' });
  const uri = 'file:///unopened-example.txt';
  send({ id: 3, method: 'session/prompt', params: { sessionId, prompt: [
    { type: 'text', text: 'Reference ' }, { type: 'resource_link', name: 'note', uri },
  ] } });
  for (const id of [3, 4]) {
    if (id === 4) prompt(id, 'previous');
    assert.equal((await next()).params.update.content.text, 'Answer ');
    assert.equal((await next()).params.update.content.text, 'Reference note <' + uri + '>');
    assert.deepEqual(await next(), { jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
  prompt(5, 'auth-error');
  const error = await next();
  assert.equal(error.error?.code, -32000);
  assert.match(error.error.message, /dsh web/);
  assert.doesNotMatch(JSON.stringify(error), /private-test-detail/);
});

test('closing one active session withdraws its request without disturbing another workspace', { timeout: 45_000 }, async t => {
  const { send, next, prompt, cwd, sessionId } = await start(t);
  const other = join(dirname(cwd), 'other repo');
  await mkdir(other);
  await writeFile(join(other, 'sample.txt'), 'another-folder-918');
  send({ id: 2, method: 'session/new', params: { cwd: other, mcpServers: [] } });
  const second = (await next()).result.sessionId;
  const readUntilPermission = async (id, folder) => {
    for (;;) {
      const frame = await next();
      assert.equal(frame.params?.sessionId, id);
      if (frame.method === 'session/request_permission') {
        assert.equal(frame.params.toolCall.locations[0].path, join(folder, 'sample.txt'));
        return frame.id;
      }
      assert.equal(frame.method, 'session/update');
    }
  };
  prompt(3, 'read');
  const firstRequest = await readUntilPermission(sessionId, cwd);
  send({ id: 4, method: 'session/prompt', params: { sessionId: second, prompt: [{ type: 'text', text: 'read' }] } });
  const secondRequest = await readUntilPermission(second, other);
  assert.notEqual(firstRequest, secondRequest);
  send({ id: 5, method: 'session/close', params: { sessionId } });
  const results = new Map();
  let withdrawn = false;
  while (results.size < 2) {
    const message = await next();
    if (message.method === '$/cancel_request') {
      assert.equal(message.params.requestId, firstRequest);
      withdrawn = true;
    } else if (message.method === 'session/update') {
      assert.equal(message.params.sessionId, sessionId);
      assert.equal(message.params.update.status, 'failed');
    } else {
      assert.ok([3, 5].includes(message.id));
      results.set(message.id, message.result);
    }
  }
  assert.ok(withdrawn);
  assert.deepEqual(results.get(3), { stopReason: 'cancelled' });
  assert.deepEqual(results.get(5), {});
  send({ id: secondRequest, result: { outcome: { outcome: 'selected', optionId: 'allow-once' } } });
  let output;
  for (;;) {
    const message = await next();
    if (message.id === 4) {
      assert.equal(message.result.stopReason, 'end_turn');
      break;
    }
    assert.equal(message.params.sessionId, second);
    if (message.params.update.status === 'completed') output = message.params.update.rawOutput;
  }
  assert.match(output, /another-folder-918/);
  assert.doesNotMatch(output, /orchard-617/);
});
