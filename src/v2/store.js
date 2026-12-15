import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RequestError } from '@agentclientprotocol/sdk';
import { Owners } from './owner.js';

const digest = value => createHash('sha256').update(value).digest('hex');
const pageSize = 50;

// Adapter 0.2.0 fills the first two tables by column position, and an old
// process can still be running next to this one. Never alter those tables.
// Newer fields live in "details". "deleted" keeps only the ID, so that a late
// save from any version cannot bring a deleted session back.
const schema = 'CREATE TABLE IF NOT EXISTS sessions (' +
  'id TEXT PRIMARY KEY, cwd TEXT NOT NULL, updated TEXT NOT NULL, settings TEXT NOT NULL,' +
  'started INTEGER NOT NULL, owner INTEGER);' +
  'CREATE TABLE IF NOT EXISTS submissions (' +
  'session TEXT NOT NULL, token TEXT, message TEXT NOT NULL, links TEXT,' +
  'PRIMARY KEY (session,message), UNIQUE (session,token));' +
  'CREATE TABLE IF NOT EXISTS details (' +
  'session TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,' +
  'title TEXT, titled INTEGER, directories TEXT);' +
  'CREATE TABLE IF NOT EXISTS deleted (id TEXT PRIMARY KEY);' +
  'CREATE TRIGGER IF NOT EXISTS deleted_session BEFORE INSERT ON sessions ' +
  'WHEN NEW.id IN (SELECT id FROM deleted) ' +
  "BEGIN SELECT RAISE(ABORT,'Session was deleted'); END;" +
  'CREATE TRIGGER IF NOT EXISTS deleted_submission BEFORE INSERT ON submissions ' +
  'WHEN NEW.session IN (SELECT id FROM deleted) ' +
  "BEGIN SELECT RAISE(ABORT,'Session was deleted'); END;";

