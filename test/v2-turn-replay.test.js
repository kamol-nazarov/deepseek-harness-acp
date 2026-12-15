import assert from 'node:assert/strict';
import { test } from 'node:test';
import { updates, v2 } from '../fixtures/v2-client.js';
import { cancelEvidence, cancelledResults, cancelReason, cancelRecord, recordCancel } from '../src/v2/tool-cancel.js';
import { Transcript } from '../src/v2/transcript.js';

const timeout = 60_000;
const windows = process.platform === 'win32';
const cwd = process.cwd();
const replayFrom = { type: 'start' };

// The last status of every tool call, by ID, in the order the calls began.
function statuses(list) {
  const found = {};
  for (const update of list) if (update.toolCallId && update.status) found[update.toolCallId] = update.status;
  return found;
}

// How Harness 0.3.0-rc.2 ends a tool call.
const failure = (name, code) => ({ isError: true, error: { name, code } });
const outcomes = {
  completed: { isError: false },
  rejected: failure('SandboxEscalationError', 'SANDBOX_ESCALATION_REJECTED'),
  denied: failure('ApprovalError', 'APPROVAL_REJECTED'),
  dismissed: failure('SandboxEscalationError', 'SANDBOX_ESCALATION_CANCELLED'),
  missing: failure('FsError', 'FS_NOT_FOUND'),
  aborted: failure('AbortError', 'ABORTED'),
  skipped: failure('AbortError', 'ABORTED_BEFORE_DISPATCH'),
  stopped: failure('FsError', 'FS_ABORTED'),
  unknown: failure('ToolOutcomeUnknownError', 'TOOL_OUTCOME_UNKNOWN'),
};
const user = { kind: 'aborted', reason: { kind: 'user' } };
const completed = { kind: 'completed' };

// Harness reads a record back only from an ignorable event with a plugin type.
const pluginRecordOf = event => event.ignorable === true && event.type.startsWith('plugin:')
  ? { type: event.type, seq: event.seq, data: event.data } : undefined;

// What src/v2/worker.js sends for history, for the events these tests use.
function history(event) {
  const { type, seq, data } = event;
  switch (type) {
    case 'tool/result': {
      const { isError, toolCallId, content } = data.message;
      return { type, seq, data: { message: { isError, toolCallId, content },
        ...(data.error && { error: { code: data.error.code } }) } };
    }
    case 'turn/start':
    case 'turn/end':
    case cancelRecord:
      return cancelEvidence(event, pluginRecordOf);
    // A new process has no jobs.
    case 'job/registered':
      return;
    default:
      return event;
  }
}

// One session's log as Harness writes it, and the transcript of a client that
// receives it live. cancel() is the client's session/cancel: by then it has
// received every event so far. record() is the worker getting that cancel.
function session() {
  const log = [];
  const live = new Transcript(cwd, () => {});
  const open = new Set();
  let turn = 0;
  let aborted = false;
  let seen;
  const append = (type, data, extra) => {
    log.push({ type, seq: log.length + 1, data, ...extra });
    return log.at(-1);
  };
  // V2Turn hands these to the transcript, with the state of its signal.
  const receive = (type, data) => {
    const event = append(type, data);
    live.event(event, aborted);
    return event;
  };
  const call = (callId, name, args) => {
    const { seq } = receive('tool/call', { callId, name, arguments: JSON.stringify(args) });
    open.add(callId);
    return {
      id: callId + ':' + seq,
      result(kind) {
        const { isError, error } = outcomes[kind];
        open.delete(callId);
        receive('tool/result', { message: { toolCallId: callId, isError, content: [{ type: 'text', text: kind }] },
          ...(error && { error }) });
      },
    };
  };
  return {
    log, live,
    start() {
      aborted = false;
      seen = undefined;
      append('turn/start', { turn: ++turn });
      receive('step/start', {});
    },
    step: () => receive('step/start', {}),
    call: callId => call(callId, 'write', { file_path: callId + '.txt', content: 'text' }),
    // A running shell command, with a job that the client can stop.
    command(callId) {
      const started = call(callId, 'pwsh', { command: callId });
      const jobId = 'job-' + callId;
      const toolCall = { callId, rootCallId: callId };
      live.dispatch(callId);
      receive('job/registered', { jobId, kind: 'pwsh', toolCall });
      return {
        ...started,
        // Harness logs how the job ended before it lets the tool return.
        settle(status, reason) {
          const detail = reason ? 'killed before exit; ' + reason : 'exit code: 0';
          receive('job/settled', { jobId, kind: 'pwsh', toolCall, status, detail });
          live.job({ jobId, exitStatus: {} });
        },
        exit(exitCode) {
          receive('acp/presentation', { callId, terminal: { cwd, exitStatus: { exitCode } }, failed: exitCode !== 0 });
          started.result('completed');
        },
      };
    },
    cancel() {
      aborted = true;
      seen = log.at(-1).seq;
    },
    record: () => append(cancelRecord, { seen }, { ignorable: true }),
    end(reason) {
      append('turn/end', { turn, reason });
      live.finish(aborted);
    },
    // The worker ends inside the turn. Harness closes the turn when it next reads the log.
    crash() {
      live.finish(aborted);
      for (const callId of open) {
        append('tool/result', { message: { toolCallId: callId, isError: true, content: [{ type: 'text', text: 'unknown' }] },
          error: outcomes.unknown.error });
      }
      append('turn/end', { turn, reason: { kind: 'interrupted' } });
    },
    // A new process gets the log as the worker sends it for history.
    restart() {
      const restored = new Transcript(cwd, () => assert.fail('A restore sends nothing'));
      restored.restore(log.map(history).filter(Boolean), new Map());
      return restored;
    },
  };
}

