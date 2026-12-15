import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { v2, updates } from '../fixtures/v2-client.js';

const timeout = 60_000;
const replayFrom = { type: 'start' };

// The T3 client maps a terminal to a tool only when the reference is in
// tool_call_update.content. Without that link the first terminal update
// creates a second tool card, even if its bytes arrive a little later.
function linkedTerminal(messages) {
  const first = messages.findIndex(u => u.sessionUpdate === 'terminal_update');
  assert.ok(first > 0);
  const { terminalId } = messages[first];
  const anchors = messages.slice(0, first).filter(u => u.sessionUpdate === 'tool_call_update' &&
    u.content?.some(item => item.type === 'terminal' && item.terminalId === terminalId));
  assert.equal(anchors.length, 1, 'Link the shell tool before the first terminal update');
  assert.equal(anchors[0].toolCallId, messages.find(u => u.kind === 'execute').toolCallId);
  assert.equal(messages.some(u => u.sessionUpdate === 'tool_call_content_chunk' &&
    u.content?.terminalId === terminalId), false, 'A client must see only one terminal reference');
  return terminalId;
}

test('discovery leaves no row, explicit close preserves an empty session, and concurrent resume has one owner',
  { timeout }, async t => {
    const owner = await v2(t);
    const { sessionId, cwd } = owner;
    const other = await v2(t, [], owner);
    other.send({ id: 2, method: 'session/list', params: {} });
    assert.deepEqual((await other.next()).result.sessions, []);
    owner.request(2, 'session/close');
    assert.deepEqual((await owner.next()).result, {});
    const empty = await other.resume(3, { replayFrom });
    assert.equal(empty.updates[0].sessionUpdate, 'replay_complete');
    owner.request(3, 'session/resume', { cwd });
    assert.equal((await owner.next()).error.code, -32600);
    assert.equal((await other.turn(4, 'owned')).text, 'Answer owned');
    await other.shutdown();
    const replayed = await owner.resume(4, { replayFrom });
    assert.deepEqual(replayed.updates[0].content, [{ type: 'text', text: 'owned' }]);
    assert.equal((await owner.turn(5, 'previous')).text, 'Answer owned');
    owner.send({ id: 6, method: 'session/new', params: { cwd } });
    assert.notEqual((await owner.next()).result.sessionId, sessionId);
    await owner.shutdown();
    const final = await v2(t, [], owner);
    final.send({ id: 7, method: 'session/list', params: { cwd } });
    assert.deepEqual((await final.next()).result.sessions.map(s => s.sessionId), [sessionId]);
    await final.shutdown();
  });

test('a background terminal streams past idle, survives foreground cancel and stops only on terminal/cancel',
  { timeout }, async t => {
    const c = await v2(t);
    c.submit(2, 'background');
    const observed = await c.collect((m, all) => {
      const events = updates(all);
      const bytes = events.filter(u => u.data).map(u => Buffer.from(u.data, 'base64'));
      return events.some(u => u.state === 'idle') && Buffer.concat(bytes).toString().includes('early-marker');
    });
    const messages = updates(observed);
    const started = messages.find(u => u.sessionUpdate === 'terminal_update');
    assert.deepEqual(started.capabilities, { cancel: {} });
    const { terminalId } = started;
    assert.equal(linkedTerminal(messages), terminalId);
    const active = [{ type: 'terminal', terminalId }];
    assert.deepEqual(messages.find(u => u.state === 'idle').background, active);
    assert.equal(messages.some(u => u.exitStatus), false);
    c.cancel();
    const resumed = await c.resume(3, { replayFrom });
    assert.deepEqual(resumed.updates.find(u => u.state === 'idle').background, active);
    const snapshot = resumed.updates.find(u => u.terminalId === terminalId);
    assert.match(Buffer.from(snapshot.output.data, 'base64').toString(), /early-marker/);
    // A client can reattach without replaying any conversation history.
    const current = (await c.resume(30)).updates;
    assert.deepEqual(current.map(u => u.sessionUpdate), ['terminal_update', 'state_update', 'session_info_update']);
    assert.equal(current[0].terminalId, terminalId);
    assert.equal(current[0].command, started.command);
    assert.deepEqual(current[0].capabilities, { cancel: {} });
    assert.match(Buffer.from(current[0].output.data, 'base64').toString(), /early-marker/);
    assert.deepEqual(current[1].background, active);
    c.request(4, 'terminal/cancel', { terminalId: 'no-such-terminal' });
    assert.equal((await c.next()).error.code, -32602);
    c.request(5, 'terminal/cancel', { terminalId });
    const result = await c.collect((_, all) => all.some(m => m.id === 5) &&
      updates(all).some(u => u.state === 'idle' && u.background.length === 0));
    assert.deepEqual(result.find(m => m.id === 5).result, {});
    const end = updates(result).find(u => u.exitStatus);
    assert.equal(end.terminalId, terminalId);
    assert.equal(end.capabilities, null);
    c.request(6, 'terminal/cancel', { terminalId });
    assert.equal((await c.next()).error.code, -32602);
  });

