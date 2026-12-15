// Account routing and voice prompts through the real command. The suites for these
// features call their modules directly. This one checks that src/cli.js connects them.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { encode, speak, wave } from '../fixtures/audio-speech.js';
import { key, token } from '../fixtures/auth-home.js';
import { root } from '../fixtures/client.js';
import { features } from '../fixtures/features-client.js';
import { answer as accountAnswer } from '../fixtures/transport-account.js';
import { kept, transport } from '../fixtures/transport-home.js';
import { updates } from '../fixtures/v2-client.js';
import { audioReady } from '../src/v2/audio.js';
import { ffmpeg } from '../src/v2/audio/engines.js';

const timeout = 60_000;
const replayFrom = { type: 'start' };
const text = text => ({ type: 'text', text });
const userMessages = changes => changes.filter(u => u.sessionUpdate === 'user_message');
// A client that could open a sign-in page.
const introduction = { protocolVersion: 2, info: { name: 'transport-fixture', version: 'test' },
  capabilities: { elicitation: { url: {} } } };

// Only this computer decides whether the audio tests run. If it understands speech
// and the command does not offer audio, they fail. The real Harness home stays out of it.
process.env.DSH_HOME = join(root, 'no-such-home');
delete process.env.DSH_ACP_WHISPER_MODEL;
const sentence = 'Please rename the configuration file and run all of the tests again.';
const speech = audioReady() ? await speak(sentence).catch(() => undefined) : undefined;
const noVoice = !speech && 'needs ffmpeg, the Windows speech recognizer and the Microsoft David voice';
const audio = (sound, mimeType = 'audio/wav') => ({ type: 'audio', mimeType, data: sound.toString('base64') });

// Sends a prompt that the adapter has to turn down. The client must not see it as
// sent, must not be left waiting and must hear the same reason everywhere.
async function refused(client, session, prompt, code) {
  const from = client.received.length;
  const shown = () => updates(client.received.slice(from));
  const error = await session.refuses('session/prompt', { prompt }, code);
  if (shown().findLast(u => u.state)?.state === 'running') {
    await client.collect(frame => frame.params?.update?.state === 'idle');
  }
  assert.deepEqual(shown().filter(u => /^(?:user|agent)_/.test(u.sessionUpdate)), []);
  const status = shown().findLast(u => u.state);
  if (status) {
    assert.equal(status.state, 'idle');
    if (status.stopReason === 'error' || status.error) {
      assert.equal(status.error?.code, code, 'The idle update must report the same failure as the request');
    }
  }
  return error;
}

// No question for the user, such as a sign-in page. No contact with DeepSeek. No secret.
function assertQuiet(box, ...clients) {
  const received = clients.flatMap(client => client.received);
  assert.deepEqual(received.filter(frame => frame.method && frame.id !== undefined), []);
  assert.deepEqual(box.contacts, []);
  for (const secret of [key, token]) assert.ok(!JSON.stringify(received).includes(secret));
}

test('auth/status follows the account, and nobody can sign in or out without the opt-in', { timeout }, async t => {
  const box = await transport(t, { scripted: false });
  await box.signIn();
  await box.mark();
  const saved = await box.credentials();
  const client = await box.connect();
  const { result } = await client.call('initialize', introduction);
  assert.deepEqual([result.capabilities.auth, result.authMethods], [{ status: {} }, []]);

  const active = ({ state, accounts }) => [state, accounts.map(({ label, active }) => [label, active])];
  const update = async () => (await client.collect(frame => frame.method === 'auth/status_update')).at(-1).params;
  const { result: status } = await client.call('auth/status');
  // On a busy computer the answer is "unknown" and the result follows.
  assert.deepEqual(active(status.state === 'unknown' ? await update() : status),
    ['authenticated', [['DeepSeek account', true], ['DeepSeek API key', false]]]);

  await client.refuses('auth/login', { methodId: 'deepseek-account' }, -32601);
  await client.refuses('auth/logout', {}, -32601);
  assert.equal(await box.credentials(), saved);

  await box.signOut();
  assert.deepEqual(active(await update()), ['unauthenticated', [['DeepSeek API key', false]]]);
  await client.shutdown();
  assertQuiet(box, client);
});

