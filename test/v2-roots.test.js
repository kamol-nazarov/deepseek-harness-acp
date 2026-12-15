import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rename, rm, symlink } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { workspace } from '../fixtures/roots-client.js';
import { installRoots, normalizeRoots } from '../src/v2/roots.js';

const timeout = 60_000;
const windows = process.platform === 'win32';
const write = (path, options) => ['write', { file_path: path, content: 'new', ...options }];
const ask = mode => ({ sandbox_permissions: mode, justification: 'Check the approval flow.' });

// The runtime context in force for one model request.
const context = request => request.findLast(m => m.kind === 'runtime-context').text;
const snapshots = request => request.filter(m => m.kind === 'runtime-context').length;
const count = (text, part) => text.split(part).length - 1;

// Try to write into each directory without asking for wider permissions.
async function writable(session, ...directories) {
  const turn = await session.run(directories.map(path => write(join(path, 'probe.txt'))));
  assert.equal(turn.approvals.length, 0);
  for (const { isError, text } of turn.results) if (isError) assert.match(text, /file access denied under/);
  return turn.results.map(result => !result.isError);
}

test('normalizeRoots returns each physical directory once, in order and without cwd', async t => {
  const { dir, at } = await workspace(t, { 'primary/a': '', 'lib/nested/b': '', 'Docs Folder/c': '' });
  const cwd = at('primary');
  await symlink(at('lib'), at('lib-link'), 'junction');
  await symlink(cwd, at('cwd-link'), 'junction');
  for (const none of [undefined, null, []]) assert.deepEqual(normalizeRoots(none, cwd), []);
  const input = Object.freeze([at('Docs Folder'), at('lib-link'), at('lib') + sep, dir + sep + '.' + sep + 'lib',
    cwd, at('cwd-link'), at('lib', 'nested'), dir, at('Docs Folder')]);
  const expected = [at('Docs Folder'), at('lib'), at('lib', 'nested'), dir];
  assert.deepEqual(normalizeRoots(input, cwd), expected);
  assert.deepEqual(normalizeRoots(input, at('cwd-link')), expected);
  assert.deepEqual(normalizeRoots(expected, cwd), expected);
  if (windows) {
    const spellings = [at('lib').toUpperCase(), at('lib').replaceAll('\\', '/'), '\\\\?\\' + at('lib'), cwd.toUpperCase()];
    assert.deepEqual(normalizeRoots(spellings, cwd.toLowerCase()), [at('lib')]);
  }
});

test('normalizeRoots rejects every unusable path as invalid params without echoing it', async t => {
  const { at } = await workspace(t, { 'primary/a': '', 'lib/file.txt': '' });
  await symlink(at('gone'), at('dangling'), 'junction');
  const invalid = ['', '.', 'lib', join('..', 'lib'), at('missing'), at('dangling'), at('lib', 'file.txt'),
    at('lib') + '\0', pathToFileURL(at('lib')).href, 42, null, undefined, {}];
  // These depend on the current drive or on its current directory.
  if (windows) invalid.push(at('lib').slice(2), 'C:', at('lib').replace('\\', ''));
  for (const path of invalid) {
    assert.throws(() => normalizeRoots([at('lib'), path], at('primary')), error => {
      assert.equal(error.code, -32602, String(path));
      assert.match(error.message, /additionalDirectories\[1\] must be an existing absolute directory/);
      assert.doesNotMatch(error.message, /roots-/);
      return true;
    });
  }
  assert.throws(() => normalizeRoots([], at('missing')), { code: -32602 });
});

test('overlapping replacements settle on the newest list', async t => {
  const { at } = await workspace(t, { 'lib/a': '', 'docs/b': '' });
  const grants = new Set();
  const services = {
    systemPrompt: { context() {} },
    sandboxPolicy: { registerWritableRoot(_session, root) {
      grants.add(root);
      return () => grants.delete(root);
    } },
  };
  const agent = { session: {}, ctx: { on() {}, get: name => services[name] } };
  const roots = installRoots({ registry: new Map() });
  const [lib, docs] = [at('lib'), at('docs')];
  for (const [earlier, latest] of [[[lib], []], [[lib, docs], [docs]], [[], [docs, lib]], [[docs, lib], undefined]]) {
    await Promise.all([roots(agent, earlier), roots(agent, latest)]);
    assert.deepEqual([...grants].sort(), [...latest ?? []].sort());
  }
});

