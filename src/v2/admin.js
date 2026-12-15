import { RequestError } from '@agentclientprotocol/sdk';
import { normalizeTitle } from './admin/title.js';

// Both methods also take sessions that are not active here, which clients find
// through session/list. The index refuses one that another connection has open.
export function registerAdmin(app, { sessions, index, manifest, close, active }) {
  app.onRequest('session/set_title', async ({ params }) => {
    const { sessionId } = params;
    const title = normalizeTitle(manifest(), params.title);
    if (!title) throw RequestError.invalidParams(undefined, 'A session title needs visible text.');
    // Closing can still save the session. Let it finish, then rename the stored row.
    while (sessions.get(sessionId)?.closing) await close(sessionId);
    if (sessions.has(sessionId)) return { title: await active(sessionId).setTitle(title) };
    index().rename(sessionId, title);
    return { title };
  });

  app.onRequest('session/delete', async ({ params: { sessionId } }) => {
    // ACP has running work stop first, exactly as session/close stops it. Nothing
    // may be awaited between the last check and the delete.
    while (sessions.has(sessionId)) await close(sessionId);
    index().delete(sessionId);
    return {};
  });
}
