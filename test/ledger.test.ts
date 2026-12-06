import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalTxId, Ledger, type Entry } from '../src/ledger/ledger.ts';

const BUYER = '0.0.100'; // one of our own wallets
const METER = '0.0.200';
const OUTSIDER = '0.0.999';
const OWN = [BUYER, METER];

let dir: string;
let path: string;
let l: Ledger;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brood-'));
  path = join(dir, 'ledger.db');
  l = new Ledger(path, OWN);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const entry = (over: Partial<Entry> = {}): Entry => ({
  txId: 't1',
  serviceId: 's1',
  direction: 'in',
  kind: 'call',
  counterparty: OUTSIDER,
  amount: 100n,
  ...over,
});
const inbound = (counterparty: string, amount: bigint, txId = 't1') => entry({ counterparty, amount, txId });
const outbound = (counterparty: string, amount: bigint, txId = 't1') =>
  entry({ direction: 'out', kind: 'inference', counterparty, amount, txId });
const capital = (amount: bigint) => entry({ txId: 'seed', serviceId: null, kind: 'capital', amount });
const ZERO = {
  externalRevenue: 0n,
  externalCosts: 0n,
  internalIn: 0n,
  internalCosts: 0n,
  capital: 0n,
  netMargin: 0n,
  deposited: 0n,
};

describe('books', () => {
  it('is all zero when empty', () => {
    expect(l.books()).toEqual(ZERO);
  });

  it('never counts own wallets as revenue', () => {
    l.record(inbound(BUYER, 500n));
    l.record(inbound(OUTSIDER, 300n, 't2'));
    expect(l.books()).toMatchObject({ externalRevenue: 300n, internalIn: 500n, netMargin: 300n });
  });

  it('keeps capital out of margin', () => {
    l.record(capital(10n ** 10n));
    expect(l.books()).toEqual({ ...ZERO, capital: 10n ** 10n });
  });

  it('counts a seed from our own wallet as capital only', () => {
    l.record(entry({ kind: 'capital', counterparty: BUYER, amount: 7n }));
    expect(l.books()).toEqual({ ...ZERO, capital: 7n });
  });

  it('counts a refund to an outsider against revenue, not as a cost', () => {
    l.record(inbound(OUTSIDER, 300n, 't1'));
    l.record(entry({ direction: 'out', kind: 'refund', counterparty: OUTSIDER, amount: 300n, txId: 't2' }));
    expect(l.books()).toEqual(ZERO);
  });

  it('deducts payments to our own meter', () => {
    l.record(outbound(METER, 40n));
    expect(l.books()).toMatchObject({ internalCosts: 40n, externalCosts: 0n, netMargin: -40n });
  });

  it('counts every other outflow as a cost, whatever its kind', () => {
    l.record(entry({ direction: 'out', kind: 'fee', amount: 3n, txId: 'a' }));
    l.record(entry({ direction: 'out', kind: 'capital', counterparty: METER, amount: 5n, txId: 'b' }));
    expect(l.books()).toEqual({ ...ZERO, externalCosts: 3n, internalCosts: 5n, netMargin: -8n });
  });

  it('nets external revenue against both kinds of cost', () => {
    l.record(inbound(OUTSIDER, 1000n, 'a'));
    l.record(inbound(BUYER, 900n, 'b'));
    l.record(outbound(OUTSIDER, 100n, 'c'));
    l.record(outbound(METER, 40n, 'd'));
    l.record(capital(5000n));
    expect(l.books()).toEqual({
      externalRevenue: 1000n,
      externalCosts: 100n,
      internalIn: 900n,
      internalCosts: 40n,
      capital: 5000n,
      netMargin: 860n,
      deposited: 0n,
    });
  });

  it('filters to one service', () => {
    l.record(inbound(OUTSIDER, 10n, 'a'));
    l.record(entry({ txId: 'b', serviceId: 's2', amount: 20n }));
    l.record(capital(30n));
    expect(l.books('s1')).toEqual({ ...ZERO, externalRevenue: 10n, netMargin: 10n });
    expect(l.books('s2')).toEqual({ ...ZERO, externalRevenue: 20n, netMargin: 20n });
    expect(l.books('none')).toEqual(ZERO);
    expect(l.books()).toMatchObject({ externalRevenue: 30n, capital: 30n });
  });

  it('sums exactly beyond the 64-bit integer range', () => {
    l.record(inbound(OUTSIDER, 2n ** 63n, 'a'));
    l.record(inbound(OUTSIDER, 2n ** 63n + 1n, 'b'));
    expect(l.books().externalRevenue).toBe(2n ** 64n + 1n);
  });
});