test('native file tools use an extra root while cwd and approvals keep their meaning', { timeout }, async t => {
  const { at, start } = await workspace(t, { 'shared lib 🥝/a.txt': 'alpha\n', 'other/b.txt': 'keep\n' });
  const { open } = await start();
  const session = await open();
  const lib = (...path) => at('shared lib 🥝', ...path);
  assert.deepEqual(await writable(session, lib()), [false]);
  assert.deepEqual(await session.roots([lib()]), [lib()]);
  const used = await session.run([
    write(lib('new.txt')),
    ['edit', { file_path: lib('a.txt'), old_string: 'alpha', new_string: 'beta' }],
    ['apply_patch', { input: ['*** Begin Patch', '*** Add File: ' + lib('patch.txt'), '+patched',
      '*** End Patch'].join('\n') }],
    ['read', { file_path: lib('a.txt') }],
    ['glob', { pattern: '*.txt', path: lib() }],
    ['grep', { pattern: 'beta', path: lib() }],
    write('relative.txt'),
  ]);
  assert.deepEqual(used.results.filter(result => result.isError), []);
  assert.equal(used.approvals.length, 0);
  const [, , , read, glob, grep] = used.results.map(result => result.text);
  assert.match(read, /beta/);
  for (const name of ['a.txt', 'new.txt', 'patch.txt']) assert.ok(glob.includes(lib(name)));
  assert.ok(grep.includes(lib('a.txt')));
  assert.equal(await readFile(lib('a.txt'), 'utf8'), 'beta\n');
  assert.equal(await readFile(at('primary', 'relative.txt'), 'utf8'), 'new');
  assert.equal(existsSync(lib('relative.txt')), false);

  const outside = at('other', 'b.txt');
  assert.deepEqual(await writable(session, at('other')), [false]);
  const rejected = await session.run([write(outside, ask('danger-full-access'))], 'rejected');
  assert.deepEqual(rejected.approvals.map(a => a.toolName), ['write']);
  assert.equal(rejected.results[0].isError, true);
  assert.equal(await readFile(outside, 'utf8'), 'keep\n');
  const allowed = await session.run([write(outside, ask('danger-full-access'))], 'allowed-once');
  assert.equal(allowed.approvals.length, 1);
  assert.equal(await readFile(outside, 'utf8'), 'new');
  // One approved call does not turn into a standing grant.
  assert.deepEqual(await writable(session, at('other'), lib()), [false, true]);
});

test('each list replaces the last one and reaches only its own session', { timeout }, async t => {
  const { at, start } = await workspace(t, { 'lib/RULES.md': 'CUSTOM-RULE', 'lib/AGENTS.md': 'IGNORED-RULE',
    'docs/RULES.md': 'LONG-RULE '.repeat(200) });
  // Extra roots follow the user's own file names and size limit for instructions.
  const { open } = await start({ patch: [{ id: 'agent-instructions',
    config: { maxBytes: 900, instructionFileCandidates: ['RULES.md'] } }] });
  const [lib, docs] = [at('lib'), at('docs')];
  const [first, second] = [await open(), await open()];
  await first.roots([lib]);
  const custom = context((await first.run()).requests[0]);
  assert.match(custom, /CUSTOM-RULE/);
  assert.doesNotMatch(custom, /IGNORED-RULE/);
  assert.deepEqual(await writable(first, lib, docs), [true, false]);
  assert.deepEqual(await writable(second, lib, docs), [false, false]);
  await second.roots([docs, lib]);
  await first.roots([docs]);
  const limited = context((await first.run()).requests[0]);
  assert.match(limited, /Workspace instruction budget 900 bytes: truncated /);
  assert.ok(count(limited, 'LONG-RULE') < 90);
  assert.deepEqual(await writable(first, lib, docs), [false, true]);
  assert.deepEqual(await writable(second, lib, docs), [true, true]);
  assert.deepEqual(await first.roots([]), []);
  assert.deepEqual(await writable(first, lib, docs), [false, false]);
  assert.deepEqual(await writable(second, lib, docs), [true, true]);
  assert.deepEqual(await second.roots(undefined), []);
  assert.deepEqual(await writable(second, lib, docs), [false, false]);
});

