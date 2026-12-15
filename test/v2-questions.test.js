// Ordinary ask_user_question calls as ACP v2 form elicitations. The end-to-end
// tests run the real adapter and Harness with the offline model.
import assert from 'node:assert/strict';
import test from 'node:test';
import { CreateElicitationRequest, ElicitationPropertySchema, MultiSelectItems } from '@agentclientprotocol/sdk/experimental/v2';
import { features } from '../fixtures/features-client.js';
import { updates } from '../fixtures/v2-client.js';
import {
  askQuestions, claimCall, formsSupported, ordinary, questionAnswers, questionForm, readQuestions,
} from '../src/v2/questions.js';

const e2e = { timeout: 120_000 };

// Questions as the model writes them.
const color = { id: 'color', header: 'Color', question: 'Which color should the badge use?',
  options: [{ label: 'Green (Recommended)', description: 'Matches the logo' }, { label: 'Blue' }] };
const extras = { id: 'extras', question: 'Which extras should the release include?', multi_select: true,
  options: [{ label: 'Changelog (Recommended)' }, { label: 'Screenshots' }, { label: 'Benchmarks (Recommended)' }] };
const notes = { id: 'notes', question: 'Anything else to add?' };
// The same, as the legacy tool hands them to the SDK question bridge.
const bridged = ({ multi_select, ...q }) => ({ ...q, ...(multi_select !== undefined && { multiSelect: multi_select }) });
const read = (...questions) => readQuestions(questions.map(bridged));
const refused = /ask_user_question form/;

// A transcript row of a tool call, as Transcript#snapshot() keeps it.
const row = (toolCallId, questions, status = 'in_progress', name = 'ask_user_question') => ({
  sessionUpdate: 'tool_call_update', toolCallId, title: name, name, kind: 'other',
  rawInput: { questions }, locations: [], status,
});