// Most recent activity first. The ID breaks ties, so a cursor can name a
// position in this order even after the session it came from was deleted.
const newest = (a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.sessionId.localeCompare(a.sessionId);

function cursorAfter(cwd, { updatedAt, sessionId }) {
  return Buffer.from(JSON.stringify([cwd ?? null, updatedAt, sessionId])).toString('base64url');
}

function position(cwd, cursor) {
  try {
    const [scope, updatedAt, sessionId] = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (scope === (cwd ?? null) && [updatedAt, sessionId].every(v => typeof v === 'string')) return { updatedAt, sessionId };
  } catch { /* Report one stable error below. */ }
  throw RequestError.invalidParams(undefined, 'Invalid session cursor.');
}

const roots = row => row.directories ? JSON.parse(row.directories) : [];

// Leave out a title or additional directories that a session does not have.
const listing = ({ title, additionalDirectories, ...session }) => ({ ...session, ...(title && { title }),
  ...(additionalDirectories?.length && { additionalDirectories }) });

// A live process keeps its sessions. One that crashed without releasing them does not.
function assertFree(owners, { id, owner }) {
  if (owner && owners.running(id, owner)) {
    throw RequestError.invalidRequest(undefined, 'Session is already open in another connection.');
  }
}

// Only rows created by this adapter can be resumed. Native Harness keeps
// the actual conversation and approval history. No prompt, tool output,
// transport configuration or cleartext idempotency key belongs here. A title is
// stored only if a user chose it, because Harness derives its own from prompts.
export class SessionIndex {
  #db;
  #owners;
  constructor(manifest) {
    const { resolveDshHome } = createRequire(manifest)('@deepseek-ai/dsh-home-paths');
    const folder = join(resolveDshHome(), 'deepseek-harness-acp');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(join(folder, 'index.sqlite'));
    this.#db.exec('PRAGMA busy_timeout = 5000');
    // SQLite never waits for this switch. Adapters that start together race for
    // it, and the mode belongs to the file, so any one of them can set it.
    try { this.#db.exec('PRAGMA journal_mode = WAL'); } catch { /* Another process holds the lock. */ }
    this.#db.exec(schema);
    this.#owners = new Owners(this.#db, folder);
  }

  close() {
    this.#owners.close();
    this.#db.close();
  }

  // Take the write lock before reading, so that an ownership check still holds
  // when its update commits.
  #write(work) {
    try {
      this.#db.exec('BEGIN IMMEDIATE');
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      if (error instanceof RequestError) throw error;
      // The SDK would send a raw error's message to the client.
      throw Object.assign(RequestError.internalError(undefined, 'Could not update the local session index.'), { cause: error });
    }
  }

  #find(sessionId) {
    const row = this.#db.prepare('SELECT * FROM sessions LEFT JOIN details ON session=id WHERE id=?').get(sessionId);
    if (!row) throw RequestError.sessionNotFound(sessionId);
    return row;
  }

  // An omitted field keeps its stored value. A null title or an empty list of
  // additional directories clears it.
  #describe(sessionId, { title, titledAt, additionalDirectories }) {
    if (title !== undefined) {
      this.#db.prepare('INSERT INTO details (session,title,titled) VALUES (?,?,?) ON CONFLICT(session) DO UPDATE SET ' +
        'title=excluded.title,titled=excluded.titled').run(sessionId, title, title === null ? null : titledAt ?? Date.now());
    }
    if (additionalDirectories !== undefined) {
      this.#db.prepare('INSERT INTO details (session,directories) VALUES (?,?) ON CONFLICT(session) DO UPDATE SET ' +
        'directories=excluded.directories')
        .run(sessionId, additionalDirectories?.length ? JSON.stringify(additionalDirectories) : null);
    }
  }

  save({ sessionId, cwd, updatedAt, config, started, ...details }) {
    this.#write(() => {
      const created = !this.#db.prepare('SELECT 1 FROM sessions WHERE id=?').get(sessionId);
      this.#db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ' +
        'updated=excluded.updated,settings=excluded.settings,started=excluded.started')
        .run(sessionId, cwd, updatedAt, JSON.stringify(config), Number(started), process.pid);
      if (created) this.#owners.record(sessionId);
      this.#describe(sessionId, details);
    });
  }

  claim(sessionId, cwd, details = {}) {
    return this.#write(() => {
      const stored = this.#find(sessionId);
      if (stored.cwd !== cwd) throw RequestError.invalidParams(undefined, 'Workspace differs from the original session.');
      assertFree(this.#owners, stored);
      this.#db.prepare('UPDATE sessions SET owner=? WHERE id=?').run(process.pid, sessionId);
      this.#owners.record(sessionId);
      this.#describe(sessionId, details);
      const row = this.#find(sessionId);
      return { sessionId, cwd, config: JSON.parse(row.settings), started: !!row.started, updatedAt: row.updated,
        title: row.title, titledAt: row.titled, additionalDirectories: roots(row) };
    });
  }

  release(sessionId) {
    this.#write(() => this.#db.prepare('UPDATE sessions SET owner=NULL WHERE id=? AND owner=?')
      .run(sessionId, process.pid));
  }

  // Title a session that no connection has open. Renaming is not activity, so
  // the session keeps its place in the list.
  rename(sessionId, title) {
    this.#write(() => {
      assertFree(this.#owners, this.#find(sessionId));
      this.#describe(sessionId, { title });
    });
  }

  // ACP lets an agent delete softly. Harness has no call that removes a stored
  // conversation, so its log stays where it is and this index forgets it for good.
  delete(sessionId) {
    this.#write(() => {
      const row = this.#db.prepare('SELECT id,owner FROM sessions WHERE id=?').get(sessionId);
      if (!row) return;
      assertFree(this.#owners, row);
      this.#db.prepare('DELETE FROM submissions WHERE session=?').run(sessionId);
      this.#db.prepare('DELETE FROM sessions WHERE id=?').run(sessionId);
      this.#db.prepare('INSERT OR IGNORE INTO deleted VALUES (?)').run(sessionId);
    });
  }

  // Native user messages hold links and embedded resources as text. Remember
  // only native block positions with a link's label length or a resource's form,
  // never content. `layout` comes from contentLayout() in content.js. Callers
  // from 0.2.0 pass the prompt's blocks instead, which still record their links.
  remember(sessionId, key, messageId, layout) {
    const links = layout.flatMap((item, index) => Array.isArray(item) ? [item] :
      item?.type === 'resource_link' ? [[index, item.name.length]] : []);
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
    const rows = this.#db.prepare('SELECT * FROM sessions LEFT JOIN details ON session=id WHERE ? IS NULL OR cwd=?')
      .all(cwd ?? null, cwd ?? null);
    const sessions = new Map(rows.map(row => [row.id, { sessionId: row.id, cwd: row.cwd, updatedAt: row.updated,
      title: row.title, additionalDirectories: roots(row) }]));
    for (const item of active) {
      if (!cwd || item.cwd === cwd) sessions.set(item.sessionId, { ...sessions.get(item.sessionId), ...item.info() });
    }
    let ordered = [...sessions.values()].sort(newest);
    if (cursor != null) {
      const last = position(cwd, cursor);
      ordered = ordered.filter(row => newest(last, row) < 0);
    }
    const page = ordered.slice(0, pageSize);
    const result = { sessions: page.map(listing) };
    if (page.length < ordered.length) result.nextCursor = cursorAfter(cwd, page.at(-1));
    return result;
  }
}
