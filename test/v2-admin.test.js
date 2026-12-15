import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { admin } from '../fixtures/admin-app.js';
import { refused, sandbox, session, unknown } from '../fixtures/admin-store.js';
import { isolated } from '../fixtures/isolated.js';
import { updates, v2 } from '../fixtures/v2-client.js';
import { syncTitle } from '../src/v2/admin/title.js';

const timeout = 60_000;
const { cwd, updatedAt } = session();
const all = index => index.list(undefined, undefined, []).sessions;
const ids = sessions => sessions.map(({ sessionId }) => sessionId);
const link = { type: 'resource_link', name: 'guide', uri: 'file:///guide.md' };

test('an upgrade keeps every 0.2.0 session, and a running 0.2.0 adapter can still use the index', { timeout }, async t => {
  const { open, peer, rows } = await sandbox(t);
  const old = open('0.2.0');
  old.save(session('done', { updatedAt: '2026-12-14T09:00:00.000Z' }));
  old.remember('done', 'retry-key', 'message-1', [link]);
  old.remember('done', null, 'message-2', [{ type: 'text', text: 'Open' }, link]);
  old.save(session('empty', { cwd: 'C:\\work\\two', started: false, updatedAt: '2026-12-14T11:00:00.000Z' }));
  for (const id of ['done', 'empty']) old.release(id);
  const crashed = session('crashed', { config: { model: 'deepseek-v4-pro', mode: 'plan', thought_level: 'max' } });
  const owner = await peer('0.2.0');
  await owner.call('save', crashed);
  await owner.kill();
  const contents = () => ["SELECT name,sql FROM sqlite_master WHERE name IN ('sessions','submissions')",
    'SELECT * FROM sessions', 'SELECT * FROM submissions'].map(sql => rows(sql));
  const before = contents();
  const listed = all(old);
  assert.deepEqual(ids(listed), ['empty', 'crashed', 'done']);

  const index = open();
  assert.deepEqual(contents(), before);
  assert.deepEqual(all(index), listed);
  assert.deepEqual(index.claim('crashed', cwd), { ...crashed, title: null, titledAt: null, additionalDirectories: [] });
  assert.equal(index.lookup('done', 'retry-key'), 'message-1');
  assert.deepEqual(index.links('done'), new Map([['message-1', [[0, 5]]], ['message-2', [[1, 5]]]]));

  // 0.2.0 knows nothing about titles. It must neither fail on them nor lose them.
  index.rename('done', 'Survives 0.2.0');
  const later = '2026-12-14T12:00:00.000Z';
  old.save({ ...old.claim('done', cwd), updatedAt: later });
  old.remember('done', 'second-key', 'message-3', []);
  old.release('done');
  assert.deepEqual(ids(all(old)), ['done', 'empty', 'crashed']);
  for (const current of [index, open()]) {
    assert.deepEqual(all(current)[0], { sessionId: 'done', cwd, updatedAt: later, title: 'Survives 0.2.0' });
    assert.equal(current.lookup('done', 'second-key'), 'message-3');
  }
});

test('adapters that start together open a new or an 0.2.0 index while 0.2.0 is still writing', { timeout }, async t => {
  const count = 8;
  for (const version of ['current', '0.2.0']) {
    const { open, peer, rows } = await sandbox(t);
    const peers = await Promise.all(Array.from({ length: count }, () => peer()));
    const old = version === '0.2.0' && await peer(version);
    const write = Array.from({ length: 200 }, (_, i) => ['save', session('old-' + i)]);
    if (old) await old.run(write.slice(0, count));
    const at = Date.now() + 300;
    const replies = (await Promise.all([...peers.map((p, i) => p.run([
      ['save', session('new-' + i, { title: 'Title ' + i })], ['release', 'new-' + i], ['list', null, null, []],
    ], at)), ...old ? [old.run(write, at)] : []])).flat();
    assert.deepEqual(replies.filter(reply => reply.error), []);
    const stored = new Map(rows('SELECT id,title FROM sessions LEFT JOIN details ON session=id').map(r => [r.id, r.title]));
    assert.equal(stored.size, old ? count + write.length : count);
    for (let i = 0; i < count; ++i) assert.equal(stored.get('new-' + i), 'Title ' + i);
    assert.equal(all(open()).length, Math.min(stored.size, 50));
  }
});

