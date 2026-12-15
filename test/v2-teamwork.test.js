import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { v2, updates } from '../fixtures/v2-client.js';

const timeout = 90_000;
const teamwork = options => options.find(o => o.configId === 'teamwork');
const call = (name, args) => 'call ' + JSON.stringify([name, args]);
const board = messages => messages.filter(m => m.sessionUpdate === 'plan_update' && m.plan.planId === 'team').at(-1)?.plan;
const toolList = async (c, id) => JSON.parse((await c.turn(id, 'probe-team-tools')).text.slice(7));
const start = (name, job, tool = 'subagent') => call(tool, {
  name, description: 'Check the fixture', prompt: 'team-fixture-' + job,
});

async function toggle(c, id, value) {
  c.request(id, 'session/set_config_option', { type: 'boolean', configId: 'teamwork', value });
  const frames = await c.untilResponse(id);
  const response = frames.pop();
  assert.ok(response.result, JSON.stringify(response.error));
  assert.equal(teamwork(response.result.configOptions).currentValue, value);
  const messages = updates(frames);
  assert.deepEqual(messages.find(m => m.sessionUpdate === 'config_option_update')?.configOptions,
    response.result.configOptions);
  return messages;
}

test('Agent teamwork is opt-in, provides the real task board and delegation tools, and restores the board',
  { timeout }, async t => {
    const c = await v2(t);
    const option = teamwork(c.options);
    assert.equal(option?.type, 'boolean');
    assert.equal(option.currentValue, false);
    assert.match(option.description, /more tokens/);
    c.request(2, 'session/set_config_option', { type: 'id', configId: 'teamwork', value: 'true' });
    assert.equal((await c.next()).error.code, -32602);
    assert.deepEqual(await toolList(c, 3), []);
    await toggle(c, 4, true);
    const tools = await toolList(c, 5);
    for (const name of ['subagent', 'subagent_fork', 'send_message', 'wait_agent', 'list_agents', 'interrupt_agent',
      'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']) {
      assert.ok(tools.includes(name), name + ' missing from ' + tools.join(', '));
    }
    const created = await c.turn(6, call('team_task_create', {
      subject: 'Check the fixture', description: 'Only the subject should reach plan entries.',
    }));
    const pending = board(created.messages);
    assert.deepEqual(pending?.entries, [{ content: 'Check the fixture', priority: 'medium', status: 'pending' }]);
    const task = JSON.parse(created.text.slice(7));
    const update = (id, action, revision) => c.turn(id, call('team_task_update', {
      task_id: task.id, expected_revision: revision, action,
    }));
    const claimed = await update(7, 'claim', task.revision);
    assert.equal(board(claimed.messages)?.entries[0].status, 'in_progress');
    const completed = await update(8, 'complete', task.revision + 1);
    assert.equal(board(completed.messages)?.entries[0].status, 'completed');
    await c.shutdown();

    const resumed = await v2(t, [], c);
    try {
      const history = await resumed.resume(9, { replayFrom: { type: 'start' } });
      assert.equal(teamwork(history.configOptions).currentValue, true);
      assert.deepEqual(board(history.updates), board(completed.messages));
      assert.equal((await resumed.turn(10, call('team_task_get', { task_id: task.id }))).text.includes('Check the fixture'), true);
      const off = await toggle(resumed, 11, false);
      // An idle plan update wakes T3. Its provider applies a picker change
      // before it starts a turn, so publish the change inside that turn.
      assert.deepEqual(off.map(m => m.sessionUpdate), ['config_option_update']);
      const hidden = await resumed.turn(12, 'probe-team-tools');
      assert.ok(hidden.messages.some(u => u.sessionUpdate === 'plan_removed' && u.planId === 'team'));
      assert.deepEqual(JSON.parse(hidden.text.slice(7)), []);
      const restored = await toggle(resumed, 13, true);
      assert.deepEqual(restored.map(m => m.sessionUpdate), ['config_option_update']);
      const removed = await resumed.turn(14, call('team_task_update', {
        task_id: task.id, expected_revision: task.revision + 2, action: 'delete',
      }));
      assert.deepEqual(board(removed.messages), board(completed.messages));
      assert.ok(removed.messages.some(m => m.sessionUpdate === 'plan_removed' && m.planId === 'team'));
    } finally { await resumed.shutdown(); }
  });

