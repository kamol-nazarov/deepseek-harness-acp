import { randomUUID } from 'node:crypto';
import { RequestError } from '@agentclientprotocol/sdk';
import { ask, describeTool, textContent, toolResult } from './tools.js';

const authenticationErrors = new Set([
  'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID', 'AUTH', 'NO_CREDENTIAL_STORE',
  'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL',
]);

export function stop(reason) {
  switch (reason?.kind) {
    case 'completed': return 'end_turn';
    case 'aborted': return 'cancelled';
    case 'max-tokens': return 'max_tokens';
    case 'blocked': return 'refusal';
    case 'error': {
      const failure = reason.error;
      if (authenticationErrors.has(failure?.code) || [401, 403].includes(failure?.status)) {
        throw RequestError.authRequired(undefined, 'Sign in or check the DeepSeek API configuration in dsh web. Then start a new session.');
      }
      if (['QUOTA', 'ACCOUNT_QUOTA'].includes(failure?.code) || failure?.status === 402) {
        throw new RequestError(-32603, 'DeepSeek reported insufficient balance or quota.');
      }
      if (failure?.code === 'RATE_LIMIT' || failure?.status === 429) {
        throw new RequestError(-32603, 'DeepSeek rate limit reached.');
      }
      if (failure?.code === 'CONTENT_REFUSED') return 'refusal';
      if (['TRANSPORT', 'TIMEOUT', 'STREAM_CLOSED'].includes(failure?.code)) {
        throw new RequestError(-32603, 'Harness lost its connection to the model.');
      }
      // Provider diagnostics may carry request details. Never forward them.
      throw new RequestError(-32603, 'DeepSeek Harness reported a model or tool execution error.');
    }
    default: throw new RequestError(-32603, 'Harness stopped without a completed turn.');
  }
}

// The SDK acknowledges enqueueing a message separately from appending it to
// the conversation. Both frames can share one stdout read, so a notification
// may arrive before the request promise resumes. Keep identities only.
export class PromptTurn {
  #controller = new AbortController();
  #early = new Set();
  #expected;
  #insert;
  inserted = false;

