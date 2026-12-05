import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { NewEvent, State } from '../domain/types.ts';

// A copy of value with sorted keys and bigint as a decimal string. Throws on anything JSON would
// silently change into another value. The one exception: object properties that are undefined are
// dropped, so { a: 1, b: undefined } is the same as { a: 1 }.
function canonical(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  // Array.from visits holes as undefined, so they are refused too.
  if (Array.isArray(value)) return Array.from(value, canonical);
  if (typeof value === 'object') {
    const prototype: unknown = Object.getPrototypeOf(value);
    if ((prototype === Object.prototype || prototype === null) && Object.getOwnPropertySymbols(value).length === 0) {
      const object = value as Record<string, unknown>;
      const keys = Object.keys(object).filter((k) => object[k] !== undefined);
      return Object.fromEntries(keys.sort().map((k) => [k, canonical(object[k])]));
    }
  }
  const kind = typeof value === 'object' ? Object.prototype.toString.call(value) : typeof value;
  throw new TypeError(`cannot serialise ${typeof value === 'number' ? value : kind}`);
}

const toJson = (value: unknown): string => JSON.stringify(canonical(value));

/** sha256 hex of key-sorted JSON, with bigint written as a decimal string. */
export function hashOf(value: unknown): string {
  return createHash('sha256').update(toJson(value)).digest('hex');
}

interface Row {
  id: string;
  service_id: string;
  type: NewEvent['type'];
  actor: string;
  to_state: State | null;
  input_hash: string;
  output_hash: string;
  cost: string;
  data: string;
}

/** Append-only event log. Rows are only ever inserted and read. */
export class EventStore {
  #db: DatabaseSync;

  constructor(path: string) {
    // As in the outbox: wait for a busy file, and let a written row survive power loss.
    this.#db = new DatabaseSync(path, { timeout: 5000 });
    this.#db.exec('PRAGMA synchronous = EXTRA; PRAGMA fullfsync = ON');
    // cost is TEXT because SQLite integers stop at 2^63 - 1.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS events (
      id TEXT NOT NULL PRIMARY KEY,
      service_id TEXT NOT NULL,
      type TEXT NOT NULL,
      actor TEXT NOT NULL,
      to_state TEXT,
      input_hash TEXT NOT NULL,
      output_hash TEXT NOT NULL,
      cost TEXT NOT NULL,
      data TEXT NOT NULL
    )`);
  }

  /** Returns false, and writes nothing, if the event id is already stored. */
  append(e: NewEvent): boolean {
    // A bad row could never be removed, and a bad cost would break every later read.
    if (typeof e.cost !== 'bigint') throw new TypeError(`event ${e.id}: cost must be a bigint`);
    const data = toJson(e.data);
    const result = this.#db
      .prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING')
      .run(
        e.id,
        e.serviceId,
        e.type,
        e.actor,
        e.to ?? null,
        e.inputHash,
        e.outputHash,
        e.cost.toString(),
        data,
      );
    return Number(result.changes) === 1;
  }

  /** Events in append order, optionally for one service. */
  all(serviceId?: string): NewEvent[] {
    const filter = serviceId === undefined ? '' : 'WHERE service_id = ?';
    const params = serviceId === undefined ? [] : [serviceId];
    const rows = this.#db.prepare(`SELECT * FROM events ${filter} ORDER BY rowid`).all(...params);
    return (rows as unknown as Row[]).map((r) => ({
      id: r.id,
      serviceId: r.service_id,
      type: r.type,
      actor: r.actor,
      ...(r.to_state === null ? {} : { to: r.to_state }),
      inputHash: r.input_hash,
      outputHash: r.output_hash,
      cost: BigInt(r.cost),
      data: JSON.parse(r.data) as unknown,
    }));
  }
}