test('v2 lifecycle, permissions, message IDs, hashed retries, cold replay and native continuity', { timeout }, async t => {
  const first = await v2(t);
  const { cwd, sessionId, next, request, submit, collect, answer } = first;
  const empty = await first.resume(2, { replayFrom });
  assert.deepEqual(empty.updates.map(u => u.sessionUpdate), ['replay_complete', 'state_update', 'session_info_update']);
  assert.equal(empty.updates[1].state, 'idle');
  const key = 'request-marker-cAsE';
  submit(3, 'read', key);
  submit(4, 'read', key);
  const frames = await collect(m => m.method === 'session/request_permission');
  const { params: permission, id } = frames.at(-1);
  const initial = updates(frames);
  const user = initial.find(u => u.sessionUpdate === 'user_message');
  assert.equal(initial.filter(u => u.sessionUpdate === 'user_message').length, 1);
  assert.deepEqual(user.content, [{ type: 'text', text: 'read' }]);
  for (const id of [3, 4]) assert.deepEqual(frames.find(m => m.id === id).result, { messageId: user.messageId });
  assert.doesNotMatch(JSON.stringify(frames), /request-marker/);
  const thoughts = initial.filter(u => u.sessionUpdate === 'agent_thought_chunk');
  assert.equal(thoughts.length, 2);
  assert.ok(thoughts[0].messageId);
  assert.equal(thoughts[0].messageId, thoughts[1].messageId);
  assert.notEqual(thoughts[0].messageId, initial.find(u => u.sessionUpdate === 'agent_message_chunk').messageId);
  const tool = initial.find(u => u.sessionUpdate === 'tool_call_update');
  assert.equal(tool.status, 'pending');
  assert.equal(tool.kind, 'read');
  assert.deepEqual(permission.subject, { type: 'tool_call', toolCall: Object.fromEntries(
    Object.entries(tool).filter(([name]) => name !== 'sessionUpdate')) });
  assert.match(permission.description, /Fixture permission/);
  assert.equal(initial.at(-1).state, 'requires_action');
  const paused = await first.resume(5, { replayFrom });
  assert.equal(paused.updates.at(-3).sessionUpdate, 'replay_complete');
  assert.equal(paused.updates.at(-2).state, 'requires_action');
  assert.equal(paused.updates.filter(u => u.state).length, 1);
  assert.equal(paused.updates.find(u => u.toolCallId)?.status, 'pending');
  answer(id, 'allow-once');
  const completion = updates(await collect(m => m.params?.update?.state === 'idle'));
  assert.equal(completion[0].state, 'running');
  assert.equal(completion.at(-1).stopReason, 'end_turn');
  const events = completion.filter(u => u.toolCallId === tool.toolCallId);
  assert.deepEqual(events.map(u => u.status ?? u.sessionUpdate), ['in_progress', 'tool_call_content_chunk', 'completed']);
  assert.match(events[1].content.content.text, /orchard-617/);
  assert.equal(events[1].content.content.text, events[2].rawOutput);
  submit(6, 'read', key);
  assert.deepEqual((await next()).result, { messageId: user.messageId });
  const config = await first.configure(7, 'thought_level', 'low');
  const ref = [{ type: 'text', text: 'Open ' }, { type: 'resource_link', name: 'fixture', uri: 'file:///unopened.txt' }];
  await first.turn(8, ref);
  request(9, 'session/close');
  assert.deepEqual((await next()).result, {});
  await first.shutdown();
  const index = await readFile(join(first.home, 'deepseek-harness-acp', 'index.sqlite'));
  for (const value of [key, 'orchard-617', 'unopened.txt']) assert.equal(index.includes(value), false);

  const second = await v2(t, [], first);
  second.send({ id: 10, method: 'session/list', params: { cwd } });
  const list = (await second.next()).result.sessions;
  assert.deepEqual(list.map(s => s.sessionId), [sessionId]);
  assert.ok(Date.parse(list[0].updatedAt));
  second.request(11, 'session/resume', { cwd: dirname(cwd), replayFrom });
  assert.equal((await second.next()).error.code, -32602);
  const cold = await second.resume(12, { replayFrom });
  assert.deepEqual(cold.configOptions, config);
  assert.deepEqual(cold.updates.filter(u => u.sessionUpdate === 'user_message').map(u => u.content), [user.content, ref]);
  assert.equal(cold.updates[0].messageId, user.messageId);
  assert.equal(cold.updates.find(u => u.sessionUpdate === 'agent_thought')?.messageId, thoughts[0].messageId);
  assert.equal(cold.updates.filter(u => u.sessionUpdate === 'replay_complete').length, 1);
  assert.equal(cold.updates.at(-2).state, 'idle');
  assert.equal(cold.updates.some(u => u.sessionUpdate.endsWith('_chunk')), false);
  const restored = cold.updates.filter(u => u.toolCallId);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].toolCallId, tool.toolCallId);
  assert.equal(restored[0].status, 'completed');
  assert.match(restored[0].content[0].content.text, /orchard-617/);
  second.submit(13, 'read', key);
  assert.deepEqual((await second.next()).result, { messageId: user.messageId });
  assert.equal((await second.turn(14, 'previous')).text, 'Answer Open fixture <file:///unopened.txt>');
  assert.equal((await second.turn(15, 'config')).text, 'Answer deepseek-flash/low');
  assert.deepEqual((await second.resume(16)).updates.map(u => u.sessionUpdate), ['state_update', 'session_info_update']);
  await second.shutdown();
});

