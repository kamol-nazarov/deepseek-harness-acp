import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openSession } from '../fixtures/tool-cancel-session.js';
import { updates, v2 } from '../fixtures/v2-client.js';
import { cancelReason } from '../src/v2/tool-cancel.js';
import { Transcript } from '../src/v2/transcript.js';

const timeout = 60_000;
const windows = process.platform === 'win32';
const cwd = process.cwd();
const live = { cancel: {} };
const exit = exitCode => ({ terminal: { cwd, exitStatus: { exitCode } }, failed: exitCode !== 0 });
const detached = { terminal: { cwd, detached: true, exitStatus: {} } };

// Sends a transcript the events that Harness sends for shell commands, in the
// same order. A test can then place a cancel between any two of them.
function commands() {
  const log = [];
  const sent = [];
  const transcript = new Transcript(cwd, update => sent.push(update));
  const event = (type, data, cancelled) => {
    log.push({ type, seq: log.length + 1, data });
    transcript.event(log.at(-1), cancelled);
    return log.length;
  };
  const call = (callId, args, name = 'pwsh') => {
    const seq = event('tool/call', { callId, name, arguments: JSON.stringify({ command: callId, ...args }) });
    const id = callId + ':' + seq;
    const jobId = 'job-' + seq;
    const toolCall = { callId, rootCallId: callId };
    return {
      id, jobId, terminalId: 'shell:' + id,
      row: (source = transcript) => source.snapshot().find(u => u.toolCallId === id),
      patches: key => sent.filter(u => u.toolCallId === id && key in u).map(u => u[key]),
      start() {
        transcript.dispatch(callId);
        event('job/registered', { jobId, kind: name, toolCall });
        return this;
      },
      // Harness logs how the job ended before it lets the tool return.
      settle(status, reason) {
        const detail = reason ? 'killed before exit; ' + reason : 'exit code: 0';
        event('job/settled', { jobId, kind: name, toolCall, status, detail });
        transcript.job({ jobId, exitStatus: {} });
      },
      result(detail, { isError = false, cancelled } = {}) {
        if (detail) event('acp/presentation', { callId, ...detail });
        const content = [{ type: 'text', text: 'output' }];
        event('tool/result', { message: { toolCallId: callId, isError, content } }, cancelled);
      },
    };
  };
  return {
    transcript, call,
    start: (callId, args) => call(callId, args).start(),
    // A new process knows only Harness's log. It has no jobs.
    restart() {
      const restored = new Transcript(cwd, () => assert.fail('A restore sends nothing'));
      restored.restore(log.filter(({ type }) => type !== 'job/registered'), new Map());
      return restored;
    },
  };
}

test('only a running foreground command advertises cancel, in updates and in snapshots', () => {
  const { transcript, call, start } = commands();
  const build = call('build');
  assert.equal('capabilities' in build.row(), false);
  build.start();
  assert.equal(build.row().status, 'in_progress');
  assert.deepEqual(build.row().capabilities, live);
  // A hook can delay the result after the process has ended.
  build.settle('completed');
  assert.equal(build.row().status, 'in_progress');
  assert.equal(build.row().capabilities, null);
  build.result(exit(0));
  assert.equal(build.row().status, 'completed');
  assert.deepEqual(build.patches('capabilities'), [live, null, null]);

  const server = start('server', { run_in_background: true });
  server.result(detached);
  // Harness runs a command without a job when its job list is full.
  const untracked = call('untracked');
  transcript.dispatch('untracked');
  untracked.result(exit(0));
  const read = call('read', {}, 'read');
  transcript.dispatch('read');
  read.result();
  for (const other of [server, untracked, read]) {
    assert.equal(other.row().status, 'completed');
    assert.equal(other.patches('capabilities').some(value => value), false);
  }
});