test('an adapter waits for another one that is still creating the index', { timeout }, async t => {
  const { file, peer } = await sandbox(t);
  const late = await peer();
  await mkdir(dirname(file));
  const creating = new DatabaseSync(file);
  try {
    // The peer may briefly hold a read lock while checking the new index.
    creating.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    const reply = late.call('save', session('late'));
    await delay(300);
    creating.exec('COMMIT');
    assert.deepEqual(await reply, { result: null });
  } finally { creating.close(); }
});

test('titles and additional directories are kept, replaced or cleared only as asked', async t => {
  const { open } = await sandbox(t);
  const index = open();
  const roots = ['D:\\shared', 'C:\\assets'];
  const plain = { sessionId: 'one', cwd, updatedAt };
  const details = ({ title, titledAt, additionalDirectories }) => ({ title, titledAt, additionalDirectories });
  const claim = fields => {
    index.release('one');
    return details(index.claim('one', cwd, fields));
  };

  index.save(session('one', { title: 'First', titledAt: 5, additionalDirectories: roots }));
  index.save(session('one'));
  assert.deepEqual(all(index), [{ ...plain, title: 'First', additionalDirectories: roots }]);
  assert.deepEqual(claim(), { title: 'First', titledAt: 5, additionalDirectories: roots });
  index.save(session('one', { title: null }));
  assert.deepEqual(all(index), [{ ...plain, additionalDirectories: roots }]);
  index.save(session('one', { title: 'Second', additionalDirectories: [] }));
  assert.deepEqual(all(index), [{ ...plain, title: 'Second' }]);

  const replaced = { title: 'Third', titledAt: 9, additionalDirectories: roots.slice(1) };
  assert.deepEqual(claim(replaced), replaced);
  assert.deepEqual(claim({ additionalDirectories: roots.toReversed() }),
    { ...replaced, additionalDirectories: roots.toReversed() });
  index.release('one');
  assert.throws(() => index.claim('one', dirname(cwd), { title: null, additionalDirectories: null }), { code: -32602 });
  assert.equal(all(index)[0].title, 'Third');
  assert.deepEqual(claim({ title: null, additionalDirectories: null }),
    { title: null, titledAt: null, additionalDirectories: [] });
  assert.deepEqual(all(index), [plain]);
});

test('the list is newest first, and an active session speaks for itself', async t => {
  const { open } = await sandbox(t);
  const index = open();
  const at = hour => '2026-12-14T' + hour + ':00:00.000Z';
  for (const [id, hour, fields] of [['b', '10'], ['c', '10'], ['a', '11', { title: 'Stored' }], ['d', '09', { title: 'Old' }]]) {
    index.save(session(id, { updatedAt: at(hour), ...fields }));
  }
  index.save(session('elsewhere', { cwd: 'C:\\work\\two', updatedAt: at('12') }));
  index.release('b');
  index.rename('b', 'Renaming is not activity');
  assert.deepEqual(ids(all(index)), ['elsewhere', 'a', 'c', 'b', 'd']);

  const active = (sessionId, fields) => ({ sessionId, cwd, info: () => ({ sessionId, cwd, ...fields }) });
  assert.deepEqual(index.list(cwd, undefined, [
    active('a', { updatedAt: at('11') }),
    active('d', { updatedAt: at('13'), title: null, additionalDirectories: [] }),
    active('unsaved', { updatedAt: at('08'), title: 'Live', additionalDirectories: ['D:\\shared'] }),
    { ...active('elsewhere'), cwd: 'C:\\work\\two' },
  ]), { sessions: [
    { sessionId: 'd', cwd, updatedAt: at('13') },
    { sessionId: 'a', cwd, updatedAt: at('11'), title: 'Stored' },
    { sessionId: 'c', cwd, updatedAt: at('10') },
    { sessionId: 'b', cwd, updatedAt: at('10'), title: 'Renaming is not activity' },
    { sessionId: 'unsaved', cwd, updatedAt: at('08'), title: 'Live', additionalDirectories: ['D:\\shared'] },
  ] });
});

