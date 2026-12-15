// What the adapter has to refuse, and what a refusal must leave alone, over stdio
// with the real Harness worker. Only Harness knows some of the answers: what the
// live model takes, whether a picture decodes, and whether a prompt can apply.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { features } from '../fixtures/features-client.js';
import { content, instructions } from '../fixtures/features-markers.js';
import { blackPng, png } from '../fixtures/media-images.js';
import { updates } from '../fixtures/v2-client.js';

const timeout = 60_000;
const replayFrom = { type: 'start' };
const [flash, pro] = ['deepseek-flash', 'deepseek-v4-pro'];
const text = text => ({ type: 'text', text });
const picture = bytes => ({ type: 'image', mimeType: 'image/png', data: bytes.toString('base64') });
const image = picture(png);
// The model has to get Harness's stored picture. A placeholder has no digest.
const seen = { mediaType: 'image/png', width: 5, height: 3, sha256: createHash('sha256').update(png).digest('hex') };

const answer = turn => JSON.parse(turn.text.slice('Answer '.length));
const ids = sessions => sessions.map(s => s.sessionId).sort();
const userMessages = changes => changes.filter(u => u.sessionUpdate === 'user_message');
const conversation = changes => changes.filter(u => /^(?:user|agent|tool)_/.test(u.sessionUpdate));
const selected = ({ configOptions }) => configOptions.find(o => o.configId === 'model').currentValue;

async function select(session, model) {
  const option = { type: 'id', configId: 'model', value: model };
  const { result, error } = await session.call('session/set_config_option', option);
  assert.ok(result, JSON.stringify(error));
  assert.equal(selected(result), model);
}

// Stop the adapter, add rows to its own Harness profile and start it again. The
// rows that turn off the real providers stay, and the fixture checks the profile
// before each start.
async function extendProfile(connect, earlier, ...rows) {
  const path = join(earlier.home, 'cordis.patch.yml');
  await earlier.shutdown();
  await writeFile(path, JSON.stringify([...JSON.parse(await readFile(path, 'utf8')), ...rows]));
  return connect(earlier);
}

// Send a prompt whose image has to be refused. Harness may have to look at it
// first, so the session can report "running" and then owes the client an "idle".
async function refuse(client, session, prompt, key) {
  const id = session.submit(prompt, key);
  let reply, state;
  const frames = await client.collect(frame => {
    if (frame.id === id && !frame.method) reply = frame;
    state = frame.params?.update?.state ?? state;
    return reply && state !== 'running';
  });
  assert.equal(reply.error?.code, -32602, JSON.stringify(reply));
  assert.match(reply.error.message, /image/i);
  assert.deepEqual(conversation(updates(frames)), []);
}

test('a retried image keeps its message ID on a text-only model, which refuses every new one', { timeout }, async t => {
  const { connect } = features(t);
  const first = await connect();
  first.requires('prompt.image');
  const session = await first.open();
  const prompt = [text('probe-input'), image];
  const sent = await session.turn(prompt, { key: 'taken-by-flash' });
  assert.deepEqual(answer(sent), [seen]);
  await select(session, pro);

  // A client that missed the first response may send the same prompt again.
  async function check(client, session) {
    const retry = await session.call('session/prompt', { prompt, idempotencyKey: 'taken-by-flash' });
    assert.deepEqual(retry.result, { messageId: sent.user.messageId }, JSON.stringify(retry.error));
    assert.deepEqual(conversation(retry.updates), []);
    await refuse(client, session, prompt, 'refused-by-pro');
    assert.deepEqual(userMessages(await session.resume({ replayFrom })), [sent.user]);
  }
  await check(first, session);
  await first.shutdown();

  const second = await connect(first);
  const restored = second.session(session.sessionId);
  const cold = await restored.call('session/resume', { cwd: second.cwd, replayFrom });
  assert.equal(selected(cold.result), pro);
  assert.deepEqual(userMessages(cold.updates), [sent.user]);
  await check(second, restored);
  const asked = await restored.turn('config');
  assert.equal(asked.text, 'Answer deepseek-v4-pro/high');

  // The refused prompt was never recorded, so its key still works.
  await select(restored, flash);
  const late = await restored.turn(prompt, { key: 'refused-by-pro' });
  assert.deepEqual(answer(late), [seen]);
  assert.deepEqual(userMessages(await restored.resume({ replayFrom })), [sent.user, asked.user, late.user]);
});

test('an image that waits in the queue is refused when the session moves to a text-only model',
  { timeout }, async t => {
    const { connect } = features(t);
    const client = await connect();
    client.requires('prompt.image');
    const session = await client.open();
    session.submit('read');
    const asked = (await client.collect(frame => frame.method === 'session/request_permission')).at(-1);
    const queued = session.submit([text(content.opening), image]);
    await select(session, pro);
    client.grant(asked.id, 'reject-once');
    await client.collect(frame => frame.params?.update?.state === 'idle');
    // Prompts run in order, so this turn ends after the image had its own. turn()
    // fails if anything else was inserted on the way.
    assert.deepEqual(answer(await session.turn('probe-previous')), []);
    const { error } = client.received.find(frame => frame.id === queued && !frame.method);
    assert.equal(error?.code, -32602, JSON.stringify(error));
  });

