import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrivateKey } from '@hiero-ledger/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signerFor } from '../src/foundry/verdict.ts';
import { AskLimit, openRequest, PRICE_FLOOR, type PipelineDeps } from '../src/foundry/pipeline.ts';
import { DEFAULT_ECONOMY_CONFIG, economy, type EconomyConfig } from '../src/kernel/economy.ts';
import { EventStore } from '../src/kernel/events.ts';
import type { Books } from '../src/ledger/ledger.ts';

const cfg: EconomyConfig = { careful: 5000n, shutdown: 1000n, baseMarginBps: 2000, carefulMarginBps: 4000 };
const books = (capital: bigint, netMargin = 0n): Books => ({
  externalRevenue: 0n, externalCosts: 0n, internalIn: 0n, internalCosts: 0n, capital, netMargin, deposited: 0n,
});

describe('economy policy', () => {
  it('runway at the careful line is normal', () => {
    expect(economy(books(5000n), cfg)).toEqual({ mode: 'normal', marginBps: 2000, allowRepair: true, accept: true });
  });

  it('one tinybar below the careful line is careful', () => {
    expect(economy(books(4999n), cfg)).toEqual({ mode: 'careful', marginBps: 4000, allowRepair: false, accept: true });
  });

  it('runway at the shutdown line is careful', () => {
    expect(economy(books(1000n), cfg).mode).toBe('careful');
  });

  it('one tinybar below the shutdown line is shutdown, declining with balance_low', () => {
    expect(economy(books(999n), cfg)).toEqual({
      mode: 'shutdown', marginBps: 4000, allowRepair: false, accept: false, reason: 'balance_low',
    });
  });

  it('a negative net margin lowers the runway', () => {
    expect(economy(books(6000n, -1000n), cfg).mode).toBe('normal');
    expect(economy(books(6000n, -1001n), cfg).mode).toBe('careful');
    expect(economy(books(6000n, -5001n), cfg).mode).toBe('shutdown');
  });

  it('a negative runway is shutdown', () => {
    expect(economy(books(0n, -1n), cfg).mode).toBe('shutdown');
  });

  it('a positive net margin raises the runway', () => {
    expect(economy(books(2000n, 3000n), cfg).mode).toBe('normal');
  });

  it('is pure: same books, same answer, no clock', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      const a = economy(books(4000n), cfg);
      vi.setSystemTime(10 ** 12);
      expect(economy(books(4000n), cfg)).toEqual(a);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not change the books it reads', () => {
    const b = books(4000n, 5n);
    economy(b, cfg);
    expect(b).toEqual(books(4000n, 5n));
  });

  it('exports defaults of 5_000_000 / 1_000_000 tinybars and 2000 / 4000 bps', () => {
    expect(DEFAULT_ECONOMY_CONFIG).toEqual({
      careful: 5_000_000n, shutdown: 1_000_000n, baseMarginBps: 2000, carefulMarginBps: 4000,
    });
    expect(economy(books(5_000_000n), DEFAULT_ECONOMY_CONFIG).mode).toBe('normal');
  });
});

describe('economy config validation', () => {
  const bad = (patch: Partial<Record<keyof EconomyConfig, unknown>>, field: string) =>
    expect(() => economy(books(1n), { ...cfg, ...patch } as EconomyConfig)).toThrow(
      expect.objectContaining({ name: 'RangeError', message: expect.stringContaining(field) }),
    );

  it('rejects negative bigints', () => {
    bad({ careful: -1n }, 'careful');
    bad({ shutdown: -1n }, 'shutdown');
  });
  it('rejects careful below shutdown', () => bad({ careful: 999n }, 'careful'));
  it('rejects margins out of order or out of range', () => {
    bad({ baseMarginBps: -1 }, 'baseMarginBps');
    bad({ baseMarginBps: 4001 }, 'baseMarginBps');
    bad({ carefulMarginBps: 100001 }, 'carefulMarginBps');
  });
  it('rejects non-integer margins', () => {
    bad({ baseMarginBps: 1.5 }, 'baseMarginBps');
    bad({ carefulMarginBps: Number.NaN }, 'carefulMarginBps');
  });
  it('accepts equal thresholds and equal margins', () => {
    expect(() => economy(books(1n), { careful: 5n, shutdown: 5n, baseMarginBps: 0, carefulMarginBps: 0 })).not.toThrow();
    expect(() => economy(books(1n), { ...cfg, carefulMarginBps: 100000 })).not.toThrow();
  });
});