  constructor(insert) { this.#insert = insert; }

  get signal() { return this.#controller.signal; }
  cancel() { this.#controller.abort(); }

  receipt(messageId) {
    this.#expected = messageId;
    if (this.#early.has(messageId)) this.#confirm();
    this.#early.clear();
  }

  userMessage(data, surfaceOp) {
    if (this.inserted || surfaceOp !== 'append' || data.source.kind !== 'user') return;
    if (this.#expected === undefined) this.#early.add(data.id);
    else if (data.id === this.#expected) this.#confirm();
  }

  #confirm() {
    this.inserted = true;
    this.#insert?.(this.#expected);
  }
}

export class Turn extends PromptTurn {
  #client;
  #sessionId;
  #cwd;
  #calls = new Map();
  #approvals = new Map();
  #streamed = new Set();
  #updates = Promise.resolve();
  #reason;
  #failed = false;

  constructor(client, sessionId, cwd) {
    super();
    this.#client = client;
    this.#sessionId = sessionId;
    this.#cwd = cwd;
  }

  #update(update) {
    // Both permission requests and prompt completion must follow prior writes.
    this.#updates = this.#updates.then(() => this.#client.notify('session/update', {
      sessionId: this.#sessionId, update,
    })).catch(() => {
      this.#failed = true;
      this.cancel();
    });
  }

  #text(type, text) {
    if (!text || this.signal.aborted) return;
    this.#update({
      sessionUpdate: type === 'reasoning' ? 'agent_thought_chunk' : 'agent_message_chunk',
      content: { type: 'text', text },
    });
  }

  event(method, params) {
    if (method === 'acp/delta') {
      const type = params.type === 'reasoning-delta' ? 'reasoning' : 'text';
      this.#streamed.add(type);
      this.#text(type, params.text);
      return;
    }
    if (method === 'acp/dispatch') {
      const tool = this.#calls.get(params.callId);
      if (tool && tool.status === 'pending') {
        tool.status = 'in_progress';
        this.#update({ sessionUpdate: 'tool_call_update', toolCallId: tool.toolCallId, status: tool.status });
      }
      return;
    }
    if (method !== 'session.event') return;
    const { type, data, surfaceOp, seq } = params.event;
    switch (type) {
      case 'user/message':
        this.userMessage(data, surfaceOp);
        break;
      case 'step/start':
      case 'assistant/attempt':
        this.#streamed.clear();
        break;
      case 'assistant/message':
        // Some providers only publish a complete block. Never replay a stream.
        if (surfaceOp !== 'append') break;
        for (const block of data.message.content) {
          if ((block.type === 'text' || block.type === 'reasoning') && !this.#streamed.has(block.type)) {
            this.#text(block.type, block.text);
          }
        }
        break;
      case 'approval/asked':
        this.#approvals.set(data.id, { ...data, controller: new AbortController() });
        break;
      case 'approval/decided':
        // Harness can withdraw just one question (for example a tool timeout)
        // while the rest of the turn continues. Drop a late client response.
        this.#approvals.get(data.id)?.controller.abort();
        this.#approvals.delete(data.id);
        break;
      case 'tool/call': {
        // dsh correlates by callId within a step, ACP needs a session-unique id.
        const tool = describeTool(this.#cwd, data, data.callId + ':' + seq);
        this.#calls.set(data.callId, tool);
        this.#update({ sessionUpdate: 'tool_call', ...tool });
        break;
      }
      case 'tool/result': {
        if (surfaceOp !== 'append') break; // Skip historical compaction replacements.
        const tool = this.#calls.get(data.message.toolCallId);
        if (!tool) break;
        this.#calls.delete(data.message.toolCallId);
        this.#update({ sessionUpdate: 'tool_call_update', toolCallId: tool.toolCallId, ...toolResult(data.message) });
        break;
      }
      case 'turn/end':
        this.#reason = data.reason;
        break;
    }
  }

  async permission({ callId, toolName, reason }) {
    const existing = this.#calls.get(callId);
    // approval/request omits the audit ID in this SDK. The preceding
    // approval/asked event provides it on the same ordered stream.
    const pending = [...this.#approvals.values()].find(item =>
      !item.claimed && item.callId === callId && item.toolName === toolName && item.reason === reason);
    if (!pending || this.signal.aborted || (callId !== undefined && existing?.name !== toolName)) {
      return { outcome: 'cancelled' };
    }
    pending.claimed = true;
    const signal = AbortSignal.any([this.signal, pending.controller.signal]);
    const tool = existing ?? describeTool(this.#cwd, { name: toolName }, randomUUID());
    if (!existing) {
      tool.title = 'Permission for ' + toolName;
      tool.kind = 'other';
      this.#update({ sessionUpdate: 'tool_call', ...tool });
    }
    await this.#updates;
    const outcome = await ask(this.#client, this.#sessionId, tool, reason, signal);
    if (!existing) {
      // Some native approval requests have no model call ID. This card only
      // tracks the decision; it cannot claim the underlying tool ran.
      this.#update({
        sessionUpdate: 'tool_call_update', toolCallId: tool.toolCallId,
        status: outcome === 'allowed-once' ? 'completed' : 'failed',
        content: textContent('Permission decision: ' + outcome),
      });
    }
    return { outcome };
  }

  async finish(runtimeFailed = false) {
    for (const { controller } of this.#approvals.values()) controller.abort();
    this.#approvals.clear();
    for (const tool of this.#calls.values()) {
      this.#update({
        sessionUpdate: 'tool_call_update', toolCallId: tool.toolCallId, status: 'failed',
        content: textContent(this.signal.aborted ? 'Cancelled' : 'Harness stopped before returning a result.'),
      });
    }
    await this.#updates;
    if (this.#failed) throw RequestError.internalError();
    if (this.signal.aborted) return { stopReason: 'cancelled' };
    if (runtimeFailed) throw new RequestError(-32603, 'Harness runtime failed. Start a new session and check the dsh installation.');
    return { stopReason: stop(this.#reason) };
  }
}
