// tool_call/cancel and terminal/cancel kill the same Harness job. Harness logs
// the reason with a job that a kill ended, so this text tells the two apart
// after a restart. The model also reads it in the tool's result.
export const cancelReason = 'tool call cancelled by the user';

// Find the tool/call events whose command a client cancelled. Harness logs a
// job as killed only if the kill came before the command's own exit. That
// record can follow the call's result, when the tool stopped waiting first.
export function cancelledCalls(events) {
  const calls = new Map();
  const cancelled = new Set();
  for (const { type, seq, data } of events) {
    if (type === 'tool/call') calls.set(data.callId, seq);
    if (type === 'job/settled' && data.status === 'killed' && data.detail?.endsWith(cancelReason)) {
      cancelled.add(calls.get(data.toolCall?.callId));
    }
  }
  return cancelled;
}

// session/cancel ends a whole turn. Live, a call whose result fails once the
// turn is cancelled shows as cancelled. Harness's log doesn't say when the
// client cancelled: a prompt the client dismissed just before its cancel leaves
// the same events as one it dismissed long before. So the worker records the
// sequence number of the last event the client had received at that moment.
export const cancelRecord = 'plugin:deepseek-harness-acp/cancel';

// The codes Harness 0.3.0-rc.2 gives a call that its caller's abort ended.
// A turn without the record, such as one from an earlier version, uses these.
const aborted = new Set(['ABORTED', 'ABORTED_BEFORE_DISPATCH', 'ASK_ABORTED', 'FS_ABORTED',
  'SEARCH_ABORTED', 'SESSION_QUERY_ABORTED', 'WEB_ABORTED']);

// The user rejected the call. It stays failed, even if a cancel overtakes its result.
const rejections = new Set(['APPROVAL_REJECTED', 'SANDBOX_ESCALATION_REJECTED']);
export const rejected = result => rejections.has(result.error?.code);

// Runs in the worker once Harness has the cancel. The turn can already have
// ended by itself, so the record may follow its end. A failed write must not
// stop the cancel.
export function recordCancel(agent, seen, appendPluginRecord) {
  if (!agent || !Number.isSafeInteger(seen)) return;
  try { appendPluginRecord(agent.session, cancelRecord, { seen }); }
  catch { /* Replay falls back to Harness's own codes. */ }
}

// Runs in the worker for history. Keeps what replay needs from a turn's start
// and end and from the record, and never a model error.
export function cancelEvidence(event, pluginRecordOf) {
  const { type, seq, data } = event;
  if (type === 'turn/start') return { type, seq, data: {} };
  if (type === 'turn/end') {
    const { kind, reason } = data?.reason ?? {};
    return { type, seq, data: { cancelled: kind === 'aborted' && reason?.kind === 'user' } };
  }
  if (type !== cancelRecord) return;
  const seen = pluginRecordOf(event)?.data?.seen;
  if (Number.isSafeInteger(seen)) return { type: 'acp/cancel', seq, data: { seen } };
}

// Find the tool/result events that reached the client after it cancelled their
// turn. A record can follow its turn's end, so a turn is settled when the next
// one starts. Without the record, take the results that Harness ended with an
// abort in the last step of a turn the user cancelled. A cancel ends the turn
// in the step it interrupts, so an earlier step holds no result that it aborted.
export function cancelledResults(events) {
  const cancelled = new Set();
  let results = [];
  let step = [];
  let seen;
  let userCancelled = false;
  const settle = () => {
    if (seen !== undefined) {
      for (const seq of results) if (seq > seen) cancelled.add(seq);
    } else if (userCancelled) {
      for (const seq of step) cancelled.add(seq);
    }
    results = [];
    step = [];
    seen = undefined;
    userCancelled = false;
  };
  for (const { type, seq, data } of events) {
    if (type === 'turn/start') settle();
    if (type === 'acp/cancel') seen = Math.min(seen ?? Infinity, data.seen);
    if (type === 'step/start') step = [];
    if (type === 'tool/result') {
      results.push(seq);
      if (data.message.isError && aborted.has(data.error?.code)) step.push(seq);
    }
    if (type === 'turn/end') userCancelled = data.cancelled;
  }
  settle();
  return cancelled;
}
