// A disposable, deterministic MCP server shared by the two transport tests.
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { basename } from 'node:path';

function answer({ id, method, params }, marker) {
  if (id == null) return;
  const reply = { jsonrpc: '2.0', id };
  if (method === 'initialize') {
    reply.result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: 'fixture', version: '1.0' } };
  } else if (method === 'tools/list') {
    reply.result = { tools: [{ name: 'echo_fixture', description: 'Return the test marker',
      inputSchema: { type: 'object', properties: {} } }] };
  } else if (method === 'tools/call' && params.name === 'echo_fixture') {
    reply.result = { content: [{ type: 'text', text: marker }] };
  } else reply.error = { code: -32601, message: 'Method not found' };
  return reply;
}

if (import.meta.main) {
  const marker = process.env.FIXTURE_MARKER === 'stdio-synthetic-value' && basename(process.cwd()) === 'fixture repo'
    ? 'stdio-ack-739' : 'wrong-env-or-cwd';
  for await (const line of createInterface({ input: process.stdin })) {
    const reply = answer(JSON.parse(line), marker);
    if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
  }
}

export async function httpServer(t) {
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const marker = req.headers['x-test-marker'] === 'http-synthetic-value' ? 'http-ack-321' : 'wrong-headers';
    const reply = answer(JSON.parse(Buffer.concat(chunks)), marker);
    if (!reply) return res.writeHead(202).end();
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { name: 'loopback', type: 'http', url: 'http://127.0.0.1:' + server.address().port + '/mcp',
    headers: [{ name: 'X-Test-Marker', value: 'http-synthetic-value' }] };
}