// The statuses that the live client shows, once a restart shows the same.
function shown(s) {
  const live = statuses(s.live.snapshot());
  assert.deepEqual(statuses(s.restart().snapshot()), live);
  return Object.values(live);
}

test('the worker keeps only turn boundaries, user cancels and valid records for replay', () => {
  const end = reason => cancelEvidence({ type: 'turn/end', seq: 9, data: { turn: 2, reason } }, pluginRecordOf);
  assert.deepEqual(end(user), { type: 'turn/end', seq: 9, data: { cancelled: true } });
  for (const reason of [completed, { kind: 'interrupted' }, { kind: 'max-tokens' }, undefined,
    ...['hook', 'parent', 'disposed'].map(kind => ({ kind: 'aborted', reason: { kind } }))]) {
    assert.deepEqual(end(reason), { type: 'turn/end', seq: 9, data: { cancelled: false } });
  }
  assert.deepEqual(cancelEvidence({ type: 'turn/start', seq: 3, data: { turn: 2 } }, pluginRecordOf),
    { type: 'turn/start', seq: 3, data: {} });
  const record = (data, ignorable = true) => cancelEvidence({ type: cancelRecord, seq: 12, data, ignorable }, pluginRecordOf);
  assert.deepEqual(record({ seen: 8 }), { type: 'acp/cancel', seq: 12, data: { seen: 8 } });
  assert.deepEqual(record({ seen: -1 }), { type: 'acp/cancel', seq: 12, data: { seen: -1 } });
  for (const data of [{}, { seen: '8' }, { seen: 1.5 }, { seen: null }]) assert.equal(record(data), undefined);
  assert.equal(record({ seen: 8 }, false), undefined);
  for (const type of ['plugin:deepseek-harness-acp/display', 'tool/result', 'user/message']) {
    const event = { type, seq: 4, data: { seen: 1 }, ignorable: true };
    assert.equal(cancelEvidence(event, () => assert.fail('Not a cancel record')), undefined);
  }
});

test('the worker records a valid cancel point, and a failed record never stops the cancel', () => {
  const appended = [];
  const append = (...args) => appended.push(args);
  const agent = { session: {} };
  recordCancel(agent, 7, append);
  recordCancel(undefined, 7, append);
  for (const seen of [undefined, null, '7', 7.5, NaN, Infinity]) recordCancel(agent, seen, append);
  assert.deepEqual(appended, [[agent.session, cancelRecord, { seen: 7 }]]);
  recordCancel(agent, 7, () => { throw new Error('Session closed'); });
});

test('replay cancels exactly the failed calls whose results came after the cancel, wherever it falls', () => {
  // Calls of one step run side by side. Their results come in this order.
  const kinds = ['completed', 'rejected', 'missing', 'aborted', 'skipped', 'dismissed', 'denied', 'stopped'];
  for (let cut = 0; cut <= kinds.length; cut++) {
    const s = session();
    s.start();
    const calls = kinds.map(kind => s.call('call-' + kind));
    kinds.forEach((kind, at) => {
      if (at === cut) s.cancel();
      calls[at].result(kind);
    });
    if (cut === kinds.length) s.cancel();
    s.record();
    s.end(user);
    const results = s.log.filter(({ type }) => type === 'tool/result').map(({ seq }) => seq);
    assert.deepEqual([...cancelledResults(s.log.map(history).filter(Boolean))], results.slice(cut));
    // A rejection stays failed. It is the user's answer, not the cancel's.
    assert.deepEqual(shown(s), kinds.map((kind, at) => kind === 'completed' ? 'completed'
      : at >= cut && kind !== 'rejected' && kind !== 'denied' ? 'cancelled' : 'failed'), 'cancel before result ' + cut);
  }
});

