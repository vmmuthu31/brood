import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';

/**
 * The action for this key may or may not have happened, and recovery could not tell. Not proof of a
 * crash: the owner of the pending row may still be running.
 */
export class NeedsReview extends Error {
  readonly key: string;

  constructor(key: string) {
    super(
      `outbox ${key}: still pending and recovery could not tell what happened; ` +
        'the owner may still be running, otherwise check it by hand',
    );
    this.name = 'NeedsReview';
    this.key = key;
  }
}

/**
 * act or recover returned a result that could not be saved, so the row is still pending. The result
 * is kept here because it may be the only record of what was done.
 */
export class ResultNotStored extends Error {
  readonly key: string;
  readonly result: unknown;

  constructor(key: string, result: unknown, cause: unknown) {
    super(`outbox ${key}: result not stored, row left pending`, { cause });
    this.name = 'ResultNotStored';
    this.key = key;
    this.result = result;
  }
}

/** Throws unless parsing the JSON gives back exactly the same value. */
function toStored(value: unknown): string {
  const json = JSON.stringify(value);
  if (!isDeepStrictEqual(JSON.parse(json), value)) throw new TypeError('result does not survive JSON');
  return json;
}

/**
 * Runs an external action at most once per key. The row is committed as pending before the action
 * starts, so whoever finds it later only asks recover what happened.
 */
export class Outbox {
  #db: DatabaseSync;
  #running = new Map<string, Promise<unknown>>();

  constructor(path: string) {
    // The timeout makes a second writer on the same file wait instead of failing at once.
    this.#db = new DatabaseSync(path, { timeout: 5000 });
    // A pending row must survive power loss, or the action could run twice. EXTRA also syncs the
    // directory after the rollback journal is removed; fullfsync makes macOS flush the drive cache.
    this.#db.exec('PRAGMA synchronous = EXTRA; PRAGMA fullfsync = ON');
    this.#db.exec(`CREATE TABLE IF NOT EXISTS outbox (
      key TEXT NOT NULL PRIMARY KEY,
      status TEXT NOT NULL,
      result TEXT
    )`);
  }

  /**
   * act is called only by the caller that inserts the row. A pending row is completed from recover,
   * where null or undefined means "cannot tell" and throws NeedsReview. Another instance cannot see whether the
   * owner of a pending row is still running, so it treats the row the same way.
   * Calls for a key already running in this instance share its outcome.
   */
  run<T>(key: string, act: () => Promise<T>, recover: () => Promise<T | null>): Promise<T> {
    let running = this.#running.get(key) as Promise<T> | undefined;
    if (running === undefined) {
      running = this.#run(key, act, recover).finally(() => this.#running.delete(key));
      this.#running.set(key, running);
    }
    return running;
  }

  async #run<T>(key: string, act: () => Promise<T>, recover: () => Promise<T | null>): Promise<T> {
    const claim = this.#db
      .prepare("INSERT INTO outbox (key, status) VALUES (?, 'pending') ON CONFLICT (key) DO NOTHING")
      .run(key);
    if (Number(claim.changes) === 1) return this.#complete(key, await act());

    const stored = this.#stored(key);
    if (stored !== null) return JSON.parse(stored) as T;
    const found = await recover();
    if (found !== null && found !== undefined) return this.#complete(key, found);
    // The owner may have completed the row while recover was looking.
    const late = this.#stored(key);
    if (late !== null) return JSON.parse(late) as T;
    throw new NeedsReview(key);
  }

  /**
   * The first result stored for a key wins, and every caller gets that one, even a caller whose own
   * result could not be saved. Throws ResultNotStored if the row is still pending.
   */
  #complete<T>(key: string, result: T): T {
    try {
      this.#db
        .prepare("UPDATE outbox SET status = 'done', result = ? WHERE key = ? AND status = 'pending'")
        .run(toStored(result), key);
      return JSON.parse(this.#stored(key) as string) as T;
    } catch (cause) {
      let stored: string | null = null;
      try {
        stored = this.#stored(key);
      } catch {
        // The first failure is the one to report.
      }
      if (stored !== null) return JSON.parse(stored) as T;
      throw new ResultNotStored(key, result, cause);
    }
  }

  /** The stored JSON of a done row, or null while it is pending. */
  #stored(key: string): string | null {
    const row = this.#db.prepare("SELECT result FROM outbox WHERE key = ? AND status = 'done'").get(key);
    return row === undefined ? null : (row.result as string);
  }
}
