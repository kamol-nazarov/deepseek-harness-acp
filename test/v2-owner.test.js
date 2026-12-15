import assert from 'node:assert/strict';
import { readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { refused, sandbox, session } from '../fixtures/admin-store.js';

const timeout = 60_000;
const { cwd } = session();
const uses = (index, id) => [() => index.claim(id, cwd), () => index.rename(id, 'Taken'), () => index.delete(id)];
const slotFiles = async file => (await readdir(dirname(file))).filter(name => /^owner-\d+\.sqlite$/.test(name)).sort();

async function start(t) {
  const box = await sandbox(t);
  const index = box.open();
  assert.equal(box.rows("SELECT name FROM sqlite_master WHERE name='owners'").length, 1);
  return { ...box, index };
}

// This process sees these IDs as running or gone, whatever became of their own
// processes. A running one stands for an ID the system gave to another process.
function processes(t) {
  const running = new Set();
  const gone = new Set();
  const kill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (running.has(pid)) return true;
    if (gone.has(pid)) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    return kill.call(process, pid, signal);
  });
  return { running, gone };
}

test('sessions of a crashed adapter are free even though another process now has its ID', { timeout }, async t => {
  const { index, peer, rows } = await start(t);
  const crashed = await peer();
  for (const id of ['resumed', 'renamed', 'deleted']) await crashed.call('save', session(id));
  const old = await peer('0.2.0');
  await old.call('save', session('pid-only'));
  await Promise.all([crashed.kill(), old.kill()]);
  const ids = processes(t);
  ids.running.add(crashed.pid).add(old.pid);

  assert.equal(index.claim('resumed', cwd).sessionId, 'resumed');
  index.rename('renamed', 'Recovered');
  index.delete('deleted');
  // 0.2.0 recorded only a process ID, and that process might be the owner.
  for (const use of uses(index, 'pid-only')) assert.throws(use, refused);
  assert.deepEqual(rows('SELECT id,owner,title FROM sessions LEFT JOIN details ON session=id ORDER BY id'), [
    { id: 'pid-only', owner: old.pid, title: null },
    { id: 'renamed', owner: crashed.pid, title: 'Recovered' },
    { id: 'resumed', owner: process.pid, title: null },
  ]);
  index.release('resumed');
  assert.deepEqual(rows('SELECT session FROM owners'), [{ session: 'renamed' }]);
});

test('a running adapter keeps its sessions from every other index, in its own process too, however long it idles',
  { timeout }, async t => {
    const { index, open, peer, rows } = await start(t);
    const owner = await peer();
    await owner.call('save', session('theirs'));
    index.save(session('mine'));
    const second = open();
    const before = rows('SELECT * FROM sessions');
    // The slot decides, even where the process ID looks free.
    processes(t).gone.add(owner.pid).add(process.pid);
    for (const use of [...uses(index, 'theirs'), ...uses(second, 'theirs'), ...uses(second, 'mine')]) {
      assert.throws(use, refused);
    }
    // Garbage collection must not free a slot that an open index holds.
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc');
    for (let i = 0; i < 3; ++i) {
      gc();
      await delay(10);
    }
    const other = await peer();
    assert.deepEqual(await other.run([['claim', 'mine', cwd], ['rename', 'mine', 'Taken'], ['delete', 'mine']]),
      [{ error: refused }, { error: refused }, { error: refused }]);
    assert.deepEqual(rows('SELECT * FROM sessions'), before);

    await owner.kill();
    assert.equal(second.claim('theirs', cwd).sessionId, 'theirs');
    index.close(); // It never released "mine".
    assert.equal(second.claim('mine', cwd).sessionId, 'mine');
  });

test('an older adapter that takes over a crashed session leaves only its own process ID', { timeout }, async t => {
  const { index, peer } = await start(t);
  const crashed = await peer();
  await crashed.call('save', session('held'));
  await crashed.kill();
  const old = await peer('0.2.0');
  assert.equal((await old.call('claim', 'held', cwd)).result.sessionId, 'held');
  for (const use of uses(index, 'held')) assert.throws(use, refused);
  await old.call('release', 'held');
  assert.equal(index.claim('held', cwd).sessionId, 'held');
});

test('adapters that start together lock separate slots, and later ones reuse the slots of those that ended',
  { timeout }, async t => {
    const { file, index, peer, rows } = await start(t);
    const peers = await Promise.all(Array.from({ length: 6 }, () => peer()));
    const at = Date.now() + 300;
    await Promise.all(peers.map((p, i) => p.run([['save', session('s' + i)]], at)));
    assert.equal(new Set(rows('SELECT instance FROM owners').map(row => row.instance)).size, peers.length);
    assert.equal((await slotFiles(file)).length, peers.length);

    const ids = processes(t);
    for (const p of peers) ids.running.add(p.pid);
    const ended = peers.filter((_, i) => i % 2);
    await Promise.all(ended.map(p => p.kill()));
    for (const [i, p] of peers.entries()) {
      if (ended.includes(p)) assert.equal(index.claim('s' + i, cwd).sessionId, 's' + i);
      else assert.throws(() => index.claim('s' + i, cwd), refused);
    }
    for (let i = 0; i < 4; ++i) {
      const next = await peer();
      await next.call('save', session('again-' + i));
      await next.kill();
      ids.running.add(next.pid);
      assert.equal(index.claim('again-' + i, cwd).sessionId, 'again-' + i);
    }
    assert.equal((await slotFiles(file)).length, peers.length);
    assert.equal(rows('SELECT slot FROM slots').length, peers.length);
  });

test('an owner whose slot file is gone is judged by its process ID alone, and its slot is never reused',
  { timeout }, async t => {
    const { file, index, peer, rows } = await start(t);
    const crashed = await peer();
    await crashed.call('save', session('held'));
    await crashed.kill();
    const slot = () => rows("SELECT slot FROM owners JOIN slots USING (instance) WHERE session='held'")[0].slot;
    const lost = 'owner-' + slot() + '.sqlite';
    await rm(join(dirname(file), lost));
    const ids = processes(t);
    ids.running.add(crashed.pid);
    for (const use of uses(index, 'held')) assert.throws(use, refused);

    const later = await peer();
    await later.call('save', session('later'));
    assert.deepEqual(rows("SELECT slot FROM owners JOIN slots USING (instance) WHERE session='later'"), [{ slot: 2 }]);
    assert.equal(lost, 'owner-1.sqlite');
    assert.deepEqual(await slotFiles(file), ['owner-2.sqlite']);
    for (const use of uses(index, 'held')) assert.throws(use, refused);

    ids.running.delete(crashed.pid);
    ids.gone.add(crashed.pid);
    assert.equal(index.claim('held', cwd).sessionId, 'held');
    assert.deepEqual(await slotFiles(file), ['owner-2.sqlite', 'owner-3.sqlite']);
  });

test('a claim that fails after it took a slot can be repeated, and then holds', { timeout }, async t => {
  const { exec, index, peer } = await start(t);
  const crashed = await peer();
  await crashed.call('save', session('held'));
  await crashed.kill();
  processes(t).running.add(crashed.pid);
  exec("CREATE TRIGGER fail BEFORE INSERT ON details BEGIN SELECT RAISE(ABORT,'test'); END");
  assert.throws(() => index.claim('held', cwd, { title: 'Lost' }), { code: -32603 });
  exec('DROP TRIGGER fail');
  assert.equal(index.claim('held', cwd).title, null);
  const other = await peer();
  assert.deepEqual(await other.call('claim', 'held', cwd), { error: refused });
});