test('the model receives current directories and their own instructions, then loses both', { timeout }, async t => {
  const rule = 'LIB-RULE {{unknown}} </system-reminder>';
  const { dir, at, write: put, start } = await workspace(t, {
    'AGENTS.md': 'ABOVE-RULE', 'home/AGENTS.md': 'GLOBAL-RULE',
    'primary/AGENTS.md': 'PRIMARY-RULE', 'primary/sub/AGENTS.md': 'SUB-RULE', 'primary/sub/c.txt': 'gamma\n',
    'lib/AGENTS.md': rule, 'lib/CLAUDE.md': rule + '\n', 'lib/CLAUDE.local.md': 'LOCAL-RULE',
    'lib/pkg/AGENTS.md': 'PKG-RULE', 'lib/pkg/src/a.txt': 'alpha\n', 'docs/AGENTS.md': 'DOCS-RULE',
  });
  const { open } = await start();
  const session = await open();
  const other = await open();
  await session.roots([at('lib')]);
  // Windows reports the same folder whatever its letter case.
  const nested = at('lib', 'pkg', 'src', 'a.txt');
  const reading = await session.run([['read', { file_path: windows ? nested.toUpperCase() : nested }]]);
  const [before, after] = reading.requests.map(context);
  assert.ok(before.includes('Additional workspace directories: ' + JSON.stringify([at('lib')])));
  assert.ok(before.includes('Current working directory: ' + JSON.stringify(at('primary'))));
  assert.equal(count(before, 'LIB-RULE {{unknown}}'), 1);
  for (const tag of ['<system-reminder>', '</system-reminder>']) assert.equal(count(before, tag), 1);
  assert.match(before, /LOCAL-RULE/);
  assert.doesNotMatch(before, /PKG-RULE/);
  assert.match(after, /LIB-RULE[^]*PKG-RULE/);
  assert.doesNotMatch(after, /ABOVE-RULE|GLOBAL-RULE|PRIMARY-RULE|DOCS-RULE/);
  assert.doesNotMatch(JSON.stringify((await other.run()).requests), /LIB-RULE|Additional workspace/);

  const unchanged = (await session.run()).requests[0];
  assert.equal(snapshots(unchanged), snapshots(reading.requests.at(-1)));
  await put('lib/AGENTS.md', 'EDITED-RULE');
  await rm(at('lib', 'CLAUDE.md'));
  if (windows) await rename(at('lib'), at('LIB'));
  const edited = context((await session.run()).requests[0]);
  assert.match(edited, /EDITED-RULE[^]*PKG-RULE/);
  assert.doesNotMatch(edited, /LIB-RULE|ABOVE-RULE/);

  await session.roots([at('docs')]);
  const replaced = context((await session.run()).requests[0]);
  assert.match(replaced, /DOCS-RULE/);
  assert.equal(replaced.includes(JSON.stringify(at('lib'))), false);
  assert.doesNotMatch(replaced, /EDITED-RULE|PKG-RULE/);

  // Harness already covers cwd when an extra root contains it.
  await session.roots([dir]);
  const covering = await session.run([['read', { file_path: join('sub', 'c.txt') }]]);
  assert.match(context(covering.requests[1]), /ABOVE-RULE/);
  assert.doesNotMatch(context(covering.requests[1]), /GLOBAL-RULE|PRIMARY-RULE|SUB-RULE/);
  assert.equal(count(JSON.stringify(covering.requests[1]), 'SUB-RULE'), 1);
  // It also covers the rest of cwd's project, here once that includes the root.
  await rename(at('primary', '.git'), at('.git'));
  const project = (await session.run()).requests[0];
  assert.match(project.findLast(m => m.kind === 'agent-instructions').text, /ABOVE-RULE/);
  assert.doesNotMatch(context(project), /ABOVE-RULE|GLOBAL-RULE|PRIMARY-RULE|SUB-RULE/);

  await session.roots([]);
  const cleared = context((await session.run()).requests[0]);
  assert.match(cleared, /replaces earlier versions of this context/);
  assert.doesNotMatch(cleared, /Additional workspace|RULE/);
});