test('only a batch without an intent is an ordinary question', () => {
  assert.equal(ordinary([bridged(color), bridged(notes)]), true);
  for (const questions of [[], undefined, [null], ['color'],
    [{ ...bridged(color), intent: { kind: 'plan-review', callId: 'c', approve: 'Approve' } }],
    [bridged(notes), { ...bridged(color), intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' } }]]) {
    assert.equal(ordinary(questions), false, JSON.stringify(questions));
  }
});

test('reads the legacy tool batch and refuses every other shape', () => {
  assert.deepEqual(read(color, extras, notes), [
    { id: 'color', question: color.question, header: 'Color',
      options: [{ label: 'Green (Recommended)', description: 'Matches the logo' }, { label: 'Blue' }], multiSelect: false },
    { id: 'extras', question: extras.question, options: extras.options, multiSelect: true },
    { id: 'notes', question: notes.question, options: [], multiSelect: false },
  ]);
  // Extra option fields are allowed by the tool's schema and ignored. Blank text is absent.
  assert.deepEqual(read({ ...notes, header: ' ', options: [{ label: 'A', description: '', value: 1 }] })[0],
    { id: 'notes', question: notes.question, options: [{ label: 'A' }], multiSelect: false });
  for (const questions of [
    [bridged(color), { ...notes, id: 'color' }], [{ ...notes, id: ' ' }], [{ ...notes, question: '' }],
    [{ ...notes, detail: 'A plan to review' }], [{ ...notes, header: 3 }], [{ ...notes, multiSelect: 'yes' }],
    [{ ...notes, options: 'A or B' }], [{ ...notes, options: [{ label: 'A' }, { label: 'A' }] }],
    [{ ...notes, options: [{ label: '' }] }], [{ ...notes, options: [null] }],
    [{ ...notes, options: [{ label: 'A', description: 4 }] }],
  ]) assert.throws(() => readQuestions(questions), refused, JSON.stringify(questions));
});

test('never asks for secrets, sign-in steps, payment details or links in a form', () => {
  for (const question of ['What is your password?', 'Paste the API key for the staging server.',
    'Which access token should I use?', 'Can you share the private key?', 'Enter one of your recovery codes.',
    'What is the 6-digit verification code?', 'What is your card number?', 'Please log in to continue.',
    'Do you want to sign in with GitHub?', 'Should I keep the secret in the vault?', 'What is the PIN?',
    'What is the database connection string?', 'Open https://example.com and confirm.', '请输入密码']) {
    assert.throws(() => read({ ...notes, question }), /sensitive/, question);
  }
  // Headers, labels and option descriptions get the same check.
  assert.throws(() => read({ ...color, header: 'Login' }), /sensitive/);
  assert.throws(() => read({ ...color, question: 'Do you want to log in' }), /sensitive/);
  assert.throws(() => read({ ...color, options: [{ label: 'Use my API key' }] }), /sensitive/);
  assert.throws(() => read({ ...color, options: [{ label: 'A', description: 'Needs a token' }] }), /sensitive/);
  for (const question of ['Should I pin the dependency version?', 'Which primary key should the table use?',
    'Should errors log in JSON format?', 'Which username should the commit use?', 'What is the key decision here?']) {
    assert.doesNotThrow(() => read({ ...notes, question }), question);
  }
});

test('builds one optional field per question, in shapes the SDK and T3 accept', () => {
  const form = questionForm(read(color, extras, notes));
  assert.deepEqual(form, {
    message: 'The agent has 3 questions for you.',
    requestedSchema: { type: 'object', properties: {
      q1: { type: 'string', title: 'Color', description: color.question, default: 'Green (Recommended)',
        oneOf: [{ const: 'Green (Recommended)', title: 'Green (Recommended)', description: 'Matches the logo' },
          { const: 'Blue', title: 'Blue' }] },
      q1_other: { type: 'string', title: 'Other', description: 'Your own answer instead of a choice.' },
      q2: { type: 'array', title: 'Question 2', description: extras.question,
        items: { anyOf: extras.options.map(({ label }) => ({ const: label, title: label })) },
        default: ['Changelog (Recommended)', 'Benchmarks (Recommended)'] },
      q2_other: { type: 'string', title: 'Other', description: 'Your own answer, added to any choices.' },
      q3: { type: 'string', title: 'Question 3', description: notes.question },
    } },
  });
  const { properties } = form.requestedSchema;
  assert.ok(CreateElicitationRequest.isForm({ sessionId: 's', toolCallId: 't', mode: 'form', ...form }));
  assert.ok(['q1', 'q1_other', 'q2_other', 'q3'].every(key => ElicitationPropertySchema.isString(properties[key])));
  assert.ok(ElicitationPropertySchema.isArray(properties.q2) && MultiSelectItems.isTitled(properties.q2.items));
  // Only a recommended first choice of a single choice is preselected.
  const later = questionForm(read({ ...notes, options: [{ label: 'A' }, { label: 'B (Recommended)' }] }));
  assert.equal(later.message, 'The agent has a question for you.');
  assert.deepEqual(later.requestedSchema.properties.q1, { type: 'string', title: 'Question', description: notes.question,
    oneOf: [{ const: 'A', title: 'A' }, { const: 'B (Recommended)', title: 'B (Recommended)' }] });
});

test('turns form content into the native answer batch and rejects anything else', () => {
  const asked = read(color, extras, notes);
  const accept = content => questionAnswers(asked, { action: 'accept', content });
  // Labels lose the recommendation suffix, as in the native card. Custom text is trimmed.
  assert.deepEqual(accept({ q1: 'Green (Recommended)', q2: ['Benchmarks (Recommended)', 'Screenshots'], q3: ' Ship it ' }),
    { answers: [{ id: 'color', selected: ['Green'] }, { id: 'extras', selected: ['Screenshots', 'Benchmarks'] },
      { id: 'notes', selected: [], custom: 'Ship it' }] });
  // Custom text replaces a single choice and adds to a multiple choice.
  assert.deepEqual(accept({ q1: 'Blue', q1_other: ' Teal ', q2: ['Screenshots'], q2_other: 'Video' }),
    { answers: [{ id: 'color', selected: [], custom: 'Teal' }, { id: 'extras', selected: ['Screenshots'], custom: 'Video' },
      { id: 'notes', selected: [] }] });
  // Blank, null or missing fields are skips, and so is accept without content.
  const skipped = { answers: asked.map(({ id }) => ({ id, selected: [] })) };
  assert.deepEqual(accept({ q1: '', q1_other: '  ', q2: [], q3: null }), skipped);
  assert.deepEqual(accept(null), skipped);
  assert.deepEqual(questionAnswers(asked, { action: 'accept' }), skipped);
  // Decline, cancel and an unknown action dismiss the batch.
  for (const action of ['decline', 'cancel', 'later']) assert.deepEqual(questionAnswers(asked, { action }), { cancelled: true });
  for (const content of [{ q4: 'x' }, { q3_other: 'x' }, { q1: 'Purple' }, { q1: ['Blue'] }, { q2: 'Screenshots' },
    { q2: ['Screenshots', 'Screenshots'] }, { q2: ['Video'] }, { q3: 4 }, { q1_other: true }]) {
    assert.throws(() => accept(content), refused, JSON.stringify(content));
  }
  for (const response of [undefined, null, {}, { action: 'accept', content: 'Blue' }, { action: 4 }]) {
    assert.throws(() => questionAnswers(asked, response), refused, JSON.stringify(response));
  }
  // The suffix stays when the label without it is another option.
  const twins = read({ ...notes, options: [{ label: 'Fast (Recommended)' }, { label: 'Fast' }] });
  assert.deepEqual(questionAnswers(twins, { action: 'accept', content: { q1: 'Fast (Recommended)' } }),
    { answers: [{ id: 'notes', selected: ['Fast (Recommended)'] }] });
});

test('reads form support from the validated initialize request only', async () => {
  const client = capabilities => ({ initialized: Promise.resolve({ request: { protocolVersion: 2, capabilities } }) });
  assert.equal(await formsSupported(client({ elicitation: { form: {} } })), true);
  assert.equal(await formsSupported(client({ elicitation: { form: {}, url: {} } })), true);
  for (const capabilities of [{}, undefined, { elicitation: {} }, { elicitation: { form: null } }, { elicitation: { url: {} } }]) {
    assert.equal(await formsSupported(client(capabilities)), false, JSON.stringify(capabilities));
  }
  assert.equal(await formsSupported({ initialized: Promise.reject(new Error('closed')) }), false);
  assert.equal(await formsSupported(undefined), false);
});

test('maps each batch to its own live ask_user_question call', () => {
  const rows = [row('a:1', [color]), row('b:2', [color], 'pending'), row('c:3', [color], 'completed'),
    row('d:4', [color], 'in_progress', 'read'), row('e:5', [notes]), row('f:6', [extras]), row('g:7', '{"questions":')];
  const transcript = { snapshot: () => rows };
  // Parallel identical calls each get their own card, in call order.
  assert.equal(claimCall(transcript, read(color)), 'a:1');
  assert.equal(claimCall(transcript, read(color)), 'b:2');
  assert.equal(claimCall(transcript, read(color)), undefined);
  assert.equal(claimCall(transcript, read(extras)), 'f:6');
  assert.equal(claimCall(transcript, read({ ...extras, multi_select: false })), undefined);
  assert.equal(claimCall(transcript, read({ ...notes, question: 'Something else?' })), undefined);
  assert.equal(claimCall(transcript, read(notes)), 'e:5');
  // A finished call is forgotten. A later call is claimed as it comes.
  rows[0] = { ...rows[0], status: 'completed' };
  rows.push(row('a:9', [color]));
  assert.equal(claimCall(transcript, read(color)), 'a:9');
});

// A session with only what askQuestions uses. hold() mirrors V2Turn's counter.
function stub({ capabilities = { elicitation: { form: {} } }, rows = [], respond }) {
  const sent = [];
  const log = [];
  let waiting = 0;
  const session = {
    sessionId: 'session-1',
    transcript: { snapshot: () => rows },
    drain: async () => { log.push('drain'); },
    client: {
      initialized: Promise.resolve({ request: { protocolVersion: 2, capabilities } }),
      async request(method, params, options) {
        sent.push({ method, params, options });
        return respond(params, options);
      },
    },
  };
  const hold = async wait => {
    if (++waiting === 1) log.push('requires_action');
    try { return await wait(); } finally { if (--waiting === 0) log.push('running'); }
  };
  return { session, sent, log, hold };
}

// Rejects once the request is cancelled, as the SDK does with stopWaitingOnCancel.
const pending = (params, { cancellationSignal }) => new Promise((resolve, reject) =>
  cancellationSignal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));

test('asks one session-scoped form per batch and answers the bridge', async () => {
  const signal = new AbortController().signal;
  const { session, sent, log, hold } = stub({ rows: [row('call-1:7', [color, notes])],
    respond: () => ({ action: 'accept', content: { q1: 'Blue', q2: 'Soon' } }) });
  assert.deepEqual(await askQuestions(session, [color, notes].map(bridged), signal, hold),
    { answers: [{ id: 'color', selected: ['Blue'] }, { id: 'notes', selected: [], custom: 'Soon' }] });
  assert.deepEqual(log, ['requires_action', 'drain', 'running']);
  assert.equal(sent.length, 1);
  const [{ method, params, options }] = sent;
  assert.equal(method, 'elicitation/create');
  assert.deepEqual(params, { sessionId: 'session-1', toolCallId: 'call-1:7', mode: 'form', ...questionForm(read(color, notes)) });
  assert.deepEqual(options, { cancellationSignal: signal, stopWaitingOnCancel: true });
  // A call is asked once, even while it still runs.
  await assert.rejects(askQuestions(session, [color, notes].map(bridged), signal, hold), /no live/);

  // A malformed answer fails the call once the form is closed.
  const bad = stub({ rows: [row('call-2:9', [color])], respond: () => ({ action: 'accept', content: { q1: 'Purple' } }) });
  await assert.rejects(askQuestions(bad.session, [bridged(color)], signal, bad.hold), /unknown choice/);
  assert.deepEqual(bad.log, ['requires_action', 'drain', 'running']);
});

test('refuses before blocking, and never uses an answer after cancellation', async () => {
  const signal = new AbortController().signal;
  for (const [setup, questions, reason] of [
    [{ capabilities: {}, rows: [row('a:1', [color])] }, [color], /did not declare/],
    [{ rows: [row('a:1', [{ ...color, question: 'What is your password?' }])] }, [{ ...color, question: 'What is your password?' }], /sensitive/],
    [{ rows: [row('a:1', [color], 'completed')] }, [color], /no live/],
    [{ rows: [row('a:1', [color])] }, [{ ...color, intent: { kind: 'plan-review' } }], /not an ordinary/],
  ]) {
    const { session, sent, log, hold } = stub({ ...setup, respond: () => assert.fail('asked') });
    await assert.rejects(askQuestions(session, questions.map(bridged), signal, hold), reason);
    assert.deepEqual([sent, log], [[], []]);
  }

  // Already cancelled: nothing is shown.
  const quiet = stub({ rows: [row('a:1', [color])], respond: () => assert.fail('asked') });
  assert.deepEqual(await askQuestions(quiet.session, [bridged(color)], AbortSignal.abort(), quiet.hold), { cancelled: true });
  assert.deepEqual(quiet.log, []);

  // Cancelled while the form is open: the SDK withdraws it.
  const open = stub({ rows: [row('a:1', [color])], respond: pending });
  const controller = new AbortController();
  const asked = askQuestions(open.session, [bridged(color)], controller.signal, open.hold);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  assert.deepEqual(await asked, { cancelled: true });
  assert.deepEqual(open.log, ['requires_action', 'drain', 'running']);

  // A client that answers after cancellation anyway: the answer is dropped.
  const late = new AbortController();
  const racing = stub({ rows: [row('a:1', [color])], respond: () => {
    late.abort();
    return { action: 'accept', content: { q1: 'Blue' } };
  } });
  assert.deepEqual(await askQuestions(racing.session, [bridged(color)], late.signal, racing.hold), { cancelled: true });

  // A client that can't render the form fails the call.
  const broken = stub({ rows: [row('a:1', [color])], respond: () => {
    throw Object.assign(new Error('Invalid params'), { code: -32602 });
  } });
  await assert.rejects(askQuestions(broken.session, [bridged(color)], signal, broken.hold), /could not show/);
  assert.deepEqual(broken.log, ['requires_action', 'drain', 'running']);
});

test('parallel identical calls each get their own form and answer', async () => {
  const answers = { 'call-0:5': 'Blue', 'call-1:6': 'Green (Recommended)' };
  const { session, sent, log, hold } = stub({ rows: [row('call-0:5', [color]), row('call-1:6', [color])],
    // The first form is answered last.
    respond: ({ toolCallId }) => new Promise(resolve => setTimeout(() =>
      resolve({ action: 'accept', content: { q1: answers[toolCallId] } }), toolCallId === 'call-0:5' ? 40 : 5)) });
  const signal = new AbortController().signal;
  const results = await Promise.all([1, 2].map(() => askQuestions(session, [bridged(color)], signal, hold)));
  assert.deepEqual(results, [{ answers: [{ id: 'color', selected: ['Blue'] }] }, { answers: [{ id: 'color', selected: ['Green'] }] }]);
  assert.deepEqual(sent.map(({ params }) => params.toolCallId), ['call-0:5', 'call-1:6']);
  // One requires_action for both, and running only once neither waits.
  assert.deepEqual(log, ['requires_action', 'drain', 'drain', 'running']);
});

// End to end: the real adapter, Harness and SDK question bridge, with the
// offline model. "call [name, args]" makes the model call one tool, and its
// next answer is "Answer " + the tool's result, or "Answer refused".
const ask = questions => 'call ' + JSON.stringify(['ask_user_question', { questions }]);
const idle = sessionId => frame => frame.method === 'session/update' &&
  frame.params.sessionId === sessionId && frame.params.update.state === 'idle';
const untilForm = (c, sessionId) => c.collect(frame => frame.method === 'elicitation/create' || idle(sessionId)(frame));
const own = (frames, sessionId) => updates(frames.filter(frame => frame.params?.sessionId === sessionId));
const said = changes => changes.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text).join('');
const failure = changes => changes.find(u => u.sessionUpdate === 'tool_call_update' && u.status === 'failed')?.rawOutput;
const declare = capabilities => ({ protocolVersion: 2, info: { name: 't3-code', version: 'test' }, capabilities });

// fixtures/client.js declares no capabilities. A repeated initialize before
// any other request declares them for this connection.
async function connect(t, capabilities = { elicitation: { form: {} } }, tracker = features(t), earlier) {
  const c = await tracker.connect(earlier);
  const { result, error } = await c.call('initialize', declare(capabilities));
  assert.equal(result?.protocolVersion, 2, JSON.stringify(error));
  return c;
}

async function form(c, s, questions) {
  s.submit(ask(questions));
  const frames = await untilForm(c, s.sessionId);
  const request = frames.at(-1);
  assert.equal(request.method, 'elicitation/create', 'No form: ' + JSON.stringify(updates(frames).at(-1)));
  return { request, frames, changes: updates(frames) };
}

test('a form-capable client answers an ordinary question in the native agent loop', e2e, async t => {
  const c = await connect(t);
  const s = await c.open();
  const { request, changes } = await form(c, s, [color, extras, notes]);
  const card = changes.find(u => u.name === 'ask_user_question');
  assert.deepEqual(request.params, { sessionId: s.sessionId, toolCallId: card.toolCallId, mode: 'form',
    ...questionForm(read(color, extras, notes)) });
  assert.ok(CreateElicitationRequest.isForm(request.params));
  const states = changes => changes.filter(u => u.sessionUpdate === 'state_update').map(u => u.state);
  assert.deepEqual(states(changes), ['running', 'requires_action']);

  c.send({ id: request.id, result: { action: 'accept', content: { q1: 'Blue', q1_other: '',
    q2: ['Screenshots', 'Changelog (Recommended)'], q2_other: 'A demo video', q3: ' Thanks ' } } });
  const done = updates(await c.collect(idle(s.sessionId)));
  const result = JSON.stringify({ answers: [{ id: 'color', selected: ['Blue'] },
    { id: 'extras', selected: ['Changelog', 'Screenshots'], custom: 'A demo video' },
    { id: 'notes', selected: [], custom: 'Thanks' }] });
  assert.deepEqual(states(done), ['running', 'idle']);
  assert.deepEqual(done.find(u => u.status), { sessionUpdate: 'tool_call_update', toolCallId: card.toolCallId,
    status: 'completed', rawOutput: result });
  assert.equal(said(done), 'Answer ' + result);
  assert.equal(done.at(-1).stopReason, 'end_turn');
  assert.ok(!c.received.some(frame => frame.method === '$/cancel_request'));
});

test('dismissals, bad answers and client errors never become an answer', e2e, async t => {
  const c = await connect(t);
  const s = await c.open();
  for (const [reply, reason] of [
    [{ result: { action: 'decline' } }, /dismissed/], [{ result: { action: 'cancel' } }, /dismissed/],
    [{ result: { action: 'later' } }, /dismissed/],
    [{ result: { action: 'accept', content: { q1: 'Purple' } } }, /could not answer/],
    [{ result: { action: 'accept', content: { q9: 'Blue' } } }, /could not answer/],
    [{ error: { code: -32602, message: 'This client cannot render the form.' } }, /could not answer/],
  ]) {
    const { request } = await form(c, s, [color]);
    c.send({ id: request.id, ...reply });
    const done = updates(await c.collect(idle(s.sessionId)));
    assert.match(failure(done), reason, JSON.stringify(reply));
    assert.equal(said(done), 'Answer refused');
    assert.equal(done.at(-1).stopReason, 'end_turn');
  }
});

test('cancelling the turn or closing the session withdraws the form', e2e, async t => {
  const c = await connect(t);
  const s = await c.open();
  const first = await form(c, s, [color]);
  c.send({ method: 'session/cancel', params: { sessionId: s.sessionId } });
  const frames = await c.collect(idle(s.sessionId));
  assert.deepEqual(frames.filter(frame => frame.method === '$/cancel_request').map(frame => frame.params),
    [{ requestId: first.request.id }]);
  const cancelled = updates(frames);
  assert.equal(cancelled.find(u => u.status).status, 'cancelled');
  assert.equal(cancelled.at(-1).stopReason, 'cancelled');
  // A late answer to the withdrawn form changes nothing.
  c.send({ id: first.request.id, result: { action: 'accept', content: { q1: 'Blue' } } });
  assert.equal((await s.turn('hello')).text, 'Answer hello');

  const second = await form(c, s, [notes]);
  const { result, frames: closing } = await s.call('session/close');
  assert.deepEqual(result, {});
  assert.deepEqual(closing.filter(frame => frame.method === '$/cancel_request').map(frame => frame.params),
    [{ requestId: second.request.id }]);
});

test('an open form ends with its process, and a resumed session never shows it again', e2e, async t => {
  const tracker = features(t);
  const c = await connect(t, undefined, tracker);
  const s = await c.open();
  const { request } = await form(c, s, [color]);
  await c.shutdown();
  const again = await connect(t, undefined, tracker, c);
  const r = again.session(s.sessionId);
  // Closing the connection cancels the turn. Its unanswered call must keep
  // that status on replay, unlike a question the client explicitly declined.
  const replay = await r.resume({ replayFrom: { type: 'start' } });
  const card = replay.find(u => u.toolCallId === request.params.toolCallId);
  assert.equal(card?.status, 'cancelled');
  assert.match(card.rawOutput, /question was cancelled/);
  assert.equal((await r.turn('hello')).text, 'Answer hello');
  assert.ok(!again.received.some(frame => frame.method === 'elicitation/create'));
});

test('two sessions on one connection each get their own form and answer', e2e, async t => {
  const c = await connect(t);
  const [a, b] = [await c.open(), await c.open()];
  a.submit(ask([color]));
  b.submit(ask([notes]));
  const forms = new Map();
  const asked = await c.collect(frame => {
    if (frame.method === 'elicitation/create') forms.set(frame.params.sessionId, frame);
    return forms.size === 2;
  });
  for (const s of [a, b]) {
    const card = own(asked, s.sessionId).find(u => u.name === 'ask_user_question');
    assert.equal(forms.get(s.sessionId).params.toolCallId, card.toolCallId);
  }
  // Answer the second session first.
  c.send({ id: forms.get(b.sessionId).id, result: { action: 'accept', content: { q1: 'From B' } } });
  const second = await c.collect(idle(b.sessionId));
  c.send({ id: forms.get(a.sessionId).id, result: { action: 'accept', content: { q1: 'Blue' } } });
  const first = await c.collect(idle(a.sessionId));
  const frames = [...asked, ...second, ...first];
  assert.equal(said(own(frames, b.sessionId)), 'Answer ' + JSON.stringify({ answers: [{ id: 'notes', selected: [], custom: 'From B' }] }));
  assert.equal(said(own(frames, a.sessionId)), 'Answer ' + JSON.stringify({ answers: [{ id: 'color', selected: ['Blue'] }] }));
});

test('a client without form elicitation is never offered the tool', e2e, async t => {
  for (const capabilities of [undefined, { elicitation: { url: {} } }, { elicitation: { form: null } }]) {
    const c = capabilities ? await connect(t, capabilities) : await features(t).connect();
    const s = await c.open();
    const turn = await s.turn(ask([color]));
    assert.equal(turn.text, 'Answer refused');
    assert.match(failure(turn.updates), /unknown tool/);
    assert.ok(!c.received.some(frame => frame.method === 'elicitation/create'));
  }
});

test('plan review stays a permission request for a form-capable client', e2e, async t => {
  const c = await connect(t);
  const s = await c.open();
  await s.call('session/set_config_option', { type: 'id', configId: 'mode', value: 'plan' });
  const review = await s.turn('review', { permission: ({ subject }) => {
    assert.equal(subject.toolCall.name, 'exit_plan_mode');
    return 'approve-plan';
  } });
  assert.equal(review.asked.length, 1);
  assert.match(review.text, /Plan approved/);
  assert.ok(!c.received.some(frame => frame.method === 'elicitation/create'));
});