test('pipelined settings, replay and a new turn keep distinct message boundaries', { timeout }, async t => {
  const c = await v2(t);
  const first = await c.turn(2, 'config');
  const resume = id => c.request(id, 'session/resume', { cwd: c.cwd, replayFrom });
  c.request(3, 'session/set_config_option', { type: 'id', configId: 'model', value: 'deepseek-v4-pro' });
  resume(4);
  c.submit(5, 'config');
  // A replay includes its own idle snapshot. Wait for the new turn to finish.
  const frames = await c.collect((_, all) => {
    const list = updates(all);
    return [3, 4, 5].every(id => all.some(f => !f.method && f.id === id)) &&
      list.some(u => u.state === 'running') && list.at(-1)?.state === 'idle';
  });
  // The two control responses may arrive in either order, each after its own updates.
  const at = id => frames.findIndex(f => !f.method && f.id === id);
  const changed = frames.findIndex(f => f.params?.update?.sessionUpdate === 'config_option_update');
  assert.ok(changed >= 0 && changed < at(3));
  const config = frames[at(3)].result.configOptions;
  assert.equal(config.find(o => o.configId === 'model').currentValue, 'deepseek-v4-pro');
  assert.deepEqual(frames[at(4)].result.configOptions, config);
  const list = updates(frames);
  const end = list.findIndex(u => u.sessionUpdate === 'replay_complete');
  assert.ok(end >= 0 && end < list.findIndex(u => u.state === 'running'));
  assert.ok(updates(frames.slice(0, at(4))).some(u => u.sessionUpdate === 'replay_complete'));
  const ids = changes => changes.filter(u => u.sessionUpdate === 'user_message').map(u => u.messageId);
  const second = frames[at(5)].result.messageId;
  assert.notEqual(second, first.messageId);
  assert.deepEqual(ids(list.slice(0, end)), [first.messageId]);
  assert.deepEqual(ids(list.slice(end)), [second]);
  assert.equal(list.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text).join(''),
    'Answer deepseek-v4-pro/high');

  resume(6);
  resume(7);
  for (const id of [6, 7]) {
    const batch = await c.untilResponse(id);
    assert.deepEqual(batch.at(-1).result.configOptions, config);
    const replay = updates(batch);
    assert.deepEqual(ids(replay), [first.messageId, second]);
    assert.equal(replay.filter(u => u.sessionUpdate === 'replay_complete').length, 1);
  }
});

