import { RequestError } from '@agentclientprotocol/sdk';
import { options } from '../tools.js';
import { PromptTurn, stop } from '../turn.js';
import { askQuestions, ordinary } from './questions.js';

const reviews = [
  { optionId: 'approve-plan', name: 'Approve and begin implementation', kind: 'allow_once' },
  { optionId: 'keep-planning', name: 'Keep planning', kind: 'reject_once' },
];

export class V2Turn extends PromptTurn {
  #session;
  #finished = false;
  #approvals = new Map();
  #questions = new Map();
  #waiting = 0;
  #reason;
  // For a cancelled turn, replay must know which tool results were already
  // visible when the client stopped it. The worker stores just this position.
  seen = -1;

  constructor(session, submission) {
    super(id => session.insert(submission, id));
    this.#session = session;
  }

  event(method, params) {
    const { transcript } = this.#session;
    if (method === 'acp/delta') {
      if (!this.signal.aborted) transcript.delta(params.type === 'reasoning-delta' ? 'reasoning' : 'text', params.text);
      return;
    }
    if (method === 'acp/dispatch') return transcript.dispatch(params.callId);
    if (method === 'acp/team') return this.#session.teammates.event(params);
    if (method === 'acp/display') return transcript.display(params.callId, params.detail);
    if (method === 'user-question.cancelled') {
      this.#questions.get(params.requestId)?.abort();
      return;
    }
    if (method !== 'session.event') return;
    if (!this.signal.aborted) this.seen = params.event.seq;
    const { data, type, surfaceOp } = params.event;
    switch (type) {
      case 'user/message':
        this.userMessage(data, surfaceOp);
        break;
      case 'approval/asked':
        this.#approvals.set(data.id, { ...data, controller: new AbortController() });
        break;
      case 'approval/decided':
        this.#approvals.get(data.id)?.controller.abort();
        this.#approvals.delete(data.id);
        break;
      case 'plan/mode':
        this.#session.modeChanged(data.active);
        break;
      case 'turn/end':
        this.#reason = data.reason;
        break;
      default:
        transcript.event(params.event, this.signal.aborted);
    }
  }

  async #ask(tool, title, description, choices, controller) {
    const signal = AbortSignal.any([this.signal, controller.signal]);
    if (signal.aborted) return;
    const session = this.#session;
    return this.#hold(async () => {
      await session.drain();
      if (signal.aborted) return;
      const { outcome } = await session.client.request('session/request_permission', {
        sessionId: session.sessionId, title, description, options: choices,
        // T3 prefers the subject's title. For plan review, this must be the
        // native question rather than the internal name of the tool.
        ...(tool && { subject: { type: 'tool_call', toolCall: { ...tool, title } } }),
      }, { cancellationSignal: signal, stopWaitingOnCancel: true });
      if (!signal.aborted && outcome.outcome === 'selected') {
        return choices.find(o => o.optionId === outcome.optionId)?.kind;
      }
    }).catch(() => undefined); // Unavailable or invalid decisions grant nothing.
  }

  async permission({ callId, toolName, reason }) {
    const tool = this.#session.transcript.call(callId);
    const pending = [...this.#approvals.values()].find(a =>
      !a.claimed && a.callId === callId && a.toolName === toolName && a.reason === reason);
    if (!pending || (callId !== undefined && tool?.name !== toolName)) return { outcome: 'cancelled' };
    pending.claimed = true;
    if (reason && !this.signal.aborted) this.#session.sandboxNotice(reason);
    const kind = await this.#ask(tool, tool?.title ?? 'Permission for ' + toolName, reason, options, pending.controller);
    return { outcome: kind === 'allow_once' ? 'allowed-once' : kind === 'reject_once' ? 'rejected' : 'cancelled' };
  }

  // The client's permission policy is independent of the Harness preset.
  // Give it a veto before submitting any unrestricted turn, even on resume.
  async confirmFullAccess() {
    const kind = await this.#ask(undefined, 'Allow Harness full access for this turn?',
      'Harness can run commands and change files outside the workspace without further sandbox approval.',
      options, new AbortController());
    if (this.signal.aborted) throw RequestError.requestCancelled();
    if (kind !== 'allow_once') throw RequestError.invalidRequest(undefined,
      'Full access was not approved. Select Read-only or Workspace write under Harness permissions.');
  }

  // Reports requires_action while any prompt of this turn waits for the user.
  async #hold(wait) {
    if (this.#finished) return;
    if (++this.#waiting === 1) this.#session.state('requires_action');
    try { return await wait(); }
    finally {
      if (--this.#waiting === 0 && !this.#finished && !this.signal.aborted && !this.#reason) {
        this.#session.state('running');
      }
    }
  }

  // An ordinary ask_user_question batch becomes a form elicitation. A batch
  // with an intent, such as plan review, never takes this path.
  async #ordinary(questions, requestId) {
    const controller = new AbortController();
    this.#questions.set(requestId, controller);
    try {
      return await askQuestions(this.#session, questions,
        AbortSignal.any([this.signal, controller.signal]), wait => this.#hold(wait));
    } finally {
      this.#questions.delete(requestId);
    }
  }

  async question({ questions, requestId }) {
    if (ordinary(questions)) return this.#ordinary(questions, requestId);
    const question = questions[0];
    const intent = question?.intent;
    const tool = this.#session.transcript.call(intent?.callId);
    if (questions.length !== 1 || intent?.kind !== 'plan-review' || tool?.name !== 'exit_plan_mode' ||
        question.options.length !== 2 || !question.options.some(o => o.label === intent.approve)) {
      return { cancelled: true };
    }
    const controller = new AbortController();
    this.#questions.set(requestId, controller);
    try {
      const kind = await this.#ask(tool, question.question, question.detail, reviews, controller);
      if (!kind) return { cancelled: true };
      const label = kind === 'allow_once' ? intent.approve : question.options.find(o => o.label !== intent.approve)?.label;
      if (!label) return { cancelled: true };
      return { answers: [{ id: question.id, selected: [label] }] };
    } finally {
      this.#questions.delete(requestId);
    }
  }

  // `failure` is a RequestError meant for the client, or any other truthy value
  // for a failure whose details stay private.
  finish(failure) {
    this.#finished = true;
    for (const { controller } of this.#approvals.values()) controller.abort();
    for (const controller of this.#questions.values()) controller.abort();
    this.#session.transcript.finish(this.signal.aborted);
    if (this.signal.aborted) return { stopReason: 'cancelled' };
    try {
      if (failure instanceof RequestError) throw failure;
      if (failure || !this.inserted) {
        throw new RequestError(-32603, 'Harness could not finish the turn. Check the installed runtime and model configuration.');
      }
      return { stopReason: stop(this.#reason) };
    } catch (error) {
      const { code, message } = error instanceof RequestError ? error : RequestError.internalError();
      return { stopReason: 'error', error: { code, message } };
    }
  }
}