test('a cancel stays with its turn, also when its record follows the turn\'s end', () => {
  const s = session();
  // The turn ends by itself while the client cancels.
  s.start();
  const first = s.call('example-write');
  s.cancel();
  first.result('dismissed');
  s.end(completed);
  s.record();
  // Harness repeats the call ID in later turns.
  s.start();
  s.call('example-write').result('missing');
  s.end(completed);
  s.start();
  const third = s.call('example-write');
  s.cancel();
  s.record();
  third.result('aborted');
  s.end(user);
  // A tool's own abort in a turn that nobody cancelled.
  s.start();
  s.call('example-write').result('aborted');
  s.end(completed);
  assert.deepEqual(shown(s), ['cancelled', 'failed', 'cancelled', 'failed']);
});

test('without a record, replay takes only the aborts in the last step of a turn that the user cancelled', () => {
  const s = session();
  s.start();
  s.call('earlier').result('aborted');
  s.step();
  const kinds = ['completed', 'rejected', 'dismissed', 'missing', 'unknown', 'aborted', 'skipped', 'stopped'];
  const calls = kinds.map(kind => s.call(kind));
  s.cancel();
  kinds.forEach((kind, at) => calls[at].result(kind));
  s.end(user);
  for (const reason of [completed, { kind: 'interrupted' },
    ...['hook', 'parent', 'disposed'].map(kind => ({ kind: 'aborted', reason: { kind } }))]) {
    s.start();
    s.call('other').result('aborted');
    s.end(reason);
  }
  const restored = Object.values(statuses(s.restart().snapshot()));
  assert.deepEqual(restored, ['failed', 'completed', 'failed', 'failed', 'failed', 'failed',
    'cancelled', 'cancelled', 'cancelled', 'failed', 'failed', 'failed', 'failed', 'failed']);
});

test('a turn that its worker never finished replays as it showed', () => {
  for (const cancelled of [true, false]) {
    const s = session();
    s.start();
    s.call('done').result('completed');
    s.call('open');
    if (cancelled) {
      s.cancel();
      s.record();
    }
    s.crash();
    assert.deepEqual(shown(s), ['completed', cancelled ? 'cancelled' : 'failed']);
  }
});

test('tool_call/cancel and terminal/cancel keep their own outcomes in a cancelled turn', async () => {
  const s = session();
  s.start();
  const [own, terminal, done, last] = ['own', 'terminal', 'done', 'last'].map(id => s.command(id));
  assert.equal(await s.live.cancelTool(own.id, async () => true), true);
  own.settle('killed', cancelReason);
  own.exit(1);
  terminal.settle('killed', 'Cancelled from ACP');
  terminal.exit(1);
  done.settle('completed');
  done.exit(0);
  s.cancel();
  s.record();
  last.settle('killed', 'tool call aborted');
  last.result('aborted');
  s.end(user);
  assert.deepEqual(shown(s), ['cancelled', 'failed', 'completed', 'cancelled']);
});

// From here on, the adapter runs with the scripted model in fixtures/offline-provider.js.
const idle = (_, all) => updates(all).some(u => u.state === 'idle');

// Connects clients to one session. They end before client.js removes its folder.
function clients(t) {
  const open = [];
  t.after(() => Promise.all(open.map(client => client.shutdown())));
  return async existing => {
    const client = await v2(t, [], existing);
    open.push(client);
    return client;
  };
}

test('a write cancelled at its prompt stays cancelled after restarts, next to a denied one', { timeout }, async t => {
  const connect = clients(t);
  const c = await connect();
  const denied = await c.turn(2, 'write-denied', { permission: 'reject-once' });
  c.submit(3, 'write-never');
  const asked = await c.collect(frame => frame.method === 'session/request_permission');
  c.cancel();
  const rest = await c.collect(idle);
  assert.equal(updates(rest).at(-1).stopReason, 'cancelled');
  const after = await c.turn(4, 'safe-text');
  const live = statuses([...denied.messages, ...updates(asked), ...updates(rest), ...after.messages]);
  assert.deepEqual(Object.values(live), ['failed', 'cancelled']);
  assert.ok(Object.keys(live).every(id => id.startsWith('example-write:')));
  await c.shutdown();
  // The second restart shows that a replay changes nothing.
  for (const id of [5, 6]) {
    const d = await connect(c);
    assert.deepEqual(statuses((await d.resume(id, { replayFrom })).updates), live);
    await d.shutdown();
  }
});