test('v2 overlapping prompts are FIFO, request cancellation withdraws retries and late permission grants fail closed',
  { timeout }, async t => {
    const c = await v2(t);
    const { collect, submit, answer, send, next, cancel, request } = c;
    submit(2, 'read');
    const requestFrames = await collect(m => m.method === 'session/request_permission');
    const pending = requestFrames.at(-1);
    submit(3, 'first');
    submit(4, 'second', 'shared');
    submit(5, 'second', 'shared');
    submit(6, 'third');
    send({ method: '$/cancel_request', params: { requestId: 5 } });
    const cancelled = [await next(), await next()];
    assert.deepEqual(cancelled.map(m => m.id).sort(), [4, 5]);
    assert.ok(cancelled.every(m => m.error.code === -32800));
    answer(pending.id, 'reject-once');
    const batch = await collect((_, all) => updates(all).filter(u => u.state === 'idle').length === 3);
    const stream = updates(batch);
    assert.deepEqual(stream.filter(u => u.state).map(u => u.state), ['running', 'idle', 'running', 'idle', 'running', 'idle']);
    assert.deepEqual(stream.filter(u => u.sessionUpdate === 'user_message').map(u => u.content[0].text), ['first', 'third']);
    assert.equal(stream.find(u => u.status === 'failed').toolCallId, pending.params.subject.toolCall.toolCallId);
    assert.doesNotMatch(JSON.stringify(batch), /orchard-617/);
    assert.ok((await c.turn(7, 'second', { key: 'shared' })).messageId);

    submit(8, 'write-blocked');
    const write = (await collect(m => m.method === 'session/request_permission')).at(-1);
    submit(9, 'never inserted');
    cancel();
    submit(10, 'after cancel');
    const ending = await collect((m, all) => updates(all).filter(u => u.state === 'idle').length === 2);
    assert.equal(ending.find(m => m.id === 9).error.code, -32800);
    assert.ok(ending.find(m => m.id === 10).result.messageId);
    assert.equal(ending.find(m => m.method === '$/cancel_request').params.requestId, write.id);
    assert.deepEqual(updates(ending).filter(u => u.state === 'idle').map(u => u.stopReason), ['cancelled', 'end_turn']);
    const result = updates(ending).find(u => u.sessionUpdate === 'tool_call_update');
    assert.equal(result.toolCallId, write.params.subject.toolCall.toolCallId);
    assert.equal(result.status, 'cancelled');
    answer(write.id, 'allow-once');
    await assert.rejects(readFile(join(c.cwd, 'write-blocked.txt')), { code: 'ENOENT' });

    submit(11, 'read');
    const final = (await collect(m => m.method === 'session/request_permission')).at(-1);
    request(12, 'session/close');
    const closing = await c.untilResponse(12);
    assert.equal(closing.find(m => m.method === '$/cancel_request').params.requestId, final.id);
    assert.equal(updates(closing).at(-1).stopReason, 'cancelled');
    assert.deepEqual(closing.at(-1).result, {});
    request(13, 'session/close');
    assert.deepEqual((await next()).result, {});
    submit(14, 'closed');
    assert.equal((await next()).error.code, -32002);
  });

