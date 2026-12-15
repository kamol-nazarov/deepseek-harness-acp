#!/usr/bin/env node
import { Readable, Writable } from 'node:stream';

if (process.argv.length > 2) {
  const { runCliCommand } = await import('./cli-info.js');
  process.exitCode = runCliCommand(process.argv.slice(2), import.meta.url);
} else {
  const [{ ndJsonStream }, { connect }] = await Promise.all([
    import('@agentclientprotocol/sdk'),
    import('./agent.js'),
  ]);

  // The SDK ends the connection on a message over its limit, 32 MiB by default.
  // Allow twice that, so that an oversized prompt gets an ordinary error instead.
  // Content checks in src/v2 keep each prompt and its echo within 32 MiB.
  const maxMessageBytes = 64 * 1024 * 1024;

  const agent = connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin), { maxMessageBytes }));
  function stop() {
    agent.close();
    process.stdin.destroy();
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  await agent.done;
}
