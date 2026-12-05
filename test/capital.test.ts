import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bookCapital, createTopic, reconcileSettled } from '../src/ledger/hcs.ts';
import { Ledger } from '../src/ledger/ledger.ts';

// Offline: the mirror node is a stub.
const FOUNDRY = '0.0.100';
const METER = '0.0.200';

let dir: string;
let ledger: Ledger;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brood-cap-'));
  ledger = new Ledger(join(dir, 'ledger.db'), [FOUNDRY, METER]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Lines = Record<string, number>;
const tx = (id: string, lines: Lines, extra: Record<string, unknown> = {}) => ({
  transaction_id: id,
  result: 'SUCCESS',
  nonce: 0,
  scheduled: false,
  charged_tx_fee: 10,
  transfers: Object.entries(lines).map(([account, amount]) => ({ account, amount })),
  ...extra,
});

/** The history, one page per array. */
const mirror = (...pages: unknown[][]) =>
  vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    const page = Number(url.searchParams.get('page') ?? 0);
    const next = page + 1 < pages.length ? `${url.pathname}${url.search.replace(/&page=\d+/, '')}&page=${page + 1}` : null;
    return Response.json({ transactions: pages[page], links: { next } });
  });

const funding = tx('0.0.2-1-000000001', { '0.0.2': -5010, [FOUNDRY]: 5000, '0.0.3': 10 });

describe('bookCapital', () => {
  it('books what arrived before the first spend as capital, across pages', async () => {
    const refill = tx('0.0.4-2-000000001', { '0.0.4': -710, [FOUNDRY]: 700, '0.0.3': 10 });
    await expect(bookCapital(ledger, FOUNDRY, mirror([], [funding], [refill]))).resolves.toBe(2);
    expect(ledger.entries()).toMatchObject([
      { txId: '0.0.2@1.000000001', serviceId: null, direction: 'in', kind: 'capital', counterparty: '0.0.2', amount: 5000n },
      { txId: '0.0.4@2.000000001', kind: 'capital', counterparty: '0.0.4', amount: 700n },
    ]);
    expect(ledger.books()).toMatchObject({ capital: 5700n, externalRevenue: 0n, netMargin: 0n });
  });

  it('books nothing twice', async () => {
    await bookCapital(ledger, FOUNDRY, mirror([funding]));
    await expect(bookCapital(ledger, FOUNDRY, mirror([funding]))).resolves.toBe(0);
    expect(ledger.entries()).toHaveLength(1);
  });

  it('stops at the first spend, so a sale or a later top-up is never taken for capital', async () => {
    const spend = tx('0.0.9-3-000000001', { [FOUNDRY]: -100, [METER]: 100 });
    const sale = tx('0.0.9-4-000000001', { '0.0.300': -50, [FOUNDRY]: 50 });
    await bookCapital(ledger, FOUNDRY, mirror([funding, spend, sale]));
    expect(ledger.entries()).toMatchObject([{ kind: 'capital', amount: 5000n }]);
  });

  it('does not take a fee for a spend, and skips failed transactions', async () => {
    const feeOnly = tx(`${FOUNDRY}-2-000000001`, { [FOUNDRY]: -10, '0.0.3': 10 });
    const failed = tx('0.0.9-3-000000001', { [FOUNDRY]: -100, [METER]: 100 }, { result: 'INSUFFICIENT_PAYER_BALANCE' });
    const later = tx('0.0.4-4-000000001', { '0.0.4': -80, [FOUNDRY]: 70, '0.0.3': 10 });
    await expect(bookCapital(ledger, FOUNDRY, mirror([funding, feeOnly, failed, later]))).resolves.toBe(2);
    expect(ledger.books().capital).toBe(5070n);
  });

  it('keeps amounts past 2^53 exact', async () => {
    const body = `{"transactions":[{"transaction_id":"0.0.2-1-000000001","result":"SUCCESS","nonce":0,"scheduled":false,
      "charged_tx_fee":0,"transfers":[{"account":"0.0.2","amount":-9007199254740993},
      {"account":"${FOUNDRY}","amount":9007199254740993}]}],"links":{"next":null}}`;
    await bookCapital(ledger, FOUNDRY, async () => new Response(body));
    expect(ledger.books().capital).toBe(9007199254740993n);
  });

  it('refuses a malformed account id', async () => {
    await expect(bookCapital(ledger, 'x', mirror([]))).rejects.toThrow(TypeError);
  });
});

describe('reconcileSettled', () => {
  it('waits for a mirror node that is behind', async () => {
    ledger.record({ txId: '0.0.2@1.000000001', serviceId: null, direction: 'in', kind: 'capital', counterparty: '0.0.2', amount: 5000n });
    const behind = mirror([]);
    const caughtUp = mirror([funding]);
    let calls = 0;
    const lagging: typeof fetch = (input, init) => (++calls < 3 ? behind : caughtUp)(input, init);
    await expect(reconcileSettled(ledger, FOUNDRY, lagging, { attempts: 5, delayMs: 0 })).resolves.toEqual({
      missing: [], unmatched: [],
    });
    expect(calls).toBe(3);
  });

  it('gives the last answer after the last attempt', async () => {
    const fetch = mirror([funding]);
    await expect(reconcileSettled(ledger, FOUNDRY, fetch, { attempts: 2, delayMs: 0 })).resolves.toEqual({
      missing: ['0.0.2@1.000000001'], unmatched: [],
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('retries an error and throws the last one', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('', { status: 503 }));
    await expect(reconcileSettled(ledger, FOUNDRY, fetch, { attempts: 3, delayMs: 0 })).rejects.toThrow('HTTP 503');
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe('createTopic', () => {
  it('does not echo a malformed key', async () => {
    const key = 'not-a-key-SECRET';
    const error = await createTopic(FOUNDRY, key).catch((e: Error) => e);
    expect((error as Error).message).toBe(`invalid ECDSA private key for account ${FOUNDRY}`);
    expect((error as Error).cause).toBeUndefined();
  });

  it('does not echo a key passed in the account id position', async () => {
    const key = 'ab'.repeat(32);
    await expect(createTopic(key, FOUNDRY)).rejects.toThrow('invalid Hedera account id');
  });
});