test('a cancel stops one job and leaves other calls and jobs alone', async () => {
  const { transcript, start } = commands();
  const server = start('server', { run_in_background: true });
  server.result(detached);
  const [first, second] = [start('first'), start('second')];
  const others = [server.row(), second.row()];
  const stops = [];
  assert.equal(await transcript.cancelTool(first.id, async (...stop) => !!stops.push(stop)), true);
  // Accepting the request is not the outcome.
  assert.equal(first.row().status, 'in_progress');
  first.settle('killed', cancelReason);
  first.result(exit(1));
  assert.deepEqual(stops, [[first.jobId, cancelReason]]);
  assert.equal(first.row().status, 'cancelled');
  assert.deepEqual([server.row(), second.row()], others);
  assert.deepEqual(second.row().capabilities, live);
  assert.deepEqual(transcript.background(), [{ type: 'terminal', terminalId: server.terminalId }]);
  assert.equal(transcript.liveJob(second.terminalId), second.jobId);
  second.settle('completed');
  second.result(exit(0));
  assert.equal(second.row().status, 'completed');
});

test('unknown, waiting, background and finished calls are refused before Harness gets a request', async () => {
  const { transcript, call, start } = commands();
  const refuses = async id => {
    let stops = 0;
    assert.equal(await transcript.cancelTool(id, () => ++stops), false);
    assert.equal(stops, 0);
  };
  const build = call('build');
  await refuses('unknown');
  await refuses(build.id);
  build.start();
  await refuses('build');
  await refuses(build.terminalId);
  const server = start('server', { run_in_background: true });
  await refuses(server.id);
  server.result(detached);
  await refuses(server.id);
  build.settle('completed');
  await refuses(build.id);
  build.result(exit(0));
  await refuses(build.id);
  // Harness can repeat its own call ID in a later turn.
  const again = start('build');
  await refuses(build.id);
  assert.deepEqual(again.row().capabilities, live);
});

// Harness accepts a stop, the job ends and the tool returns. The reply to the
// stop request can arrive before or after the tool's result.
for (const [name, accepted, job, result, status] of [
  ['a stopped command', true, ['killed', cancelReason], [exit(1)], 'cancelled'],
  ['a command that exits with code 0 when stopped', true, ['killed', cancelReason], [exit(0)], 'cancelled'],
  ['a command stopped before it starts', true, ['killed', cancelReason], [undefined, { isError: true }], 'cancelled'],
  ['a command that completes just before the stop', true, ['completed'], [exit(0)], 'completed'],
  ['a command that fails just before the stop', true, ['completed'], [exit(3)], 'failed'],
  ['a command that Harness can no longer stop', false, ['completed'], [exit(0)], 'completed'],
]) test(name + ' ends as ' + status + ', also after a restart', async () => {
  for (const late of [false, true]) {
    const { transcript, start, restart } = commands();
    const build = start('build');
    const reply = Promise.withResolvers();
    const request = transcript.cancelTool(build.id, () => reply.promise);
    if (!late) {
      reply.resolve(accepted);
      assert.equal(await request, accepted);
    }
    build.settle(...job);
    build.result(...result);
    reply.resolve(accepted);
    assert.equal(await request, accepted);
    assert.deepEqual(build.patches('status'), ['pending', 'in_progress', status]);
    for (const { status: shown, capabilities } of [build.row(), build.row(restart())]) {
      assert.equal(shown, status);
      assert.equal(capabilities, null);
    }
  }
});

test('a command that moves to the background keeps the outcome it had at that moment', async () => {
  // The stop was already on its way, so it ends the command that just moved.
  const { transcript, start, restart } = commands();
  const build = start('build');
  const reply = Promise.withResolvers();
  const request = transcript.cancelTool(build.id, () => reply.promise);
  build.result(detached);
  assert.equal(build.row().status, 'cancelled');
  assert.deepEqual(transcript.background(), [{ type: 'terminal', terminalId: build.terminalId }]);
  reply.resolve(true);
  assert.equal(await request, true);
  build.settle('killed', cancelReason);
  assert.deepEqual(transcript.background(), []);

  // Afterwards only terminal/cancel reaches it, which changes no tool call.
  const server = start('server');
  server.result(detached);
  assert.equal(await transcript.cancelTool(server.id, () => true), false);
  assert.equal(transcript.liveJob(server.terminalId), server.jobId);
  server.settle('killed', 'Cancelled from ACP');

  const restored = restart();
  for (const [call, status] of [[build, 'cancelled'], [server, 'completed']]) {
    assert.deepEqual(call.patches('status'), ['pending', 'in_progress', status]);
    assert.equal(call.row(restored).status, status);
  }
});