describe('economy in the pipeline', () => {
  let dir: string;
  let store: EventStore;
  const ask = vi.fn<PipelineDeps['ask']>();
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'economy-'));
    store = new EventStore(join(dir, 'events.db'));
    ask.mockReset();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // Build cost 10_000_000, cost 15_000_000: threshold 18_000_000 at 2000 bps, 21_000_000 at 4000 bps.
  const deps = (extra: Partial<PipelineDeps> = {}): PipelineDeps => ({
    store, fetcher: vi.fn(), ask, foundryId: 'foundry', meterPrice: 2_500_000n, signer: signerFor(PrivateKey.generateECDSA()),
    askLimit: new AskLimit(store, 'foundry', 100), ...extra,
  });
  const request = (activationFee: bigint) => ({
    need: 'balance of an account', exam: {} as never, pricePerCall: PRICE_FLOOR, activationFee,
  });
  const normal = () => economy(books(10_000_000n));
  const careful = () => economy(books(2_000_000n));
  const shutdown = () => economy(books(0n));

  it('declines every request in shutdown with balance_low in the stored decline data, asking no model', () => {
    const r = openRequest(deps({ economy: shutdown }), request(1_000_000_000n));
    expect(r.state).toBe('declined');
    expect(r.quote.accept).toBe(false);
    expect(r.quote.reason).toContain('balance_low');
    const declined = store.all(r.id).find((e) => e.to === 'declined')!;
    expect(declined.data).toMatchObject({ accept: false, reason: 'balance_low' });
    expect(ask).not.toHaveBeenCalled();
  });

  it('quotes at the normal margin', () => {
    expect(openRequest(deps({ economy: normal }), request(17_800_000n)).state).toBe('quoted');
  });

  it('counts the publication cost as a running cost, so a quote that ignored network fees is declined', () => {
    // Without it: cost 15_000_000, threshold 18_000_000 (as above). A publication cost of 2_500_000 makes the cost 17_500_000 and the threshold 21_000_000.
    const fee = 17_800_000n; // income 18_000_000: quoted without the cost, declined with it
    expect(openRequest(deps({ economy: normal }), request(fee)).state).toBe('quoted');
    const r = openRequest(deps({ economy: normal, publicationCost: 2_500_000n }), request(fee));
    expect(r.state).toBe('declined');
    expect(r.quote.cost).toBe(17_500_000n);
    expect(openRequest(deps({ economy: normal, publicationCost: 2_500_000n }), request(21_000_000n)).state).toBe('quoted'); // threshold 21_000_000
  });

  it('careful margin raises the threshold', () => {
    const fee = 19_000_000n; // income 19_200_000: between 18_000_000 and 21_000_000
    expect(openRequest(deps({ economy: normal }), request(fee)).state).toBe('quoted');
    const r = openRequest(deps({ economy: careful }), request(fee));
    expect(r.state).toBe('declined');
    expect(r.quote.reason).toContain('4000 bps');
    expect(openRequest(deps({ economy: careful }), request(21_000_000n)).state).toBe('quoted');
  });

  it('reads the economy anew for each request', () => {
    let mode = normal;
    const d = deps({ economy: () => mode() });
    expect(openRequest(d, request(19_000_000n)).state).toBe('quoted');
    mode = careful;
    expect(openRequest(d, request(19_000_000n)).state).toBe('declined');
  });

  it('without an economy behaves as before: default 2000 bps', () => {
    expect(openRequest(deps(), request(19_000_000n)).state).toBe('quoted');
    const r = openRequest(deps(), request(0n));
    expect(r.state).toBe('declined');
    expect(r.quote.reason).toContain('2000 bps');
  });
});
