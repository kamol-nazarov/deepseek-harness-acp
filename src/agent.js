import { randomUUID } from 'node:crypto';
import { directory, input } from './input.js';
import { AgentApp, RequestError } from '@agentclientprotocol/sdk';
import { agentProtocolRouter } from '@agentclientprotocol/sdk/experimental/v2';
import { createV2 } from './v2/agent.js';
import pkg from '../package.json' with { type: 'json' };
import { Harness, MODEL } from './harness.js';
import { Turn } from './turn.js';
import { DSH_VERSION, InstallationError, installation } from './installation.js';
import { log } from './log.js';

const configOptions = [{
  id: 'model', category: 'model', type: 'select', name: 'Model',
  currentValue: MODEL, options: [{ value: MODEL, name: 'DeepSeek V4.1 Flash' }],
}];

function createV1() {
  const sessions = new Map();
  const app = new AgentApp();
  let manifest;

  function session(id) {
    const state = sessions.get(id);
    if (!state) throw RequestError.sessionNotFound(id);
    return state;
  }

  app.onRequest('initialize', ({ params }) => {
    if (params.protocolVersion < 1) throw RequestError.unsupportedProtocolVersion(params.protocolVersion, [1]);
    try { manifest = installation(); } catch (error) {
      if (error instanceof InstallationError) throw new RequestError(-32603, error.message);
      throw new RequestError(-32603, 'Install @deepseek-ai/dsh@' + DSH_VERSION + ' globally or set DSH_ACP_ROOT.');
    }
    return {
      protocolVersion: 1,
      agentInfo: { name: pkg.name, title: 'DeepSeek Harness', version: pkg.version },
      authMethods: [],
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        mcpCapabilities: { http: false, sse: false },
        sessionCapabilities: { close: {} },
      },
    };
  });

  app.onRequest('session/new', ({ params }) => {
    if (params.additionalDirectories?.length || params.systemPrompt) {
      throw RequestError.invalidParams(undefined, 'Extra roots and custom system prompts are unsupported.');
    }
    // Complete the lightweight discovery request before a piped client's
    // immediate EOF closes the SDK connection and drops pending replies.
    const cwd = directory(params.cwd);
    const sessionId = randomUUID();
    // T3 creates discovery sessions. Avoid launching a model or creating a
    // durable Harness conversation for a probe that never sends a prompt.
    sessions.set(sessionId, { cwd });
    const response = { sessionId, configOptions };
    if (params.mcpServers?.length) {
      response._meta = { 'deepseek-harness-acp/ignoredMcpServers': params.mcpServers.length };
    }
    return response;
  });

  app.onRequest('session/set_config_option', ({ params }) => {
    session(params.sessionId);
    if (params.configId !== 'model' || params.value !== MODEL) throw RequestError.invalidParams();
    return { configOptions };
  });

  app.onRequest('session/prompt', async ({ params, client, signal }) => {
    const { sessionId } = params;
    const state = session(sessionId);
    if (state.turn) throw RequestError.invalidRequest(undefined, 'A prompt is already running in this session.');
    const content = input(params.prompt);
    signal.throwIfAborted();
    const turn = state.turn = new Turn(client, sessionId, state.cwd);
    const cancel = () => turn.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    const harness = state.harness ??= new Harness(manifest, state.cwd, sessionId);
    let guard;
    const retire = () => {
      sessions.delete(sessionId);
      return harness.close();
    };
    turn.signal.addEventListener('abort', () => {
      guard = setTimeout(retire, 5_000);
    }, { once: true });
    try {
      try {
        await harness.run(turn, content);
      } catch (error) {
        log.error('session/turn-failed', error, { sessionId, protocol: 1 });
        await retire();
        // Such as a billing route that the user has not approved. Other errors stay private.
        if (error instanceof RequestError && !turn.signal.aborted) throw error;
        return await turn.finish(true);
      }
      return await turn.finish();
    } finally {
      clearTimeout(guard);
      signal.removeEventListener('abort', cancel);
      state.turn = undefined;
    }
  });

  app.onNotification('session/cancel', ({ params }) => sessions.get(params.sessionId)?.turn?.cancel());

  async function closeSession(id) {
    const state = sessions.get(id);
    sessions.delete(id);
    state?.turn?.cancel();
    await state?.harness?.close();
    return {};
  }
  app.onRequest('session/close', ({ params }) => closeSession(params.sessionId));

  // Unregistered session modes, plans and terminal methods get -32601.
  return { app, dispose: () => Promise.all([...sessions.keys()].map(closeSession)) };
}

export function connect(stream) {
  const v1 = createV1();
  const v2 = createV2();
  // The protocol router owns its stream reader and exposes only "closed".
  // Abort the input on SIGINT/SIGTERM, including before a version was chosen.
  const stop = new AbortController();
  const readable = stream.readable.pipeThrough(new TransformStream(), { signal: stop.signal });
  const connection = agentProtocolRouter().withV1(v1.app).withV2(v2.app).connect({ readable, writable: stream.writable });
  return {
    close: () => stop.abort(),
    done: connection.closed.then(() => Promise.all([v1.dispose(), v2.dispose()])),
  };
}