test('terminal/cancel and session/cancel report the same statuses as before', () => {
  const { start, restart } = commands();
  const terminal = start('terminal');
  terminal.settle('killed', 'Cancelled from ACP');
  terminal.result(exit(1));
  assert.equal(terminal.row().status, 'failed');
  assert.equal(terminal.row(restart()).status, 'failed');
  const turn = start('turn');
  turn.settle('killed', 'Cancelled from ACP');
  turn.result(exit(1), { cancelled: true });
  assert.equal(turn.row().status, 'cancelled');
});

test('a refused or lost request never undoes an accepted cancel and never invents one', async () => {
  const { transcript, start } = commands();
  const [twice, lost] = [start('twice'), start('lost')];
  const replies = [true, false].map(result => transcript.cancelTool(twice.id, async () => result));
  assert.deepEqual(await Promise.all(replies), [true, false]);
  const gone = async () => { throw new Error('Worker closed'); };
  assert.equal(await transcript.cancelTool(lost.id, gone), false);
  // The worker ends before either tool returns.
  transcript.finish(false);
  for (const [call, status] of [[twice, 'cancelled'], [lost, 'failed']]) {
    assert.deepEqual(call.patches('status'), ['pending', 'in_progress', status]);
    assert.equal(call.row().capabilities, null);
    assert.equal(await transcript.cancelTool(call.id, () => true), false);
  }
});

// Prints the process ID of the shell and keeps running.
const wait = windows ? 'Write-Output "pid:$PID"; Start-Sleep -Seconds 120' : 'echo "pid:$$"; sleep 120';
const echo = windows ? "Write-Output 'second-marker'" : 'echo second-marker';

