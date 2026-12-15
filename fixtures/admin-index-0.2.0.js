// The session index exactly as adapter 0.2.0 shipped it. The upgrade tests run this
// code against a newer index, the way an old process or a downgrade would. Keep it frozen.
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RequestError } from '@agentclientprotocol/sdk';

const digest = value => createHash('sha256').update(value).digest('hex');
const pageSize = 50;

// Only rows created by this adapter can be resumed. Native Harness keeps
// the actual conversation and approval history. No prompt, tool output,
// transport configuration or cleartext idempotency key belongs here.
export class SessionIndex {
  #db;
  constructor(manifest) {
    const { resolveDshHome } = createRequire(manifest)('@deepseek-ai/dsh-home-paths');
    const folder = join(resolveDshHome(), 'deepseek-harness-acp');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(join(folder, 'index.sqlite'));
    this.#db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    this.#db.exec('CREATE TABLE IF NOT EXISTS sessions (' +
      'id TEXT PRIMARY KEY, cwd TEXT NOT NULL, updated TEXT NOT NULL, settings TEXT NOT NULL,' +
      'started INTEGER NOT NULL, owner INTEGER);' +
      'CREATE TABLE IF NOT EXISTS submissions (' +
      'session TEXT NOT NULL, token TEXT, message TEXT NOT NULL, links TEXT,' +
      'PRIMARY KEY (session,message), UNIQUE (session,token));');
  }

  close() { this.#db.close(); }

  save({ sessionId, cwd, updatedAt, config, started }) {
    this.#db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ' +
      'updated=excluded.updated,settings=excluded.settings,started=excluded.started')
      .run(sessionId, cwd, updatedAt, JSON.stringify(config), Number(started), process.pid);
  }

  claim(sessionId, cwd) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.#db.prepare('SELECT * FROM sessions WHERE id=?').get(sessionId);
      if (!row) throw RequestError.sessionNotFound(sessionId);
      if (row.cwd !== cwd) throw RequestError.invalidParams(undefined, 'Workspace differs from the original session.');
      if (row.owner) {
        try {
          process.kill(row.owner, 0);
          throw RequestError.invalidRequest(undefined, 'Session is already open in another connection.');
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
      }
      const config = JSON.parse(row.settings);
      this.#db.prepare('UPDATE sessions SET owner=? WHERE id=?').run(process.pid, sessionId);
      this.#db.exec('COMMIT');
      return { sessionId, cwd, config, started: !!row.started, updatedAt: row.updated };
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  release(sessionId) {
    this.#db.prepare('UPDATE sessions SET owner=NULL WHERE id=? AND owner=?').run(sessionId, process.pid);
  }

  remember(sessionId, key, messageId, blocks) {
    // Native user messages hold each link as "label <uri>". Remember only
    // block positions and label lengths to restore the original block type.
    const links = blocks.flatMap((block, index) => block.type === 'resource_link' ? [[index, block.name.length]] : []);
    if (key == null && !links.length) return;
    this.#db.prepare('INSERT INTO submissions VALUES (?,?,?,?)')
      .run(sessionId, key == null ? null : digest(key), messageId, links.length ? JSON.stringify(links) : null);
  }

  lookup(sessionId, key) {
    return this.#db.prepare('SELECT message FROM submissions WHERE session=? AND token=?')
      .get(sessionId, digest(key))?.message;
  }

  links(sessionId) {
    return new Map(this.#db.prepare('SELECT message,links FROM submissions WHERE session=? AND links IS NOT NULL')
      .all(sessionId).map(row => [row.message, JSON.parse(row.links)]));
  }

  list(cwd, cursor, active) {
    const rows = this.#db.prepare('SELECT id AS sessionId,cwd,updated AS updatedAt FROM sessions ' +
      'WHERE ? IS NULL OR cwd=?').all(cwd ?? null, cwd ?? null);
    const sessions = new Map(rows.map(row => [row.sessionId, { ...row }]));
    for (const item of active) {
      if (!cwd || item.cwd === cwd) sessions.set(item.sessionId, item.info());
    }
    const ordered = [...sessions.values()].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt) || b.sessionId.localeCompare(a.sessionId));
    const token = item => digest(JSON.stringify([cwd ?? null, item.sessionId]));
    let start = 0;
    if (cursor != null) {
      start = ordered.findIndex(row => token(row) === cursor) + 1;
      if (!start) throw RequestError.invalidParams(undefined, 'Invalid session cursor.');
    }
    const page = ordered.slice(start, start + pageSize);
    const result = { sessions: page };
    if (start + page.length < ordered.length) result.nextCursor = token(page.at(-1));
    return result;
  }
}
