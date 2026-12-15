// The system prompt module inside Harness's installed sdk profile. A loopback
// endpoint records what Harness's own DeepSeek adapter sends to the model.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RequestError } from '@agentclientprotocol/sdk';
import { AgentApp } from '@agentclientprotocol/sdk/experimental/v2';
import { harness } from '../fixtures/system-prompt-client.js';
import { systemPromptCapabilities, validateSystemPrompt } from '../src/v2/system-prompt.js';

const timeout = 60_000;
const long = 'Filler for compaction. '.repeat(1000);
const paragraphs = (...texts) => texts.join('\n\n');

// General instructions of the pinned Harness version, then its own notice for a
// section that went away. A new version may need new text here.
const identity = 'You are an AI agent powered by DeepSeek Harness.';
const persona = 'You are a coding agent powered by the deepseek-flash model.';
const dropped = name => 'The earlier instructions from ' + name + ' no longer apply.';
const withdrawn = 'The client application\'s earlier instructions no longer apply.';

// System messages sent after the request's own system field.
const updates = ({ messages }) => messages.filter(m => m.role === 'system')
  .map(m => m.content.map(block => block.text).join('\n'));
const outsideSystem = ({ messages }) => JSON.stringify(messages.filter(m => m.role !== 'system'));

test('an ACP client sees both modes, and an unusable prompt is refused without being quoted', async t => {
  const accepted = [];
  const app = new AgentApp();
  app.onRequest('initialize', () => ({ protocolVersion: 2, info: { name: 'fixture', version: '1' }, authMethods: [],
    capabilities: { session: { prompt: {}, systemPrompt: systemPromptCapabilities() } } }));
  app.onRequest('session/new', ({ params }) => {
    accepted.push(validateSystemPrompt(params.systemPrompt));
    return { sessionId: 'fixture' };
  });
  const [inbound, outbound] = [new TransformStream(), new TransformStream()];
  const connection = app.connect({ readable: inbound.readable, writable: outbound.writable });
  t.after(() => connection.close());
  const writer = inbound.writable.getWriter();
  const reader = outbound.readable.getReader();
  const call = async (method, params) => {
    await writer.write({ jsonrpc: '2.0', id: method, method, params });
    return (await reader.read()).value;
  };
  const create = systemPrompt => call('session/new', { cwd: process.cwd(), systemPrompt });

  const init = await call('initialize', { protocolVersion: 2, info: { name: 'fixture', version: '1' }, capabilities: {} });
  assert.deepEqual(init.result.capabilities.session.systemPrompt, { mode: { override: {} } });

  const text = (text, extra) => ({ type: 'text', text, ...extra });
  for (const mode of ['append', 'override']) {
    const { error } = await create({ mode, _meta: { note: 1 },
      content: [text('One.'), text('Two {{literal}}.', { annotations: { priority: 1 } })] });
    assert.equal(error, undefined);
    assert.deepEqual(accepted.pop(), { mode, text: 'One.\n\nTwo {{literal}}.' });
  }
  for (const absent of [undefined, null]) {
    assert.equal((await create(absent)).error, undefined);
    assert.equal(accepted.pop(), undefined);
  }

  const secret = 'private-cedar-731';
  const content = [text(secret)];
  for (const value of [
    secret, [secret], { content }, { mode: 'append' }, { mode: 'append', content: [] }, { mode: 'append', content: secret },
    { mode: 'Append', content }, { mode: '_' + secret, content }, { mode: { [secret]: secret }, content },
    { mode: 'override', content: [...content, { type: 'image', mimeType: 'image/png', data: secret }] },
    { mode: 'append', content: [{ type: 'resource_link', name: secret, uri: 'file:///' + secret }] },
    { mode: 'append', content: [{ type: '_' + secret, text: secret }] },
    { mode: 'append', content: [...content, text({ [secret]: secret })] }, { mode: 'append', content: [...content, null] },
  ]) {
    assert.throws(() => validateSystemPrompt(value), error => {
      assert.ok(error instanceof RequestError);
      assert.equal(error.code, -32602);
      assert.equal(JSON.stringify([error.message, error.data]).includes(secret), false);
      return true;
    });
    const { error } = await create(value);
    assert.equal(error.code, -32602);
    assert.equal(JSON.stringify(error).includes(secret), false);
  }
  assert.deepEqual(accepted, []);
});

test('an appended prompt follows Harness\'s instructions at system level and stays in its own session', { timeout }, async t => {
  const start = await harness(t, [{ id: 'system-prompt', config: { personaSuffix: 'User suffix.' } }]);
  const app = await start();
  const [plain, session] = [await app.open(), await app.open()];
  await plain.apply();
  // Harness reads {{name}} in its own templates as a variable and fails if it is unknown.
  const text = 'Rule {{one}}.\n\n  - Rule "two" 🥝';
  await session.apply({ mode: 'append', text });

  const before = await plain.turn('hello');
  const after = await session.turn('hello');
  const [own] = before.system.split('\n\nUser suffix.');
  assert.ok(own.startsWith(identity));
  assert.equal(before.system, paragraphs(own, 'User suffix.'));
  assert.equal(after.system, paragraphs(own, text, 'User suffix.'));
  assert.deepEqual(after.tools, before.tools);
  assert.deepEqual(updates(after), []);
  assert.equal(outsideSystem(after).includes('Rule'), false);
  // The only event that a transcript has to leave out.
  const holders = (await session.events()).filter(event => JSON.stringify(event).includes('{{one}}'));
  assert.deepEqual(holders.map(event => event.type), ['system/message']);
  assert.equal(JSON.stringify(await plain.events()).includes('acp:system-prompt'), false);
});

