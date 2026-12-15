import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { mediaHarness } from '../fixtures/media-harness.js';
import * as images from '../fixtures/media-images.js';
import { input } from '../src/input.js';
import { fromHarness, installation } from '../src/installation.js';
import { audioReady } from '../src/v2/audio.js';
import { contentCapabilities, contentLayout, materializeContent, prepareContent, refusedImage,
  restoreContent } from '../src/v2/content.js';
import { limits, replayPrompts } from '../src/v2/images.js';

const flash = { model: 'deepseek-flash' };
const pro = { model: 'deepseek-v4-pro' };
const base64 = data => Buffer.from(data).toString('base64');
const text = text => ({ type: 'text', text });
const link = { type: 'resource_link', name: 'guide.md', uri: 'file:///w/guide.md' };
const image = (bytes, mimeType = 'image/png', uri) =>
  ({ type: 'image', mimeType, data: base64(bytes), ...(uri && { uri }) });
const resource = fields => ({ type: 'resource', resource: { uri: 'file:///w/notes.md', ...fields } });

async function materialize(blocks, config = flash, audio) {
  return materializeContent(prepareContent(blocks, config, audio), { config });
}

// What a client gets back after a restart, when Harness still holds `native`.
const saved = prepared => JSON.parse(JSON.stringify(contentLayout(prepared)));
async function reopened(blocks) {
  const prepared = prepareContent(blocks, flash);
  return restoreContent(await materializeContent(prepared, { config: flash }), saved(prepared));
}

function refuses(blocks, message, config = flash, audio) {
  assert.throws(() => prepareContent([blocks].flat(), config, audio), error => {
    assert.equal(error.code, -32602);
    assert.match(error.message, message);
    return true;
  });
}

test('text and links keep the wording that v1 sends', async () => {
  const prompt = [text('Run /deploy'), link, text('  ')];
  assert.deepEqual(await materialize(prompt, pro), input(prompt));
  assert.deepEqual(await reopened(prompt), prompt);
  for (const blank of [[], [text(' \n')]]) {
    assert.throws(() => input(blank), { code: -32602 });
    refuses(blank, /Empty prompt/);
  }
  refuses([text('Look'), { type: '_custom', data: 'x' }], /Unsupported content type/);
});

test('each supported image keeps its bytes and gets a safe display name', async () => {
  const prompt = [
    image(images.png, 'image/png', 'file:///C:/w/Screen%20Shot.png'),
    image(images.jpeg, 'IMAGE/JPG', 'https://example.invalid/a/b.jpg?token=secret#part'),
    image(images.webp, 'image/webp', 'data:image/webp;base64,AA=='),
    image(images.webpLossless, 'image/webp; q=1'),
    image(images.gif, 'image/gif', 'file:///w/..%2F..%5Cbad%zz'),
    // Harness keeps one frame of an animation. The model should know that.
    image(images.gifAnimated, 'image/gif', 'file:///w/run.gif'),
    image(images.webpAnimated, 'image/webp'),
  ];
  const blocks = await materialize(prompt);
  assert.deepEqual(blocks.map(({ mimeType, name }) => [mimeType, name]), [
    ['image/png', 'Screen Shot.png'], ['image/jpeg', 'b.jpg'], ['image/webp', undefined], ['image/webp', undefined],
    ['image/gif', '..%2F..%5Cbad%zz'], ['image/gif', 'run.gif (first frame only)'],
    ['image/webp', 'animation (first frame only)'],
  ]);
  assert.deepEqual(blocks.map(({ type, data }) => ({ type, data })), prompt.map(({ type, data }) => ({ type, data })));
  assert.doesNotMatch(JSON.stringify(blocks), /secret|example\.invalid/);
});

