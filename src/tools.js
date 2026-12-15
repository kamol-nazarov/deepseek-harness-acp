import { resolve } from 'node:path';

const kinds = new Map([
  ['read', 'read'], ['read_image', 'read'], ['write', 'edit'], ['edit', 'edit'],
  ['apply_patch', 'edit'], ['glob', 'search'], ['grep', 'search'], ['ls', 'search'],
  ['bash', 'execute'], ['pwsh', 'execute'], ['web_fetch', 'fetch'], ['web_search', 'fetch'],
]);

function inputOf(raw) {
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return raw; }
}

export function describeTool(cwd, { name, arguments: args }, toolCallId) {
  const rawInput = inputOf(args);
  const kind = kinds.get(name) ?? 'other';
  const file = rawInput?.file_path ?? rawInput?.path;
  const detail = file ?? rawInput?.command ?? rawInput?.pattern ?? rawInput?.query;
  const title = typeof detail === 'string' && detail
    ? name + ' ' + detail.replace(/\s+/g, ' ').slice(0, 180)
    : name;
  const locations = typeof file === 'string' && file ? [{ path: resolve(cwd, file) }] : [];
  return { toolCallId, title, name, kind, rawInput, locations, status: 'pending' };
}

export function textContent(text) {
  return [{ type: 'content', content: { type: 'text', text } }];
}

export function toolResult(message) {
  // Never relay private plugin metadata, replay envelopes, or diff objects.
  const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
  const output = text.length > 32_768 ? text.slice(0, 32_768) + '\n[Tool output truncated]' : text;
  return {
    status: message.isError ? 'failed' : 'completed',
    content: output ? textContent(output) : [],
    rawOutput: output,
  };
}

export const options = [
  { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
  { optionId: 'reject-once', kind: 'reject_once', name: 'Reject once' },
];

export async function ask(client, sessionId, tool, reason, signal) {
  if (signal.aborted) return 'cancelled';
  const toolCall = reason ? { ...tool, title: tool.title + ' — ' + reason, content: textContent(reason) } : tool;
  try {
    // A disconnected or unresponsive permission dialog must not hold up
    // session/cancel, even on clients that ignore $/cancel_request.
    const response = await client.request('session/request_permission', { sessionId, toolCall, options }, {
      cancellationSignal: signal, stopWaitingOnCancel: true,
    });
    const selection = response?.outcome;
    if (signal.aborted || selection?.outcome !== 'selected') return 'cancelled';
    if (selection.optionId === 'allow-once') return 'allowed-once';
    if (selection.optionId === 'reject-once') return 'rejected';
    return 'cancelled';
  } catch {
    return 'cancelled';
  }
}
