import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { root, start } from './client.js';
import { updates } from './v2-client.js';

// Harness can always write to the workspace, /tmp and TEMP, which client.js puts
// in the test's own folder. An extra root only means something outside of those.
// Physical, like every path the adapter reports (macOS links /var/tmp to /private/var/tmp).
const outside = process.platform === 'win32' ? root : realpathSync('/var/tmp');

// v2-client.js binds one default session to each connection. These features need
// setup parameters, several sessions per connection and restarts in one DSH_HOME.
export function features(t) {
  const clients = [];
  const folders = [];
  // Registered before the first start(), so it runs before client.js removes a
  // folder that another process still uses. A hook that fails skips later ones.
  t.after(async () => {
    const stopped = await Promise.allSettled(clients.map(client => client.shutdown()));
    for (const folder of folders) await rm(folder, { recursive: true, force: true, maxRetries: 3 });
    for (const { reason } of stopped) if (reason) throw reason;
  });
  return {
    // Pass an earlier client to start a new process on its home and workspace.
    async connect(earlier) {
      const client = await start(t, 2, [], earlier?.dir, false);
      clients.push(client);
      if (!earlier) folders.push(client.dir);
      return connection(client);
    },

    // New folders for extra roots, in their native spelling.
    async directories(...names) {
      await mkdir(outside, { recursive: true });
      const parent = await mkdtemp(join(outside, 'features-'));
      folders.push(parent);
      for (const name of names) await mkdir(join(parent, name));
      return names.map(name => realpathSync.native(join(parent, name)));
    },
  };
}

function connection(client) {
  const { cwd, home, init, next, send } = client;
  const received = [];
  let lastId = 1;

  async function collect(done, onPermission) {
    const frames = [];
    while (frames.length < 300) {
      const frame = await next();
      frames.push(frame);
      received.push(frame);
      if (frame.method === 'session/request_permission') await onPermission?.(frame);
      if (done(frame)) return frames;
    }
    assert.fail('Too many messages before the expected boundary');
  }

  function request(method, params) {
    send({ id: ++lastId, method, params });
    return lastId;
  }

  // One request with everything the agent sent before its response.
  async function call(method, params = {}) {
    const id = request(method, params);
    const frames = await collect(frame => frame.id === id && !frame.method);
    const { result, error } = frames.pop();
    return { result, error, frames, updates: updates(frames) };
  }

  async function refuses(method, params, code = -32602) {
    const { error } = await call(method, params);
    assert.equal(error?.code, code, method + ' ' + JSON.stringify(error ?? 'succeeded'));
    return error;
  }

  async function list(params = { cwd }) {
    const { result, error } = await call('session/list', params);
    assert.ok(result, JSON.stringify(error));
    return result.sessions;
  }

  const grant = (id, optionId) => send({ id, result: { outcome: { outcome: 'selected', optionId } } });

  function session(sessionId) {
    const own = (method, params) => call(method, { sessionId, ...params });
    const submit = (prompt, idempotencyKey) => request('session/prompt', { sessionId, idempotencyKey,
      prompt: typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt });
    return {
      sessionId, submit, call: own,
      refuses: (method, params, code) => refuses(method, { sessionId, ...params }, code),
      info: async () => (await list()).find(item => item.sessionId === sessionId),

      // Returns the updates that came before the response.
      async resume(params) {
        const { result, error, updates } = await own('session/resume', { cwd, ...params });
        assert.ok(result, JSON.stringify(error));
        return updates;
      },

      // Runs one prompt to idle. A refused prompt fails at once, because no
      // idle update has to follow it.
      async turn(prompt, { key, permission, stopReason = 'end_turn' } = {}) {
        const id = submit(prompt, key);
        const asked = [];
        let reply, state;
        const frames = await collect(frame => {
          if (frame.id === id && !frame.method) reply = frame;
          if (frame.method === 'session/update') {
            assert.equal(frame.params.sessionId, sessionId);
            state = frame.params.update.state ?? state;
          }
          return reply?.error || (reply && state === 'idle');
        }, async ({ id, params }) => {
          assert.ok(permission, 'Unexpected permission request: ' + params.title);
          asked.push(params);
          grant(id, typeof permission === 'function' ? await permission(params) : permission);
        });
        assert.ok(reply.result?.messageId, JSON.stringify(reply.error));
        const changes = updates(frames);
        const inserted = changes.filter(u => u.sessionUpdate === 'user_message');
        assert.deepEqual(inserted.map(u => u.messageId), [reply.result.messageId]);
        assert.equal(changes.at(-1).stopReason, stopReason);
        return { asked, user: inserted[0], updates: changes, text: changes
          .filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text).join('') };
      },
    };
  }

  return {
    ...client, received, collect, call, refuses, list, grant, session,

    // Name a missing capability at once instead of waiting for its behavior.
    requires(...paths) {
      for (const path of paths) {
        const value = path.split('.').reduce((node, key) => node?.[key], init.capabilities.session);
        assert.ok(value, 'The agent does not advertise session.' + path);
      }
    },

    async open(params) {
      const { result, error } = await call('session/new', { cwd, ...params });
      assert.ok(result?.sessionId, JSON.stringify(error));
      return session(result.sessionId);
    },

    // Which of the named values are in the adapter's own files? Use after shutdown.
    async stored(values) {
      const folder = join(home, 'deepseek-harness-acp');
      const files = await Promise.all((await readdir(folder)).map(name => readFile(join(folder, name))));
      return Object.keys(values).filter(name => files.some(file => file.includes(values[name])));
    },
  };
}
