// Stands in for DeepSeek's sign-in site and model API on a loopback port.
// Harness's own plugins talk to it, so no test reaches a real account.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { token } from './auth-home.js';

export async function platform(box) {
  const calls = [];
  const outside = [];
  const attempts = new Map();
  const site = { down: false };
  let origin;

  const pages = {
    '/auth-api/v0/dsh/auth_init'(body) {
      const id = randomUUID();
      attempts.set(id, { ...body, code: 'synthetic-code-' + randomUUID() });
      return { authorize_id: id, authorize_url: origin + '/dsh/authorize?id=' + id, expires_in: 600 };
    },
    '/auth-api/v0/dsh/auth_exchange'({ code, code_verifier, redirect_uri }) {
      const attempt = [...attempts.values()].find(attempt => attempt.code === code);
      assert.equal(createHash('sha256').update(code_verifier).digest('base64url'), attempt.code_challenge);
      assert.equal(redirect_uri, attempt.redirect_uri);
      attempt.verifier = code_verifier;
      return { token, authorized_url: origin + '/dsh/authorized' };
    },
    '/auth-api/v0/dsh/auth_cancel': () => ({}),
    '/auth-api/v0/users/logout': () => ({}),
  };
  const server = createServer(async (request, response) => {
    const { pathname, searchParams } = new URL(request.url, origin);
    if (request.headers.host !== new URL(origin).host) outside.push(request.url);
    // The real site is further away. It never hears a caller that leaves early.
    await delay(100);
    if (response.destroyed) return;
    calls.push({ path: pathname, token: request.headers['x-dsh-auth-token'], key: request.headers['x-api-key'] });
    if (site.down) response.writeHead(503).end();
    // The page where the user approves the request.
    else if (pathname === '/dsh/authorize') {
      const { redirect_uri, state, code } = attempts.get(searchParams.get('id'));
      response.writeHead(302, { location: redirect_uri + '?' + new URLSearchParams({ code, state }) }).end();
    } else if (pathname === '/dsh/authorized') response.end('Signed in');
    else if (!pages[pathname]) response.writeHead(400).end();
    else {
      const body = request.headers['content-type'] ? await json(request) : {};
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ code: 0, data: { biz_code: 0, biz_data: pages[pathname](body) } }));
    }
  });
  // This is also the proxy for everything else, and it lets nothing through.
  server.on('connect', (request, socket) => {
    outside.push(request.url);
    socket.destroy();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  box.closing.push(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await box.patch([
    { id: 'deepseek-account', config: {
      platformOrigin: origin, harnessOrigin: origin, inferenceOrigin: origin, allowLoopbackHttp: true,
    } },
    { id: 'llm-deepseek', config: { baseURL: origin } },
  ]);
  return Object.assign(site, {
    origin,
    env: { HTTP_PROXY: origin, HTTPS_PROXY: origin },
    outside,
    called: path => calls.filter(call => call.path.endsWith('/' + path)),
    callback: () => [...attempts.values()].at(-1).redirect_uri,
    // Everything that must stay between Harness, the browser and DeepSeek.
    secrets: () => [token, ...[...attempts.values()].flatMap(a => [a.code, a.state, a.verifier, a.code_challenge])],
  });
}

// Follows the link the way a browser does after the user approved the request.
export async function approve(url) {
  const visited = [];
  for (let next = url; next;) {
    const response = await fetch(next, { redirect: 'manual' });
    await response.arrayBuffer();
    visited.push({ status: response.status, url: next });
    next = response.headers.get('location');
  }
  return visited;
}