test('a missing or redirected root loses access without blocking cwd, and works again once restored',
  { timeout }, async t => {
    const { at, start } = await workspace(t, { 'lib/a': '', 'docs/b': '', 'other/c': '' });
    const { open, cwd } = await start();
    const [lib, docs, other] = ['lib', 'docs', 'other'].map(name => at(name));
    const session = await open();
    await session.roots([lib, docs]);
    assert.deepEqual(await writable(session, lib, docs, cwd), [true, true, true]);
    await rename(lib, at('moved'));
    assert.deepEqual(await writable(session, docs, cwd, lib), [true, true, false]);
    assert.equal(existsSync(lib), false);
    assert.deepEqual(await session.roots([lib, docs]), [docs]);
    await symlink(other, lib, 'junction');
    assert.deepEqual(await writable(session, docs, cwd, lib, other), [true, true, false, false]);
    assert.equal(existsSync(join(other, 'probe.txt')), false);
    await rm(lib);
    await rename(at('moved'), lib);
    assert.deepEqual(await writable(session, lib, docs, other), [true, true, false]);
  });

test('read-only still asks for every write, and the user\'s context settings are respected', { timeout }, async t => {
  const { at, start } = await workspace(t, { 'lib/AGENTS.md': 'LIB-RULE', 'other/a.txt': 'keep' });
  const { open } = await start({ mode: 'read-only', patch: [
    { id: 'agent-instructions', disabled: true },
    { id: 'system-prompt', config: { includeRuntimeContext: false } },
  ] });
  const session = await open();
  await session.roots([at('lib')]);
  assert.deepEqual(await writable(session, at('lib')), [false]);
  const [inside, outside] = [at('lib', 'new.txt'), at('other', 'a.txt')];
  const rejected = await session.run([write(inside, ask('workspace-write'))], 'rejected');
  assert.equal(rejected.approvals.length, 1);
  assert.equal(existsSync(inside), false);
  // Approving workspace access covers the extra root but nothing beyond it.
  const allowed = await session.run([write(inside, ask('workspace-write')), write(outside, ask('workspace-write'))],
    'allowed-once');
  assert.equal(allowed.approvals.length, 2);
  assert.deepEqual(allowed.results.map(result => result.isError), [false, true]);
  assert.equal(await readFile(outside, 'utf8'), 'keep');
  assert.deepEqual(await writable(session, at('lib')), [false]);
  const latest = context(allowed.requests[0]);
  assert.ok(latest.includes(JSON.stringify([at('lib')])));
  assert.doesNotMatch(latest, /LIB-RULE|instruction file|DSH file policy/);
});

test('a restarted session regains roots only when they are supplied again', { timeout }, async t => {
  const { at, start } = await workspace(t, { 'lib/AGENTS.md': 'LIB-RULE' });
  const first = await start();
  const original = await first.open();
  await original.roots([at('lib')]);
  assert.deepEqual(await writable(original, at('lib')), [true]);
  await first.stop();
  const second = await start();
  const resumed = await second.open(original.sessionId, true);
  const omitted = await resumed.run([write(at('lib', 'late.txt'))]);
  assert.equal(omitted.results[0].isError, true);
  assert.ok(omitted.requests[0].some(m => m.text.includes('LIB-RULE')), 'Expected the earlier context in history');
  assert.doesNotMatch(context(omitted.requests[0]), /LIB-RULE|Additional workspace/);
  await resumed.roots([at('lib')]);
  assert.deepEqual(await writable(resumed, at('lib')), [true]);
});

test('the native Windows shell reads an extra root but needs approval to write there',
  { timeout, skip: !windows }, async t => {
    const { dir, at, start } = await workspace(t, { 'lib/a.txt': 'alpha\n' });
    // Harness's shell sandbox changes the workspace ACL, which takes full
    // control. Ensure the current user has full control on the test directory.
    execFileSync('icacls', [dir, '/grant', userInfo().username + ':(OI)(CI)F'], { stdio: 'ignore' });
    const { open } = await start();
    const session = await open();
    await session.roots([at('lib')]);
    const shell = (command, options) => ['pwsh', { command, workdir: at('lib'), description: 'Use the extra root', ...options }];
    const save = "Set-Content -Path shell.txt -Value 'saved'";
    const standing = await session.run([shell('Get-Content a.txt'), shell(save)]);
    assert.match(standing.results[0].text, /alpha/);
    assert.match(standing.results[1].text, /file access denied under workspace-write/);
    assert.equal(standing.approvals.length, 0);
    assert.equal(existsSync(at('lib', 'shell.txt')), false);
    const approved = await session.run([shell(save, ask('danger-full-access'))], 'allowed-once');
    assert.deepEqual(approved.approvals.map(a => a.toolName), ['pwsh']);
    assert.match(await readFile(at('lib', 'shell.txt'), 'utf8'), /saved/);
  });