test('pages neither skip nor repeat a session when others are deleted or renamed between them', async t => {
  const { open } = await sandbox(t);
  const index = open();
  // Three sessions share each timestamp, so page boundaries fall inside ties.
  const created = Array.from({ length: 121 }, (_, i) => 's' + String(i).padStart(3, '0'));
  for (const [i, id] of created.entries()) {
    index.save(session(id, { updatedAt: new Date(Date.UTC(2026, 11, 14, 0, 0, Math.floor(i / 3))).toISOString() }));
    index.release(id);
  }
  const first = index.list(undefined, undefined, []);
  for (const at of [0, -1]) index.delete(first.sessions.at(at).sessionId); // One of them is the cursor's own row.
  const second = index.list(undefined, first.nextCursor, []);
  index.rename(second.sessions.at(-1).sessionId, 'Renamed');
  const third = index.list(undefined, second.nextCursor, []);
  assert.deepEqual([first, second, third].map(page => page.sessions.length), [50, 50, 21]);
  assert.equal(third.nextCursor, undefined);
  assert.deepEqual([first, second, third].flatMap(page => ids(page.sessions)), created.toReversed());

  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  for (const cursor of ['', 'invalid', encode(null), encode([]), encode([null, 5, 's001']), encode([cwd, updatedAt, 's001'])]) {
    assert.throws(() => index.list(undefined, cursor, []), { code: -32602 }, cursor);
  }
});

test('delete removes every record of one session, for good, and touches nothing else', async t => {
  const { home, open, rows } = await sandbox(t);
  const index = open();
  const old = open('0.2.0');
  const native = ['gone', 'kept'].map(id => join(home, 'sessions', 'project', id, 'log.jsonl'));
  for (const file of native) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, 'Harness owns this file.');
  }
  for (const id of ['gone', 'kept']) {
    index.save(session(id, { title: 'Title of ' + id, additionalDirectories: ['D:\\' + id] }));
    index.remember(id, 'shared-key', 'message-of-' + id, [[0, link.name.length]]);
    index.release(id);
  }
  const tables = () => ['sessions', 'details', 'submissions'].map(name => rows('SELECT * FROM ' + name));
  const expected = tables().map(table => table.filter(row => (row.id ?? row.session) === 'kept'));
  assert.deepEqual(expected.map(table => table.length), [1, 1, 1]);
  index.delete('gone');
  assert.deepEqual(tables(), expected);

  // Deleting again, or deleting something that never existed, changes nothing.
  index.delete('gone');
  index.delete('never-existed');
  assert.deepEqual(rows('SELECT * FROM deleted'), [{ id: 'gone' }]);

  const late = session('gone', { title: 'Back again' });
  assert.throws(() => index.save(late), { code: -32603 });
  for (const write of [() => index.remember('gone', 'late', 'message-9', []), () => old.save(late),
    () => old.remember('gone', 'late', 'message-9', [])]) assert.throws(write, /Session was deleted/);
  for (const use of [() => index.claim('gone', cwd), () => index.rename('gone', 'Back again')]) {
    assert.throws(use, unknown('gone'));
  }
  assert.throws(() => old.claim('gone', cwd), { code: -32002 });
  assert.equal(index.lookup('gone', 'shared-key'), undefined);
  assert.equal(index.links('gone').size, 0);
  assert.deepEqual(tables(), expected);
  for (const file of native) assert.equal(await readFile(file, 'utf8'), 'Harness owns this file.');
});

for (const version of ['current', '0.2.0']) {
  test('a session open in another ' + version + ' adapter is protected until that process ends', { timeout }, async t => {
    const { open, peer, rows } = await sandbox(t);
    const contents = () => ['sessions', 'details', 'deleted'].map(name => rows('SELECT * FROM ' + name));
    const index = open();
    const owner = await peer(version);
    await owner.call('save', session('held'));
    const before = contents();
    for (const use of [() => index.claim('held', cwd, { title: 'Taken' }), () => index.rename('held', 'Taken'),
      () => index.delete('held')]) assert.throws(use, refused);
    assert.deepEqual(contents(), before);

    await owner.kill(); // It never released the session.
    index.rename('held', 'Recovered');
    assert.equal(index.claim('held', cwd).title, 'Recovered');
    const other = await peer(version);
    const calls = [['claim', 'held', cwd], ...version === 'current' ? [['rename', 'held', 'Taken'], ['delete', 'held']] : []];
    assert.deepEqual(await other.run(calls), calls.map(() => ({ error: refused })));
    index.release('held');
    index.delete('held');
    assert.equal((await other.call('claim', 'held', cwd)).error.code, -32002);
  });
}

