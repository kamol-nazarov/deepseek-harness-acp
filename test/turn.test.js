import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Turn } from '../src/turn.js';
import { toolResult } from '../src/tools.js';

function projection(request, notify) {
  const updates = [];
  const turn = new Turn({
    request, async notify(method, { sessionId, update }) {
      assert.equal(method, 'session/update');
      assert.equal(sessionId, 'one');
      await notify?.(update);
      updates.push(update);
    },
  }, 'one', process.cwd());
  let seq = 0;
  const send = (type, data, surfaceOp = 'append') =>
    turn.event('session.event', { event: { type, data, surfaceOp, seq: ++seq } });
  const finish = (reason = { kind: 'completed' }) => {
    send('turn/end', { reason });
    return turn.finish();
  };
  return { turn, send, updates, finish };
}

const selected = optionId => ({ outcome: { outcome: 'selected', optionId } });

test('a committed assistant message supplies missing blocks without duplicating streamed text', async () => {
  const { turn, send, updates, finish } = projection();
  const message = { content: [{ type: 'text', text: 'Hello' }, { type: 'reasoning', text: 'fixture' }] };
  turn.event('acp/delta', { type: 'text-delta', text: 'Hello' });
  send('assistant/message', { message });
  send('step/start', {});
  send('assistant/message', { message }, 'replace');
  send('assistant/message', { message: { content: [{ type: 'text', text: 'New' }] } });
  assert.deepEqual(await finish(), { stopReason: 'end_turn' });
  assert.deepEqual(updates.map(u => [u.sessionUpdate, u.content.text]), [
    ['agent_message_chunk', 'Hello'], ['agent_thought_chunk', 'fixture'], ['agent_message_chunk', 'New'],
  ]);
});

test('links interleaved results by call id, ignores historical edits and closes unfinished cards', async () => {
  const { turn, send, updates, finish } = projection();
  for (const callId of ['a', 'b', 'c']) {
    send('tool/call', { name: 'pwsh', callId, arguments: '{"command":"Get-Location"}' });
    turn.event('acp/dispatch', { callId });
  }
  const result = (toolCallId, isError = false) => ({ message: {
    toolCallId, isError, content: [{ type: 'text', text: 'output-' + toolCallId }],
  } });
  send('tool/result', result('b'), 'replace');
  send('tool/result', result('b'));
  send('tool/result', result('a', true));
  send('tool/result', result('a'));
  await finish();
  assert.equal(updates[0].kind, 'execute');
  assert.deepEqual(updates.map(u => [u.toolCallId, u.status]), [
    ['a:1', 'pending'], ['a:1', 'in_progress'], ['b:2', 'pending'], ['b:2', 'in_progress'],
    ['c:3', 'pending'], ['c:3', 'in_progress'], ['b:2', 'completed'], ['a:1', 'failed'], ['c:3', 'failed'],
  ]);
  assert.equal(updates[6].rawOutput, 'output-b');
  assert.match(updates[8].content[0].content.text, /before returning a result/);
});

test('only a matching, live request can receive a one-time grant', async () => {
  let requests = 0;
  const { turn, send, finish } = projection(async () => {
    requests++;
    return selected('allow-once');
  });
  send('tool/call', { name: 'read', callId: 'a', arguments: '{}' });
  send('approval/asked', { id: '1', toolName: 'read', callId: 'a' });
  for (const [callId, toolName] of [['a', 'write'], ['b', 'read']]) {
    assert.equal((await turn.permission({ callId, toolName })).outcome, 'cancelled');
  }
  assert.equal(requests, 0);
  assert.equal((await turn.permission({ callId: 'a', toolName: 'read' })).outcome, 'allowed-once');
  assert.equal(requests, 1);
  assert.equal((await turn.permission({ callId: 'a', toolName: 'read' })).outcome, 'cancelled');
  send('approval/decided', { id: '1', outcome: 'allowed-once' });
  turn.cancel();
  assert.equal((await turn.permission({ callId: 'a', toolName: 'read' })).outcome, 'cancelled');
  assert.equal(requests, 1);
  assert.deepEqual(await finish(), { stopReason: 'cancelled' });
});

test('unrecognized or unavailable permission choices never approve a tool', async () => {
  for (const response of [undefined, {}, { outcome: { outcome: 'cancelled' } }, selected('allow-always'), new Error()]) {
    const { turn, send, updates, finish } = projection(async () => {
      if (response instanceof Error) throw response;
      return response;
    });
    send('approval/asked', { id: 'one', toolName: 'write', reason: 'fixture' });
    assert.deepEqual(await turn.permission({ toolName: 'write', reason: 'fixture' }), { outcome: 'cancelled' });
    await finish();
    assert.deepEqual(updates.map(u => u.status), ['pending', 'failed']);
  }
});

test('a tool can withdraw a permission without cancelling the whole session', async () => {
  const waiting = Promise.withResolvers();
  const { turn, send, finish } = projection(async (_method, _params, { cancellationSignal }) => {
    waiting.resolve();
    await new Promise(resolve => cancellationSignal.addEventListener('abort', resolve, { once: true }));
    return selected('allow-once');
  });
  send('tool/call', { name: 'read', callId: 'a', arguments: '{}' });
  send('approval/asked', { id: 'one', toolName: 'read', callId: 'a' });
  const permission = turn.permission({ callId: 'a', toolName: 'read' });
  await waiting.promise;
  send('approval/decided', { id: 'one', outcome: 'cancelled' });
  assert.deepEqual(await permission, { outcome: 'cancelled' });
  assert.deepEqual(await finish(), { stopReason: 'end_turn' });
});

test('maps end reasons and keeps raw provider diagnostics out of RPC errors', async () => {
  for (const [kind, stopReason] of [['aborted', 'cancelled'], ['blocked', 'refusal'], ['max-tokens', 'max_tokens']]) {
    assert.deepEqual(await projection().finish({ kind }), { stopReason });
  }
  for (const [code, expected, pattern] of [
    ['ACCOUNT_TOKEN_INVALID', -32000, /Sign in/], ['MISSING_CREDENTIAL', -32000, /dsh web/],
    ['ACCOUNT_QUOTA', -32603, /balance/], ['RATE_LIMIT', -32603, /rate limit/],
    ['TIMEOUT', -32603, /lost its connection/], ['UNKNOWN', -32603, /execution error/],
  ]) {
    const { finish } = projection();
    const error = { code, message: 'sensitive-example', extra: { details: 'sensitive-example' } };
    await assert.rejects(finish({ kind: 'error', error }), failure => {
      assert.equal(failure.code, expected);
      assert.match(failure.message, pattern);
      assert.doesNotMatch(JSON.stringify(failure.toResult()), /sensitive-example/);
      return true;
    });
  }
  await assert.rejects(projection().turn.finish(), { code: -32603 });
});

test('keeps tool output bounded and plain even with binary content and metadata', () => {
  const result = toolResult({
    content: [{ type: 'text', text: 'x'.repeat(40_000) }, { type: 'image', data: 'omitted' }],
    meta: { diff: 'omitted' },
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.rawOutput, 'x'.repeat(32_768) + '\n[Tool output truncated]');
  assert.equal(result.content[0].content.text, result.rawOutput);
  assert.doesNotMatch(JSON.stringify(result), /omitted/);
});
