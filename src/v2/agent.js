import { randomUUID } from 'node:crypto';
import { AgentApp, RequestError } from '@agentclientprotocol/sdk/experimental/v2';
import pkg from '../../package.json' with { type: 'json' };
import { DSH_VERSION, InstallationError, installation } from '../installation.js';
import { directory, fullyQualified } from '../input.js';
import { log } from '../log.js';
import { registerAdmin } from './admin.js';
import { createAuth } from './auth.js';
import { mcpEntries } from './config.js';
import { contentCapabilities } from './content.js';
import { normalizeRoots } from './roots.js';
import { Session } from './session.js';
import { SessionIndex } from './store.js';
import { systemPromptCapabilities, validateSystemPrompt } from './system-prompt.js';

// Check the whole setup before a session is created or claimed. Each resume
// replaces all of it, and a part that the client leaves out means none.
function workspace(params) {
  const cwd = directory(params.cwd);
  return { cwd, setup: {
    servers: mcpEntries(params.mcpServers, cwd),
    additionalDirectories: normalizeRoots(params.additionalDirectories, cwd),
    systemPrompt: validateSystemPrompt(params.systemPrompt),
  } };
}

export function createV2() {
  const app = new AgentApp();
  const account = createAuth(app);
  const sessions = new Map();
  // New sessions whose system prompt Harness is still checking. Nobody knows them yet.
  const starting = new Set();
  let manifest, storage, client, disposed = false;
  let providerProbe = false;
  const index = () => storage ??= new SessionIndex(manifest);
  const active = id => {
    const session = sessions.get(id);
    if (!session || session.closing) throw RequestError.sessionNotFound(id);
    return session;
  };
  const connected = () => {
    if (disposed) throw new RequestError(-32603, 'The connection is closing.');
  };
  function parentOf(id) {
    if (!id || sessions.has(id)) return;
    for (const session of sessions.values()) if (session.teammates.has(id)) return session;
  }

  // The SDK would pass a raw error's message to the client. Keep it private.
  const handle = (method, handler) => app.onRequest(method, async context => {
    try {
      if (parentOf(context.params?.sessionId)) {
        throw RequestError.invalidParams(undefined, 'This teammate is managed through its parent session.');
      }
      return await handler(context);
    }
    catch (error) {
      if (error instanceof RequestError) throw error;
      // The opt-in log keeps what the client must not see.
      log.error('rpc/handler-failed', error, { method, sessionId: context.params?.sessionId });
      throw RequestError.internalError();
    }
  });

  app.onConnect(connection => { client = connection.client; });
  handle('initialize', ({ params }) => {
    try { manifest = installation(); } catch (error) {
      if (error instanceof InstallationError) throw new RequestError(-32603, error.message);
      throw new RequestError(-32603, 'Install @deepseek-ai/dsh@' + DSH_VERSION + ' globally or set DSH_ACP_ROOT.');
    }
    const { auth, authMethods } = account.initialize(manifest, params.capabilities);
    providerProbe = params.info?.name === 't3-code-provider-test';
    return {
      protocolVersion: 2,
      info: { name: pkg.name, title: 'DeepSeek Harness', version: pkg.version },
      capabilities: {
        auth,
        session: {
          prompt: contentCapabilities(), mcp: { stdio: {}, http: {} }, title: {}, delete: {},
          additionalDirectories: {}, systemPrompt: systemPromptCapabilities(),
        },
      },
      authMethods,
    };
  });

  handle('session/new', async ({ params, signal }) => {
    const { cwd, setup } = workspace(params);
    // Discovery stays synchronous unless this client can offer sign-in.
    const admission = account.beforeSession({ cwd, signal });
    if (admission) await admission;
    connected();
    const sessionId = randomUUID();
    const session = new Session({ manifest, client, index, sessionId, cwd, setup });
    if (setup.systemPrompt) {
      // Only Harness can tell whether it would use this prompt, so ask it before
      // the session exists. Discovery without one starts nothing.
      starting.add(session);
      try {
        await session.open();
        connected();
      } catch (error) {
        await session.close();
        throw error;
      } finally {
        starting.delete(session);
      }
    }
    sessions.set(sessionId, session);
    // T3's provider probe discards availableCommands in the setup response
    // and waits five seconds for an update. Only that probe needs a second
    // copy. Queue it after the SDK has written the new-session response.
    if (providerProbe) setImmediate(() => {
      if (!disposed && sessions.get(sessionId) === session && !session.closing) {
        void client.notify('session/update', { sessionId,
          update: { sessionUpdate: 'available_commands_update', availableCommands: [] },
        }).catch(() => {});
      }
    });
    return { sessionId, ...session.options(), availableCommands: [] };
  });

  handle('session/list', ({ params }) => {
    if (params.cwd != null && !fullyQualified(params.cwd)) throw RequestError.invalidParams();
    let cwd = params.cwd;
    if (cwd) {
      // Listing sessions for a since-removed directory is still useful.
      try { cwd = directory(cwd); } catch { /* Keep the supplied absolute path. */ }
    }
    return index().list(cwd, params.cursor, sessions.values());
  });

  handle('session/resume', async ({ params, signal }) => {
    const { sessionId, replayFrom } = params;
    if (replayFrom && replayFrom.type !== 'start') throw RequestError.invalidParams(undefined, 'Unsupported replay cursor.');
    const { cwd, setup } = workspace(params);
    const admission = account.beforeSession({ cwd, signal });
    if (admission) await admission;
    // A closing session can still save itself. Let it finish first.
    while (sessions.get(sessionId)?.closing) await close(sessionId);
    connected();
    const existing = sessions.get(sessionId);
    if (existing) {
      if (existing.cwd !== cwd) throw RequestError.invalidParams(undefined, 'Session workspace differs.');
      return existing.resume(setup, !!replayFrom);
    }
    // Claim, create and register without a pause, so that every later request
    // finds this session.
    const record = index().claim(sessionId, cwd);
    const session = new Session({ manifest, client, index, ...record, recorded: true });
    sessions.set(sessionId, session);
    try {
      return await session.resume(setup, !!replayFrom);
    } catch (error) {
      // Nobody else may find the session locked by a resume that failed.
      await close(sessionId).catch(() => {});
      throw error;
    }
  });

  handle('session/set_config_option', ({ params }) => active(params.sessionId).configure(params));
  handle('session/prompt', ({ params, signal }) => active(params.sessionId).prompt(params, signal));
  app.onNotification('session/cancel', ({ params: { sessionId } }) => {
    const session = sessions.get(sessionId);
    if (session) session.cancel();
    else parentOf(sessionId)?.cancelTeammate(sessionId);
  });
  handle('terminal/cancel', ({ params }) => active(params.sessionId).stopTerminal(params.terminalId));
  handle('tool_call/cancel', ({ params }) => active(params.sessionId).cancelTool(params.toolCallId));

  async function close(id, preserveEmpty = false) {
    const session = sessions.get(id);
    if (!session) return {};
    try {
      await session.close(preserveEmpty);
    } finally {
      if (sessions.get(id) === session) sessions.delete(id);
    }
    return {};
  }

  handle('session/close', ({ params }) => close(params.sessionId, true));
  registerAdmin({ onRequest: handle }, { sessions, index, manifest: () => manifest, close, active });

  return {
    app,
    // Never rejects. Each session releases its claim, even when another fails.
    async dispose() {
      disposed = true;
      const auth = account.dispose().catch(() => {});
      await Promise.allSettled([...starting].map(session => session.close()));
      while (sessions.size) await Promise.allSettled([...sessions.keys()].map(id => close(id)));
      await auth;
      try { storage?.close(); } catch { /* Already closed. */ }
    },
  };
}
