import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bookFees } from '../src/ledger/fees.ts';
import { publishPending, reconcile } from '../src/ledger/hcs.ts';
import { EventStore } from '../src/kernel/events.ts';
import { Outbox } from '../src/kernel/outbox.ts';
import { Ledger, type Entry } from '../src/ledger/ledger.ts';

const ACCOUNT = '0.0.100';
const OUTSIDER = '0.0.999';
const FACILITATOR = '0.0.7162784';
const TOPIC = '0.0.555';
const MIRROR = 'https://testnet.mirrornode.hedera.com';

let dir: string;
let ledger: Ledger;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brood-fees-'));
  ledger = new Ledger(join(dir, 'ledger.db'), [ACCOUNT]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// Shapes as the testnet mirror node returns them.
const tx = (
  id: string,
  transfers: [string, bigint][],
  over: { result?: string; fee?: bigint; nonce?: number } = {},
): string => {
  const lines = transfers.map(([account, amount]) => `{"account":"${account}","amount":${amount},"is_approval":false}`);
  return `{"transaction_id":"${id}","result":"${over.result ?? 'SUCCESS'}","nonce":${over.nonce ?? 0},` +
    `"scheduled":false,"charged_tx_fee":${over.fee ?? 500n},"transfers":[${lines.join(',')}]}`;
};
const page = (txs: string[], next: string | null = null) =>
  `{"transactions":[${txs.join(',')}],"links":{"next":${JSON.stringify(next)}}}`;
const mirror = (...pages: string[]) => {
  const asked: string[] = [];
  const fetchPage = (async (url: string | URL) => {
    asked.push(String(url));
    const body = pages[asked.length - 1];
    return body === undefined ? new Response('no', { status: 500 }) : new Response(body);
  }) as typeof fetch;
  return { asked, fetchPage };
};
const feeOnly = (id: string, fee = 466_595n, over: { result?: string } = {}) =>
  tx(id, [['0.0.802', fee], [ACCOUNT, -fee]], { fee, ...over });
const payment = (id: string, amount = 100n) =>
  tx(id, [[FACILITATOR, -500n], ['0.0.802', 500n], [ACCOUNT, amount], [OUTSIDER, -amount]]);
const entry = (over: Partial<Entry> = {}): Entry => ({
  txId: `${FACILITATOR}@1796000000.000000001`, serviceId: 'svc-1', direction: 'in', kind: 'call',
  counterparty: OUTSIDER, amount: 100n, ...over,
});

describe('bookFees', () => {
  it('books a fee-only transaction once across two runs', async () => {
    const body = page([feeOnly(`${ACCOUNT}-1796000001-000000001`)]);
    expect(await bookFees(ledger, ACCOUNT, mirror(body).fetchPage)).toEqual({ booked: 1, total: 466_595n });
    expect(await bookFees(ledger, ACCOUNT, mirror(body).fetchPage)).toEqual({ booked: 0, total: 0n });
    expect(ledger.entries()).toEqual([
      {
        txId: `${ACCOUNT}@1796000001.000000001`, serviceId: null, direction: 'out', kind: 'fee',
        counterparty: '0.0.98', amount: 466_595n, internal: false,
      },
    ]);
  });

  it('books no fee for a transaction the account did not pay for', async () => {
    const { fetchPage } = mirror(
      page([
        payment(`${FACILITATOR}-1796000001-000000001`),
        tx(`${OUTSIDER}-1796000002-000000002`, [[ACCOUNT, 5n], [OUTSIDER, -5n]]),
      ]),
    );
    expect(await bookFees(ledger, ACCOUNT, fetchPage)).toEqual({ booked: 0, total: 0n });
    expect(ledger.entries()).toEqual([]);
  });

  const selfPaid = (id: string) => tx(id, [['0.0.802', 500n], [ACCOUNT, -600n], [OUTSIDER, 100n]]);

  it('books the fee of a transaction that also moved value under <id>/fee, once', async () => {
    const body = page([selfPaid(`${ACCOUNT}-1796000003-000000003`)]);
    expect(await bookFees(ledger, ACCOUNT, mirror(body).fetchPage)).toEqual({ booked: 1, total: 500n });
    expect(await bookFees(ledger, ACCOUNT, mirror(body).fetchPage)).toEqual({ booked: 0, total: 0n });
    expect(ledger.entries()).toEqual([
      {
        txId: `${ACCOUNT}@1796000003.000000003/fee`, serviceId: null, direction: 'out', kind: 'fee',
        counterparty: '0.0.98', amount: 500n, internal: false,
      },
    ]);
  });

  it('books the fee beside the payment, and reconcile matches both', async () => {
    const id = `${ACCOUNT}@1796000003.000000003`;
    ledger.record(entry({ txId: id, direction: 'out', kind: 'premium', amount: 100n }));
    const body = page([selfPaid(`${ACCOUNT}-1796000003-000000003`)]);
    expect(await bookFees(ledger, ACCOUNT, mirror(body).fetchPage)).toEqual({ booked: 1, total: 500n });
    expect(ledger.books().externalCosts).toBe(600n);
    expect(await reconcile(ledger, ACCOUNT, mirror(body).fetchPage)).toEqual({ missing: [], unmatched: [] });
  });

  it('reconcile still misses a payment of which only the fee is booked', async () => {
    const body = page([selfPaid(`${ACCOUNT}-1796000003-000000003`)]);
    await bookFees(ledger, ACCOUNT, mirror(body).fetchPage);
    expect(await reconcile(ledger, ACCOUNT, mirror(body).fetchPage)).toEqual({
      missing: [`${ACCOUNT}@1796000003.000000003`], unmatched: [],
    });
  });

  it('reconcile reports a fee entry with no transaction on chain', async () => {
    await bookFees(ledger, ACCOUNT, mirror(page([selfPaid(`${ACCOUNT}-1796000003-000000003`)])).fetchPage);
    expect(await reconcile(ledger, ACCOUNT, mirror(page([])).fetchPage)).toEqual({
      missing: [], unmatched: [`${ACCOUNT}@1796000003.000000003/fee`],
    });
  });

  it('does not book a fee again for a transaction already booked as a payment', async () => {
    ledger.record(entry({ txId: `${ACCOUNT}@1796000001.000000001`, direction: 'out', kind: 'call', amount: 7n }));
    const { fetchPage } = mirror(page([feeOnly(`${ACCOUNT}-1796000001-000000001`)]));
    expect(await bookFees(ledger, ACCOUNT, fetchPage)).toEqual({ booked: 0, total: 0n });
    expect(ledger.entries()).toHaveLength(1);
  });

  it('keeps amounts above 2^53 exact', async () => {
    const fee = 9007199254740993n;
    const { fetchPage } = mirror(page([feeOnly(`${ACCOUNT}-1796000001-000000001`, fee)]));
    expect(await bookFees(ledger, ACCOUNT, fetchPage)).toEqual({ booked: 1, total: fee });
    expect(ledger.entries()[0]!.amount).toBe(fee);
  });

  it('follows pagination, within the bound', async () => {
    const next = (n: number) => `/api/v1/transactions?account.id=${ACCOUNT}&limit=100&order=asc&timestamp=gt:${n}`;
    const { asked, fetchPage } = mirror(
      page([feeOnly(`${ACCOUNT}-1796000001-000000001`, 10n)], next(1)),
      page([], next(2)),
      page([feeOnly(`${ACCOUNT}-1796000002-000000002`, 20n)]),
    );
    expect(await bookFees(ledger, ACCOUNT, fetchPage)).toEqual({ booked: 2, total: 30n });
    expect(asked).toEqual([
      `${MIRROR}/api/v1/transactions?account.id=${ACCOUNT}&limit=100&order=asc`, MIRROR + next(1), MIRROR + next(2),
    ]);
    let calls = 0;
    const endless = (async () => {
      calls++;
      return new Response(page([], '/api/v1/transactions?again'));
    }) as typeof fetch;
    await expect(bookFees(ledger, ACCOUNT, endless)).rejects.toThrow(/pages/);
    expect(calls).toBe(500);
  });

  it('books nothing when the mirror node fails part-way', async () => {
    const { fetchPage } = mirror(
      page([feeOnly(`${ACCOUNT}-1796000001-000000001`)], '/api/v1/transactions?next'),
    );
    await expect(bookFees(ledger, ACCOUNT, fetchPage)).rejects.toThrow(/HTTP 500/);
    expect(ledger.entries()).toEqual([]);
  });

  it('books the fee a failed transaction of the account was charged, and no other failure', async () => {
    const { fetchPage } = mirror(
      page([
        feeOnly(`${ACCOUNT}-1796000001-000000001`, 300n, { result: 'INVALID_TOPIC_ID' }),
        // not paid for by the account
        tx(`${FACILITATOR}-1796000002-000000002`, [[FACILITATOR, -500n], ['0.0.802', 500n], [ACCOUNT, 100n], [OUTSIDER, -100n]], { result: 'INSUFFICIENT_ACCOUNT_BALANCE' }),
        // paid for, but nothing charged
        tx(`${ACCOUNT}-1796000003-000000003`, [[ACCOUNT, 0n]], { result: 'BUSY', fee: 0n }),
      ]),
    );
    expect(await bookFees(ledger, ACCOUNT, fetchPage)).toEqual({ booked: 1, total: 300n });
  });

  it('lowers netMargin by the fee total, and a booked fee does not make reconcile report a difference', async () => {
    ledger.record(entry({ txId: `${FACILITATOR}@1796000001.000000001`, amount: 1_000n }));
    const body = page([
      payment(`${FACILITATOR}-1796000001-000000001`, 1_000n),
      feeOnly(`${ACCOUNT}-1796000002-000000002`, 40n),
      feeOnly(`${ACCOUNT}-1796000003-000000003`, 2n, { result: 'INVALID_TOPIC_ID' }),
    ]);
    const before = ledger.books().netMargin;
    const { total } = await bookFees(ledger, ACCOUNT, mirror(body).fetchPage);
    expect(total).toBe(42n);
    expect(ledger.books().netMargin).toBe(before - 42n);
    expect(ledger.books().externalCosts).toBe(42n);
    expect(await reconcile(ledger, ACCOUNT, mirror(body).fetchPage)).toEqual({ missing: [], unmatched: [] });
  });

  it('never publishes a fee entry', async () => {
    const body = page([feeOnly(`${ACCOUNT}-1796000001-000000001`), selfPaid(`${ACCOUNT}-1796000003-000000003`)]);
    expect((await bookFees(ledger, ACCOUNT, mirror(body).fetchPage)).booked).toBe(2);
    ledger.record(entry());
    const sent: string[] = [];
    const published = await publishPending({
      ledger, store: new EventStore(join(dir, 'events.db')), outbox: new Outbox(join(dir, 'outbox.db')),
      payer: ACCOUNT, topicId: TOPIC,
      submit: async (_topic, message) => {
        sent.push(message);
      },
    });
    expect(published).toBe(1);
    expect(sent.map((m) => JSON.parse(m).kind)).toEqual(['call']);
  });
});
