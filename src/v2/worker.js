import { syncTitle } from './admin/title.js';
import { replayPrompts } from './images.js';
import { permissionState } from './permissions.js';
import { presentation } from './presentation.js';
import { installRoots } from './roots.js';
import { installSystemPrompt } from './system-prompt.js';
import { association, installTeamwork, taskSummary, teammateRecord } from './teamwork.js';
import { observeJobs } from './terminals.js';
import { cancelEvidence, cancelRecord } from './tool-cancel.js';

const displayRecord = 'plugin:deepseek-harness-acp/display';

// Filter here, inside the private Harness process. Replay never needs
// request headers, developer messages, synthetic context, or model errors.
// `prompts` holds the direct user prompts, rebuilt from this session's own log.
function historical(event, pluginRecordOf, prompts) {
  const { type, data, surfaceOp, seq } = event;
  if (surfaceOp && surfaceOp !== 'append') return;
  switch (type) {
    case 'user/message': {
      const content = prompts.get(seq);
      if (!content) return;
      return { type, seq, data: { id: data.id, content } };
    }
    case 'assistant/message':
      return { type, seq, data: { message: { content: data.message.content.filter(b =>
        b.type === 'text' || b.type === 'reasoning').map(({ type, text }) => ({ type, text })) } } };
    case 'tool/result': {
      const { isError, toolCallId, content } = data.message;
      return { type, seq, data: { message: { isError, toolCallId, content: content.filter(b => b.type === 'text') },
        ...(data.error && { error: { code: data.error.code } }) } };
    }
    case 'turn/start':
    case 'turn/end':
    case cancelRecord:
      return cancelEvidence(event, pluginRecordOf);
    case 'step/start':
    case 'assistant/attempt':
      return { type, seq, data: {} };
    case 'tool/call':
    case 'todo/write':
      return { type, seq, data };
    case 'team/task':
      return { type, seq, data: { task: taskSummary(data.task) } };
    case 'team/mode':
      return { type, seq, data: { enabled: data.enabled } };
    case teammateRecord: {
      const child = association(pluginRecordOf(event)?.data);
      if (child) return { type: 'acp/teammate', seq, data: child };
      break;
    }
    case 'job/settled': {
      // How a job ended, and why. A client's cancel names its own reason.
      const { jobId, status, detail, toolCall } = data;
      return { type, seq, data: { jobId, status, detail, toolCall: toolCall && { callId: toolCall.callId } } };
    }
    case displayRecord: {
      const record = pluginRecordOf(event);
      if (typeof record?.data?.callId === 'string' &&
          (record.data.diff?.type === 'diff' || record.data.terminal?.exitStatus)) {
        return { type: 'acp/presentation', seq, data: record.data };
      }
      break;
    }
  }
}