test('processes racing to claim, rename and delete agree on one outcome for each session', { timeout }, async t => {
  const { open, peer, rows } = await sandbox(t);
  const index = open();
  const raced = Array.from({ length: 60 }, (_, i) => 'race-' + i);
  for (const id of raced) {
    index.save(session(id));
    index.remember(id, 'key', 'message', []);
    index.release(id);
  }
  const [first, second, namer, remover] = await Promise.all(Array.from({ length: 4 }, () => peer()));
  const at = Date.now() + 300;
  const [a, b, renamed, deleted] = await Promise.all([
    first.run(raced.map(id => ['claim', id, cwd]), at),
    second.run(raced.map(id => ['claim', id, cwd]), at),
    namer.run(raced.map(id => ['rename', id, 'Name of ' + id]), at),
    remover.run(raced.toReversed().map(id => ['delete', id]), at).then(replies => replies.reverse()),
  ]);
  const stored = new Map(rows('SELECT * FROM sessions LEFT JOIN details ON session=id').map(row => [row.id, row]));
  for (const [i, id] of raced.entries()) {
    const winners = [a, b, deleted].filter(replies => !replies[i].error);
    assert.equal(winners.length, 1, id);
    const codes = [a, b, deleted, renamed].map(replies => replies[i].error?.code).filter(Boolean);
    const row = stored.get(id);
    if (winners[0] === deleted) {
      assert.equal(row, undefined);
      assert.ok(codes.every(code => code === -32002), id);
    } else {
      assert.equal(row.owner, (winners[0] === a ? first : second).pid);
      assert.equal(row.title, renamed[i].error ? null : 'Name of ' + id);
      assert.ok(codes.every(code => code === -32600), id);
    }
  }
  assert.equal(rows('SELECT * FROM deleted').length, raced.length - stored.size);
  for (const name of ['details', 'submissions']) {
    assert.deepEqual(rows('SELECT * FROM ' + name + ' WHERE session NOT IN (SELECT id FROM sessions)'), []);
  }
});

test('set_title stores the title Harness would accept, and explains one it cannot', async t => {
  const { open } = await sandbox(t);
  const index = open();
  const { request } = await admin(t, index);
  index.save(session('stored'));
  index.release('stored');
  const rename = title => request('session/set_title', { sessionId: 'stored', title });
  for (const [sent, title] of [['  Plan\n the\ttrip ', 'Plan the trip'], ['\x1b[31mRed\x1b[0m alert\x07', 'Red alert'],
    ['abc\u202Edef\u200B', 'abcdef'], ['🥝'.repeat(30), '🥝'.repeat(20)], ['Half \uD83E', 'Half \uFFFD']]) {
    assert.deepEqual(await rename(sent), { title });
    assert.deepEqual(all(index), [{ sessionId: 'stored', cwd, updatedAt, title }]);
  }
  for (const empty of ['', ' \n\t', '\x1b[0m', '\u200B\u202E']) {
    await assert.rejects(rename(empty), { code: -32602, message: /needs visible text/ });
  }
  assert.equal(all(index)[0].title, 'Half \uFFFD');
  await assert.rejects(request('session/set_title', { sessionId: 'missing', title: 'Name' }), unknown('missing'));
});

