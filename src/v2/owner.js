import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

// A process ID cannot prove that an owner still runs, because the system can
// give the ID of a crashed process to an unrelated one. So an index that opens
// a session also locks a slot, an empty SQLite file next to the index. The
// system releases that lock when the index closes or its process ends in any
// way, and nothing else does: no heartbeat, no timeout. A session names the
// instance that owns it, and a slot the instance that holds it. An instance can
// give a slot to itself only while it holds its lock, so a slot that names a
// later instance proves the earlier one ended. Free slots are reused, so there
// are never more files than indexes that were open at the same time.
const maxSlots = 256;

// Adapter 0.2.0, and builds from before this file, record only a process ID.
// When one of them changes the owner, the recorded instance no longer applies.
const schema = 'CREATE TABLE IF NOT EXISTS slots (slot INTEGER PRIMARY KEY, instance TEXT NOT NULL);' +
  'CREATE TABLE IF NOT EXISTS owners (' +
  'session TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, instance TEXT NOT NULL);' +
  'CREATE TRIGGER IF NOT EXISTS owner_changed AFTER UPDATE OF owner ON sessions ' +
  'BEGIN DELETE FROM owners WHERE session=NEW.id; END;';

// An open write transaction is the lock, since only one connection can have
// one. Nothing is ever written, so the file stays empty and needs no journal.
// To test a slot, try the same lock without creating the file. An exclusive
// transaction would make each failed test take 30 ms of retries on Windows.
function lock(file, create) {
  const url = pathToFileURL(file);
  url.search = create ? 'mode=rwc' : 'mode=rw';
  const db = new DatabaseSync(url);
  try {
    db.exec('PRAGMA journal_mode = MEMORY; BEGIN IMMEDIATE');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Every method except close() runs inside a write transaction of the index, so
// processes take, record and test slots one at a time.
export class Owners {
  #db;
  #folder;
  #instance = randomUUID();
  #slot;
  #lock; // Keep it referenced: garbage collection would close it and free the slot.

  constructor(db, folder) {
    db.exec(schema);
    this.#db = db;
    this.#folder = folder;
  }

  #file(slot) { return join(this.#folder, 'owner-' + slot + '.sqlite'); }

  // Call once this process has made itself the owner of a session. The slot is
  // written in the same transaction, so a committed owner never names an
  // instance that its slot did not name. Without a slot, as in 0.2.0, the
  // process ID is all there is.
  record(sessionId) {
    this.#slot ??= this.#take();
    if (!this.#slot) return;
    this.#db.prepare('INSERT OR REPLACE INTO slots VALUES (?,?)').run(this.#slot, this.#instance);
    this.#db.prepare('INSERT OR REPLACE INTO owners VALUES (?,?)').run(sessionId, this.#instance);
  }

  #take() {
    const known = new Set(this.#db.prepare('SELECT slot FROM slots').all().map(({ slot }) => slot));
    for (let slot = 1; slot <= maxSlots; ++slot) {
      try {
        // On POSIX a deleted file can still be locked. Never replace a known one.
        this.#lock = lock(this.#file(slot), !known.has(slot));
        return slot;
      } catch { /* Held by a running instance, or unusable. */ }
    }
    return 0;
  }

  // Whether the owner of a session may still run. A recorded instance answers
  // through its slot. Otherwise, or if its slot cannot be read, only the process
  // ID can, and any process that has it counts.
  running(sessionId, pid) {
    const owner = this.#db.prepare('SELECT instance,slot FROM owners LEFT JOIN slots USING (instance) WHERE session=?')
      .get(sessionId);
    if (owner) {
      if (owner.slot === null) return false; // A later instance took its slot.
      // This index holds that slot, even if a failed transaction did not record it.
      if (owner.slot === this.#slot) return owner.instance === this.#instance;
      try {
        lock(this.#file(owner.slot), false).close();
        return false;
      } catch (error) {
        if (error.errcode === 5) return true; // SQLITE_BUSY: its instance still holds the slot.
      }
    }
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return false; }
    return true;
  }

  close() { this.#lock?.close(); }
}