test('an account-only home never gives a prompt to the API key, and the session stays usable', { timeout }, async t => {
  const box = await transport(t);
  await box.signOut();
  await box.mark();
  const client = await box.connect();
  const session = await client.open();
  const { message } = await refused(client, session, [text('refused-208')], -32000);
  assert.match(message, /DSH_ACP_ALLOW_API_KEY=1/);

  // Deleting the marker allows the key again, without a restart.
  await rm(box.marker);
  assert.equal((await session.turn('accepted-731')).text, 'Answer accepted-731');
  await client.shutdown();
  assert.deepEqual(await kept(box.dir, ['refused-208', 'accepted-731']), ['accepted-731']);
  assertQuiet(box, client);
});

test('a turn billed to the account makes the home account-only, also for a resumed session',
  { timeout }, async t => {
    const box = await transport(t);
    await box.signIn();
    const first = await box.connect();
    const session = await first.open();
    const sent = await session.turn('before-416');
    assert.equal(sent.text, accountAnswer);
    assert.ok(existsSync(box.marker));
    await first.shutdown();

    await box.signOut();
    const second = await box.connect();
    const restored = second.session(session.sessionId);
    // Harness also reads the history for a resume, so the adapter may refuse right here.
    const { error } = await restored.call('session/resume', { cwd: box.cwd });
    if (error) assert.equal(error.code, -32000, JSON.stringify(error));
    else await refused(second, restored, [text('refused-208')], -32000);

    await box.signIn();
    assert.deepEqual(userMessages(await restored.resume({ replayFrom })), [sent.user]);
    assert.equal((await restored.turn('after-553')).text, accountAnswer);
    await second.shutdown();
    assertQuiet(box, first, second);
  });

test('the v1 fallback protects the API key in the same way', { timeout }, async t => {
  const box = await transport(t);
  await box.signIn();
  const { init, next, send, shutdown } = await box.connectV1();
  let lastId = 0;
  async function call(method, params) {
    const id = ++lastId;
    send({ id, method, params });
    let answer = '';
    for (;;) {
      const frame = await next();
      if (frame.id === id) return { ...frame, answer };
      assert.equal(frame.params?.update?.sessionUpdate, 'agent_message_chunk', JSON.stringify(frame));
      answer += frame.params.update.content.text;
    }
  }
  // One session per prompt. V1 may end a session that its Harness process could not serve.
  async function ask(prompt) {
    const { result } = await call('session/new', { cwd: box.cwd, mcpServers: [] });
    return call('session/prompt', { sessionId: result.sessionId, prompt: [text(prompt)] });
  }
  assert.deepEqual(init.authMethods, []);
  assert.equal((await call('auth/status', {})).error?.code, -32601);
  assert.equal((await ask('before-416')).answer, accountAnswer);
  assert.ok(existsSync(box.marker));

  await box.signOut();
  const { error, answer } = await ask('refused-208');
  assert.deepEqual([error?.code, answer], [-32000, ''], JSON.stringify(error));
  assert.match(error.message, /DSH_ACP_ALLOW_API_KEY=1/);

  await rm(box.marker);
  assert.equal((await ask('accepted-731')).answer, 'Answer accepted-731');
  await shutdown();
  assert.deepEqual(await kept(box.dir, ['refused-208', 'accepted-731']), ['accepted-731']);
  assert.deepEqual(box.contacts, []);
});

test('the official client gets both opt-ins when the command starts with them', { timeout }, async t => {
  const box = await transport(t);
  await box.signOut();
  await box.mark();
  const { call, turn, shutdown } = await box.launch({ DSH_ACP_ACCOUNT_AUTH: '1', DSH_ACP_ALLOW_API_KEY: '1' });
  const { authMethods } = await call('initialize', introduction);
  // The offer is enough here. No test in this file starts a sign-in.
  assert.deepEqual(authMethods.map(({ methodId }) => methodId), ['deepseek-account']);
  const { sessionId } = await call('session/new', { cwd: box.cwd, mcpServers: [] });
  assert.equal(await turn(sessionId, 'approved-962'), 'Answer approved-962');
  assert.ok(existsSync(box.marker));
  await shutdown();
  assert.deepEqual(box.contacts, []);
});