test('a real delegated teammate uses the board and reports back without becoming a second ACP user',
  { timeout }, async t => {
    const c = await v2(t);
    await toggle(c, 2, true);
    await c.resume(3, { systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'TEST-TEAM-INSTRUCTION' }] } });
    const turn = await c.turn(4, start('reader', 'task'));
    const child = turn.messages.filter(u => u.sessionUpdate === 'subagent_update');
    assert.deepEqual(child.map(u => [u.title, u.state.state, u.state.stopReason]),
      [['reader', 'running', undefined], ['reader', 'idle', 'end_turn']], turn.text.slice(0, 300));
    const id = child[0].sessionId;
    assert.notEqual(id, c.sessionId);
    assert.equal(id, child[1].sessionId);
    assert.equal(child[0].cwd, c.cwd);
    assert.deepEqual(child[0].capabilities, { cancel: {} });
    assert.deepEqual(child[1].capabilities, {});
    const live = updates(turn.frames.filter(f => f.params?.sessionId === id));
    assert.deepEqual(live.map(u => u.sessionUpdate),
      ['state_update', 'session_message', 'agent_message', 'state_update']);
    assert.equal(live[1].senderSessionId, c.sessionId);
    assert.equal(live[1].recipientSessionId, id);
    assert.deepEqual(live[1].content, [{ type: 'text', text: 'team-fixture-task' }]);
    assert.match(live[2].content[0].text, /TEAM-RESULT/);
    assert.equal(board(turn.messages)?.entries[0].content, 'Teammate checked sample');
    assert.equal(turn.messages.filter(m => m.sessionUpdate === 'user_message').length, 1);
    assert.match(turn.text, /TEAM-RESULT .*"tools":true,"instructions":true/);
    const replay = await c.resume(5, { replayFrom: { type: 'start' } });
    assert.deepEqual(board(replay.updates), board(turn.messages));
    assert.equal(replay.updates.filter(u => u.sessionUpdate === 'user_message').length, 1);
    assert.equal(replay.updates.filter(u => u.sessionUpdate === 'replay_complete').length, 2);
    c.request(51, 'session/prompt', { sessionId: id, prompt: [{ type: 'text', text: 'no' }] });
    assert.equal((await c.untilResponse(51)).at(-1).error.code, -32602);
    const fork = await c.turn(6, start('forked', 'report', 'subagent_fork'));
    assert.match(fork.text, /TEAM-RESULT .*"tools":true,"instructions":false/);
  });

test('a teammate cannot grant itself workspace access and a subsequent team uses the selected preset',
  { timeout }, async t => {
    const c = await v2(t);
    await toggle(c, 2, true);
    const blocked = await c.turn(3, start('locked', 'write-denied'));
    assert.match(blocked.text, /TEAM-RESULT .*"denied":true/);
    await assert.rejects(readFile(join(c.cwd, 'team-fixture-write-denied.txt')), { code: 'ENOENT' });
    await c.configure(4, 'permissions', 'workspace-write');
    const written = await c.turn(5, start('writer', 'write-granted'));
    assert.match(written.text, /TEAM-RESULT .*"denied":false/);
    assert.equal(await readFile(join(c.cwd, 'team-fixture-write-granted.txt'), 'utf8'), 'From the teammate.');
    await c.configure(6, 'permissions', 'read-only');
    const follow = await c.turn(7, call('send_message', { agent: 'writer', message: 'team-fixture-write-later' }));
    assert.match(follow.text, /TEAM-RESULT .*"denied":true/);
    await assert.rejects(readFile(join(c.cwd, 'team-fixture-write-later.txt')), { code: 'ENOENT' });
  });