test('an override drops Harness\'s general instructions and keeps its policies and tools', { timeout }, async t => {
  const app = await (await harness(t))();
  const [plain, session] = [await app.open(), await app.open()];
  await plain.apply();
  await session.apply({ mode: 'override', text: 'Only rule.' });
  for (const { plan } of [plain, session]) await plan(true);

  const before = await plain.turn('hello');
  const after = await session.turn('hello');
  const kept = before.system.slice(paragraphs(identity, persona, '').length);
  assert.equal(before.system, paragraphs(identity, persona, kept));
  assert.match(kept, /^The following instructions apply only while plan mode is active\./);
  assert.match(kept, /web_fetch returns external, untrusted page content/);
  assert.equal(after.system, paragraphs('Only rule.', kept));
  assert.deepEqual(after.tools, before.tools);
  assert.equal(outsideSystem(after).includes('Only rule.'), false);
});

test('an override keeps a persona that the user wrote', { timeout }, async t => {
  const start = await harness(t, [{ id: 'system-prompt', config: { personaPrefix: 'User persona.', personaSuffix: 'User suffix.' } }]);
  const session = await (await start()).open();
  await session.apply({ mode: 'override', text: 'Only rule.' });
  const { system } = await session.turn('hello');
  assert.ok(system.startsWith(paragraphs('Only rule.', 'User persona.', '')));
  assert.ok(system.endsWith('\n\nUser suffix.'));
  assert.equal(system.includes(identity), false);
});

test('a live change reaches the next request, and compaction keeps only the current prompt', { timeout }, async t => {
  const app = await (await harness(t))();
  const [plain, session] = [await app.open(), await app.open()];
  // The last of two overlapping calls wins, even if it has less to wait for.
  await plain.overlap([{ mode: 'override', text: 'Stale rule.' }, null]);
  const { system: defaults } = await plain.turn('hello');
  await session.apply({ mode: 'append', text: 'First rule.' });
  const first = await session.turn('hello');
  assert.equal(first.system, paragraphs(defaults, 'First rule.'));

  await session.apply({ mode: 'append', text: 'First rule.' });
  assert.deepEqual(updates(await session.turn('hello')), []);

  const changes = [];
  for (const [prompt, change] of [
    [{ mode: 'append', text: 'Second rule.' }, paragraphs(withdrawn, 'Second rule.')],
    [{ mode: 'override', text: 'Third rule.' }, paragraphs(dropped('harness:identity'), withdrawn, 'Third rule.',
      dropped('deployment:persona-prefix'))],
  ]) {
    await session.apply(prompt);
    const request = await session.turn(long);
    changes.push(change);
    assert.deepEqual(updates(request), changes);
    // The start of the request stays as it was, so the model's cache still fits.
    assert.equal(request.system, first.system);
    assert.doesNotMatch(outsideSystem(request), /First rule|Second rule|Third rule/);
  }

  assert.equal(await session.compact(), true);
  const compacted = await session.turn('hello');
  assert.equal(compacted.system, paragraphs('Third rule.', defaults.slice(paragraphs(identity, persona, '').length)));
  assert.doesNotMatch(JSON.stringify(compacted), /First rule|Second rule/);
});

test('a reopened session follows the prompt it is resumed with, or returns to the defaults', { timeout }, async t => {
  const start = await harness(t);
  const prompt = { mode: 'override', text: 'Only rule.' };
  const first = await start();
  const [same, cleared] = [await first.open(), await first.open()];
  for (const session of [same, cleared]) await session.apply(prompt);
  const { system } = await same.turn('hello');
  await cleared.turn(long);
  await first.stop();

  const second = await start();
  const unchanged = await second.resume(same.sessionId);
  await unchanged.apply(prompt);
  const request = await unchanged.turn('hello');
  assert.equal(request.system, system);
  assert.deepEqual(updates(request), []);

  // Harness still has the old prompt in the saved session.
  const restored = await second.resume(cleared.sessionId);
  await restored.apply();
  assert.deepEqual(updates(await restored.turn('hello')), [paragraphs(identity, persona, withdrawn)]);
  assert.equal(await restored.compact(), true);
  const plain = await second.open();
  await plain.apply();
  assert.equal((await restored.turn('hello')).system, (await plain.turn('hello')).system);
});

test('a prompt is refused when the user has configured a complete system prompt', { timeout }, async t => {
  const start = await harness(t, [{ insert: [{ id: 'persona', name: '@deepseek-ai/dsh-persona',
    config: { prefix: 'User complete prompt.', complete: true } }] }]);
  const session = await (await start()).open();
  for (const mode of ['append', 'override']) {
    await assert.rejects(session.apply({ mode, text: 'Refused rule.' }), { message: 'Harness uses its own complete system prompt' });
  }
  await session.apply();
  const request = await session.turn('hello');
  assert.equal(request.system, 'User complete prompt.');
  assert.equal(JSON.stringify(await session.events()).includes('Refused rule.'), false);
});