test('the handlers wait for a closing session, and delete stops running work first', async t => {
  const { open, rows } = await sandbox(t);
  const index = open();
  const { close, request, sessions } = await admin(t, index);
  // Like a cancelled turn, closing waits for work to stop and then saves once more.
  const live = (id, work) => {
    let closing;
    index.save(session(id));
    sessions.set(id, {
      get closing() { return !!closing; },
      setTitle: async title => title + ' (live)',
      close: () => closing ??= work.then(() => { index.save(session(id)); index.release(id); }),
    });
  };
  // Requests start in order, so this answer means the earlier ones are waiting.
  const settle = () => request('session/set_title', { sessionId: 'open', title: ' New  name ' });
  const stored = id => rows("SELECT id,title FROM sessions LEFT JOIN details ON session=id WHERE id='" + id + "'");

  live('open', Promise.resolve());
  assert.deepEqual(await settle(), { title: 'New name (live)' });
  assert.deepEqual(stored('open'), [{ id: 'open', title: null }]); // An active session stores its own title.

  const save = Promise.withResolvers();
  live('closing', save.promise);
  const closed = close('closing');
  const renamed = request('session/set_title', { sessionId: 'closing', title: 'After close' });
  await settle();
  assert.deepEqual(stored('closing'), [{ id: 'closing', title: null }]);
  save.resolve();
  await closed;
  assert.deepEqual(await renamed, { title: 'After close' });
  assert.deepEqual(stored('closing'), [{ id: 'closing', title: 'After close' }]);

  const work = Promise.withResolvers();
  live('busy', work.promise);
  const deletions = [1, 2].map(() => request('session/delete', { sessionId: 'busy' }));
  await settle();
  assert.equal(sessions.get('busy').closing, true);
  assert.equal(stored('busy').length, 1);
  work.resolve();
  assert.deepEqual(await Promise.all(deletions), [{}, {}]);
  assert.equal(sessions.has('busy'), false);
  assert.deepEqual(stored('busy'), []);
  for (const sessionId of ['busy', 'never-existed']) {
    assert.deepEqual(await request('session/delete', { sessionId }), {});
    await assert.rejects(request('session/set_title', { sessionId, title: 'Back' }), unknown(sessionId));
  }
  assert.deepEqual(ids(all(index)).sort(), ['closing', 'open']);
});

test('clients get a clear refusal for a session open elsewhere, and no storage diagnostics', { timeout }, async t => {
  const { exec, open, peer, rows } = await sandbox(t);
  const index = open();
  const { request } = await admin(t, index);
  const calls = sessionId => [() => request('session/set_title', { sessionId, title: 'Taken' }),
    () => request('session/delete', { sessionId })];
  await (await peer()).call('save', session('held'));
  for (const call of calls('held')) await assert.rejects(call(), refused);

  index.save(session('stored', { title: 'Before' }));
  index.remember('stored', 'key', 'message', []);
  index.release('stored');
  const contents = () => ['sessions', 'details', 'submissions', 'deleted'].map(name => rows('SELECT * FROM ' + name));
  const before = contents();
  const fail = " BEGIN SELECT RAISE(ABORT,'private-storage-detail'); END;";
  exec('CREATE TRIGGER a BEFORE UPDATE ON details' + fail + 'CREATE TRIGGER b BEFORE DELETE ON sessions' + fail);
  for (const call of calls('stored')) {
    await assert.rejects(call(), error => {
      assert.equal(error.code, -32603);
      assert.doesNotMatch(error.message + JSON.stringify(error.data ?? null), /private-storage-detail/);
      return true;
    });
  }
  assert.deepEqual(contents(), before); // The half-finished delete was rolled back.
  exec('DROP TRIGGER a; DROP TRIGGER b');
  assert.deepEqual(await Promise.all(calls('stored').map(call => call())), [{ title: 'Taken' }, {}]);
  assert.deepEqual(ids(all(index)), ['held']);
});