describe('warranty kinds', () => {
  const VAULT = '0.0.300';

  it.each(['in', 'out'] as const)('counts a deposit booked %s in deposited only', (direction) => {
    l.record(entry({ direction, kind: 'deposit', counterparty: VAULT, amount: 70n }));
    expect(l.books()).toEqual({ ...ZERO, deposited: 70n });
  });

  it.each(['in', 'out'] as const)('takes a withdrawal booked %s off deposited only', (direction) => {
    l.record(entry({ txId: 'a', direction: 'out', kind: 'deposit', counterparty: METER, amount: 70n }));
    l.record(entry({ txId: 'b', direction, kind: 'withdraw', counterparty: METER, amount: 30n }));
    expect(l.books()).toEqual({ ...ZERO, deposited: 40n });
  });

  it('books an internal premium as a cost for the payer and internal income for the receiver', () => {
    const premium = { kind: 'premium', amount: 9n } as const;
    l.record(entry({ ...premium, direction: 'out', counterparty: METER }));
    const receiver = new Ledger(join(dir, 'underwriter.db'), OWN);
    receiver.record(entry({ ...premium, counterparty: BUYER }));
    expect(l.books()).toEqual({ ...ZERO, internalCosts: 9n, netMargin: -9n });
    expect(receiver.books()).toEqual({ ...ZERO, internalIn: 9n });
  });

  it('books a payout to an outsider as an external cost', () => {
    l.record(entry({ direction: 'out', kind: 'payout', amount: 25n }));
    expect(l.books()).toEqual({ ...ZERO, externalCosts: 25n, netMargin: -25n });
  });
});

describe('record', () => {
  it('records a settlement once', () => {
    expect(l.record(entry())).toBe(true);
    expect(l.record(entry())).toBe(false);
    expect(l.books().externalRevenue).toBe(100n);
  });

  it('never overwrites a recorded entry', () => {
    l.record(entry());
    expect(l.record(entry({ amount: 999n, counterparty: BUYER }))).toBe(false);
    expect(l.entries()).toEqual([{ ...entry(), internal: false }]);
  });

  it('records both sides of one transaction', () => {
    expect(l.record(outbound(METER, 40n))).toBe(true);
    expect(l.record(inbound(BUYER, 40n))).toBe(true);
    expect(l.entries()).toHaveLength(2);
  });

  it.each<[string, Record<string, unknown>]>([
    ['a zero amount', { amount: 0n }],
    ['a negative amount', { amount: -1n }],
    ['a number amount', { amount: 1 }],
    ['a fractional amount', { amount: 1.5 }],
    ['a string amount', { amount: '1' }],
    ['a missing amount', { amount: undefined }],
    ['an empty txId', { txId: '' }],
    ['a missing txId', { txId: undefined }],
    ['an empty counterparty', { counterparty: '' }],
    ['a missing counterparty', { counterparty: undefined }],
    ['an unknown direction', { direction: 'sideways' }],
    ['an unknown kind', { kind: 'revenue' }],
    ['a blank counterparty', { counterparty: '   ' }],
    ['a counterparty that is not an account id', { counterparty: 'meter' }],
    ['a two-part counterparty', { counterparty: '0.200' }],
    ['a malformed checksum', { counterparty: '0.0.200-abc' }],
    ['an empty serviceId', { serviceId: '' }],
    ['a missing serviceId', { serviceId: undefined }],
    ['a number serviceId', { serviceId: 1 }],
  ])('refuses %s and writes nothing', (_name, bad) => {
    expect(() => l.record({ ...entry(), ...bad } as unknown as Entry)).toThrow(TypeError);
    expect(l.entries()).toEqual([]);
    // The key stays free for the corrected entry.
    expect(l.record(entry())).toBe(true);
  });
});

