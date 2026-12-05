// One writer per data directory: the outbox, the ledger and the in-memory locks all assume it.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const LOCK_FILE = 'brood.lock';
const SQLITE_BUSY = 5;
// A connection that is garbage collected is closed, which would give its lock away.
const held = new Set<DatabaseSync>();

/**
 * Takes the exclusive lock on a data directory, creating the directory, and returns the release.
 * Throws at once if it is held. The lock is SQLite's lock on a file of its own, which the operating
 * system drops when the holder dies, so a dead process never has to be cleared away by hand.
 */
export function lockDataDir(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, LOCK_FILE));
  try {
    db.exec('BEGIN EXCLUSIVE'); // never committed: it lasts as long as the connection
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode !== SQLITE_BUSY) throw error;
    throw new Error(
      `data directory ${dataDir} is in use: another serve, e2e or publish-books is running on it. Stop it first.`,
      { cause: error },
    );
  }
  held.add(db);
  return () => {
    if (held.delete(db)) db.close();
  };
}
