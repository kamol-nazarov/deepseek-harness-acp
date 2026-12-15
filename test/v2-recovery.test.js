// A prompt that Harness admitted but never inserted must never run, and no other
// prompt may take its message ID. Harness returns such a prompt to its durable
// inbox, where the next prompt would claim it first, in this worker or the next.
// fixtures/recovery-provider.js fails prompts before step/start, and
// fixtures/offline-provider.js answers the others.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { features } from '../fixtures/features-client.js';
import { updates } from '../fixtures/v2-client.js';

const timeout = 120_000;
const replayFrom = { type: 'start' };
const hooks = fileURLToPath(new URL('../fixtures/recovery-provider.js', import.meta.url));
const reject = { permission: 'reject-once' };
const userMessages = changes => changes.filter(u => u.sessionUpdate === 'user_message');
const conversation = changes => changes.filter(u => /^(?:user|agent|tool)_/.test(u.sessionUpdate));

// A new session whose Harness also loads the failing hooks. The profile changes
// while no adapter runs, and the fixture checks all of it at the next start.
async function recovering(t) {
  const { connect } = features(t);
  const first = await connect();
  await first.shutdown();
  const path = join(first.home, 'cordis.patch.yml');
  await writeFile(path, JSON.stringify([...JSON.parse(await readFile(path, 'utf8')),
    { insert: [{ id: 'recovery-hooks', name: hooks }] }]));
  const client = await connect(first);
  return { connect, client, session: await client.open() };
}

// The client gets an error for the prompt and sees nothing of it in the conversation.
async function fails(client, session, prompt, key) {
  const id = session.submit(prompt, key);
  let reply, state;
  const frames = await client.collect(frame => {
    if (frame.id === id && !frame.method) reply = frame;
    state = frame.params?.update?.state ?? state;
    return reply && state !== 'running';
  }, frame => client.grant(frame.id, 'reject-once'));
  assert.ok(reply.error, prompt + ' succeeded: ' + JSON.stringify(reply.result));
  assert.deepEqual(conversation(updates(frames)), []);
}

for (const [how, what] of [['pre-step', 'agent/pre-step throws'], ['assemble', 'system-prompt/assemble throws'],
  ['exit', 'the worker exits']]) {
  test(`when ${what} before insertion, the prompt never runs, live or after a restart`, { timeout }, async t => {
    const { connect, client, session } = await recovering(t);
    await fails(client, session, `recovery:${how}:live`, 'failed-live');
    // After an exit, the session opens in a new worker here.
    const live = await session.turn('next-live', { key: 'next-live', ...reject });
    assert.equal(live.text, 'Answer next-live');
    // The adapter stops right after a failure.
    await fails(client, session, `recovery:${how}:restart`, 'failed-restart');
    await client.shutdown();
    const later = (await connect(client)).session(session.sessionId);
    assert.deepEqual(userMessages(await later.resume({ replayFrom })), [live.user]);
    const next = await later.turn('next-restart', { key: 'next-restart', ...reject });
    assert.equal(next.text, 'Answer next-restart');
    // Each key still names the message that Harness stored for its own prompt.
    const retry = await later.call('session/prompt', { prompt: [{ type: 'text', text: 'next-live' }],
      idempotencyKey: 'next-live' });
    assert.deepEqual(retry.result, { messageId: live.user.messageId });
    const replay = await later.resume({ replayFrom });
    assert.deepEqual(userMessages(replay), [live.user, next.user]);
    assert.doesNotMatch(JSON.stringify(replay), /recovery:/);
  });
}
