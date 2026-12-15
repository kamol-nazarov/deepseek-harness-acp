// Optional ACP v2 features over stdio with the real Harness worker. Each test
// first checks the capability it needs, so a missing feature fails at once.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { features } from '../fixtures/features-client.js';
import { content, instructions } from '../fixtures/features-markers.js';
import { updates } from '../fixtures/v2-client.js';

const timeout = 60_000;
const replayFrom = { type: 'start' };
const answer = turn => JSON.parse(turn.text.slice('Answer '.length));
const userMessages = changes => changes.filter(u => u.sessionUpdate === 'user_message');
const ids = sessions => sessions.map(s => s.sessionId);

// 5 x 3 pixels, 8-bit RGB, no metadata. Harness keeps these exact bytes.
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAUAAAADCAIAAADUVFKvAAAAO0lEQVR42gEwAM//ACg8yFo8qow8jL48bvA8UAAojLRajJaMjHi+jFrw' +
  'jDwAKNygWtyCjNxkvtxG8NwoB3IXcU9ux+0AAAAASUVORK5CYII=';
const pngBytes = Buffer.from(png, 'base64');
const image = { type: 'image', mimeType: 'image/png', data: png };
const nativeImage = { mediaType: 'image/png', width: 5, height: 3,
  sha256: createHash('sha256').update(pngBytes).digest('hex') };

const mixed = [
  { type: 'text', text: 'probe-input ' + content.opening },
  image,
  // Fences, markup and a word like "/fixture" must not confuse the replay.
  { type: 'resource', resource: { uri: content.resourceUri, mimeType: 'text/markdown',
    text: '# Notes\n\n```js\n' + content.resourceText + '\n```\n\nRun /fixture <now> & "quote" it.\n' } },
  { type: 'resource_link', name: content.linkName, uri: content.linkUri },
  { type: 'text', text: content.closing },
];

