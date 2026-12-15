import { describeTool, textContent, toolResult } from '../tools.js';
import { restoreContent } from './content.js';
import { DisplayTerminal } from './terminals.js';
import { taskSummary } from './teamwork.js';
import { cancelledCalls, cancelledResults, cancelReason, rejected } from './tool-cancel.js';

// Keep whole, immutable entities for a live reattach. A cold resume feeds the
// same projection with committed Harness events only. No replay dispatches a
// tool, reopens a permission prompt, or restores a historical running state.
export class Transcript {
  #rows = new Map();
  #calls = new Map();
  #tasks = new Map();
  #team = false;
  #jobs = new Map();
  #cancelled = new Set();
  #changed;
  #step;
  #streamed = new Set();
  #emit;
  #cwd;

  constructor(cwd, emit, changed = () => {}) {
    this.#cwd = cwd;
    this.#emit = emit;
    this.#changed = changed;
  }

  restore(events, links) {
    const silent = new Transcript(this.#cwd, () => {});
    silent.#cancelled = cancelledCalls(events);
    const stopped = cancelledResults(events);
    for (const event of events) {
      if (event.type === 'user/message') {
        // The worker sends one block per native block, with stored pictures. The
        // saved layout turns links and embedded resources back into their blocks.
        silent.user(event.data.id, restoreContent(event.data.content, links.get(event.data.id)));
      } else silent.event(event, stopped.has(event.seq));
    }
    silent.finish(true);
    this.#rows = silent.#rows;
    this.#tasks = silent.#tasks;
    this.#team = silent.#team;
  }

  snapshot() {
    return [...this.#rows.values()].map(row => row instanceof DisplayTerminal ? row.snapshot() : row);
  }

  background() {
    return [...this.#jobs.values()].filter(term => term.background).map(term => term.reference);
  }

  backgroundSnapshot() {
    return [...this.#jobs.values()].filter(term => term.background).map(term => term.snapshot());
  }

  liveJob(terminalId) {
    return [...this.#jobs.values()].find(term => term.terminalId === terminalId)?.jobId;
  }

  retire() {
    for (const jobId of this.#jobs.keys()) this.job({ jobId, exitStatus: {} });
  }

  job({ jobId, data, exitStatus }) {
    const term = this.#jobs.get(jobId);
    if (!term) return;
    if (data) term.output(data);
    if (exitStatus) {
      this.#jobs.delete(jobId);
      term.complete(exitStatus);
      if (term.background) this.#changed();
      const call = this.#running(jobId);
      if (call?.tool.capabilities) this.#patch(call, { capabilities: null });
    }
  }

  #running(jobId) {
    return [...this.#calls.values()].find(({ terminal }) => terminal?.jobId === jobId);
  }

  // Stop one command for tool_call/cancel. Its turn and all other jobs go on.
  // stop(jobId, reason) resolves true once Harness accepts the kill. A false
  // result means the call is unknown, final or can't be cancelled by itself.
  async cancelTool(toolCallId, stop) {
    const call = [...this.#calls.values()].find(({ tool }) => tool.toolCallId === toolCallId);
    if (!call?.tool.capabilities) return false;
    // The call's result can overtake the reply, so count the request first.
    call.stops++;
    try {
      if (await stop(call.terminal.jobId, cancelReason)) return true;
    } catch { /* The worker is gone or no longer has this job. */ }
    call.stops--;
    return false;
  }

  // An accepted kill can still lose to the command's own exit. Harness settles
  // the job before the result, unless the tool's timeout ended the wait first.
  #stopped({ stops, killed }) { return stops > 0 && killed !== false; }

  user(messageId, content) {
    const update = { sessionUpdate: 'user_message', messageId, content };
    this.#rows.set('user:' + messageId, update);
    this.#emit(update);
  }

  delta(type, text) {
    if (!text) return;
    const kind = type === 'reasoning' ? 'agent_thought' : 'agent_message';
    const messageId = kind + ':' + this.#step;
    this.#streamed.add(type);
    const previous = this.#rows.get(messageId)?.content[0].text ?? '';
    this.#rows.set(messageId, { sessionUpdate: kind, messageId,
      content: [{ type: 'text', text: previous + text }] });
    this.#emit({ sessionUpdate: kind + '_chunk', messageId, content: { type: 'text', text } });
  }

  call(callId) { return this.#calls.get(callId)?.tool; }

  dispatch(callId) {
    const call = this.#calls.get(callId);
    if (call && call.tool.status === 'pending') this.#patch(call, { status: 'in_progress' });
  }

  #patch(call, patch) {
    call.tool = { ...call.tool, ...patch };
    const { toolCallId } = call.tool;
    this.#rows.set('call:' + toolCallId, { sessionUpdate: 'tool_call_update', ...call.tool });
    this.#emit({ sessionUpdate: 'tool_call_update', toolCallId, ...patch });
  }

  // Also clears a cancel control that a client kept from before a restart.
  #end(call, patch) {
    this.#patch(call, call.tool.kind === 'execute' ? { ...patch, capabilities: null } : patch);
  }

  display(callId, detail) {
    const call = this.#calls.get(callId);
    if (call) call.detail = detail;
  }

  #terminal(call, jobId) {
    const term = call.terminal = new DisplayTerminal(call.tool, this.#cwd, jobId, this.#emit);
    if (jobId) this.#jobs.set(jobId, term);
    this.#rows.set(term.terminalId, term);
    // ACP accepts either order. T3 associates terminals only from a tool
    // update's content array and creates a separate card for an unlinked ID.
    this.#patch(call, { content: [term.reference] });
    term.start();
    return term;
  }

  #result(message, cancelled) {
    const call = this.#calls.get(message.toolCallId);
    if (!call) return;
    this.#calls.delete(message.toolCallId);
    const { content, rawOutput, status } = toolResult(message);
    const { toolCallId } = call.tool;
    if (call.detail?.diff) content.push(call.detail.diff);
    const terminal = call.detail?.terminal;
    if (terminal || call.terminal) {
      const term = call.terminal ?? this.#terminal(call);
      if (terminal?.detached && term.jobId && !term.exited) {
        term.background = true;
        this.#changed();
      } else {
        term.complete(terminal?.exitStatus ?? {}, call.detail?.output ?? rawOutput, terminal?.cwd);
        this.#jobs.delete(term.jobId);
      }
      if (terminal && !terminal.detached) content.length = 0;
    }
    for (const item of content) {
      this.#emit({ sessionUpdate: 'tool_call_content_chunk', toolCallId, content: item });
    }
    // The final status doesn't replace the chunks. Replay uses a complete
    // replacement array, including [] for a call with no displayable output.
    call.tool = { ...call.tool, content: [...(call.tool.content ?? []), ...content] };
    const failed = call.detail?.partial || call.detail?.failed || status === 'failed';
    const stopped = this.#stopped(call) || (failed && cancelled);
    this.#end(call, { status: stopped ? 'cancelled' : failed ? 'failed' : status, rawOutput });
  }

  event({ type, data, surfaceOp, seq }, cancelled = false) {
    if (surfaceOp && surfaceOp !== 'append') return;
    switch (type) {
      case 'step/start':
      case 'assistant/attempt':
        this.#step = seq;
        this.#streamed.clear();
        break;
      case 'assistant/message': {
        const streamed = new Set(this.#streamed);
        for (const block of data.message.content) {
          if (['text', 'reasoning'].includes(block.type) && !streamed.has(block.type)) {
            this.delta(block.type, block.text);
          }
        }
        break;
      }
      case 'tool/call': {
        const tool = describeTool(this.#cwd, data, data.callId + ':' + seq);
        const call = { tool, stops: this.#cancelled.has(seq) ? 1 : 0 };
        this.#calls.set(data.callId, call);
        this.#patch(call, tool);
        if (tool.name === 'exit_plan_mode' && typeof tool.rawInput.plan === 'string') {
          this.#plan({ type: 'markdown', planId: 'review:' + seq, content: tool.rawInput.plan });
        }
        break;
      }
      case 'acp/presentation': {
        const call = this.#calls.get(data.callId);
        if (call && !call.detail) this.display(data.callId, data);
        break;
      }
      case 'job/registered': {
        const call = this.#calls.get(data.toolCall?.callId);
        if (call?.tool.kind === 'execute' && call.tool.name === data.kind && !call.terminal) {
          this.#terminal(call, data.jobId);
          // A background start returns at once. Its terminal has its own control.
          if (!call.tool.rawInput.run_in_background) this.#patch(call, { capabilities: { cancel: {} } });
        }
        break;
      }
      case 'job/settled': {
        const call = this.#running(data.jobId);
        if (call) call.killed = data.status === 'killed';
        break;
      }
      case 'tool/result':
        this.#result(data.message, cancelled && !rejected(data));
        break;
      case 'team/mode':
        this.showTeam(data.enabled);
        break;
      case 'team/task': {
        const task = taskSummary(data.task);
        if (task.status === 'deleted') this.#tasks.delete(task.id);
        else this.#tasks.set(task.id, task);
        this.showTeam(this.#team);
        break;
      }
      case 'todo/write':
        if (data.todos.length) {
          this.#plan({ type: 'items', planId: 'todos',
            entries: data.todos.map(({ content, status }) => ({ content, status, priority: 'medium' })) });
        } else {
          this.#rows.delete('plan:todos');
          this.#emit({ sessionUpdate: 'plan_removed', planId: 'todos' });
        }
        break;
    }
  }

  // Replacing the SDK worker restored the board silently. The connected
  // client still needs the visibility change, including an explicit removal.
  showTeam(enabled, switched = false) {
    this.#team = enabled;
    if (enabled && this.#tasks.size) {
      this.#plan({ type: 'items', planId: 'team', entries: [...this.#tasks.values()].map(task => ({
        content: task.ownerName ? task.ownerName + ' · ' + task.subject : task.subject,
        status: task.status, priority: 'medium',
      })) });
    } else if (this.#rows.delete('plan:team') || (switched && !enabled && this.#tasks.size)) {
      this.#emit({ sessionUpdate: 'plan_removed', planId: 'team' });
    }
  }

  #plan(plan) {
    const update = { sessionUpdate: 'plan_update', plan };
    this.#rows.set('plan:' + plan.planId, update);
    this.#emit(update);
  }

  finish(cancelled) {
    for (const call of this.#calls.values()) {
      if (call.terminal) this.job({ jobId: call.terminal.jobId, exitStatus: {} });
      const stopped = cancelled || this.#stopped(call);
      this.#end(call, { status: stopped ? 'cancelled' : 'failed',
        content: textContent(stopped ? 'Cancelled' : 'Harness stopped before returning a result.') });
    }
    this.#calls.clear();
  }
}