describe('canonicalTxId', () => {
  it.each([
    ['0.0.5@1700000000.123456789', '0.0.5@1700000000.123456789'],
    ['0.0.5-1700000000-123456789', '0.0.5@1700000000.123456789'],
    ['0.0.5@1700000000.5', '0.0.5@1700000000.000000005'],
    ['0.0.5-1700000000-5', '0.0.5@1700000000.000000005'],
    ['0.0.5-1700000000-000000005', '0.0.5@1700000000.000000005'],
    ['0.0.5-1700000000-5?scheduled', '0.0.5@1700000000.000000005?scheduled'],
    ['0.0.5-1700000000-5/2', '0.0.5@1700000000.000000005/2'],
    ['0.0.5@1700000000.5?scheduled/2', '0.0.5@1700000000.000000005?scheduled/2'],
  ])('writes %s as %s', (given, expected) => {
    expect(canonicalTxId(given)).toBe(expected);
  });

  it.each([
    't1',
    '',
    'seed-1-2',
    '0.0.5',
    '0.0.5@1700000000',
    '0.0.5@1700000000-5',
    '0.0.5-1700000000.5',
    '0.0.5@1700000000.1234567890',
    '0.0.5-1700000000-5?other',
    ' 0.0.5-1700000000-5',
    'x0.0.5-1700000000-5',
  ])('leaves %j unchanged', (other) => {
    expect(canonicalTxId(other)).toBe(other);
  });
});

describe('settlement ids', () => {
  const sdk = '0.0.5@1700000000.000000005';
  const mirror = '0.0.5-1700000000-000000005';

  it.each([
    [sdk, mirror],
    [mirror, sdk],
    [sdk, '0.0.5@1700000000.5'],
  ])('records %s then %s once', (first, second) => {
    expect(l.record(entry({ txId: first }))).toBe(true);
    expect(l.record(entry({ txId: second }))).toBe(false);
    expect(l.books().externalRevenue).toBe(100n);
    expect(l.entries().map((e) => e.txId)).toEqual([sdk]);
  });

  it('keeps a child transaction apart from its parent', () => {
    expect(l.record(entry({ txId: mirror }))).toBe(true);
    expect(l.record(entry({ txId: `${mirror}/1` }))).toBe(true);
  });
});

describe('own accounts', () => {
  it.each([' 0.0.200 ', '0.0.200\n', '0.0.200-abcde'])('matches a config entry written %j', (written) => {
    const other = new Ledger(join(dir, 'other.db'), [written]);
    other.record(inbound(METER, 5n));
    expect(other.books()).toEqual({ ...ZERO, internalIn: 5n });
  });

  it.each([' 0.0.200 ', '0.0.200\t', '0.0.200-abcde', ' 0.0.200-abcde '])(
    'matches a counterparty written %j and stores it plain',
    (written) => {
      l.record(inbound(written, 5n));
      expect(l.books()).toEqual({ ...ZERO, internalIn: 5n });
      expect(l.entries()[0]?.counterparty).toBe(METER);
    },
  );

  it.each(['', '  ', 'meter', '0.200', '0.0.200.1', '0.0.200-abc', '0.0.200-ABCDE', '0.0.200,0.0.100'])(
    'refuses the config entry %j',
    (bad) => {
      expect(() => new Ledger(join(dir, 'other.db'), [METER, bad])).toThrow(TypeError);
    },
  );
});

describe('entries', () => {
  it('returns entries in record order, flagged internal by counterparty', () => {
    const a = inbound(BUYER, 1n, 'z');
    const b = capital(2n);
    const c = outbound(OUTSIDER, 3n, 'a');
    [a, b, c].forEach((e) => l.record(e));
    expect(l.entries()).toStrictEqual([
      { ...a, internal: true },
      { ...b, internal: false },
      { ...c, internal: false },
    ]);
  });

  it('survives reopening the file', () => {
    l.record(entry({ amount: 2n ** 70n }));
    const reopened = new Ledger(path, OWN);
    expect(reopened.entries()).toEqual([{ ...entry({ amount: 2n ** 70n }), internal: false }]);
    expect(reopened.record(entry())).toBe(false);
  });
});
