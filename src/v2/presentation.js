import { isAbsolute } from 'node:path';
import { createTwoFilesPatch } from 'diff';

function pathLabel(path) {
  // ACP uses native absolute paths, including in git_patch sections. Quote
  // backslashes on Windows, and use Git's octal escapes for control bytes.
  if (!/[\s"\\\x00-\x1f\x7f]/u.test(path)) return path;
  return '"' + path.replace(/["\\\x00-\x1f\x7f]/g, c =>
    c === '"' || c === '\\' ? '\\' + c : '\\' + c.charCodeAt(0).toString(8).padStart(3, '0')) + '"';
}

function patch({ operation, path, oldPath }, before, after) {
  if ((before?.length ?? 0) + (after?.length ?? 0) > 512 * 1024) return '';
  const left = pathLabel(oldPath ?? path);
  const right = pathLabel(path);
  let header = 'diff --git ' + left + ' ' + right + '\n';
  if (operation === 'move') header += 'rename from ' + left + '\nrename to ' + right + '\n';
  if (before === after) return operation === 'move' ? header : '';
  // Generate only the hunks with jsdiff. Its own path quoting would escape
  // the already quoted native paths again, especially Windows backslashes.
  const text = createTwoFilesPatch('old', 'new', before ?? '', after ?? '',
    undefined, undefined, { context: 3, timeout: 100, maxEditLength: 5000 });
  const hunk = text?.indexOf('\n@@ ') ?? -1;
  if (hunk < 0) return '';
  return header + '--- ' + (before === null ? '/dev/null' : left) + '\n+++ ' +
    (after === null ? '/dev/null' : right) + text.slice(hunk);
}

// Only derive a diff from evidence returned by the tool. Never re-open
// a user path after a call, including denied, skipped and partial writes.
export function fileDiff(value) {
  const files = new Map();
  const moves = new Map();
  for (const op of value.operations ?? [{ changes: [value] }]) {
    for (const { path, before, after } of op.changes ?? []) {
      if (!isAbsolute(path) || ![before, after].every(v => v === null || typeof v === 'string')) continue;
      const first = files.get(path);
      files.set(path, { before: first ? first.before : before, after });
    }
    if (op.kind === 'move' && op.status === 'completed') {
      const source = op.changes.find(change => change.after === null);
      const dest = op.changes.find(change => change.after !== null);
      if (source && dest) moves.set(dest.path, source.path);
    }
  }
  const changes = [];
  let text = '';
  const removed = new Set([...moves].filter(([dest, source]) =>
    files.get(source)?.after === null && files.get(source)?.before != null &&
    files.get(dest)?.after != null).map(([, source]) => source));
  for (const [path, file] of files) {
    if (removed.has(path)) continue;
    const oldPath = moves.get(path);
    const move = removed.has(oldPath);
    const { after } = file;
    const before = move ? files.get(oldPath).before : file.before;
    if (!move && before === after) continue;
    const operation = move ? 'move' : before === null ? 'add' : after === null ? 'delete' : 'modify';
    const change = { path, operation, fileType: 'text', ...(move && { oldPath }) };
    changes.push(change);
    if (text.length < 128 * 1024) {
      const section = patch(change, before, after);
      if (text.length + section.length <= 128 * 1024) text += section;
    }
  }
  if (changes.length) return { type: 'diff', changes, ...(text && { patch: { format: 'git_patch', text } }) };
}

export function presentation(name, value) {
  if (!value) return;
  if (['write', 'edit', 'apply_patch'].includes(name)) {
    const diff = fileDiff(value);
    if (diff) return { diff, partial: value.operations?.some(op => op.status !== 'completed') ?? false };
  }
  if (!['pwsh', 'bash'].includes(name)) return;
  if (value.kind === 'background' || value.kind === 'promoted') {
    return { terminal: { cwd: value.cwd, detached: true, exitStatus: {} }, output: value.output ?? '' };
  }
  if (value.kind === 'foreground') {
    const exitStatus = {};
    if (Number.isInteger(value.exitCode)) exitStatus.exitCode = value.exitCode;
    if (typeof value.signal === 'string') exitStatus.signal = value.signal;
    const output = [value.stdout, value.stderr].map(s => (s?.text ?? '') +
      (s?.truncated ? '\n[Output truncated]\n' : '')).join('');
    return {
      terminal: { cwd: value.cwd, exitStatus }, output: output.slice(0, 65536),
      failed: value.timedOut || value.aborted || value.exitCode !== 0,
    };
  }
}