export function supplement(scope, events, provider, { appendPluginRecord, pluginRecordOf }, sandbox) {
  observeJobs(scope, events);
  const applySystemPrompt = installSystemPrompt(scope);
  const applyRoots = installRoots(scope);
  const team = installTeamwork(scope, events, sandbox, applySystemPrompt, applyRoots, appendPluginRecord);
  // The client system prompt that each live agent uses, to restore after a refusal.
  const prompts = new WeakMap();
  const registrations = new Map();
  async function mount(servers) {
    const manager = scope.get('mcpManager');
    if (!manager) return servers.length;
    const requested = new Map(servers.map(({ name, entry }) => [name, entry]));
    for (const [name, current] of registrations) {
      if (JSON.stringify(requested.get(name)) !== JSON.stringify(current.entry)) {
        current.dispose();
        registrations.delete(name);
      }
    }
    for (const [name, entry] of requested) {
      if (registrations.has(name)) continue;
      try { registrations.set(name, { entry, dispose: manager.register(name, entry) }); }
      catch { /* A conflicting or invalid registration is unavailable. */ }
    }
    if (!servers.length) return 0;
    await manager.whenSettled(AbortSignal.timeout(10_000));
    const connected = new Set(manager.list().filter(s => s.status.state === 'connected').map(s => s.name));
    return servers.filter(({ name }) => !registrations.has(name) || !connected.has(name)).length;
  }

  // False, with the earlier prompt back in place, when Harness would ignore this one.
  async function usePrompt(agent, systemPrompt) {
    try {
      await applySystemPrompt(agent, systemPrompt);
    } catch {
      await applySystemPrompt(agent, prompts.get(agent));
      return false;
    }
    prompts.set(agent, systemPrompt);
    return true;
  }

  // Applies only the settings that `config` names. Plan mode can change during a
  // turn, so a model change must never send a mode along.
  function settle(agent, { model, thought_level: effort, mode }) {
    const plan = scope.get('planMode');
    if (mode !== undefined && !plan) throw new Error('Missing plan controller');
    if (model !== undefined || effort !== undefined) {
      const current = agent.model.current();
      const next = { model: model ?? current?.model, reasoningEffort: effort ?? current?.reasoningEffort };
      if (next.model !== current?.model || next.reasoningEffort !== current?.reasoningEffort) {
        agent.model.select({ provider, ...next });
      }
    }
    if (mode !== undefined) plan.set(agent, mode === 'plan');
  }

  async function control({ action, sessionId, ...message }) {
    const agent = scope.agents.get(sessionId);
    if (!agent) throw new Error('Inactive session');
    switch (action) {
      case 'interruptTeammate':
        return team.interrupt(message.id, message.runId);
      case 'stopJob':
        return scope.get('jobs')?.kill(message.jobId, agent.id, message.reason ?? 'Cancelled from ACP') === 'requested';
      case 'history': {
        const log = await agent.session.readEvents();
        const prompts = await replayPrompts(log, scope.get('attachments'));
        return log.map(event => historical(event, pluginRecordOf, prompts)).filter(Boolean);
      }
      case 'title':
        return syncTitle(scope.get('sessionTitle'), agent.session, message);
      case 'permissions': {
        const state = permissionState(scope.get('permissionPresets'), agent.session, message.selection);
        // A customized profile can use an unrestricted sandbox without a
        // matching preset. Check the effective mode before admitting a turn.
        const mode = agent.ctx.get('sandboxPolicy')?.resolve({ session: agent.session }).mode;
        if (mode === 'danger-full-access') state.full = true;
        if (message.selection !== undefined) team.limitChildren();
        return state;
      }
      case 'inputModalities': {
        // The provider's own answer. An account can take fewer kinds than the built-in list.
        const info = await scope.get('llm').resolveModelInfo(provider, message.model, AbortSignal.timeout(10_000));
        return info?.inputModalities ?? null;
      }
      case 'configure': {
        const { config = {}, servers, directories = [], systemPrompt } = message;
        // Opening and resuming send the complete setup, which replaces the earlier
        // one. Harness checks the system prompt first, and a refusal changes nothing.
        const complete = Array.isArray(servers);
        if (complete && !await usePrompt(agent, systemPrompt)) return { refused: true };
        settle(agent, config);
        if (!complete) return {};
        // A failure from here on retires this process, which also revokes every grant.
        await applyRoots(agent, directories);
        await team.configure(agent, { directories, systemPrompt });
        return { unavailable: await mount(servers) };
      }
    }
    throw new Error('Unknown control message');
  }

  scope.effect(() => () => {
    for (const item of registrations.values()) item.dispose();
    registrations.clear();
  });

  scope.on('tools/execute', async (exec, next) => {
    const result = await next();
    if (!exec.parent && exec.agent && !result.isError) {
      // The canonical value may contain both entire files. Derive only the
      // public display data while it is live. Never persist those raw values.
      try {
        const detail = presentation(exec.name, result.value);
        if (detail) {
          const { output, ...snapshot } = detail;
          const session = exec.agent.session;
          events.notify('acp/display', { sessionId: session.id, callId: exec.callId, detail });
          // Persist the bounded card alongside its native tool, without
          // duplicating the command's output or adding model context.
          appendPluginRecord(session, displayRecord, { callId: exec.callId, ...snapshot });
        }
      } catch { /* A display failure must not change a completed tool result. */ }
    }
    return result;
  });
  return control;
}