test('the newer of the ACP title and a native user title wins, and a generated one never does', () => {
  const none = { title: null, titledAt: null };
  const native = (title, updatedAt, kind = 'user') => ({ title, updatedAt, source: { kind } });
  for (const [current, stored, expected, renames] of [
    [undefined, none, none, []],
    [native('Generated', 50, 'fallback'), none, none, []],
    [native('Web', 10), none, { title: 'Web', titledAt: 10 }, []],
    [native('Web', 10), { title: 'ACP', titledAt: 5 }, { title: 'Web', titledAt: 10 }, []],
    [native('Same', 10), { title: 'Same', titledAt: 20 }, { title: 'Same', titledAt: 10 }, []],
    [native('Web', 10), { title: 'ACP', titledAt: 20 }, { title: 'ACP', titledAt: 99 }, ['ACP']],
    [native('Generated', 50, 'provider'), { title: 'ACP', titledAt: 20 }, { title: 'ACP', titledAt: 99 }, ['ACP']],
    [undefined, { title: 'ACP', titledAt: 20 }, { title: 'ACP', titledAt: 99 }, ['ACP']],
  ]) {
    const renamed = [];
    const titles = { get: () => current, rename: (_, title) => {
      renamed.push(title);
      return native(title, 99);
    } };
    assert.deepEqual(syncTitle(titles, {}, stored), expected);
    assert.deepEqual(renamed, renames);
  }
});

// Later clients share the first one's home, which its own cleanup removes. This
// hook is registered before that one, so it stops them in time if a test fails.
function clients(t) {
  const later = [];
  t.after(async () => { for (const client of later) await client.shutdown(); });
  return async first => {
    const client = await v2(t, [], first);
    if (first) later.push(client);
    return client;
  };
}

async function name(client, id, title) {
  client.request(id, 'session/set_title', { title });
  const frames = await client.untilResponse(id);
  return [...updates(frames), frames.at(-1).result];
}

async function listed(client, id) {
  client.send({ id, method: 'session/list', params: {} });
  return (await client.next()).result.sessions;
}

