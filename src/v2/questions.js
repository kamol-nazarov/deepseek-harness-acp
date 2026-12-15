// Ordinary ask_user_question calls as ACP v2 form elicitations.
//
// The installed SDK server's question bridge sends each native ask as
// user-question/ask with its own requestId and no tool call id. This module
// turns one ordinary batch into one session-scoped elicitation/create in form
// mode, and the form's content back into the bridge's answer shape. It runs
// only for a client that declared capabilities.elicitation.form, and only for
// a live ask_user_question call of the same session. Plan review keeps its own
// session/request_permission path in turn.js. A question never grants a
// permission, and a form never asks for anything that unlocks access.
import { isDeepStrictEqual } from 'node:util';
import { CreateElicitationResponse } from '@agentclientprotocol/sdk/experimental/v2';

const tool = 'ask_user_question';

// The model's question parameters, as the legacy tool hands them on.
const fields = new Set(['id', 'question', 'header', 'options', 'multiSelect']);

// Form mode must never collect secrets, credentials, sign-in steps or payment
// details. A keyword check can't tell a design question from a request, so it
// refuses both. A URL has no place in a form field either.
const words = new RegExp('\\b(?:' + [
  /pass(?:words?|phrases?|codes?|wd)|secrets?|credentials?|tokens?|jwts?|(?:session|auth)[\s_-]?cookies?/,
  /api[\s_-]?keys?|(?:access|secret|private|ssh|gpg|pgp|signing|encryption|licen[cs]e|product|recovery|master|deploy|session)[\s_-]?keys?/,
  /log(?:in|on)s?|log-(?:in|on)s?|log\s?into|log\s(?:in|on)(?=\s+(?:to|with|using|via|as)\b|\s*[?.!,;:)]|\s*$)|sign[\s_-]?(?:in|on)s?/,
  /(?:auth|authori[sz]ation|verification|security|recovery|backup|one[\s_-]?time|sms)[\s_-]?codes?|one[\s_-]?time[\s_-]?passwords?/,
  /otps?|totp|2fa|mfa|two[\s_-]?factor|pin[\s_-]?(?:codes?|numbers?)|cvv2?|cvc2?/,
  /(?:credit|debit|payment)[\s_-]?cards?|card[\s_-]?numbers?|bank[\s_-]?accounts?|(?:account|routing)[\s_-]?numbers?/,
  /iban|sort[\s_-]?codes?|ssn|social[\s_-]?security|(?:seed|recovery|mnemonic)[\s_-]?phrases?|connection[\s_-]?strings?/,
].map(term => term.source).join('|') + ')\\b', 'i');
const sensitive = [words, /\bPINs?\b/, /\b[a-z][a-z0-9+.-]*:\/\/|\bwww\./i,
  /密码|口令|密钥|秘钥|私钥|令牌|验证码|动态码|登录|登陆|凭证|凭据|助记词|银行卡|信用卡|卡号|身份证/];

// The web UI's own recommendation suffix. It preselects a recommended choice
// and submits its label without the suffix.
const recommendation = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i;

const refuse = reason => { throw new Error('ask_user_question form: ' + reason); };
const filled = value => typeof value === 'string' && value.trim() !== '';
const keyOf = index => 'q' + (index + 1);

// Did this connection's client declare form elicitation? Its validated
// initialize request is the only source. {} or form: null declare nothing.
export async function formsSupported(client) {
  try { return (await client.initialized).request.capabilities?.elicitation?.form != null; }
  catch { return false; }
}

// Plan review, approvals and other prompts carry an intent and stay on their
// own path. A batch without one can only be an ordinary question.
export function ordinary(questions) {
  return Array.isArray(questions) && questions.length > 0 &&
    questions.every(q => q !== null && typeof q === 'object' && !Array.isArray(q) && !('intent' in q));
}

// One batch in the legacy tool's request shape, checked and normalized.
export function readQuestions(questions) {
  if (!ordinary(questions)) refuse('not an ordinary question batch');
  const ids = new Set();
  const asked = questions.map(q => {
    if (Object.keys(q).some(key => !fields.has(key))) refuse('unexpected question field');
    const { id, question, header, options = [], multiSelect = false } = q;
    if (!filled(id) || ids.has(id) || !filled(question)) refuse('question id or text');
    ids.add(id);
    if ((header !== undefined && typeof header !== 'string') || !Array.isArray(options) ||
        typeof multiSelect !== 'boolean') refuse('question shape');
    const labels = new Set();
    const choices = options.map(option => {
      const { label, description } = option ?? {};
      if (!filled(label) || labels.has(label) || (description !== undefined && typeof description !== 'string')) {
        refuse('option shape');
      }
      labels.add(label);
      return { label, ...(filled(description) && { description }) };
    });
    return { id, question, ...(filled(header) && { header }), options: choices, multiSelect };
  });
  const texts = asked.flatMap(q => [q.header ?? '', q.question, ...q.options.flatMap(o => [o.label, o.description ?? ''])]);
  if (texts.some(text => sensitive.some(pattern => pattern.test(text)))) refuse('sensitive or linked content');
  return asked;
}

// The legacy tool copies these parameters from the model's own input.
const fromInput = q => q !== null && typeof q === 'object' ? {
  id: q.id, question: q.question,
  ...(q.header !== undefined && { header: q.header }),
  ...(q.options !== undefined && { options: q.options }),
  ...(q.multi_select !== undefined && { multiSelect: q.multi_select }),
} : q;

function sameBatch(input, asked) {
  try { return isDeepStrictEqual(readQuestions(input.questions.map(fromInput)), asked); }
  catch { return false; }
}