test('answering a prompt and cancelling its turn at once replays as it showed', { timeout }, async t => {
  const connect = clients(t);
  const c = await connect();
  const live = [];
  const waiting = async (id, text) => {
    c.submit(id, text);
    const asked = await c.collect(frame => frame.method === 'session/request_permission');
    live.push(...updates(asked));
    return asked.at(-1);
  };
  const cancelled = async () => {
    const rest = await c.collect(idle);
    live.push(...updates(rest));
    assert.equal(updates(rest).at(-1).stopReason, 'cancelled');
  };
  // The client sends both in one go, in either order.
  for (const [id, text, send] of [
    [2, 'write-dismissed', request => { c.answer(request.id); c.cancel(); }],
    [3, 'write-rejected', request => { c.answer(request.id, 'reject-once'); c.cancel(); }],
    [4, 'write-late', request => { c.cancel(); c.answer(request.id); }],
  ]) {
    send(await waiting(id, text));
    await cancelled();
  }
  // Without a cancel, a dismissed prompt fails its call and the turn goes on.
  live.push(...(await c.turn(5, 'write-alone', { permission: () => undefined })).messages);
  live.push(...(await c.turn(6, 'shell')).messages);
  // A plan review is a question to the client.
  await c.configure(7, 'mode', 'plan');
  await waiting(8, 'review');
  c.cancel();
  await cancelled();
  const before = statuses(live);
  assert.deepEqual(Object.values(before), ['cancelled', 'failed', 'cancelled', 'failed', 'completed', 'cancelled']);
  await c.shutdown();
  const d = await connect(c);
  assert.deepEqual(statuses((await d.resume(9, { replayFrom })).updates), before);
});

// Prints a marker and keeps running.
const wait = windows ? "Write-Output 'marker'; Start-Sleep -Seconds 30" : 'echo marker; sleep 30';
const command = 'call ' + JSON.stringify([windows ? 'pwsh' : 'bash', { command: wait, description: 'Run a synthetic test command' }]);

test('stopping a command, its terminal or its turn replays as it showed', { timeout }, async t => {
  const connect = clients(t);
  const c = await connect();
  const live = [];
  // Starts the command and waits until the client can stop it.
  const running = async id => {
    c.submit(id, command);
    const frames = await c.collect((_, all) => updates(all).some(u => u.toolCallId && u.capabilities?.cancel));
    live.push(...updates(frames));
    const { toolCallId } = updates(frames).find(u => u.toolCallId && u.capabilities?.cancel);
    const ref = updates(frames).find(u => u.toolCallId === toolCallId &&
      u.sessionUpdate === 'tool_call_update' && u.content?.[0]?.type === 'terminal');
    return { toolCallId, terminalId: ref.content[0].terminalId };
  };
  // Waits for the turn's end and the reply to request `id`, if any.
  const ended = async (id, stopReason) => {
    const frames = await c.collect((frame, all) => idle(frame, all) &&
      (id === undefined || all.some(m => m.id === id && !m.method)));
    live.push(...updates(frames));
    if (id !== undefined) assert.deepEqual(frames.find(m => m.id === id && !m.method).result, {});
    assert.equal(updates(frames).at(-1).stopReason, stopReason);
  };
  // tool_call/cancel stops one command, and the turn goes on.
  c.request(3, 'tool_call/cancel', { toolCallId: (await running(2)).toolCallId });
  await ended(3, 'end_turn');
  // terminal/cancel ends the process only. The call fails and the turn goes on.
  c.request(5, 'terminal/cancel', { terminalId: (await running(4)).terminalId });
  await ended(5, 'end_turn');
  // The same, with session/cancel right behind it.
  c.request(7, 'terminal/cancel', { terminalId: (await running(6)).terminalId });
  c.cancel();
  await ended(7, 'cancelled');
  await running(8);
  c.cancel();
  await ended(undefined, 'cancelled');
  const before = statuses(live);
  assert.deepEqual(Object.values(before), ['cancelled', 'failed', 'cancelled', 'cancelled']);
  await c.shutdown();
  const d = await connect(c);
  assert.deepEqual(statuses((await d.resume(9, { replayFrom })).updates), before);
});
