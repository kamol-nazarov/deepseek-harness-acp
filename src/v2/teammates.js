import { fullyQualified } from '../input.js';

function outcome(stop) {
  const stopReason = new Map([
    ['completed', 'end_turn'], ['aborted', 'cancelled'], ['refusal', 'refusal'], ['max-tokens', 'max_tokens'],
  ]).get(stop);
  return stopReason ? { state: 'idle', stopReason } : {
    state: 'idle', stopReason: 'error', error: { code: -32603, message: 'Harness could not finish the delegated task.' },
  };
}

function announcement(child, state, current = false) {
  const { parent, id, name, cwd } = child;
  return { sessionId: parent, update: { sessionUpdate: 'subagent_update', sessionId: id, title: name, cwd,
    capabilities: current && child.runId ? { cancel: {} } : {}, ...(state && { state }) } };
}

// One root session owns the tree. Keep assignments, final answers and states
// attributed to their native session. Only the board belongs to the lead.
export class Teammates {
  #root;
  #emit;
  #children = new Map();

  constructor(root, emit) {
    this.#root = root;
    this.#emit = emit;
  }

  has(id) { return this.#children.has(id); }
  running(id) { return this.#children.get(id)?.runId; }

  #register({ id, parent, name, cwd }) {
    if (!id || id === this.#root || !fullyQualified(cwd)) return;
    if (parent !== this.#root && !this.has(parent)) return;
    const previous = this.#children.get(id);
    if (previous && previous.parent !== parent) return;
    const child = { id, parent, name, cwd };
    this.#children.set(id, child);
    return child;
  }

  #notify(sessionId, update) { this.#emit({ sessionId, update }); }

  #settle(child, state) {
    child.state = state;
    child.runId = undefined;
    this.#notify(child.id, { sessionUpdate: 'state_update', ...state });
    this.#emit(announcement(child, state, true));
  }

  event(data) {
    const { id, runId, assignment, messageId, answer, stop } = data;
    if (!assignment && !stop) {
      const child = this.#register(data);
      if (!child) return;
      child.runId = runId;
      child.state = { state: 'running' };
      this.#emit(announcement(child, child.state, true));
      this.#notify(id, { sessionUpdate: 'state_update', ...child.state });
      return;
    }
    const child = this.#children.get(id);
    if (!child || child.runId !== runId) return;
    if (assignment) {
      this.#notify(id, { sessionUpdate: 'session_message', senderSessionId: child.parent,
        recipientSessionId: id, messageId, content: [{ type: 'text', text: assignment }] });
      return;
    }
    if (answer) this.#notify(id, { sessionUpdate: 'agent_message',
      messageId: 'reply-' + runId, content: [{ type: 'text', text: answer }] });
    this.#settle(child, outcome(stop));
  }

  // session/wait covers the whole native tree. A crash can omit the final
  // events. Never present an unobserved result as a success.
  finish(cancelled) {
    for (const child of this.#children.values()) {
      if (child.runId) this.#settle(child, cancelled ? outcome('aborted') : { state: 'unknown' });
    }
  }

  restore(events) {
    for (const { type, data } of events) {
      if (type !== 'acp/teammate') continue;
      const child = this.#register(data);
      if (child && data.stop) child.historical = outcome(data.stop);
    }
  }

  // The native lead log records associations and outcomes, never a second
  // copy of the child's conversation. Each announced session has its own
  // replay boundary. Only fresh state follows the parent's boundary.
  snapshot(replay) {
    const children = [...this.#children.values()];
    const history = replay ? [
      ...children.map(c => announcement(c, c.state ?? c.historical)),
      ...children.toReversed().map(c => ({ sessionId: c.id, update: { sessionUpdate: 'replay_complete' } })),
    ] : [];
    const current = children.flatMap(c => {
      if (!c.state && replay) return [];
      return [announcement(c, c.state, true),
        ...(c.state ? [{ sessionId: c.id, update: { sessionUpdate: 'state_update', ...c.state } }] : [])];
    });
    return { history, current };
  }
}
