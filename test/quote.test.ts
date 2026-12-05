import { describe, expect, it } from 'vitest';
import { PIPELINE_DEFAULTS, quote, type QuoteInput } from '../src/kernel/quote.ts';

const base: QuoteInput = {
  activationFee: 0n,
  pricePerCall: 0n,
  expectedCalls: 0,
  buildCost: 1000n,
  repairProbBps: 5000,
  runningCost: 0n,
  premium: 0n,
  marginBps: 2000,
  priceFloor: 0n,
};

// Cost = 1000 + 500 = 1500, threshold = 1500 * 12000 / 10000 = 1800.
describe('quote decision', () => {
  it('accepts when income equals the margin threshold (1800n)', () => {
    const q = quote({ ...base, activationFee: 1800n });
    expect(q.cost).toBe(1500n);
    expect(q.income).toBe(1800n);
    expect(q.accept).toBe(true);
  });

  it('declines when income is one tinybar below the threshold (1799n)', () => {
    const q = quote({ ...base, activationFee: 1799n });
    expect(q.income).toBe(1799n);
    expect(q.accept).toBe(false);
  });

  it('computes income as activationFee + pricePerCall * expectedCalls', () => {
    const q = quote({ ...base, activationFee: 100n, pricePerCall: 40n, expectedCalls: 20 });
    expect(q.income).toBe(900n);
  });

  it('declines a price below the floor with a reason containing "floor"', () => {
    const q = quote({ ...base, activationFee: 10000n, pricePerCall: 9n, expectedCalls: 1, priceFloor: 10n });
    expect(q.accept).toBe(false);
    expect(q.reason).toContain('floor');
  });

  it('accepts a price exactly at the floor', () => {
    const q = quote({ ...base, activationFee: 1800n, pricePerCall: 10n, expectedCalls: 0, priceFloor: 10n });
    expect(q.accept).toBe(true);
  });

  it('states the numbers in the reason', () => {
    const accepted = quote({ ...base, activationFee: 1800n });
    expect(accepted.reason).toContain('1800');
    expect(accepted.reason).toContain('1500');
    const declined = quote({ ...base, activationFee: 1799n });
    expect(declined.reason).toContain('1799');
    expect(declined.reason).toContain('1800');
    expect(declined.reason).not.toContain('floor');
  });

  it('includes running cost and premium in cost', () => {
    const q = quote({ ...base, runningCost: 200n, premium: 300n });
    expect(q.cost).toBe(1000n + 500n + 200n + 300n);
  });

  it('truncates the repair and margin divisions as bigint division does', () => {
    // repair: 1 * 5000 / 10000 = 0; cost = 1; threshold = 1 * 12000 / 10000 = 1
    const q = quote({ ...base, buildCost: 1n, activationFee: 1n });
    expect(q.cost).toBe(1n);
    expect(q.accept).toBe(true);
  });
});

describe('pipeline defaults', () => {
  it('exports the pipeline defaults', () => {
    expect(PIPELINE_DEFAULTS).toEqual({
      expectedCalls: 20,
      repairProbBps: 5000,
      marginBps: 2000,
      premium: 0n,
    });
  });
});

describe('input validation', () => {
  const bigintFields = ['activationFee', 'pricePerCall', 'buildCost', 'runningCost', 'premium', 'priceFloor'] as const;

  for (const field of bigintFields) {
    it(`throws on a negative ${field}`, () => {
      expect(() => quote({ ...base, [field]: -1n })).toThrow();
    });
  }

  it('throws on a non-bigint money amount', () => {
    expect(() => quote({ ...base, buildCost: 1000 as unknown as bigint })).toThrow();
  });

  it('throws on a non-integer expectedCalls', () => {
    expect(() => quote({ ...base, expectedCalls: 1.5 })).toThrow();
  });

  it('throws on a negative expectedCalls', () => {
    expect(() => quote({ ...base, expectedCalls: -1 })).toThrow();
  });

  it('throws on a non-integer repairProbBps', () => {
    expect(() => quote({ ...base, repairProbBps: 0.5 })).toThrow();
  });

  it('throws on a negative repairProbBps', () => {
    expect(() => quote({ ...base, repairProbBps: -1 })).toThrow();
  });

  it('throws on a non-integer marginBps', () => {
    expect(() => quote({ ...base, marginBps: 20.5 })).toThrow();
  });

  it('throws on a negative marginBps', () => {
    expect(() => quote({ ...base, marginBps: -1 })).toThrow();
  });
});
