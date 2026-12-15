// The real handlers and index behind a real ACP v2 connection. Tests supply the
// active sessions, so they decide when one closes and what it still saves.
import { AgentApp, ClientApp, RequestError } from '@agentclientprotocol/sdk/experimental/v2';
import { installation } from '../src/installation.js';
import { registerAdmin } from '../src/v2/admin.js';

export async function admin(t, index) {
  const app = new AgentApp();
  const sessions = new Map();
  app.onRequest('initialize', () => ({ protocolVersion: 2, info: { name: 'admin-fixture', version: 'test' },
    capabilities: { session: { title: {}, delete: {} } }, authMethods: [] }));

  // Same contract as the helpers in src/v2/agent.js.
  const active = id => {
    const session = sessions.get(id);
    if (!session || session.closing) throw RequestError.sessionNotFound(id);
    return session;
  };
  const close = async id => {
    const session = sessions.get(id);
    if (session) {
      await session.close();
      if (sessions.get(id) === session) sessions.delete(id);
    }
    return {};
  };
  registerAdmin(app, { sessions, index: () => index, manifest: installation, close, active });

  const a = new TransformStream();
  const b = new TransformStream();
  const agent = app.connect({ readable: a.readable, writable: b.writable });
  const client = new ClientApp().connect({ readable: b.readable, writable: a.writable });
  t.after(async () => {
    client.close();
    agent.close();
    await Promise.all([client.closed, agent.closed]);
  });
  const request = (method, params) => client.agent.request(method, params);
  await request('initialize', { protocolVersion: 2, info: { name: 'sdk-client', version: 'test' }, capabilities: {} });
  return { close, request, sessions };
}