// Opens the session in another Harness process, as dsh web would, and returns its user title.
// The client's folder is checked again first, as for any start.
async function native({ cwd, dir, home, sessionId }, title = []) {
  const script = fileURLToPath(new URL('../fixtures/admin-native.js', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [script, cwd, sessionId].concat(title), {
    windowsHide: true, env: isolated({ dir, home, cwd }),
  });
  return JSON.parse(stdout).title;
}

test('v2 titles survive restarts, stay pinned in Harness and follow a later native rename', { timeout: 2 * timeout }, async t => {
  const connect = clients(t);
  const first = await connect();
  assert.ok(first.init.capabilities.session.title, 'session/set_title must be available');
  const update = title => ({ sessionUpdate: 'session_info_update', title });
  assert.deepEqual(await name(first, 2, ' Fixture  name '), [update('Fixture name'), { title: 'Fixture name' }]);
  await first.turn(3, 'Harness would derive a title from this prompt');
  assert.equal((await listed(first, 4))[0].title, 'Fixture name');
  await first.shutdown();
  assert.equal(await native(first), 'Fixture name');

  // Not active on this connection, so there is no update to send.
  const second = await connect(first);
  assert.deepEqual(await name(second, 2, 'Renamed while closed'), [{ title: 'Renamed while closed' }]);
  const info = ({ updates }) => updates.find(u => u.sessionUpdate === 'session_info_update').title;
  assert.equal(info(await second.resume(3)), 'Renamed while closed');
  assert.deepEqual(await name(second, 4, 'Renamed while open'), [update('Renamed while open'), { title: 'Renamed while open' }]);
  await second.shutdown();
  assert.equal(await native(first), 'Renamed while open');

  assert.equal(await native(first, 'Renamed in dsh web'), 'Renamed in dsh web');
  const third = await connect(first);
  assert.equal(info(await third.resume(2)), 'Renamed in dsh web');
  assert.equal((await listed(third, 3))[0].title, 'Renamed in dsh web');
});

test('v2 renames a session that waits for approval, and delete cancels the turn before it answers', { timeout }, async t => {
  const connect = clients(t);
  const c = await connect();
  assert.ok(c.init.capabilities.session.delete, 'session/delete must be available');
  c.send({ id: 2, method: 'session/new', params: { cwd: c.cwd } });
  const sibling = (await c.next()).result.sessionId;
  c.send({ id: 3, method: 'session/set_title', params: { sessionId: sibling, title: 'Sibling' } });
  assert.deepEqual([(await c.next()).params.sessionId, (await c.next()).result], [sibling, { title: 'Sibling' }]);

  c.submit(4, 'read', 'retry-key');
  const permission = (await c.collect(m => m.method === 'session/request_permission')).at(-1);
  assert.deepEqual((await name(c, 5, 'Busy')).at(-1), { title: 'Busy' });
  c.request(6, 'session/delete');
  const frames = await c.untilResponse(6);
  assert.equal(frames.find(m => m.method === '$/cancel_request').params.requestId, permission.id);
  assert.equal(updates(frames).at(-1).stopReason, 'cancelled');
  assert.deepEqual(frames.at(-1).result, {});
  c.answer(permission.id, 'allow-once');

  let id = 6;
  for (const client of [c, await connect(c)]) {
    for (const [method, params] of [['session/prompt', { prompt: [{ type: 'text', text: 'Back' }], idempotencyKey: 'retry-key' }],
      ['session/set_title', { title: 'Back' }], ['session/resume', { cwd: c.cwd }],
      ['session/set_config_option', { type: 'id', configId: 'mode', value: 'plan' }]]) {
      client.request(++id, method, params);
      const { error } = await client.next();
      assert.deepEqual([error.code, error.data], [-32002, { sessionId: c.sessionId }], method);
    }
    for (const method of ['session/delete', 'session/close']) {
      client.request(++id, method);
      assert.deepEqual((await client.next()).result, {});
    }
    assert.deepEqual((await listed(client, ++id)).map(s => [s.sessionId, s.title]), [[sibling, 'Sibling']]);
  }

  c.send({ id: ++id, method: 'session/prompt', params: { sessionId: sibling, prompt: [{ type: 'text', text: 'Still here' }] } });
  let frame;
  do { frame = await c.next(); } while (frame.params?.update.state !== 'idle');
  assert.equal(frame.params.update.stopReason, 'end_turn');
  // Harness has no call that removes a conversation. Its own log stays.
  const logs = await readdir(join(c.home, 'sessions'), { recursive: true });
  for (const sessionId of [c.sessionId, sibling]) assert.ok(logs.some(path => path.includes(sessionId)), sessionId);
});

test('v2 another connection cannot rename or delete an open session, and can once it is closed', { timeout }, async t => {
  const connect = clients(t);
  const owner = await connect();
  assert.ok(owner.init.capabilities.session.delete, 'session/delete must be available');
  await owner.turn(2, 'owned');
  const other = await connect(owner);
  for (const [id, method, params] of [[2, 'session/set_title', { title: 'Taken' }], [3, 'session/delete']]) {
    other.request(id, method, params);
    assert.deepEqual((await other.next()).error, refused);
  }
  assert.equal((await owner.turn(3, 'previous')).text, 'Answer owned');
  // A null title here would clear the name a client shows for this untitled session.
  const info = (await owner.resume(4)).updates.find(u => u.sessionUpdate === 'session_info_update');
  assert.deepEqual(Object.keys(info), ['sessionUpdate', 'updatedAt']);
  owner.request(5, 'session/close');
  assert.deepEqual((await owner.next()).result, {});
  assert.deepEqual(await name(other, 4, 'Handed over'), [{ title: 'Handed over' }]);
  assert.equal((await listed(owner, 6))[0].title, 'Handed over');
  other.request(5, 'session/delete');
  assert.deepEqual((await other.next()).result, {});
  owner.request(7, 'session/resume', { cwd: owner.cwd });
  assert.equal((await owner.next()).error.code, -32002);
  assert.deepEqual(await listed(owner, 8), []);
});

test('v2 delete wins over a resume and a rename that are still running', { timeout }, async t => {
  const connect = clients(t);
  const first = await connect();
  assert.ok(first.init.capabilities.session.delete, 'session/delete must be available');
  await first.turn(2, 'stored');
  await first.shutdown();
  const c = await connect(first);
  c.request(3, 'session/resume', { cwd: c.cwd });
  c.request(4, 'session/set_title', { title: 'Too late' });
  c.request(5, 'session/delete');
  const frames = await c.collect((_, all) => [3, 4, 5].every(id => all.some(m => m.id === id && !m.method)));
  assert.deepEqual(frames.find(m => m.id === 5).result, {});
  assert.deepEqual(await listed(c, 6), []);
  c.request(7, 'session/resume', { cwd: c.cwd });
  assert.equal((await c.next()).error.code, -32002);
});