test('image data has to match its type and be complete', () => {
  // The last number is how many bytes to cut before the picture is incomplete.
  for (const [type, bytes, cut] of [['image/png', images.png, 13], ['image/jpeg', images.jpeg, 1],
    ['image/webp', images.webp, 1], ['image/webp', images.webpLossless, 1], ['image/gif', images.gif, 2]]) {
    refuses(image(bytes.subarray(0, -cut), type), /incomplete or damaged/);
    refuses(image(bytes.subarray(0, 20), type), /incomplete or damaged/);
    refuses(image(bytes, type === 'image/png' ? 'image/jpeg' : 'image/png'), /image data is not/);
  }
  const damaged = Buffer.from(images.png);
  damaged[20] ^= 1; // The header no longer matches its checksum.
  refuses(image(damaged), /incomplete or damaged/);
  refuses(image(images.blackPng(0, 8)), /incomplete or damaged/);
  refuses(image('a'), /image data is not/);
  for (const type of ['image/svg+xml', 'image/bmp', 'text/plain', '']) refuses(image('<svg/>', type), /must be PNG/);
  refuses(image(images.png, 'image png'), /Invalid MIME/);
  const data = base64(images.webp);
  for (const loose of [data.slice(0, 20) + '\n' + data.slice(20), data.replaceAll('/', '_'), data.replace(/=+$/, '')]) {
    refuses({ type: 'image', mimeType: 'image/webp', data: loose }, /standard base64/);
  }
  refuses({ type: 'image', mimeType: 'image/webp', data: '' }, /image data is not/);
});

test('images have count, pixel and byte limits', () => {
  const accepts = blocks => prepareContent(blocks, flash);
  accepts([image(images.blackPng(8000, 8000)), image(images.blackPng(limits.side, 1))]);
  refuses(image(images.blackPng(8001, 8000)), /64 megapixels/);
  refuses(image(images.blackPng(1, limits.side + 1)), /65535 pixels per side/);

  const twenty = Array(limits.images).fill(image(images.png));
  accepts(twenty);
  refuses([...twenty, resource({ blob: base64(images.png) })], /at most 20 images/);

  // A valid picture of exactly this many bytes.
  const empty = images.blackPng(8, 8, { comment: 1 }).length - 1;
  const sized = bytes => image(images.blackPng(8, 8, { comment: bytes - empty }));
  const half = limits.bytes / 2;
  accepts([sized(half), sized(half)]);
  refuses([sized(half), sized(half + 1)], /at most 20 MiB/);
  refuses({ type: 'image', mimeType: 'image/png', data: 'A'.repeat(limits.bytes * 2) }, /at most 20 MiB/);
});

test('images need a model that accepts them, even when it changed while the prompt waited', async () => {
  const picture = [image(images.png)];
  for (const config of [pro, null, { model: 'unknown' }, { ...flash, inputModalities: ['text'] }]) {
    refuses(picture, /accepts text only/, config);
    refuses(resource({ blob: base64(images.png) }), /accepts text only/, config);
  }
  await materialize(picture, { ...pro, inputModalities: ['text', 'image'] });
  const prepared = prepareContent(picture, flash);
  await assert.rejects(materializeContent(prepared, { config: pro }), { code: -32602 });
  assert.equal((await materializeContent(prepared, { config: flash })).length, 1);
  const plain = prepareContent([text('Look'), resource({ text: 'notes' })], flash);
  assert.equal((await materializeContent(plain, { config: pro })).length, 2);

  // The built-in table has to agree with the model catalog of the pinned Harness.
  const { resolveAdapterOptions } = await fromHarness(installation(), 'dsh-llm-deepseek');
  const { models } = resolveAdapterOptions({});
  assert.deepEqual(models.map(({ id }) => id), [flash.model, pro.model]);
  for (const { id: model, inputModalities } of models) {
    if (inputModalities.includes('image')) prepareContent(picture, { model });
    else refuses(picture, /accepts text only/, { model });
  }
});