test('an inline PNG, embedded text and a link reach Flash in order and replay unchanged after a restart',
  { timeout }, async t => {
    const { connect } = features(t);
    const first = await connect();
    first.requires('prompt.image', 'prompt.embeddedContext');
    const session = await first.open();

    const invalid = [
      { ...image, data: 'YQ==' },
      { ...image, data: pngBytes.subarray(0, 60).toString('base64') },
      { ...image, mimeType: 'image/jpeg' },
      { type: 'image', mimeType: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64') },
    ];
    if (!first.init.capabilities.session.prompt.audio) invalid.push({ type: 'audio', mimeType: 'audio/wav', data: 'YQ==' });
    for (const block of invalid) {
      await session.refuses('session/prompt', { prompt: [{ type: 'text', text: 'Refused' }, block] });
    }
    // A text-only model must not receive a placeholder in place of the picture.
    const use = value => session.call('session/set_config_option', { type: 'id', configId: 'model', value });
    assert.ok((await use('deepseek-v4-pro')).result);
    await session.refuses('session/prompt', { prompt: [{ type: 'text', text: 'Refused' }, image] });
    assert.ok((await use('deepseek-flash')).result);

    const retry = { prompt: mixed, idempotencyKey: 'retry-mixed-prompt' };
    const sent = await session.turn(mixed, { key: retry.idempotencyKey });
    assert.deepEqual(sent.user.content, mixed);
    const [opening, picture, ...rest] = answer(sent);
    assert.equal(opening, 'opening');
    assert.deepEqual(picture, nativeImage);
    // The adapter chooses how it formats a resource, so accept either part first.
    assert.deepEqual(rest.splice(0, 2).sort(), ['resourceText', 'resourceUri']);
    assert.deepEqual(rest, ['linkName', 'linkUri', 'closing']);
    // The message keeps its ID and content. No retry or refused prompt is added.
    const acknowledged = { messageId: sent.user.messageId };
    assert.deepEqual((await session.call('session/prompt', retry)).result, acknowledged);
    assert.deepEqual(userMessages(await session.resume({ replayFrom })), [sent.user]);
    await first.shutdown();
    assert.deepEqual(await first.stored({ ...content, png, pngBytes }), []);

    const second = await connect(first);
    const restored = second.session(session.sessionId);
    assert.deepEqual((await restored.refuses('session/prompt', retry, -32002)).data?.sessionId, session.sessionId);
    assert.deepEqual(userMessages(await restored.resume({ replayFrom })), [sent.user]);
    assert.deepEqual((await restored.call('session/prompt', retry)).result, acknowledged);
    assert.deepEqual(answer(await restored.turn('probe-previous')), answer(sent));
    // An image is a complete prompt without any text.
    assert.deepEqual((await restored.turn([image])).user.content, [image]);
    assert.deepEqual(answer(await restored.turn('probe-previous')), [nativeImage]);
  });

// What the model must receive: these instructions at system level and no
// instruction anywhere else. The tools it can call never change.
const applied = (...names) => ({
  ...Object.fromEntries(Object.keys(instructions).map(name => [name, names.includes(name)])),
  outsideSystem: false, readTool: true,
});
const systemPrompt = (mode, ...names) => ({ mode, content: names.map(name => ({ type: 'text', text: instructions[name] })) });
const probe = async session => answer(await session.turn('probe-instructions'));

// Stop the process, then look for instructions in everything it sent and in the
// adapter's files. Harness itself keeps them in its own private session log.
async function stopPrivate(client) {
  await client.shutdown();
  const sent = JSON.stringify(client.received);
  assert.deepEqual(Object.keys(instructions).filter(name => sent.includes(instructions[name])), []);
  assert.deepEqual(await client.stored(instructions), []);
}

test('an appended system prompt applies at system level, follows each resume and stays out of the transcript',
  { timeout }, async t => {
    const { connect } = features(t);
    const first = await connect();
    first.requires('systemPrompt');
    const session = await first.open({ systemPrompt: systemPrompt('append', 'append', 'literal') });
    const other = await first.open();
    assert.deepEqual(await probe(session), applied('builtin', 'append', 'literal'));
    assert.deepEqual(await probe(other), applied('builtin'));

    // A refused resume changes nothing.
    await session.refuses('session/resume', { cwd: first.cwd, systemPrompt: systemPrompt('_unknown', 'replacement') });
    assert.deepEqual(await probe(session), applied('builtin', 'append', 'literal'));
    const replay = await session.resume({ replayFrom, systemPrompt: systemPrompt('append', 'replacement') });
    assert.deepEqual(userMessages(replay).map(u => u.content), Array(2).fill([{ type: 'text', text: 'probe-instructions' }]));
    assert.deepEqual(await probe(session), applied('builtin', 'replacement'));
    await stopPrivate(first);

    const second = await connect(first);
    const restored = second.session(session.sessionId);
    const cold = await restored.resume({ replayFrom, systemPrompt: systemPrompt('append', 'append') });
    assert.equal(userMessages(cold).length, 3);
    assert.deepEqual(await probe(restored), applied('builtin', 'append'));
    await stopPrivate(second);
  });

test('a resume without a system prompt returns to the default instructions', { timeout }, async t => {
  const { connect } = features(t);
  const first = await connect();
  first.requires('systemPrompt');
  const session = await first.open({ systemPrompt: systemPrompt('append', 'append') });
  assert.deepEqual(await probe(session), applied('builtin', 'append'));
  await session.resume();
  assert.deepEqual(await probe(session), applied('builtin'));

  // Harness restores earlier sections from its own log after a restart, so the
  // adapter has to withdraw them there too.
  first.requires('systemPrompt.mode.override');
  await session.resume({ systemPrompt: systemPrompt('override', 'override') });
  assert.deepEqual(await probe(session), applied('override'));
  await first.shutdown();
  const second = await connect(first);
  const restored = second.session(session.sessionId);
  await restored.resume();
  assert.deepEqual(await probe(restored), applied('builtin'));
});

test('an empty session opened to check an override can restart with default instructions and no extra roots',
  { timeout }, async t => {
    const { connect, directories } = features(t);
    const first = await connect();
    const [folder] = await directories('Docs');
    // Validating the override starts Harness before the first prompt. An
    // explicit close must leave a reusable session, even in that state.
    const session = await first.open({
      additionalDirectories: [folder], systemPrompt: systemPrompt('override', 'override'),
    });
    assert.deepEqual((await session.info()).additionalDirectories, [folder]);
    assert.deepEqual((await session.call('session/close')).result, {});
    await stopPrivate(first);

    const second = await connect(first);
    const restored = second.session(session.sessionId);
    assert.equal((await restored.resume({ replayFrom }))[0].sessionUpdate, 'replay_complete');
    assert.deepEqual((await restored.info()).additionalDirectories ?? [], []);
    assert.deepEqual(await probe(restored), applied('builtin'));
    await stopPrivate(second);

    const third = await connect(first);
    const reopened = third.session(session.sessionId);
    const history = await reopened.resume({ replayFrom, systemPrompt: systemPrompt('append', 'replacement') });
    assert.equal(userMessages(history).length, 1);
    assert.deepEqual(await probe(reopened), applied('builtin', 'replacement'));
    await stopPrivate(third);
  });

test('an override drops built-in instructions but keeps tools and approvals', { timeout }, async t => {
  const { connect } = features(t);
  const first = await connect();
  first.requires('systemPrompt.mode.override');
  const override = systemPrompt('override', 'override');
  const session = await first.open({ systemPrompt: override });
  assert.deepEqual(await probe(session), applied('override'));
  const denied = await session.turn('write-denied', { permission: 'reject-once' });
  assert.equal(denied.asked.length, 1);
  assert.equal(existsSync(join(first.cwd, 'write-denied.txt')), false);
  const read = await session.turn('read', { permission: 'allow-once' });
  assert.equal(read.asked.length, 1);
  assert.match(read.text, /orchard-617/);

  // The mode can change in either direction on one session.
  await session.resume({ systemPrompt: systemPrompt('append', 'append') });
  assert.deepEqual(await probe(session), applied('builtin', 'append'));
  await session.resume({ systemPrompt: override });
  assert.deepEqual(await probe(session), applied('override'));
  await stopPrivate(first);

  const second = await connect(first);
  const restored = second.session(session.sessionId);
  await restored.resume({ systemPrompt: override });
  assert.deepEqual(await probe(restored), applied('override'));
  await stopPrivate(second);
});

test('an unusable system prompt neither creates nor resumes a session', { timeout }, async t => {
  const { connect } = features(t);
  const client = await connect();
  client.requires('systemPrompt');
  const { cwd } = client;
  const unusable = [systemPrompt('_unknown', 'append'), { mode: 'append', content: [image] },
    { mode: 'append', content: [...systemPrompt('append', 'append').content, mixed[3]] }];
  for (const systemPrompt of unusable) await client.refuses('session/new', { cwd, systemPrompt });
  assert.deepEqual(await client.list(), []);

  const session = await client.open();
  const { user } = await session.turn('kept');
  assert.deepEqual((await session.call('session/close')).result, {});
  for (const systemPrompt of unusable) await session.refuses('session/resume', { cwd, systemPrompt });
  await session.refuses('session/prompt', { prompt: [{ type: 'text', text: 'Closed' }] }, -32002);
  assert.deepEqual(userMessages(await session.resume({ replayFrom })), [user]);
  assert.deepEqual(await probe(session), applied('builtin'));
});

const tool = (name, args) => 'call ' + JSON.stringify([name, args]);
const escalation = { sandbox_permissions: 'workspace-write', justification: 'Change a disposable test file.' };
let attempts = 0;

// client.js starts Harness read-only. A folder counts as writable only if the
// native tool succeeds after approval, and never without that approval.
async function writable(session, folder) {
  const path = join(folder, 'attempt-' + ++attempts + '.txt');
  const write = { file_path: path, content: 'Created after approval.' };
  assert.equal((await session.turn(tool('write', write))).text, 'Answer refused');
  const rejected = await session.turn(tool('write', { ...write, ...escalation }), { permission: 'reject-once' });
  assert.deepEqual([rejected.asked.length, rejected.text, existsSync(path)], [1, 'Answer refused', false]);
  const approved = await session.turn(tool('write', { ...write, ...escalation }), { permission: 'allow-once' });
  assert.equal(approved.asked.length, 1);
  assert.equal(approved.text !== 'Answer refused', existsSync(path));
  return existsSync(path);
}
const access = (session, ...folders) => Array.fromAsync(folders, folder => writable(session, folder));
const roots = async session => (await session.info()).additionalDirectories ?? [];

test('extra roots follow the workspace policy, keep their order and are replaced on resume', { timeout }, async t => {
  const { connect, directories } = features(t);
  const first = await connect();
  first.requires('additionalDirectories');
  const { cwd } = first;
  const [zulu, alpha, later, outside] = await directories('zulu root', 'alpha', 'later', 'outside');
  await first.refuses('session/new', { cwd, additionalDirectories: [zulu, 'relative'] });
  assert.deepEqual(await first.list(), []);

  const session = await first.open({ additionalDirectories: [zulu, alpha] });
  assert.deepEqual(await roots(session), [zulu, alpha]);
  assert.deepEqual(await first.list({ cwd: zulu }), []);
  assert.deepEqual(await access(session, cwd, zulu, alpha, outside), [true, true, true, false]);
  const note = join(alpha, 'note.txt');
  await writeFile(note, 'before\n');
  const read = await session.turn(tool('read', { file_path: note }), { permission: 'allow-once' });
  assert.match(read.text, /before/);
  await session.turn(tool('edit', { file_path: note, old_string: 'before', new_string: 'after', ...escalation }),
    { permission: 'allow-once' });
  assert.equal(await readFile(note, 'utf8'), 'after\n');
  await session.turn('write-relative', { permission: 'allow-once' });
  assert.ok(existsSync(join(cwd, 'write-relative.txt')));

  await session.refuses('session/resume', { cwd, additionalDirectories: [later, 'relative'] });
  assert.deepEqual(await roots(session), [zulu, alpha]);
  await session.resume({ additionalDirectories: [later, alpha] });
  assert.deepEqual(await roots(session), [later, alpha]);
  assert.deepEqual(await access(session, later, alpha, zulu), [true, true, false]);
  await session.resume();
  assert.deepEqual(await roots(session), []);
  assert.deepEqual(await access(session, cwd, later, alpha), [true, false, false]);
  await session.resume({ additionalDirectories: [zulu, later] });
  await first.shutdown();

  const second = await connect(first);
  const restored = second.session(session.sessionId);
  // Listing saved roots is optional. A partial or reordered list would be wrong.
  const saved = await roots(restored);
  if (saved.length) assert.deepEqual(saved, [zulu, later]);
  await restored.resume();
  assert.deepEqual(await roots(restored), []);
  assert.deepEqual(await access(restored, cwd, zulu, later), [true, false, false]);
  await restored.resume({ additionalDirectories: [alpha] });
  assert.deepEqual(await roots(restored), [alpha]);
  assert.deepEqual(await access(restored, alpha, zulu), [true, false]);
});

const titles = frames => updates(frames)
  .filter(u => u.sessionUpdate === 'session_info_update' && u.title).map(u => u.title);

// The response, the list and every notification have to name the same title.
// A session that is not active on the connection gets no notification.
async function rename(client, session, title, { active = true } = {}) {
  const from = client.received.length;
  const { result, error } = await session.call('session/set_title', { title });
  assert.ok(result?.title, JSON.stringify(error));
  assert.equal((await session.info()).title, result.title);
  assert.deepEqual([...new Set(titles(client.received.slice(from)))], active ? [result.title] : []);
  return result.title;
}

test('a client title is reported everywhere, survives restarts and is never regenerated', { timeout }, async t => {
  const { connect } = features(t);
  const first = await connect();
  first.requires('title');
  const session = await first.open();
  // An agent may refuse to title an unsaved session. A title it accepts must last.
  const early = await session.call('session/set_title', { title: 'Before the first prompt' });
  await session.turn('A first prompt that could become a title');
  if (early.result) assert.equal((await session.info()).title, early.result.title);

  assert.equal(await rename(first, session, 'Cedar review'), 'Cedar review');
  const spaced = await rename(first, session, '  Birch \n  review  ');
  for (const title of ['', ' \n\t ', null]) await session.refuses('session/set_title', { title });
  assert.equal((await session.info()).title, spaced);
  const { data } = await first.session('missing').refuses('session/set_title', { title: 'Missing' }, -32002);
  assert.equal(data?.sessionId, 'missing');

  let busy;
  const read = await session.turn('read', { permission: async () => {
    busy = await rename(first, session, 'Renamed while busy');
    return 'allow-once';
  } });
  assert.match(read.text, /orchard-617/);
  assert.equal((await session.info()).title, busy);
  // Nothing follows this rename, so it has to store the title by itself.
  const idle = await rename(first, session, 'Renamed while idle');
  await first.shutdown();

  const second = await connect(first);
  const restored = second.session(session.sessionId);
  assert.equal((await restored.info()).title, idle);
  const last = await rename(second, restored, 'Renamed after a restart', { active: false });
  const resumed = await restored.resume();
  assert.equal(resumed.findLast(u => u.sessionUpdate === 'session_info_update')?.title, last);
  await restored.turn('Another prompt that could become a title');
  assert.equal((await restored.info()).title, last);
  assert.deepEqual([...new Set(titles(second.received))], [last]);
  assert.deepEqual((await restored.call('session/close')).result, {});
  await rename(second, restored, 'Renamed after closing', { active: false });
});

test('deleting a session cancels its work first, is final and leaves other sessions alone', { timeout }, async t => {
  const { connect } = features(t);
  const first = await connect();
  first.requires('delete');
  const { cwd } = first;
  const kept = await first.open();
  await kept.turn('kept');
  const saved = await first.open();
  await saved.turn('saved');
  assert.deepEqual((await saved.call('session/close')).result, {});
  assert.deepEqual((await saved.call('session/delete')).result, {});

  const busy = await first.open();
  busy.submit('write-late');
  const waiting = (await first.collect(frame => frame.method === 'session/request_permission')).at(-1);
  const deletion = await busy.call('session/delete');
  assert.deepEqual(deletion.result, {});
  assert.equal(deletion.frames.find(frame => frame.method === '$/cancel_request')?.params.requestId, waiting.id);
  assert.equal(deletion.updates.findLast(u => u.toolCallId)?.status, 'cancelled');
  const { state, stopReason } = deletion.updates.findLast(u => u.sessionUpdate === 'state_update');
  assert.deepEqual([state, stopReason], ['idle', 'cancelled']);

  const from = first.received.length;
  first.grant(waiting.id, 'allow-once');
  const requests = [['session/prompt', { prompt: [{ type: 'text', text: 'Deleted' }] }], ['session/resume', { cwd }],
    ['session/set_config_option', { type: 'id', configId: 'mode', value: 'plan' }]];
  if (first.init.capabilities.session.title) requests.push(['session/set_title', { title: 'Deleted' }]);
  for (const session of [saved, busy, first.session('never-created')]) {
    for (const [method, params] of requests) {
      assert.equal((await session.refuses(method, params, -32002)).data?.sessionId, session.sessionId);
    }
    for (const method of ['session/delete', 'session/close']) assert.deepEqual((await session.call(method)).result, {});
  }
  assert.equal(first.received.slice(from).some(frame => frame.params?.sessionId), false);
  assert.equal(existsSync(join(cwd, 'write-late.txt')), false);
  assert.deepEqual(ids(await first.list()), [kept.sessionId]);

  // A second process cannot stop the first one's work, so it must not delete the session.
  const second = await connect(first);
  assert.ok((await second.session(kept.sessionId).call('session/delete')).error);
  assert.equal((await kept.turn('previous')).text, 'Answer kept');
  await first.shutdown();
  assert.deepEqual(ids(await second.list()), [kept.sessionId]);
  for (const { sessionId } of [saved, busy]) await second.session(sessionId).refuses('session/resume', { cwd }, -32002);
  assert.equal(userMessages(await second.session(kept.sessionId).resume({ replayFrom })).length, 2);
});
