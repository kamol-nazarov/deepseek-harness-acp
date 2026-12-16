import { appendFileSync, renameSync, statSync } from 'node:fs';
import { fullyQualified } from './input.js';

// JSON Lines diagnostics log. Off unless DSH_ACP_LOG is a fully qualified
// absolute path. Logging is best effort and must never affect the ACP stream.
const patterns = [
  [/sk-[A-Za-z0-9_-]{16,}/g, '[redacted]'],
  [/Bearer\s+\S+/gi, '[redacted]'],
  [/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted]'],
  // Also JSON or quoted forms such as "apiKey":"…", which Harness errors can quote.
  [/(["']?)(api[_-]?key|token|secret|password|passwd|authorization|cookie)\1\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;}]+)/gi,
    '$2=[redacted]'],
];
// Values under these keys are dropped whole, whatever they look like. Exact
// names only, so that counters such as inputTokens stay readable.
const secretKeys = /^(?:authorization|cookie|set-cookie|password|passwd|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|headers|env)$/i;
const maxString = 4000;
const maxStackLines = 20;
const maxCauseDepth = 3;
const maxFailures = 3;
let failures = 0;
let disabled = false;

function scrubString(text) {
  let out = String(text);
  for (const [pattern, replacement] of patterns) out = out.replace(pattern, replacement);
  return out.length > maxString ? out.slice(0, maxString - 3) + '...' : out;
}

const isErrorLike = value => value instanceof Error ||
  (value && typeof value === 'object' && typeof value.message === 'string' && typeof value.stack === 'string');

function scrubError(error, depth) {
  let name, message, code, stack, cause;
  try {
    name = error.name ?? 'Error';
    message = error.message ?? '';
    code = error.code;
    stack = typeof error.stack === 'string' ? error.stack : undefined;
    if (depth < maxCauseDepth) cause = error.cause;
  } catch {
    return { name: 'Error', message: scrubString(String(error)) };
  }
  const out = { name: scrubString(name), message: scrubString(message) };
  if (code !== undefined && code !== null) out.code = scrub(code, 1, new WeakSet());
  if (stack !== undefined) {
    out.stack = scrubString(stack).split(/\r?\n/).slice(0, maxStackLines).join('\n');
  }
  if (cause !== undefined && cause !== null) {
    out.cause = isErrorLike(cause) ? scrubError(cause, depth + 1) : scrub(cause, 1, new WeakSet());
  }
  return out;
}

function scrub(value, depth, seen) {
  if (typeof value === 'string') return scrubString(value);
  if (isErrorLike(value)) return scrubError(value, 0);
  if (value === null || value === undefined) return value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'function' || typeof value === 'symbol') return String(value);
  if (typeof value !== 'object') return value;
  if (depth > 8) return '[truncated]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map(item => scrub(item, depth + 1, seen));
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      out[key] = secretKeys.test(key) ? '[redacted]' : scrub(item, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function redact(value) {
  return scrub(value, 0, new WeakSet());
}

function activePath() {
  if (disabled) return;
  const path = process.env.DSH_ACP_LOG;
  return fullyQualified(path) ? path : undefined;
}

function write(level, event, fields) {
  const path = activePath();
  if (!path) return;
  try {
    const time = new Date().toISOString();
    const name = scrubString(String(event));
    const extra = fields && typeof fields === 'object' && !Array.isArray(fields) ? redact(fields) : {};
    const record = Object.assign({ time, pid: process.pid, level, event: name }, extra,
      { time, pid: process.pid, level, event: name });
    const line = JSON.stringify(record) + '\n';
    let size = 0;
    try {
      size = statSync(path).size;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    // Another process may rotate or hold the file at the same moment. A failed
    // rotation only means this line goes to the current file.
    if (size > log.maxBytes) {
      try { renameSync(path, path + '.1'); } catch { /* Keep appending. */ }
    }
    // The mode only applies when this process creates the file. The parent
    // folder is never created, so a mistyped path simply fails and is swallowed.
    appendFileSync(path, line, { mode: 0o600 });
    failures = 0;
  } catch {
    if (++failures >= maxFailures) disabled = true;
  }
}

export const log = {
  maxBytes: 5 * 1024 * 1024,
  get enabled() { return !!activePath(); },
  info(event, fields) { write('info', event, fields); },
  warn(event, fields) { write('warn', event, fields); },
  error(event, error, fields) {
    const extra = fields && typeof fields === 'object' && !Array.isArray(fields) ? { ...fields } : {};
    if (error !== undefined) extra.error = error;
    write('error', event, extra);
  },
};
