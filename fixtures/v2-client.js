import assert from 'node:assert/strict';
import { start } from './client.js';

export async function v2(t, servers, existing) {
  const client = await start(t, 2, servers, existing?.dir, !existing);
  const { next, send, cwd } = client;
  const sessionId = existing?.sessionId ?? client.sessionId;
  const children = new Set();
  const request = (id, method, params = {}) => send({ id, method, params: { sessionId, ...params } });
  const submit = (id, text, idempotencyKey) => request(id, 'session/prompt',
    { prompt: typeof text === 'string' ? [{ type: 'text', text }] : text, idempotencyKey });
  const answer = (id, optionId) => send({ id, result: { outcome: optionId
    ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } });
  const collect = async (done, handle) => {
    const frames = [];
    while (frames.length < 150) {
      const frame = await next();
      frames.push(frame);
      if (frame.method === 'session/update') {
        const {sessionId: recipient, update} = frame.params;
        assert.ok(recipient === sessionId || children.has(recipient), 'An update needs a known session');
        if (update.sessionUpdate === 'subagent_update') children.add(update.sessionId);
      }
      if (frame.method === 'session/request_permission' && handle) await handle(frame);
      if (done(frame, frames)) return frames;
    }
    assert.fail('Too many messages before expected boundary');
  };
  const untilResponse = id => collect(frame => frame.id === id && !frame.method);
  const resume = async (id, params) => {
    request(id, 'session/resume', { cwd, ...params });
    const frames = await untilResponse(id);
    const response = frames.pop();
    assert.ok(response.result, JSON.stringify(response));
    return { updates: updates(frames), ...response.result };
  };
  const configure = async (id, configId, value) => {
    request(id, 'session/set_config_option', { type: 'id', configId, value });
    const frames = await untilResponse(id);
    const result = frames.pop().result;
    assert.deepEqual(updates(frames), [{ sessionUpdate: 'config_option_update', ...result }]);
    assert.equal(result.configOptions.find(o => o.configId === configId).currentValue, value);
    return result.configOptions;
  };
  const turn = async (id, text, { key, permission, stopReason = 'end_turn' } = {}) => {
    submit(id, text, key);
    const frames = await collect((frame, all) => all.some(m => m.id === id && !m.method) &&
      all.some(m => m.params?.sessionId === sessionId && m.params.update?.state === 'idle'), async frame => {
      assert.ok(permission, 'Unexpected permission request');
      answer(frame.id, typeof permission === 'function' ? await permission(frame.params) : permission);
    });
    const messages = updates(frames.filter(f => f.params?.sessionId === sessionId));
    const ack = frames.find(m => m.id === id && !m.method);
    assert.ok(ack.result?.messageId, JSON.stringify(ack));
    const [inserted] = messages.filter(u => u.sessionUpdate === 'user_message');
    assert.equal(inserted.messageId, ack.result.messageId);
    assert.equal(messages[0].state, 'running');
    assert.equal(messages.at(-1).stopReason, stopReason);
    return { frames, messages, messageId: ack.result.messageId,
      text: messages.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text).join('') };
  };
  return { ...client, sessionId, request, submit, answer, collect, untilResponse, resume, configure, turn };
}

export const updates = frames => frames.filter(m => m.method === 'session/update').map(m => m.params.update);
