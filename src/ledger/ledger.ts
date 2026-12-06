import { DatabaseSync } from 'node:sqlite';

const DIRECTIONS = ['in', 'out'] as const;
const KINDS = [
  'capital', 'activation', 'call', 'inference', 'fee', 'premium', 'payout', 'deposit', 'withdraw', 'refund',
] as const;

export interface Entry {
  txId: string;
  serviceId: string | null;
  direction: (typeof DIRECTIONS)[number];
  kind: (typeof KINDS)[number];
  counterparty: string;
  amount: bigint; // tinybars, always positive: direction carries the sign
}

export interface Books {
  externalRevenue: bigint; // less refunds paid back to outsiders
  externalCosts: bigint;
  internalIn: bigint;
  internalCosts: bigint;
  capital: bigint;
  netMargin: bigint;
  deposited: bigint; // own collateral, net into the vault: not revenue, a cost or capital
}

interface Row {
  tx_id: string;
  service_id: string | null;
  direction: Entry['direction'];
  kind: Entry['kind'];
  counterparty: string;
  amount: string;
}

// account@seconds.nanos (SDK) or account-seconds-nanos (mirror node), then ?scheduled and /nonce.
const SUFFIX = String.raw`((?:\?scheduled)?(?:/\d+)?)`;
const TX_IDS = [
  new RegExp(String.raw`^(\d+\.\d+\.\d+)@(\d+)\.(\d{1,9})${SUFFIX}$`),
  new RegExp(String.raw`^(\d+\.\d+\.\d+)-(\d+)-(\d{1,9})${SUFFIX}$`),
];

/** One spelling per Hedera transaction id: account@seconds.nanos. Other strings pass unchanged. */
export function canonicalTxId(txId: string): string {
  for (const form of TX_IDS) {
    const match = form.exec(txId);
    if (match) {
      const [, account, seconds, nanos = '', suffix] = match;
      return `${account}@${seconds}.${nanos.padStart(9, '0')}${suffix}`;
    }
  }
  return txId;
}

/** Whether txId is a Hedera transaction id, in either spelling. */
export const isTxId = (txId: string): boolean => TX_IDS.some((form) => form.test(txId));

// The plain shard.realm.num form, without padding or a checksum. Throws on anything else, because an
// own account that fails to match would be booked as an outsider. The value is not echoed: it may be
// a private key put where an id belongs.
function accountId(value: unknown): string {
  const id = typeof value === 'string' ? value.trim().replace(/-[a-z]{5}$/, '') : '';
  if (!/^\d+\.\d+\.\d+$/.test(id)) throw new TypeError('not a Hedera account id');
  return id;
}

const filled = (value: unknown): boolean => typeof value === 'string' && value !== '';

// A bad row could never be removed, so it is refused before it is written.
function check(e: Entry): void {
  const refuse = (why: string): never => {
    throw new TypeError(`ledger entry ${e.txId}: ${why}`);
  };
  if (!filled(e.txId)) refuse('txId must be a non-empty string');
  if (e.serviceId !== null && !filled(e.serviceId)) refuse('serviceId must be null or a non-empty string');
  if (!DIRECTIONS.includes(e.direction)) refuse(`unknown direction ${String(e.direction)}`);
  if (!KINDS.includes(e.kind)) refuse(`unknown kind ${String(e.kind)}`);
  if (typeof e.amount !== 'bigint' || e.amount <= 0n) refuse('amount must be a positive bigint');
}

/** Append-only ledger. Rows are only ever inserted and read. */
export class Ledger {
  #db: DatabaseSync;
  #own: Set<string>;

  constructor(path: string, ownAccounts: string[]) {
    this.#own = new Set(ownAccounts.map(accountId));
    // As in the outbox: wait for a busy file, and let a written row survive power loss.
    this.#db = new DatabaseSync(path, { timeout: 5000 });
    this.#db.exec('PRAGMA synchronous = EXTRA; PRAGMA fullfsync = ON');
    // amount is TEXT because SQLite integers stop at 2^63 - 1. It is summed here, never in SQL.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS entries (
      tx_id TEXT NOT NULL,
      service_id TEXT,
      direction TEXT NOT NULL,
      kind TEXT NOT NULL,
      counterparty TEXT NOT NULL,
      amount TEXT NOT NULL,
      PRIMARY KEY (tx_id, direction)
    )`);
  }

  /**
   * Stores txId and counterparty in their canonical forms. Returns false, and writes nothing, if
   * (txId, direction) is already recorded.
   */
  record(e: Entry): boolean {
    check(e);
    const counterparty = accountId(e.counterparty);
    const result = this.#db
      .prepare('INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (tx_id, direction) DO NOTHING')
      .run(canonicalTxId(e.txId), e.serviceId, e.direction, e.kind, counterparty, e.amount.toString());
    return Number(result.changes) === 1;
  }

  /** Whether account is one of the ledger's own accounts. Throws, without echoing it, if it is not an account id. */
  owns(account: string): boolean {
    return this.#own.has(accountId(account));
  }

  /** Totals in tinybars, optionally for one service. */
  books(serviceId?: string): Books {
    let externalRevenue = 0n;
    let externalCosts = 0n;
    let internalIn = 0n;
    let internalCosts = 0n;
    let capital = 0n;
    let deposited = 0n;
    for (const e of this.entries()) {
      if (serviceId !== undefined && e.serviceId !== serviceId) continue;
      // Collateral that is still ours, so the kind decides whatever the direction.
      if (e.kind === 'deposit') deposited += e.amount;
      else if (e.kind === 'withdraw') deposited -= e.amount;
      // A refund to an outsider gives a payment back: it undoes revenue, it is not a cost.
      else if (e.kind === 'refund' && e.direction === 'out' && !e.internal) externalRevenue -= e.amount;
      else if (e.direction === 'out') {
        if (e.internal) internalCosts += e.amount;
        else externalCosts += e.amount;
      } else if (e.kind === 'capital') capital += e.amount;
      else if (e.internal) internalIn += e.amount;
      else externalRevenue += e.amount;
    }
    const netMargin = externalRevenue - externalCosts - internalCosts;
    return { externalRevenue, externalCosts, internalIn, internalCosts, capital, netMargin, deposited };
  }

  /** Entries in record order. internal means the counterparty is one of our own accounts. */
  entries(): (Entry & { internal: boolean })[] {
    const rows = this.#db.prepare('SELECT * FROM entries ORDER BY rowid').all();
    return (rows as unknown as Row[]).map((r) => ({
      txId: r.tx_id,
      serviceId: r.service_id,
      direction: r.direction,
      kind: r.kind,
      counterparty: r.counterparty,
      amount: BigInt(r.amount),
      internal: this.#own.has(r.counterparty),
    }));
  }
}