test('an embedded file reaches the model as labeled text and replays exactly', async () => {
  assert.deepEqual(await materialize([resource({ mimeType: 'text/markdown', text: '# Notes\n' })], pro),
    [text('Embedded resource <file:///w/notes.md> (text/markdown):\n```\n# Notes\n\n```')]);
  // Harness would load a skill for a standalone "/deploy" in a user message.
  assert.deepEqual(await materialize([resource({ text: 'WORKDIR /deploy\ncd \\/a /usr/bin' })]),
    [text('Embedded resource <file:///w/notes.md>:\nEach standalone "/word" below is written "\\/word".\n' +
      '```\nWORKDIR \\/deploy\ncd \\\\/a /usr/bin\n```')]);
  const [{ text: spaced }] = await materialize([resource({ uri: 'x:a b\n/deploy <c>', text: '' })]);
  assert.equal(spaced, 'Embedded resource <x:a%20b%0A/deploy%20%3Cc%3E>:\n```\n\n```');

  const files = ['', ' ', '/a', '/a /b-c\t/d\n', '\\/a \\\\/b', '```\n/a\n```\n````', 'a`', '\ufeffBOM\r\n', '🥝\0',
    'Embedded resource <a:b>:\n```\nc\n```', 'Each standalone "/word" below is written "\\/word".\n'];
  for (const file of files) {
    const prompt = [resource({ text: file }), text('then'), link,
      ...(file.includes('\0') ? [] : [resource({ mimeType: 'text/plain', blob: base64(file) })])];
    assert.deepEqual(await reopened(prompt), prompt, JSON.stringify(file));
    const [{ text: wrapped }] = await materialize(prompt);
    const [, fence] = wrapped.match(/\n(`{3,})\n/);
    assert.equal(wrapped.split(/\n/).filter(line => line === fence).length, 2, JSON.stringify(wrapped));
  }
  // File name lookups call TypeScript a video. It is still text.
  for (const form of [{ text: 'export {};' }, { blob: base64('export {};') }]) {
    const prompt = [resource({ uri: 'file:///w/a.ts', mimeType: 'video/mp2t', ...form })];
    assert.deepEqual(await reopened(prompt), prompt);
  }
});

test('only pictures and UTF-8 text can be embedded', () => {
  const other = /images and UTF-8 text can be embedded/;
  for (const blob of ['a\0b', Buffer.from('text', 'utf16le'), Buffer.from([0x25, 0x50, 0x44, 0x46, 0xe2, 0xe3]),
    Buffer.from([0xed, 0xa0, 0x80])]) {
    for (const mimeType of [undefined, 'application/pdf', 'audio/wav', 'image/bmp']) {
      refuses(resource({ mimeType, blob: base64(blob) }), other);
    }
  }
  refuses(resource({}), /either text or a blob/);
  refuses(resource({ text: 'a', blob: 'YQ==' }), /either text or a blob/);
  refuses(resource({ mimeType: 'image/png', text: 'a' }), /Images need a blob/);
  refuses(resource({ mimeType: 'text', text: 'a' }), /Invalid MIME/);
  refuses(resource({ mimeType: 'text/plain) /deploy (', text: 'a' }), /Invalid MIME/);
  refuses(resource({ blob: 'YQ' }), /standard base64/);
  refuses(resource({ uri: 'x:' + 'a'.repeat(8192), text: 'a' }), /URI/);
  const half = 'é'.repeat(256 * 1024);
  prepareContent([resource({ text: half }), resource({ blob: base64(half) })], flash);
  refuses([resource({ text: half }), resource({ blob: base64(half) }), resource({ text: 'a' })], /at most 1 MiB/);
});

test('an embedded picture is labeled, sent as an image and restored as a resource', async () => {
  const uri = 'file:///w/chart.webp';
  const blob = base64(images.webp);
  for (const mimeType of ['image/webp', 'application/octet-stream', undefined]) {
    const prompt = [text('Compare'), resource({ uri, mimeType, blob }), link];
    assert.deepEqual(await materialize(prompt), [text('Compare'),
      text('Embedded resource <' + uri + '>' + (mimeType ? ' (' + mimeType + ')' : '') + ' follows as an image.'),
      { type: 'image', mimeType: 'image/webp', data: blob, name: 'chart.webp' },
      text('guide.md <file:///w/guide.md>')]);
    assert.deepEqual(await reopened(prompt), [text('Compare'), resource({ uri, mimeType: 'image/webp', blob }), link]);
  }
  refuses(resource({ mimeType: 'image/png', blob }), /image data is not image\/png/);
  refuses(resource({ blob: base64(images.png.subarray(0, 40)) }), /incomplete or damaged/);
});

test('audio becomes labeled transcripts in prompt order', async () => {
  const { signal } = new AbortController();
  const calls = [];
  const audio = {
    audioReady: () => true,
    validateAudio(block) {
      if (block.data === 'bad') throw Object.assign(new Error('Bad audio'), { code: -32602 });
    },
    async transcribeAudio(block, options) {
      calls.push([block, options]);
      await new Promise(setImmediate);
      return block.data;
    },
  };
  const clip = data => ({ type: 'audio', mimeType: 'audio/wav', data });
  const prompt = [clip('first'), text('and'), clip('run /deploy')];
  const prepared = prepareContent(prompt, flash, audio);
  assert.deepEqual(calls, []);
  assert.deepEqual(await materializeContent(prepared, { signal, cwd: 'C:\\w', config: flash }), [
    text('User-provided audio transcription:\nfirst'), text('and'),
    text('User-provided audio transcription:\nrun \\/deploy')]);
  assert.deepEqual(calls, [prompt[0], prompt[2]].map(block => [block, { signal, cwd: 'C:\\w' }]));
  refuses(clip('bad'), /Bad audio/, flash, audio);
  const large = clip(base64(Buffer.alloc(limits.bytes - images.png.length + 1)));
  refuses([large, image(images.png)], /at most 20 MiB/, flash, audio);

  const abort = new AbortController();
  const cancelled = { ...audio, transcribeAudio: async () => { abort.abort(); return 'late'; } };
  const waiting = prepareContent([clip('first'), text('and')], flash, cancelled);
  const late = () => materializeContent(waiting, { signal: abort.signal, config: flash });
  await assert.rejects(late, { code: -32800 }); // Cancelled during the transcription
  await assert.rejects(late, { code: -32800 }); // Cancelled before it starts

  // The real module, whether or not this computer has a speech recognizer.
  assert.deepEqual(contentCapabilities(), { image: {}, embeddedContext: {}, ...(audioReady() && { audio: {} }) });
  assert.deepEqual(contentCapabilities({ audioReady: () => false }), { image: {}, embeddedContext: {} });
  refuses(clip('YQ=='), /audio/i);
});

test('prepared content is opaque and no URI in it is ever opened', async t => {
  let requests = 0;
  const server = createServer((_, response) => { requests++; response.end('remote'); }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const blocks = ['http://127.0.0.1:' + server.address().port + '/a.png', import.meta.url].flatMap(uri => [
    { ...link, uri }, image(images.png, 'image/png', uri), resource({ uri, text: 'embedded-473' }),
    resource({ uri, blob: base64(images.png) })]);
  const prepared = prepareContent(blocks, flash);
  blocks[2].resource.text = 'changed later';
  assert.deepEqual([JSON.stringify(prepared), Object.isFrozen(prepared)], ['{}', true]);
  const sent = JSON.stringify(await materializeContent(prepared, { config: flash }));
  assert.equal(sent.split('embedded-473').length, 3);
  assert.doesNotMatch(sent, /node:assert|changed later/);
  assert.equal(requests, 0);
});

test('the saved layout holds no content and a changed message stays visible as text', async () => {
  const prompt = [link, resource({ text: 'private-281' }), resource({ blob: base64('private-282') }),
    resource({ blob: base64(images.png) }), text('private-283')];
  const prepared = prepareContent(prompt, flash);
  assert.equal(JSON.stringify(contentLayout(prepared)), '[[0,8],[1,"text"],[2,"blob"],[3,"image"]]');
  const native = await materializeContent(prepared, { config: flash });
  assert.deepEqual(restoreContent(native), native);
  assert.deepEqual(restoreContent(native, [[0, 8]]), [link, ...native.slice(1)]); // Saved by adapter 0.2.0
  const unavailable = native.with(4, text('[Image unavailable: notes.md]'));
  assert.deepEqual(restoreContent(unavailable, saved(prepared)),
    [...prompt.slice(0, 3), ...unavailable.slice(3)]);
  const other = native.map(() => text('Shorter'));
  assert.deepEqual(restoreContent(other, saved(prepared)), other);
});

test('replay reads only images that the user sent and stays within its budget', async () => {
  const ref = (attachmentId, bytes) => ({ type: 'image',
    attachment: { attachmentId, bytes, mediaType: 'image/png', width: 1, height: 1, name: attachmentId } });
  const event = (seq, content, { kind = 'user', type = 'user/message', surfaceOp } = {}) =>
    ({ type, seq, surfaceOp, data: { id: 'm' + seq, source: { kind }, content } });
  const events = [
    event(1, [ref('old', 60)], { surfaceOp: 'append' }),
    event(2, [ref('tool', 1)], { type: 'tool/result' }),
    event(3, [ref('skill', 1)], { kind: 'skill-invocation' }),
    event(4, [ref('replaced', 1)], { surfaceOp: 'replace' }),
    event(5, [text('Look'), ref('one', 30), ref('missing', 10), ref('two', 80), ref('three', 10),
      { type: 'file', attachment: { attachmentId: 'f', name: 'a.pdf' } }]),
  ];
  const read = [];
  const attachments = { async readImage({ attachmentId }, signal) {
    signal?.throwIfAborted();
    read.push(attachmentId);
    if (attachmentId === 'missing') throw new Error('Attachment object is missing.');
    return { data: new Uint8Array(Buffer.from(attachmentId)) };
  } };
  const png = data => ({ type: 'image', mimeType: 'image/png', data: base64(data) });
  const prompts = await replayPrompts(events, attachments, { budget: { message: 100, history: 100 } });
  assert.deepEqual(Object.fromEntries(prompts), {
    1: [png('old')],
    5: [text('Look'), png('one'), text('[Image unavailable: missing]'), text('[Image unavailable: two]'), png('three'),
      text('[Attachment: a.pdf]')],
  });
  assert.deepEqual(read, ['one', 'missing', 'three', 'old']);
  const tight = await replayPrompts(events, attachments, { budget: { message: 100, history: 99 } });
  assert.deepEqual(tight.get(1), [text('[Image unavailable: old]')]);
  assert.deepEqual((await replayPrompts(events, undefined)).get(1), [text('[Image unavailable: old]')]);
  const reason = new Error('Cancelled by the test');
  await assert.rejects(replayPrompts(events, attachments, { signal: AbortSignal.abort(reason) }), reason);
});

test('Harness stores the images, loads no skill for embedded text and replays both after a restart',
  { timeout: 60_000 }, async t => {
    const { home, cwd, start } = await mediaHarness(t);
    const skill = join(cwd, '.dsh', 'skills', 'deploy');
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, 'SKILL.md'), '---\nname: deploy\ndescription: Test skill.\n---\nwalnut-118\n');
    const prompt = [
      text('Compare'), image(images.png), resource({ mimeType: 'text/x-dockerfile', text: 'WORKDIR /deploy\n' }),
      resource({ uri: 'file:///w/chart.webp', mimeType: 'image/webp', blob: base64(images.webp) }),
      resource({ blob: base64('COPY . /deploy') }), link, image(images.jpeg, 'image/jpeg'),
    ];
    const prepared = prepareContent(prompt, flash);
    const native = await materializeContent(prepared, { config: flash });
    const first = await start();
    await first.prompt(native);
    const { received, prompts: [live] } = await first.inspect();
    const { content } = received.find(message => message.kind === 'user');
    assert.deepEqual(content.filter(block => block.type === 'text'), native.filter(block => block.type === 'text'));
    const stored = content.filter(block => block.type === 'image').map(block => block.attachment);
    assert.deepEqual(stored.map(({ mediaType, width, height, name }) => [mediaType, width, height, name]),
      [['image/png', 5, 3, undefined], ['image/webp', 9, 5, 'chart.webp'], ['image/jpeg', 7, 4, undefined]]);
    const skills = messages => messages.filter(message => JSON.stringify(message).includes('walnut-118')).length;
    assert.equal(skills(received), 0);
    assert.deepEqual(restoreContent(live, saved(prepared)), prompt);

    // Its header and checksums are fine. Only decoding finds the missing rows.
    const unfinished = await materialize([image(images.blackPng(64, 64, { rows: 8 }))]);
    const refusal = await first.prompt(unfinished).then(() => assert.fail('Harness accepted it'), refusedImage);
    assert.equal(refusal?.code, -32602);
    assert.equal(refusedImage(new Error('Unable to persist attachment.')), undefined);

    // The worker still works, and a skill that the user names does load.
    await first.prompt(await materialize([text('Now /deploy it')]));
    assert.equal(skills((await first.inspect()).received), 1);
    await first.stop();

    const second = await start();
    const { prompts } = await second.inspect();
    assert.deepEqual(prompts.map(content => restoreContent(content, saved(prepared)))[0], prompt);
    assert.deepEqual(prompts[1], [text('Now /deploy it')]);

    const [id] = stored[0].attachmentId.split(':').slice(1);
    const object = join(home, 'attachments', 'v1', 'objects', id.slice(0, 2), id);
    await chmod(object, 0o600);
    await writeFile(object, images.gif);
    const { prompts: [altered] } = await second.inspect();
    assert.deepEqual(restoreContent(altered, saved(prepared)), prompt.with(1, text('[Image unavailable]')));
  });