test('v2 aborts before insertion, hides diagnostics after insertion, and handles active reattachment', { timeout }, async t => {
  const c = await v2(t);
  c.submit(2, 'slow', 'unused');
  c.cancel();
  const before = await c.collect((_, all) => all.some(m => m.id === 2) && updates(all).some(u => u.state === 'idle'));
  assert.equal(before.find(m => m.id === 2).error.code, -32800);
  assert.deepEqual(updates(before).map(u => u.state), ['running', 'idle']);
  assert.equal(updates(before).at(-1).stopReason, 'cancelled');
  c.submit(3, 'slow', 'unused');
  const live = await c.collect(m => m.params?.update?.content?.text === 'started');
  const replay = await c.resume(4, { replayFrom });
  assert.equal(replay.updates[0].messageId, live.find(m => m.id === 3).result.messageId);
  assert.equal(replay.updates[1].content[0].text, 'started');
  assert.equal(replay.updates.at(-2).state, 'running');
  c.cancel();
  assert.equal(updates(await c.collect(m => m.params?.update?.state === 'idle')).at(-1).stopReason, 'cancelled');
  const auth = await c.turn(5, 'auth-error', { stopReason: 'error' });
  assert.equal(auth.messages.at(-1).error.code, -32000);
  assert.doesNotMatch(JSON.stringify(auth), /private-test-detail/);
  await c.turn(6, 'limit', { stopReason: 'max_tokens' });
});

test('v2 approved diff and display terminal survive native replay without re-execution', { timeout }, async t => {
  const c = await v2(t);
  const file = join(c.cwd, 'write-card.txt');
  const denied = await c.turn(2, 'write-card', { permission: 'unknown' });
  assert.equal(denied.messages.some(u => u.content?.type === 'diff'), false);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  const approved = await c.turn(3, 'write-card', { permission: 'allow-once' });
  for (const { frames } of [denied, approved]) {
    // This T3 build shows only the paths in its file approval dialog.
    const notice = frames.findIndex(f => f.params?.update?.sessionUpdate === 'notice');
    const ask = frames.findIndex(f => f.method === 'session/request_permission');
    assert.ok(notice >= 0 && notice < ask);
    const { title, description } = frames[notice].params.update;
    assert.match(title, /workspace write access/i);
    assert.equal(description, frames[ask].params.description);
    assert.match(description, /escalate sandbox to workspace-write: Create a disposable test file/);
  }
  const diff = approved.messages.find(u => u.content?.type === 'diff').content;
  assert.deepEqual(diff.changes, [{ operation: 'add', path: file, fileType: 'text' }]);
  assert.equal(diff.patch.format, 'git_patch');
  assert.match(diff.patch.text, /--- \/dev\/null\n/);
  assert.match(diff.patch.text, /\+Created after approval\./);
  assert.equal(await readFile(file, 'utf8'), 'Created after approval.');
  await writeFile(file, 'Changed after the turn');

  const shell = await c.turn(4, 'shell', { permission: 'allow-once' });
  const terminalId = linkedTerminal(shell.messages);
  const output = shell.messages.filter(u => u.terminalId === terminalId);
  assert.match(output[0].command, /shell-615/);
  assert.equal(output[0].cwd, c.cwd);
  const bytes = output.filter(u => u.sessionUpdate === 'terminal_output_chunk').map(u => Buffer.from(u.data, 'base64'));
  assert.match(Buffer.concat(bytes).toString(), /shell-615/);
  assert.equal(output.at(-1).exitStatus.exitCode, 0);
  c.request(5, 'session/close');
  assert.deepEqual((await c.next()).result, {});
  const cold = await c.resume(6, { replayFrom });
  assert.equal(cold.updates.some(u => u.sessionUpdate === 'notice'), false);
  assert.deepEqual(cold.updates.flatMap(u => Array.isArray(u.content) ? u.content : []).find(v => v.type === 'diff'), diff);
  assert.equal(linkedTerminal(cold.updates), terminalId);
  assert.equal(cold.updates.find(u => u.terminalId === terminalId).exitStatus.exitCode, 0);
  assert.equal(await readFile(file, 'utf8'), 'Changed after the turn');
});