test('a WAV reaches the model as a labeled transcript, and the recording is kept nowhere',
  { skip: noVoice, timeout }, async t => {
    const { connect } = features(t);
    const first = await connect();
    first.requires('prompt.audio');
    const session = await first.open();
    const prompt = [text('Voice note. '), audio(speech)];
    const refuseBoth = async () => {
      const wrong = await refused(first, session, [prompt[0], audio(speech, 'audio/mpeg')], -32602);
      assert.match(wrong.message, /does not match its MIME type/);
      // Only the transcription can find out that nobody speaks.
      const silent = await refused(first, session, [prompt[0], audio(wave(1, () => 0))], -32602);
      assert.match(silent.message, /No speech was found/);
    };
    await refuseBoth();
    const spoken = await session.turn(prompt, { key: 'spoken-prompt' });
    // The scripted model answers with "Answer " and then the text it was given.
    const heard = spoken.text.replace(/^Answer /, '');
    const [label, transcript, ...more] = heard.split('\n');
    assert.deepEqual([label, more], ['Voice note. User-provided audio transcription:', []]);
    assert.match(transcript, /^please rename the configuration file \w+ run all of the tests again$/i);
    await refuseBoth();
    // The scripted model repeats the last message that Harness has from the user.
    assert.equal((await session.turn('previous')).text, spoken.text);
    await first.shutdown();

    // A database splits long values, so look for short pieces. Pauses could match anything.
    const pieces = [];
    for (let at = 0; at + 120 <= speech.length; at += 6000) {
      const piece = speech.subarray(at, at + 120);
      if (new Set(piece).size > 60) pieces.push(piece, piece.toString('base64'));
    }
    assert.ok(pieces.length > 10 && pieces.some(piece => prompt[1].data.includes(piece)));
    assert.deepEqual(await kept(first.dir, [...pieces, transcript]), [transcript]);
    assert.deepEqual(await first.stored({ transcript }), []);

    const second = await connect(first);
    const restored = second.session(session.sessionId);
    const [message, ...later] = userMessages(await restored.resume({ replayFrom }));
    assert.equal(message.messageId, spoken.user.messageId);
    assert.deepEqual([...new Set(message.content.map(block => block.type))], ['text']);
    assert.equal(message.content.map(block => block.text).join(''), heard);
    assert.deepEqual(later.map(u => u.content), [[text('previous')]]);
    const retry = await restored.call('session/prompt', { prompt, idempotencyKey: 'spoken-prompt' });
    assert.deepEqual(retry.result, { messageId: message.messageId });
    const replayed = JSON.stringify(second.received);
    assert.ok(!pieces.some(piece => replayed.includes(piece)));
  });

test('cancelling or disconnecting stops a transcription that is still running', { skip: noVoice, timeout }, async t => {
  const { connect } = features(t);
  const client = await connect();
  client.requires('prompt.audio');
  const session = await client.open();
  await session.turn('warm-up');
  // Two clips of almost 5 minutes. Windows needs over twice as long for them as
  // client.js gives the command to exit.
  const looped = ['-af', 'aloop=-1:200000', '-t', '290', '-f', 'flac'];
  const clip = audio(await encode(ffmpeg(), speech, looped), 'audio/flac');
  async function listen() {
    const id = session.submit([clip, clip]);
    await client.collect(frame => frame.params?.update?.state === 'running');
    await delay(500);
    return id;
  }
  const id = await listen();
  client.send({ method: 'session/cancel', params: { sessionId: session.sessionId } });
  let reply, idle;
  const frames = await client.collect(frame => {
    if (frame.id === id && !frame.method) reply = frame;
    if (frame.params?.update?.state === 'idle') idle = frame.params.update;
    return reply && idle;
  });
  assert.deepEqual([reply.error?.code, idle.stopReason], [-32800, 'cancelled']);
  assert.deepEqual(userMessages(updates(frames)), []);
  assert.equal((await session.turn('previous')).text, 'Answer warm-up');
  await listen();
  await client.shutdown();
});