test('Flash gets no image, and no placeholder for it, on a route that takes text only', { timeout }, async t => {
  const { connect } = features(t);
  const first = await connect();
  first.requires('prompt.image', 'prompt.embeddedContext');
  const textOnly = fileURLToPath(new URL('../fixtures/admission-text-model.js', import.meta.url));
  const client = await extendProfile(connect, first, { id: 'fixture-model', disabled: true },
    { insert: [{ id: 'fixture-text-model', name: textOnly }] });
  const session = await client.open();
  await refuse(client, session, [text(content.opening), image]);
  // A file can carry the same image with no MIME type. It must pass the
  // route check after the adapter has recognized it from its contents.
  const embedded = { type: 'resource', resource: { uri: 'file:///sample.png', blob: image.data } };
  await refuse(client, session, [text(content.opening), embedded]);
  // The model has seen nothing of the refused prompt, and text still gets through.
  const next = await session.turn('probe-previous');
  assert.deepEqual(answer(next), []);
  const config = await session.turn('config');
  assert.equal(config.text, 'Answer deepseek-flash/high');
  assert.deepEqual(userMessages(await session.resume({ replayFrom })), [next.user, config.user]);
});

test('an image that only a full decode finds damaged is refused, and the next prompt goes through',
  { timeout }, async t => {
    const { connect } = features(t);
    const client = await connect();
    client.requires('prompt.image');
    const session = await client.open();
    // The header and all checksums are right, but most rows are missing. Harness
    // checks the images of a prompt together, so the good one may not stay either.
    const damaged = picture(blackPng(64, 64, { rows: 8 }));
    await refuse(client, session, [text(content.opening), image, damaged], 'corrected');
    // The refused prompt was never recorded, so its key still works.
    const sent = await session.turn([text('probe-input'), image], { key: 'corrected' });
    assert.deepEqual(answer(sent), [seen]);
    assert.deepEqual(userMessages(await session.resume({ replayFrom })), [sent.user]);
  });

test('a session with only a refused image reopens empty and accepts a corrected retry', { timeout }, async t => {
  const { connect } = features(t);
  const client = await connect();
  client.requires('prompt.image');
  const session = await client.open();
  const key = 'only-refused';
  await refuse(client, session, [picture(blackPng(64, 64, { rows: 8 }))], key);
  assert.deepEqual((await session.call('session/close')).result, {});
  await client.shutdown();

  const next = await connect(client);
  const restored = next.session(session.sessionId);
  assert.deepEqual(conversation(await restored.resume({ replayFrom })), []);
  const sent = await restored.turn([text('probe-input'), image], { key });
  assert.deepEqual(answer(sent), [seen]);
  assert.deepEqual(userMessages(await restored.resume({ replayFrom })), [sent.user]);
});

test('a system prompt that Harness would ignore is refused before a session is created, replayed or locked',
  { timeout }, async t => {
    const { connect } = features(t);
    const first = await connect();
    first.requires('systemPrompt');
    const { cwd } = first;
    const systemPrompt = { mode: 'append', content: [text(instructions.append)] };
    const { sessionId } = await first.open({ systemPrompt });
    const { user } = await first.session(sessionId).turn('kept');

    // The user then sets a complete prompt, which Harness never combines with
    // another. A client still sends the same prompt on each resume.
    const client = await extendProfile(connect, first, { insert: [{ id: 'persona', name: '@deepseek-ai/dsh-persona',
      config: { prefix: instructions.replacement, complete: true } }] });
    const onlyPersona = { ...Object.fromEntries(Object.keys(instructions).map(name => [name, name === 'replacement'])),
      outsideSystem: false, readTool: true };
    const refused = async (connection, method, params) => {
      const { error, updates } = await connection.call(method, { cwd, systemPrompt, ...params });
      const reported = JSON.stringify(error ?? 'succeeded');
      assert.equal(error?.code, -32602, method + ' ' + reported);
      // Neither the client's prompt nor the user's own may appear in the error.
      assert.deepEqual(Object.keys(instructions).filter(name => reported.includes(instructions[name])), []);
      assert.deepEqual(updates, []);
    };

    await refused(client, 'session/new');
    assert.deepEqual(ids(await client.list()), [sessionId]);
    await refused(client, 'session/resume', { sessionId, replayFrom });
    await client.session(sessionId).refuses('session/prompt', { prompt: [text('Not open')] }, -32002);

    // Another process can open the session, so the refusal did not keep it.
    const other = await connect(first);
    const taken = other.session(sessionId);
    assert.deepEqual(userMessages(await taken.resume({ replayFrom })), [user]);
    // A refusal also leaves an open session as it was, without a replay.
    await refused(other, 'session/resume', { sessionId, replayFrom });
    assert.deepEqual(answer(await taken.turn('probe-instructions')), onlyPersona);

    // Harness has not started for this session, so the adapter has to ask it.
    const fresh = await client.open();
    await refused(client, 'session/resume', { sessionId: fresh.sessionId });
    assert.deepEqual(answer(await fresh.turn('probe-instructions')), onlyPersona);
    assert.deepEqual(ids(await client.list()), [sessionId, fresh.sessionId].sort());
    for (const connection of [client, other]) await connection.shutdown();
    assert.deepEqual(await client.stored(instructions), []);
  });