test('saving Agent teamwork before the first prompt keeps the board active after restart',
  { timeout }, async t => {
    const c = await v2(t);
    await toggle(c, 2, true);
    await c.shutdown();
    const reopened = await v2(t, [], c);
    try {
      const resumed = await reopened.resume(3);
      assert.equal(teamwork(resumed.configOptions).currentValue, true);
      const made = await reopened.turn(4, start('reader', 'task'));
      assert.equal(board(made.messages)?.entries[0].content, 'Teammate checked sample');
    } finally { await reopened.shutdown(); }
  });

test('Stop cancels a teammate still working after the lead, then a fresh delegation succeeds',
  { timeout }, async t => {
    const c = await v2(t);
    await toggle(c, 2, true);
    c.submit(3, start('sleeper', 'wait'));
    const started = await c.collect(f => f.params?.update?.plan?.entries[0].content === 'Waiting for Stop' ||
      f.params?.update?.state === 'idle');
    assert.equal(board(updates(started))?.entries[0].content, 'Waiting for Stop');
    c.request(4, 'session/set_config_option', { type: 'boolean', configId: 'teamwork', value: false });
    assert.equal((await c.untilResponse(4)).at(-1).error?.code, -32600);
    const before = Date.now();
    c.cancel();
    const stopped = updates(await c.collect(f => f.params?.sessionId === c.sessionId && f.params.update?.state === 'idle'));
    assert.ok(stopped.some(u => u.sessionUpdate === 'subagent_update' && u.state.stopReason === 'cancelled'));
    assert.equal(stopped.at(-1).stopReason, 'cancelled');
    assert.ok(Date.now() - before < 15_000);
    const next = await c.turn(5, start('fresh', 'report'));
    assert.match(next.text, /TEAM-RESULT/);
    assert.doesNotMatch(next.text, /sleeper/);
  });

test('cancelling only the named child leaves the lead running, and replay never restarts or grants access to a child',
  { timeout }, async t => {
    const c = await v2(t);
    await toggle(c, 2, true);
    c.submit(3, start('waiting', 'wait'));
    const events = await c.collect(f => f.params?.update?.plan?.entries[0].content === 'Waiting for Stop');
    const { sessionId: id, capabilities } = updates(events).find(u => u.sessionUpdate === 'subagent_update');
    assert.deepEqual(capabilities.cancel, {});
    const before = Date.now();
    c.send({ method: 'session/cancel', params: { sessionId: id } });
    const done = await c.collect(f => f.params?.sessionId === c.sessionId && f.params.update?.state === 'idle');
    assert.ok(Date.now() - before < 12_000);
    assert.equal(done.at(-1).params.update.stopReason, 'end_turn');
    assert.ok(done.some(f => f.params?.sessionId === id && f.params.update.stopReason === 'cancelled'));
    assert.ok(updates(done).some(u => u.sessionUpdate === 'subagent_update' && u.state.stopReason === 'cancelled'));
    assert.equal((await c.turn(4, 'still-here')).text, 'Answer still-here');
    await c.shutdown();
    const next = await v2(t, [], c);
    try {
      const replay = await next.resume(5, { replayFrom: { type: 'start' } });
      const child = replay.updates.find(u => u.sessionUpdate === 'subagent_update');
      assert.equal(child?.sessionId, id);
      assert.equal(child.state.stopReason, 'cancelled');
      assert.deepEqual(child.capabilities, {});
      assert.equal(replay.updates.filter(u => u.sessionUpdate === 'replay_complete').length, 2);
      assert.ok(!replay.updates.some(u => u.sessionUpdate === 'session_message' || u.state === 'running'));
      for (const method of ['session/resume', 'session/delete', 'session/set_title', 'session/close']) {
        next.request(6, method, { cwd: next.cwd, sessionId: id, title: 'not supported' });
        assert.equal((await next.untilResponse(6)).at(-1).error?.code, -32602, method);
      }
      assert.equal((await next.turn(7, 'follow')).text, 'Answer follow');
    } finally { await next.shutdown(); }
  });
