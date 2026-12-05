/** Pricing and capacity rules for warranty covers. Pure; money is bigint, rounding is explicit. */

export const COVER_TERM_S = 86_400;
export const MAX_COVER_TINYBARS = 100_000_000n;
export const FAILURE_PRIOR = '1 of 20';

/** Retest outcomes, pooled by sorted source ids. */
export interface RetestRecord {
  passes: number;
  fails: number;
}

const BPS = 10_000n;
const E8 = 100_000_000n;

function amount(name: string, v: unknown): void {
  if (typeof v !== 'bigint') throw new TypeError(`policy: ${name} must be a bigint`);
  if (v < 0n) throw new RangeError(`policy: ${name} must not be negative (got ${v})`);
}

function price(v: unknown): void {
  amount('price', v);
  if (v === 0n) throw new RangeError('policy: price must be positive');
}

function integer(name: string, v: number, max = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isSafeInteger(v) || v < 0 || v > max) {
    throw new RangeError(`policy: ${name} must be an integer between 0 and ${max} (got ${v})`);
  }
}

/** Both operands non-negative. */
const ceilDiv = (n: bigint, d: bigint): bigint => (n + d - 1n) / d;

export function failureBps(r: RetestRecord): number {
  integer('passes', r.passes);
  integer('fails', r.fails);
  const fails = BigInt(r.fails);
  return Number(ceilDiv(BPS * (1n + fails), 20n + BigInt(r.passes) + fails));
}

/** Largest fall from an earlier price to a later one, in bps, rounded up. Prices oldest first. */
function maxDrawdownBps(prices: bigint[]): number {
  let peak = 0n;
  let worst = 0n;
  for (const p of prices) {
    price(p);
    if (p > peak) peak = p;
    const fall = ceilDiv((peak - p) * BPS, peak);
    if (fall > worst) worst = fall;
  }
  return Number(worst);
}

export function ratioBps(a: { prices: bigint[]; failureBps: number }): number {
  integer('failureBps', a.failureBps, 10_000);
  return 15_000 + Math.min(10_000, 2 * maxDrawdownBps(a.prices)) + Math.min(5_000, a.failureBps);
}

export function coverageOf(fee: bigint, priceE8: bigint): bigint {
  amount('fee', fee);
  price(priceE8);
  return (fee * priceE8) / E8;
}

export function premiumOf(a: { coverage: bigint; failureBps: number; ratioBps: number }): bigint {
  amount('coverage', a.coverage);
  integer('failureBps', a.failureBps, 10_000);
  integer('ratioBps', a.ratioBps);
  return (
    ceilDiv(a.coverage * BigInt(a.failureBps) * 15_000n, E8) + ceilDiv(a.coverage * BigInt(a.ratioBps) * 10n, E8)
  );
}

/** `reserved` is collateral already earmarked: the sum of ceil(coverage*ratioBps/10000) over pending covers. */
export function canCover(a: {
  balance: bigint;
  required: bigint;
  reserved: bigint;
  coverage: bigint;
  ratioBps: number;
}): boolean {
  for (const f of ['balance', 'required', 'reserved', 'coverage'] as const) amount(f, a[f]);
  integer('ratioBps', a.ratioBps);
  return a.balance - a.required - a.reserved >= ceilDiv(a.coverage * BigInt(a.ratioBps), BPS);
}
