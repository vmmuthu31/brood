import type { Books } from '../ledger/ledger.ts';

export interface Economy {
  mode: 'normal' | 'careful' | 'shutdown';
  marginBps: number;
  allowRepair: boolean;
  accept: boolean;
  reason?: 'balance_low';
}

export interface EconomyConfig {
  careful: bigint; // runway below this is careful
  shutdown: bigint; // runway below this is shutdown
  baseMarginBps: number;
  carefulMarginBps: number;
}

export const DEFAULT_ECONOMY_CONFIG: EconomyConfig = {
  careful: 5_000_000n,
  shutdown: 1_000_000n,
  baseMarginBps: 2000,
  carefulMarginBps: 4000,
};

const MAX_BPS = 100_000;

function validate(cfg: EconomyConfig): void {
  for (const f of ['careful', 'shutdown'] as const) {
    const v: unknown = cfg[f];
    if (typeof v !== 'bigint') throw new TypeError(`economy: ${f} must be a bigint tinybar amount`);
    if (v < 0n) throw new RangeError(`economy: ${f} must not be negative (got ${v})`);
  }
  if (cfg.careful < cfg.shutdown) {
    throw new RangeError(`economy: careful (${cfg.careful}) must not be below shutdown (${cfg.shutdown})`);
  }
  for (const f of ['baseMarginBps', 'carefulMarginBps'] as const) {
    const v = cfg[f];
    if (!Number.isInteger(v)) throw new RangeError(`economy: ${f} must be an integer (got ${v})`);
    if (v < 0 || v > MAX_BPS) throw new RangeError(`economy: ${f} must be between 0 and ${MAX_BPS} (got ${v})`);
  }
  if (cfg.baseMarginBps > cfg.carefulMarginBps) {
    throw new RangeError(
      `economy: baseMarginBps (${cfg.baseMarginBps}) must not exceed carefulMarginBps (${cfg.carefulMarginBps})`,
    );
  }
}

/** What the books allow: how to price, whether to repair, whether to take new requests. Pure. */
export function economy(books: Books, cfg: EconomyConfig = DEFAULT_ECONOMY_CONFIG): Economy {
  validate(cfg);
  const runway = books.capital + books.netMargin;
  if (runway >= cfg.careful) {
    return { mode: 'normal', marginBps: cfg.baseMarginBps, allowRepair: true, accept: true };
  }
  if (runway >= cfg.shutdown) {
    return { mode: 'careful', marginBps: cfg.carefulMarginBps, allowRepair: false, accept: true };
  }
  return { mode: 'shutdown', marginBps: cfg.carefulMarginBps, allowRepair: false, accept: false, reason: 'balance_low' };
}
