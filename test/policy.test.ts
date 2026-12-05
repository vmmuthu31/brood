import { describe, expect, it } from 'vitest';
import {
  canCover, COVER_TERM_S, coverageOf, FAILURE_PRIOR, failureBps, MAX_COVER_TINYBARS, premiumOf, ratioBps,
} from '../src/underwriter/policy.ts';

const flat = [100n, 100n, 100n];
const ratio = (prices: bigint[], f = 500) => ratioBps({ prices, failureBps: f });

describe('underwriting policy', () => {
  it('no history gives the 1 of 20 prior', () => {
    expect(failureBps({ passes: 0, fails: 0 })).toBe(500);
  });

  it('pools retests and rounds up', () => {
    expect(failureBps({ passes: 1, fails: 0 })).toBe(477); // 10000/21 = 476.19
    expect(failureBps({ passes: 0, fails: 20 })).toBe(5250);
  });

  it('flat, empty and single-price histories add only the failure rate', () => {
    expect(ratio(flat)).toBe(15500);
    expect(ratio([])).toBe(15500);
    expect(ratio([100n])).toBe(15500);
  });

  it('a 10% fall adds 2000, a rise adds nothing', () => {
    expect(ratio([100n, 90n])).toBe(17500);
    expect(ratio([90n, 100n])).toBe(15500);
  });

  it('takes the largest fall from any earlier price, rounded up', () => {
    expect(ratio([50n, 100n, 95n, 80n, 200n, 190n])).toBe(19500); // 100 -> 80
    expect(ratio([3n, 2n], 0)).toBe(15000 + 2 * 3334);
  });

  it('caps both terms', () => {
    expect(ratio([100n, 1n], 0)).toBe(25000);
    expect(ratio(flat, 9000)).toBe(20000);
    expect(ratio([100n, 1n], 10000)).toBe(30000);
  });

  it('coverage is floored', () => {
    expect(coverageOf(150_000_000n, 100_000_000n)).toBe(150_000_000n);
    expect(coverageOf(3n, 50_000_000n)).toBe(1n);
  });

  it('premium is the sum of two rounded-up parts', () => {
    expect(premiumOf({ coverage: 100_000_000n, failureBps: 500, ratioBps: 15500 })).toBe(7_500_000n + 155_000n);
    expect(premiumOf({ coverage: 1n, failureBps: 500, ratioBps: 15500 })).toBe(2n);
    expect(premiumOf({ coverage: 0n, failureBps: 500, ratioBps: 15500 })).toBe(0n);
  });

  it('canCover is false one tinybar short, with collateral rounded up', () => {
    const a = { balance: 200n, required: 30n, reserved: 14n, coverage: 101n, ratioBps: 15500 }; // needs 157
    expect(canCover({ ...a, balance: 201n })).toBe(true);
    expect(canCover(a)).toBe(false);
    expect(canCover({ ...a, balance: 0n })).toBe(false);
  });

  it('rejects negative, non-bigint and non-integer input', () => {
    const cover = { balance: 1n, required: 0n, reserved: 0n, coverage: 1n, ratioBps: 15000 };
    for (const k of ['balance', 'required', 'reserved', 'coverage'] as const) {
      expect(() => canCover({ ...cover, [k]: -1n })).toThrow(RangeError);
      expect(() => canCover({ ...cover, [k]: 1 as never })).toThrow(TypeError);
    }
    expect(() => canCover({ ...cover, ratioBps: -1 })).toThrow(RangeError);
    expect(() => coverageOf(-1n, 1n)).toThrow(RangeError);
    expect(() => coverageOf(1 as never, 1n)).toThrow(TypeError);
    expect(() => coverageOf(1n, 0n)).toThrow(RangeError);
    expect(() => premiumOf({ coverage: -1n, failureBps: 500, ratioBps: 15500 })).toThrow(RangeError);
    expect(() => premiumOf({ coverage: 1n, failureBps: 0.5, ratioBps: 15500 })).toThrow(RangeError);
    expect(() => premiumOf({ coverage: 1n, failureBps: 500, ratioBps: -1 })).toThrow(RangeError);
    expect(() => failureBps({ passes: -1, fails: 0 })).toThrow(RangeError);
    expect(() => failureBps({ passes: 0, fails: 1.5 })).toThrow(RangeError);
    expect(() => ratio([100n, 0n])).toThrow(RangeError);
    expect(() => ratio([100 as never])).toThrow(TypeError);
    expect(() => ratio(flat, 10001)).toThrow(RangeError);
  });

  it('exports the cover constants', () => {
    expect([COVER_TERM_S, MAX_COVER_TINYBARS, FAILURE_PRIOR]).toEqual([86_400, 100_000_000n, '1 of 20']);
  });
});