// The bridge names no tool call, so find the live ask_user_question call of
// this session whose input is this very batch. Each call is used once, which
// also keeps parallel identical calls on their own cards. Only the model's
// own ordinary tool can reach the user this way.
const claims = new WeakMap();

export function claimCall(transcript, asked) {
  const live = transcript.snapshot().filter(row => row?.sessionUpdate === 'tool_call_update' &&
    row.name === tool && ['pending', 'in_progress'].includes(row.status));
  const ids = new Set(live.map(row => row.toolCallId));
  const claimed = claims.get(transcript) ?? new Set();
  for (const id of claimed) if (!ids.has(id)) claimed.delete(id);
  claims.set(transcript, claimed);
  const row = live.find(row => !claimed.has(row.toolCallId) && sameBatch(row.rawInput, asked));
  if (row) claimed.add(row.toolCallId);
  return row?.toolCallId;
}

// One optional field per question: a single choice (oneOf), a multiple choice
// (array of anyOf) or free text. A question with choices also gets an optional
// q<N>_other text field for the user's own answer. Nothing is required, so a
// blank question is a skip, as in the native card.
export function questionForm(asked) {
  const properties = {};
  asked.forEach((q, index) => {
    const key = keyOf(index);
    const title = q.header ?? (asked.length > 1 ? 'Question ' + (index + 1) : 'Question');
    if (!q.options.length) {
      properties[key] = { type: 'string', title, description: q.question };
      return;
    }
    const choices = q.options.map(({ label, description }) => ({
      const: label, title: label, ...(description && { description }),
    }));
    const labels = q.options.map(o => o.label);
    if (q.multiSelect) {
      const picked = labels.filter(label => recommendation.test(label));
      properties[key] = { type: 'array', title, description: q.question,
        items: { anyOf: choices }, ...(picked.length && { default: picked }) };
    } else {
      properties[key] = { type: 'string', title, description: q.question,
        oneOf: choices, ...(recommendation.test(labels[0]) && { default: labels[0] }) };
    }
    properties[key + '_other'] = { type: 'string', title: 'Other',
      description: q.multiSelect ? 'Your own answer, added to any choices.' : 'Your own answer instead of a choice.' };
  });
  return {
    message: asked.length === 1 ? 'The agent has a question for you.' : `The agent has ${asked.length} questions for you.`,
    requestedSchema: { type: 'object', properties },
  };
}

// The label without its recommendation suffix, unless another option uses it.
function submitted(labels, label) {
  const stripped = label.replace(recommendation, '');
  return labels.includes(stripped) ? label : stripped;
}

const blank = value => value === undefined || value === null;

function text(value) {
  if (blank(value)) return;
  if (typeof value !== 'string') refuse('answer is not text');
  return value.trim() || undefined;
}

function answer(q, value, other) {
  if (!q.options.length) {
    const custom = text(value);
    return { id: q.id, selected: [], ...(custom && { custom }) };
  }
  const labels = q.options.map(o => o.label);
  const custom = text(other);
  let picked;
  if (q.multiSelect) {
    if (blank(value)) picked = [];
    else if (Array.isArray(value) && new Set(value).size === value.length && value.every(v => labels.includes(v))) {
      picked = labels.filter(label => value.includes(label));
    } else refuse('unknown choices');
  } else if (blank(value) || value === '') picked = [];
  else if (labels.includes(value)) picked = [value];
  else refuse('unknown choice');
  // As in the native card: custom text replaces a single choice, and adds to
  // a multiple choice. Empty selected without custom text is a skip.
  const selected = custom && !q.multiSelect ? [] : picked.map(label => submitted(labels, label));
  return { id: q.id, selected, ...(custom && { custom }) };
}

// The bridge's answer for one elicitation response. Decline, cancel and any
// unknown action dismiss the batch. Content is checked against the form.
export function questionAnswers(asked, response) {
  if (CreateElicitationResponse.isAccept(response)) {
    const content = response.content ?? {};
    const keys = new Set(asked.flatMap((q, index) =>
      q.options.length ? [keyOf(index), keyOf(index) + '_other'] : [keyOf(index)]));
    if (Object.keys(content).some(key => !keys.has(key))) refuse('unknown answer field');
    const value = key => Object.hasOwn(content, key) ? content[key] : undefined;
    return { answers: asked.map((q, index) => answer(q, value(keyOf(index)), value(keyOf(index) + '_other'))) };
  }
  if (CreateElicitationResponse.isDecline(response) || CreateElicitationResponse.isCancel(response) ||
      CreateElicitationResponse.isCustom(response)) return { cancelled: true };
  refuse('malformed response');
}

// Ask one ordinary batch. hold(wait) reports requires_action while wait()
// runs. A refusal throws before that; the bridge then reports an error to the
// model instead of a dismissal. Once signal aborts, the SDK sends
// $/cancel_request and a late answer is never used.
export async function askQuestions(session, questions, signal, hold) {
  if (!await formsSupported(session.client)) refuse('the client did not declare form elicitation');
  const asked = readQuestions(questions);
  const toolCallId = claimCall(session.transcript, asked);
  if (!toolCallId) refuse('no live ask_user_question call has this batch');
  const { message, requestedSchema } = questionForm(asked);
  if (signal.aborted) return { cancelled: true };
  return hold(async () => {
    await session.drain();
    if (signal.aborted) return { cancelled: true };
    let response;
    try {
      response = await session.client.request('elicitation/create', {
        sessionId: session.sessionId, toolCallId, mode: 'form', message, requestedSchema,
      }, { cancellationSignal: signal, stopWaitingOnCancel: true });
    } catch {
      if (signal.aborted) return { cancelled: true };
      refuse('the client could not show the form');
    }
    if (signal.aborted) return { cancelled: true };
    return questionAnswers(asked, response);
  });
}