test('a real command stops alone while its turn, the next command and another job continue', { timeout }, async t => {
  const { transcript, updates: sent, until, run, stopJob } = await openSession(t);
  const calls = () => transcript.snapshot().filter(u => u.toolCallId);
  const processOf = async ({ content: [{ terminalId }] }) => Number(await until(() => {
    const { output } = transcript.snapshot().find(u => u.terminalId === terminalId);
    return Buffer.from(output.data, 'base64').toString().match(/pid:(\d+)/)?.[1];
  }));
  const alive = pid => {
    try { return process.kill(pid, 0); } catch ({ code }) { return code === 'EPERM'; }
  };

  // Harness moves this command to the background after one second.
  assert.equal(await run([{ command: wait, timeoutMs: 1000 }]), 'end_turn');
  const [server] = calls();
  assert.equal(server.status, 'completed');
  assert.equal(await transcript.cancelTool(server.toolCallId, stopJob), false);
  const serverProcess = await processOf(server);
  const background = transcript.background();
  assert.deepEqual(background, server.content.filter(c => c.type === 'terminal'));

  const turn = run([{ command: wait }, { command: echo }]);
  const target = await until(() => calls().find(u => u.capabilities));
  const targetProcess = await processOf(target);
  assert.equal(await transcript.cancelTool(target.toolCallId, stopJob), true);
  assert.equal(await turn, 'end_turn');

  const [, stopped, next] = calls();
  assert.equal(stopped.toolCallId, target.toolCallId);
  assert.equal(stopped.status, 'cancelled');
  assert.equal(stopped.capabilities, null);
  assert.match(stopped.rawOutput, /\[stopped: /);
  assert.equal(next.status, 'completed');
  assert.match(next.rawOutput, /second-marker/);
  assert.equal(calls().length, 3);
  for (const call of calls()) {
    const statuses = sent.filter(u => u.toolCallId === call.toolCallId && u.status).map(u => u.status);
    assert.deepEqual(statuses, ['pending', 'in_progress', call.status]);
  }
  assert.equal(await transcript.cancelTool(target.toolCallId, stopJob), false);

  // A process ID inside a Linux sandbox means nothing out here.
  if (windows) assert.deepEqual([targetProcess, serverProcess].map(alive), [false, true]);
  assert.deepEqual(transcript.background(), background);
  assert.equal(await stopJob(transcript.liveJob(background[0].terminalId)), true);
  await until(() => !transcript.background().length);
  assert.equal(calls()[0].status, 'completed');
});

test('tool_call/cancel works over stdio, after a reattach and across a restart', { timeout }, async t => {
  const replayFrom = { type: 'start' };
  const shell = args => 'call ' + JSON.stringify([windows ? 'pwsh' : 'bash',
    { command: wait, description: 'Run a synthetic test command', ...args }]);
  // Runs before client.js removes the folder that both processes use.
  const clients = [];
  t.after(() => Promise.all(clients.map(client => client.shutdown())));
  const connect = async existing => {
    const client = await v2(t, [], existing);
    clients.push(client);
    return client;
  };
  const c = await connect();
  const refuses = async (id, params, code = -32602) => {
    c.request(id, 'tool_call/cancel', params);
    assert.equal((await c.next()).error.code, code);
  };
  c.request(2, 'tool_call/cancel', { toolCallId: 'unknown' });
  const { error } = await c.next();
  assert.notEqual(error.code, -32601, 'src/v2/agent.js does not register tool_call/cancel');
  assert.equal(error.code, -32602);
  await refuses(3, { sessionId: 'unknown', toolCallId: 'unknown' }, -32002);

  const started = await c.turn(4, shell({ run_in_background: true }));
  const { background } = started.messages.at(-1);
  assert.equal(background.length, 1);
  assert.equal(started.messages.some(u => u.toolCallId && u.capabilities), false);

  c.submit(5, shell());
  const { toolCallId } = updates(await c.collect(m => m.params?.update?.toolCallId && m.params.update.capabilities)).at(-1);
  const attached = await c.resume(6, { replayFrom });
  const running = attached.updates.find(u => u.toolCallId === toolCallId);
  assert.equal(running.status, 'in_progress');
  assert.deepEqual(running.capabilities, live);
  c.request(7, 'tool_call/cancel', { toolCallId });
  const frames = await c.collect((_, all) => all.some(m => m.id === 7) && updates(all).some(u => u.state === 'idle'));
  assert.deepEqual(frames.find(m => m.id === 7).result, {});
  const changes = updates(frames);
  const final = changes.filter(u => u.toolCallId === toolCallId && u.status);
  assert.deepEqual(final.map(u => [u.status, u.capabilities]), [['cancelled', null]]);
  assert.ok(final[0].rawOutput.includes('[stopped: ' + cancelReason + ']'));
  // The turn went on to the model's answer and the other job still runs.
  assert.ok(changes.some(u => u.sessionUpdate === 'agent_message_chunk'));
  assert.deepEqual(changes.at(-1).background, background);
  assert.equal(changes.at(-1).stopReason, 'end_turn');
  await refuses(8, { toolCallId });
  await c.shutdown();

  const second = await connect(c);
  const { updates: cold } = await second.resume(9, { replayFrom });
  const calls = cold.filter(u => u.toolCallId);
  assert.deepEqual(calls.map(u => [u.status, u.capabilities]), [['completed', null], ['cancelled', null]]);
  assert.equal(calls[1].toolCallId, toolCallId);
  second.request(10, 'tool_call/cancel', { toolCallId });
  assert.equal((await second.next()).error.code, -32602);
});
