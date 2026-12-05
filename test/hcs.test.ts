import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AccountId, Client, PrecheckStatusError, PrivateKey, ReceiptStatusError, Status, TopicMessageSubmitTransaction,
  TransactionId, TransferTransaction,
} from '@hiero-ledger/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventStore, hashOf } from '../src/kernel/events.ts';
import { NeedsReview, Outbox } from '../src/kernel/outbox.ts';
import {
  hederaSubmit, publishPending, PublishIncomplete, reconcile, type Submit, SubmitError,
} from '../src/ledger/hcs.ts';
import { Ledger, type Entry } from '../src/ledger/ledger.ts';
import { hederaTransfer } from '../src/payments/transfer.ts';

const ACCOUNT = '0.0.100';
const METER = '0.0.200';
const OUTSIDER = '0.0.999';
const FACILITATOR = '0.0.7162784';
const TOPIC = '0.0.555';
const MIRROR = 'https://testnet.mirrornode.hedera.com';

let dir: string;
let ledger: Ledger;
let store: EventStore;
let outbox: Outbox;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brood-'));
  ledger = new Ledger(join(dir, 'ledger.db'), [ACCOUNT, METER]);
  store = new EventStore(join(dir, 'events.db'));
  outbox = new Outbox(join(dir, 'outbox.db'));
  // No test reaches the network.
  vi.stubGlobal('fetch', async () => {
    throw new Error('unexpected network call');
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const entry = (over: Partial<Entry> = {}): Entry => ({
  txId: `${FACILITATOR}@1796000000.000000001`,
  serviceId: 'svc-1',
  direction: 'in',
  kind: 'call',
  counterparty: OUTSIDER,
  amount: 100n,
  ...over,
});

function verdictEvent(id = 'verdict-1', data: Record<string, unknown> = {}) {
  const full = {
    verdict: 'fail',
    failures: ['SECRET FAILURE TEXT'],
    reason: 'defective_exam',
    inputHash: hashOf('in'),
    outputHash: hashOf('out'),
    ...data,
  };
  store.append({
    id,
    serviceId: 'svc-1',
    type: 'note',
    actor: 'examiner',
    inputHash: full.inputHash,
    outputHash: full.outputHash,
    cost: 0n,
    data: full,
  });
}

/** Records what it was asked to send. fail gives the error for a message that is not to get through. */
function fakeSubmit(fail: (message: string) => Error | undefined = () => undefined) {
  const sent: string[] = [];
  const tried: { message: string; txId: string }[] = [];
  const submit: Submit = async (topicId, message, txId) => {
    expect(topicId).toBe(TOPIC);
    tried.push({ message, txId });
    const error = fail(message);
    if (error) throw error;
    sent.push(message);
  };
  return { sent, tried, submit };
}

const refused = (status: string) => new SubmitError(`refused: ${status}`, true, status);
const startOf = (txId: string) => BigInt(txId.split('@')[1]!.split('.')[0]!);

/** A mirror node that has reached the time `reached` (seconds), with these topic messages and records. */
function mirrorAt(reached: bigint, messages: object[] = [], records: Record<string, string> = {}) {
  const asked: string[] = [];
  const mirrorFetch = (async (input: string | URL) => {
    const url = String(input);
    asked.push(url);
    if (url.includes('/topics/')) return Response.json({ messages, links: { next: null } });
    if (url.endsWith('/transactions?limit=1&order=desc')) {
      return Response.json({ transactions: [{ consensus_timestamp: `${reached}.000000000` }] });
    }
    const result = records[url.split('/').at(-1)!];
    return result === undefined
      ? Response.json({ _status: {} }, { status: 404 })
      : Response.json({ transactions: [{ result }] });
  }) as typeof fetch;
  return { asked, mirrorFetch };
}

const deps = (submit: Submit) => ({ ledger, store, outbox, submit, payer: ACCOUNT, topicId: TOPIC });
const failureOf = async (run: Promise<number>) => {
  const outcome = await run.catch((e: unknown) => e);
  expect(outcome).toBeInstanceOf(PublishIncomplete);
  return outcome as PublishIncomplete;
};

describe('publishPending', () => {
  it('publishes each item once across two runs', async () => {
    ledger.record(entry());
    ledger.record(entry({ direction: 'out', kind: 'inference', counterparty: METER }));
    verdictEvent();
    store.append({
      id: 'plain-note',
      serviceId: 'svc-1',
      type: 'note',
      actor: 'foundry',
      inputHash: 'a',
      outputHash: 'b',
      cost: 0n,
      data: { round: 1 },
    });
    const { sent, tried, submit } = fakeSubmit();

    expect(await publishPending(deps(submit))).toBe(3);
    expect(await publishPending(deps(submit))).toBe(0);
    expect(sent).toHaveLength(3);
    for (const { txId } of tried) expect(txId).toMatch(/^0\.0\.100@\d+\.\d{9}$/);
    expect(new Set(tried.map((t) => t.txId)).size).toBe(3);

    ledger.record(entry({ txId: 'later' }));
    expect(await publishPending(deps(submit))).toBe(1);
    expect(sent).toHaveLength(4);
  });

  it('stays published once for a new Outbox on the same file', async () => {
    ledger.record(entry());
    const { sent, submit } = fakeSubmit();
    await publishPending(deps(submit));
    outbox = new Outbox(join(dir, 'outbox.db'));
    expect(await publishPending(deps(submit))).toBe(0);
    expect(sent).toHaveLength(1);
  });

  it('message omits request text and stays under 1024 bytes', async () => {
    store.append({
      id: 'asked',
      serviceId: 'svc-1',
      type: 'transition',
      actor: 'foundry',
      to: 'requested',
      inputHash: 'a',
      outputHash: 'b',
      cost: 0n,
      data: { need: 'SECRET NEED TEXT' },
    });
    ledger.record(entry({ amount: 10n ** 30n, counterparty: METER }));
    verdictEvent();
    const { sent, submit } = fakeSubmit();
    await publishPending(deps(submit));

    expect(sent.join('')).not.toMatch(/SECRET|failures/);
    expect(JSON.parse(sent[0]!)).toEqual({
      v: 1,
      type: 'entry',
      txId: `${FACILITATOR}@1796000000.000000001`,
      serviceId: 'svc-1',
      direction: 'in',
      kind: 'call',
      counterparty: METER,
      amount: '1000000000000000000000000000000',
      internal: true,
    });
    expect(JSON.parse(sent[1]!)).toEqual({
      v: 1,
      type: 'verdict',
      eventId: 'verdict-1',
      serviceId: 'svc-1',
      verdict: 'fail',
      reason: 'defective_exam',
      cost: '0',
      inputHash: hashOf('in'),
      outputHash: hashOf('out'),
    });
    for (const message of sent) expect(Buffer.byteLength(message)).toBeLessThan(1024);
  });

  it('replaces over-long ids with their hashes, counting UTF-8 bytes', async () => {
    const long = '€"\u0001'.repeat(2000);
    ledger.record(entry({ txId: long, serviceId: long, amount: 2n ** 80n }));
    store.append({
      id: long,
      serviceId: long,
      type: 'note',
      actor: 'examiner',
      inputHash: long,
      outputHash: long,
      cost: 0n,
      data: { verdict: 'inconclusive', reason: 'source_unavailable' },
    });
    const { sent, submit } = fakeSubmit();
    expect(await publishPending(deps(submit))).toBe(2);
    for (const message of sent) expect(Buffer.byteLength(message)).toBeLessThan(1024);
    expect(JSON.parse(sent[0]!).txId).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it.each([
    ['verdict', { verdict: 'SECRET free text' }],
    ['reason', { reason: 'SECRET free text' }],
    ['inherited name', { reason: 'toString' }],
  ])('never publishes a %s that is not one of the fixed words', async (_name, data) => {
    verdictEvent('odd', data);
    ledger.record(entry());
    const { sent, submit } = fakeSubmit();
    const failed = await failureOf(publishPending(deps(submit)));
    expect(failed.halted).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain('SECRET');
  });

  it('refuses a bad topic or payer id before claiming any item', async () => {
    ledger.record(entry());
    const { sent, submit } = fakeSubmit();
    await expect(publishPending({ ...deps(submit), topicId: '' })).rejects.toThrow(TypeError);
    await expect(publishPending({ ...deps(submit), payer: '' })).rejects.toThrow(TypeError);
    expect(await publishPending(deps(submit))).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it('carries on past a failure that is about one message', async () => {
    for (const txId of ['a', 'big', 'dup', 'c']) ledger.record(entry({ txId }));
    const { sent, submit } = fakeSubmit((m) => {
      if (m.includes('"big"')) return refused('MESSAGE_SIZE_TOO_LARGE');
      if (m.includes('"dup"')) return new SubmitError('seen before', false, 'DUPLICATE_TRANSACTION');
      return undefined;
    });
    const failed = await failureOf(publishPending(deps(submit)));
    expect(failed.published).toBe(2);
    expect(failed.halted).toBe(false);
    expect(failed.stuck.map((s) => s.key)).toEqual([`hcs:${TOPIC}:entry:in:big`, `hcs:${TOPIC}:entry:in:dup`]);
    expect(sent).toHaveLength(2);
  });

  it.each([
    ['a low balance', () => refused('INSUFFICIENT_PAYER_BALANCE')],
    ['a network fault', () => new Error('network down')],
    ['a busy node', () => new SubmitError('busy', false, 'BUSY')],
  ])('claims nothing more after %s', async (_name, error) => {
    for (const txId of ['a', 'b', 'c']) ledger.record(entry({ txId }));
    const broken = fakeSubmit(error);
    const failed = await failureOf(publishPending(deps(broken.submit)));
    expect(failed.halted).toBe(true);
    expect(broken.tried).toHaveLength(1);

    // b and c were never claimed, so they need no recovery.
    const { sent, submit } = fakeSubmit();
    const later = await publishPending({ ...deps(submit), ...mirrorAt(10n ** 11n) }).catch((e: unknown) => e);
    expect(later).toBe(3);
    expect(sent).toHaveLength(3);
  });

  it('sends a rejected item again in the next run, under a new id, exactly once', async () => {
    ledger.record(entry());
    const broken = fakeSubmit(() => refused('INSUFFICIENT_PAYER_BALANCE'));
    await failureOf(publishPending(deps(broken.submit)));
    // Still broken: one more attempt per run, no more.
    await failureOf(publishPending(deps(broken.submit)));
    expect(broken.tried).toHaveLength(2);

    const { sent, tried, submit } = fakeSubmit();
    // No mirror lookup is needed: a rejection is proof enough.
    expect(await publishPending(deps(submit))).toBe(1);
    expect(await publishPending(deps(submit))).toBe(0);
    expect(sent).toHaveLength(1);
    expect(new Set([...broken.tried, ...tried].map((t) => t.txId)).size).toBe(3);
  });

  describe('after an ambiguous failure', () => {
    /** One submit that ends without an answer, leaving the attempt pending. */
    async function lose(): Promise<{ message: string; txId: string }> {
      ledger.record(entry());
      const lost = fakeSubmit(() => new Error('receipt lost'));
      await failureOf(publishPending(deps(lost.submit)));
      return lost.tried[0]!;
    }

    const onTopic = (message: string, txId: string, payer = ACCOUNT) => ({
      message: Buffer.from(message).toString('base64'),
      payer_account_id: payer,
      chunk_info: {
        initial_transaction_id: { account_id: payer, transaction_valid_start: txId.split('@')[1] },
        number: 1,
        total: 1,
      },
    });

    async function expectWaiting(mirrorFetch: typeof fetch) {
      const { tried, submit } = fakeSubmit();
      const failed = await failureOf(publishPending({ ...deps(submit), mirrorFetch }));
      expect(failed.stuck[0]!.error).toBeInstanceOf(NeedsReview);
      expect(tried).toEqual([]);
    }

    it('does not send again inside the window', async () => {
      const { txId } = await lose();
      await expectWaiting(mirrorAt(startOf(txId) + 100n).mirrorFetch);
    });

    it('does not send again while the mirror node lags behind the window and margin', async () => {
      const { txId } = await lose();
      // Past the 120 s window, not past the margin. The local clock does not come into it.
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3_600_000 });
      await expectWaiting(mirrorAt(startOf(txId) + 179n).mirrorFetch);
    });

    it('sends once more, exactly once, when the window has passed with no trace of it', async () => {
      const first = await lose();
      const { asked, mirrorFetch } = mirrorAt(startOf(first.txId) + 182n);
      const { sent, tried, submit } = fakeSubmit();
      expect(await publishPending({ ...deps(submit), mirrorFetch })).toBe(1);
      expect(await publishPending({ ...deps(submit), mirrorFetch })).toBe(0);
      expect(sent).toEqual([first.message]);
      expect(tried[0]!.txId).not.toBe(first.txId);

      const [seconds, nanos] = first.txId.split('@')[1]!.split('.');
      expect(asked).toEqual([
        `${MIRROR}/api/v1/transactions?limit=1&order=desc`,
        `${MIRROR}/api/v1/topics/${TOPIC}/messages?limit=100&order=asc` +
          `&timestamp=gte:${seconds}.${nanos}&timestamp=lte:${BigInt(seconds!) + 180n}.${nanos}`,
        `${MIRROR}/api/v1/transactions/${ACCOUNT}-${seconds}-${nanos}`,
      ]);
    });

    it('completes an item found on the topic, without sending it again', async () => {
      const { message, txId } = await lose();
      const { mirrorFetch } = mirrorAt(10n ** 11n, [onTopic(message, txId)]);
      const { tried, submit } = fakeSubmit();
      expect(await publishPending({ ...deps(submit), mirrorFetch })).toBe(1);
      expect(await publishPending({ ...deps(submit), mirrorFetch })).toBe(0);
      expect(tried).toEqual([]);
    });

    it('completes an item whose transaction the mirror node shows as successful', async () => {
      const { txId } = await lose();
      const { mirrorFetch } = mirrorAt(10n ** 11n, [], { [txId.replace('@', '-').replace(/\.(?=\d{9}$)/, '-')]: 'SUCCESS' });
      const { tried, submit } = fakeSubmit();
      expect(await publishPending({ ...deps(submit), mirrorFetch })).toBe(1);
      expect(tried).toEqual([]);
    });

    it('ignores the same message paid for by someone else', async () => {
      const { message, txId } = await lose();
      await expectWaiting(mirrorAt(startOf(txId) + 100n, [onTopic(message, txId, OUTSIDER)]).mirrorFetch);
    });

    it('uses the global fetch when no mirrorFetch is given, and sends nothing if it fails', async () => {
      await lose();
      const global = vi.fn(async () => new Response('down', { status: 503 }));
      vi.stubGlobal('fetch', global);
      const { tried, submit } = fakeSubmit();
      const failed = await failureOf(publishPending(deps(submit)));
      expect(failed.message).toContain('HTTP 503');
      expect(global).toHaveBeenCalled();
      expect(tried).toEqual([]);
    });

    it('keeps the saved id across a crash between saving it and sending', async () => {
      ledger.record(entry());
      const key = `hcs:${TOPIC}:entry:in:${FACILITATOR}@1796000000.000000001`;
      const txId = `${ACCOUNT}@1796000000.000000007`;
      await outbox.run(`${key}:txid`, async () => ({ txId }), async () => null);
      const { tried, submit } = fakeSubmit();
      expect(await publishPending(deps(submit))).toBe(1);
      expect(tried[0]!.txId).toBe(txId);
    });
  });
});

describe('publishPending: warranty notes', () => {
  const EVIDENCE = `0x${hashOf('evidence')}`;
  const note = (id: string, data: Record<string, unknown>, serviceId = 'svc-1') =>
    store.append({ id, serviceId, type: 'note', actor: 'underwriter', inputHash: 'a', outputHash: 'b', cost: 0n, data });
  const underwriting = {
    action: 'issue', coverageUsdE8: '1'.repeat(30), premium: '7655000', ratioBps: 15500,
    txId: `${ACCOUNT}@1796000000.000000009`,
  };

  it('publishes exactly the listed fields, once', async () => {
    note('u-1', { underwriting: { ...underwriting, reason: 'SECRET' }, other: 'SECRET' });
    note('u-2', { underwriting: { action: 'refuse' } });
    note('r-1', { retest: { outcome: 'fail', evidence: EVIDENCE, failures: ['SECRET'] } });
    const { sent, submit } = fakeSubmit();

    expect(await publishPending(deps(submit))).toBe(3);
    expect(await publishPending(deps(submit))).toBe(0);
    const head = { v: 1, serviceId: 'svc-1' };
    expect(sent.map((m) => JSON.parse(m))).toEqual([
      { ...head, type: 'underwriting', eventId: 'u-1', ...underwriting },
      { ...head, type: 'underwriting', eventId: 'u-2', action: 'refuse' },
      { ...head, type: 'retest', eventId: 'r-1', outcome: 'fail', evidence: EVIDENCE },
    ]);
  });

  it('publishes a txId in canonical form, and none that is not a transaction id', async () => {
    note('u-1', { underwriting: { action: 'issue', txId: '0.0.100-1796000000-9' } });
    note('u-2', { underwriting: { action: 'issue', txId: 'SECRET' } });
    const { sent, submit } = fakeSubmit();
    expect(await publishPending(deps(submit))).toBe(2);
    expect(JSON.parse(sent[0]!).txId).toBe(`${ACCOUNT}@1796000000.000000009`);
    expect(JSON.parse(sent[1]!)).not.toHaveProperty('txId');
    expect(sent.join('')).not.toContain('SECRET');
  });

  it('stays under 1024 bytes with over-long ids', async () => {
    const long = '€'.repeat(2000);
    note(`u${long}`, { underwriting: { ...underwriting, txId: long } }, long);
    note(`r${long}`, { retest: { outcome: 'inconclusive', evidence: EVIDENCE } }, long);
    const { sent, submit } = fakeSubmit();
    expect(await publishPending(deps(submit))).toBe(2);
    for (const message of sent) expect(Buffer.byteLength(message)).toBeLessThan(1024);
  });

  it.each([
    ['an unknown action', { underwriting: { action: 'SECRET' } }],
    ['an amount that is not a whole number', { underwriting: { action: 'issue', premium: 'SECRET' } }],
    ['a fractional ratio', { underwriting: { action: 'issue', ratioBps: 1.5 } }],
    ['a txId that is not a string', { underwriting: { action: 'issue', txId: { SECRET: 1 } } }],
    ['an unknown outcome', { retest: { outcome: 'SECRET', evidence: EVIDENCE } }],
    ['evidence that is not a hash', { retest: { outcome: 'pass', evidence: 'SECRET' } }],
    ['an empty note', { retest: null }],
  ])('leaves %s unpublished', async (_name, data) => {
    note('bad', data);
    const { sent, submit } = fakeSubmit();
    const failed = await failureOf(publishPending(deps(submit)));
    expect(failed.stuck).toHaveLength(1);
    expect(failed.message).not.toContain('SECRET');
    expect(sent).toEqual([]);
  });
});

describe('hederaTransfer', () => {
  const key = PrivateKey.generateECDSA().toStringRaw();
  const TX = `${ACCOUNT}@1796000000.000000005`;
  const failed = (run: Promise<void>) => run.catch((e: unknown) => e) as Promise<SubmitError>;
  const network = (receipt: () => Promise<{ status: Status }>) =>
    vi.spyOn(TransferTransaction.prototype, 'execute').mockImplementation(async function (this: TransferTransaction) {
      return { transactionId: this.transactionId, getReceiptQuery: () => ({ execute: receipt }) } as never;
    });
  const precheck = (status: Status) =>
    new PrecheckStatusError({
      nodeId: AccountId.fromString('0.0.3'), status, transactionId: TransactionId.fromString(TX),
      contractFunctionResult: null,
    });

  it('moves the amount under the given id, once, to one node, and closes its client', async () => {
    const close = vi.spyOn(Client.prototype, 'close');
    const execute = network(async () => ({ status: Status.Success }));
    await hederaTransfer(ACCOUNT, key)(TX, METER, 2n ** 60n + 1n);
    const sent = execute.mock.contexts[0] as TransferTransaction;
    expect(sent.transactionId?.toString()).toBe(TransactionId.fromString(TX).toString());
    expect(sent.transactionValidDuration).toBe(120);
    expect(sent.regenerateTransactionId).toBe(false);
    expect(sent.maxAttempts).toBe(1);
    const moved = [...sent.hbarTransfers].map(([id, amount]) => [id.toString(), amount.toTinybars().toString()]);
    expect(Object.fromEntries(moved)).toEqual({ [ACCOUNT]: `-${2n ** 60n + 1n}`, [METER]: `${2n ** 60n + 1n}` });
    expect(execute).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([
    ['a precheck refusal', precheck(Status.InsufficientPayerBalance), true],
    ['a duplicate at precheck', precheck(Status.DuplicateTransaction), false],
    ['a timeout', new Error('max attempts of 1 was reached'), false],
  ])('reports %s from the send', async (_name, thrown, rejected) => {
    vi.spyOn(TransferTransaction.prototype, 'execute').mockRejectedValue(thrown);
    const error = await failed(hederaTransfer(ACCOUNT, key)(TX, METER, 1n));
    expect(error).toBeInstanceOf(SubmitError);
    expect(error.rejected).toBe(rejected);
  });

  it.each([
    ['a failed receipt', async () => ({ status: Status.InsufficientAccountBalance }), true],
    ['a lost connection', () => Promise.reject(new Error('timeout')), false],
  ])('reports %s', async (_name, receipt, rejected) => {
    network(receipt);
    const error = await failed(hederaTransfer(ACCOUNT, key)(TX, METER, 1n));
    expect(error).toBeInstanceOf(SubmitError);
    expect(error.rejected).toBe(rejected);
  });

  it('never echoes the private key, in errors or for swapped arguments', async () => {
    const der = PrivateKey.fromStringECDSA(key).toStringDer();
    vi.spyOn(TransferTransaction.prototype, 'execute').mockRejectedValue(new Error(`boom ${key} 0x${key} ${der}`));
    const error = await failed(hederaTransfer(ACCOUNT, `0x${key}`)(TX, METER, 1n));
    expect(error.message).toContain('boom');
    expect(error.message.toLowerCase()).not.toContain(key.toLowerCase());
    expect(error.cause).toBeUndefined();
    expect(() => hederaTransfer(key, ACCOUNT)).toThrow('invalid Hedera account id');
    const swapped = await failed(hederaTransfer(ACCOUNT, key)(TX, key, 1n));
    expect(swapped.message).not.toContain(key);
  });

  it('sends nothing under an id of another account, or for a bad recipient or amount', async () => {
    const execute = network(async () => ({ status: Status.Success }));
    const send = hederaTransfer(ACCOUNT, key);
    expect(await failed(send(`${OUTSIDER}@1796000000.000000005`, METER, 1n))).toBeInstanceOf(SubmitError);
    for (const [to, amount] of [
      ['nobody', 1n], [ACCOUNT, 1n], [METER, 0n], [METER, -1n], [METER, 2n ** 63n], [METER, 1 as never],
    ] as const) {
      await expect(send(TX, to, amount)).rejects.toThrow(/recipient|amount/);
    }
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('hederaSubmit', () => {
  const key = PrivateKey.generateECDSA().toStringRaw();
  const TX = '0.0.100@1796000000.000000005';
  const failed = (run: Promise<void>) => run.catch((e: unknown) => e) as Promise<SubmitError>;

  /** execute answers with a response whose receipt query does what receipt does. */
  function network(receipt: () => Promise<{ status: Status }>) {
    return vi.spyOn(TopicMessageSubmitTransaction.prototype, 'execute').mockImplementation(async function (
      this: TopicMessageSubmitTransaction,
    ) {
      return {
        transactionId: this.transactionId,
        getReceiptQuery: () => ({ execute: receipt }),
        getReceipt: () => Promise.reject(new Error('getReceipt may send again under another id')),
      } as never;
    });
  }
  const precheck = (status: Status) =>
    new PrecheckStatusError({
      nodeId: AccountId.fromString('0.0.3'),
      status,
      transactionId: TransactionId.fromString(TX),
      contractFunctionResult: null,
    });
  const receiptError = (status: Status) =>
    new ReceiptStatusError({ status, transactionId: TransactionId.fromString(TX), transactionReceipt: {} as never });

  it('rejects a bad key or account without echoing it', () => {
    for (const [account, secret] of [
      [ACCOUNT, 'not-a-key-SECRET'],
      [key, ACCOUNT],
    ] as const) {
      let message = '';
      try {
        hederaSubmit(account, secret);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toBe('');
      expect(message).not.toContain(secret === ACCOUNT ? account : secret);
    }
  });

  it('sends under the given id, once, to one node, and closes its client', async () => {
    const close = vi.spyOn(Client.prototype, 'close');
    const receipt = vi.fn(async () => ({ status: Status.Success }));
    const execute = network(receipt);
    await hederaSubmit(ACCOUNT, key)(TOPIC, 'hello', TX);
    const sent = execute.mock.contexts[0] as TopicMessageSubmitTransaction;
    expect(sent.transactionId?.toString()).toBe(TransactionId.fromString(TX).toString());
    expect(sent.transactionValidDuration).toBe(120);
    expect(sent.regenerateTransactionId).toBe(false);
    expect(sent.maxAttempts).toBe(1);
    expect(sent.topicId?.toString()).toBe(TOPIC);
    expect(Buffer.from(sent.getMessage()!).toString()).toBe('hello');
    expect(sent.getMaxChunks()).toBe(1);
    expect(execute).toHaveBeenCalledOnce();
    expect(receipt).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([
    ['a precheck refusal', precheck(Status.InsufficientPayerBalance), true],
    ['a duplicate at precheck', precheck(Status.DuplicateTransaction), false],
    ['a timeout', new Error('max attempts of 1 was reached'), false],
  ])('reports %s from the send', async (_name, thrown, rejected) => {
    vi.spyOn(TopicMessageSubmitTransaction.prototype, 'execute').mockRejectedValue(thrown);
    const error = await failed(hederaSubmit(ACCOUNT, key)(TOPIC, 'hello', TX));
    expect(error).toBeInstanceOf(SubmitError);
    expect(error.rejected).toBe(rejected);
  });

  it.each([
    ['a failed receipt', () => Promise.reject(receiptError(Status.InvalidSignature)), true, 'INVALID_SIGNATURE'],
    ['a failed receipt returned', async () => ({ status: Status.InvalidTopicId }), true, 'INVALID_TOPIC_ID'],
    ['an unknown receipt', () => Promise.reject(receiptError(Status.Unknown)), false, 'UNKNOWN'],
    ['a refused receipt query', () => Promise.reject(precheck(Status.Busy)), false, 'BUSY'],
    ['a receipt query refusal', () => Promise.reject(precheck(Status.NotSupported)), false, 'NOT_SUPPORTED'],
    ['a lost connection', () => Promise.reject(new Error('timeout')), false, undefined],
  ])('reports %s', async (_name, receipt, rejected, status) => {
    network(receipt);
    const error = await failed(hederaSubmit(ACCOUNT, key)(TOPIC, 'hello', TX));
    expect(error).toBeInstanceOf(SubmitError);
    expect(error).toMatchObject({ rejected, status });
  });

  it('sends nothing under an id of another account', async () => {
    const execute = network(async () => ({ status: Status.Success }));
    const error = await failed(hederaSubmit(ACCOUNT, key)(TOPIC, 'hello', `${OUTSIDER}@1796000000.000000005`));
    expect(error).toBeInstanceOf(SubmitError);
    expect(execute).not.toHaveBeenCalled();
  });

  it('never echoes the private key in errors, and still closes its client', async () => {
    const close = vi.spyOn(Client.prototype, 'close');
    const der = PrivateKey.fromStringECDSA(key).toStringDer();
    vi.spyOn(TopicMessageSubmitTransaction.prototype, 'execute').mockRejectedValue(
      new Error(`boom ${key} ${key.toUpperCase()} 0x${key} ${der}`),
    );
    const error = await failed(hederaSubmit(ACCOUNT, `0x${key}`)(TOPIC, 'hello', TX));
    expect(error.message).toContain('boom');
    expect(error.message.toLowerCase()).not.toContain(key.toLowerCase());
    expect(error.cause).toBeUndefined();
    expect(close).toHaveBeenCalledOnce();
  });
});

describe('reconcile', () => {
  // Shapes as the testnet mirror node returns them.
  const tx = (
    id: string,
    transfers: [string, bigint][],
    over: { result?: string; fee?: bigint; nonce?: number; scheduled?: boolean } = {},
  ): string => {
    const lines = transfers.map(([account, amount]) => `{"account":"${account}","amount":${amount},"is_approval":false}`);
    return `{"transaction_id":"${id}","result":"${over.result ?? 'SUCCESS'}","nonce":${over.nonce ?? 0},` +
      `"scheduled":${over.scheduled ?? false},"charged_tx_fee":${over.fee ?? 500n},"transfers":[${lines.join(',')}]}`;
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
  const payment = (id: string, amount = 100n) =>
    tx(id, [[FACILITATOR, -500n], ['0.0.802', 500n], [ACCOUNT, amount], [OUTSIDER, -amount]]);

  it('reconcile reports a payment whose failed duplicate comes after it in the history', async () => {
    const id = `${ACCOUNT}-1796000000-000000001`;
    const paid = tx(id, [[ACCOUNT, -600n], [OUTSIDER, 100n], ['0.0.802', 500n]]);
    const duplicate = tx(id, [[ACCOUNT, -500n], ['0.0.802', 500n]], { result: 'DUPLICATE_TRANSACTION' });
    const { fetchPage } = mirror(page([paid, duplicate]));
    expect((await reconcile(ledger, ACCOUNT, fetchPage)).missing).toEqual([`${ACCOUNT}@1796000000.000000001`]);
  });

  it('reconcile matches both id formats', async () => {
    ledger.record(entry({ txId: `${FACILITATOR}@1796000000.1` }));
    ledger.record(entry({ txId: `${FACILITATOR}-1796000002-000000002` }));
    ledger.record(entry({ txId: `${FACILITATOR}@1796000009.000000009` }));
    const { fetchPage } = mirror(
      page([
        payment(`${FACILITATOR}-1796000000-000000001`),
        payment(`${FACILITATOR}-1796000002-000000002`),
        payment(`${FACILITATOR}-1796000003-000000003`),
      ]),
    );
    expect(await reconcile(ledger, ACCOUNT, fetchPage)).toEqual({
      missing: [`${FACILITATOR}@1796000003.000000003`],
      unmatched: [`${FACILITATOR}@1796000009.000000009`],
    });
  });

  it('reconcile follows mirror pagination links', async () => {
    ledger.record(entry({ txId: `${FACILITATOR}@1796000002.000000002` }));
    const next = (n: number) => `/api/v1/transactions?account.id=${ACCOUNT}&limit=100&order=asc&timestamp=gt:${n}`;
    // The mirror node returns empty pages, with a next link, for quiet 60-day windows.
    const { asked, fetchPage } = mirror(
      page([payment(`${FACILITATOR}-1796000001-000000001`)], next(1)),
      page([], next(2)),
      page([payment(`${FACILITATOR}-1796000002-000000002`)]),
    );
    expect(await reconcile(ledger, ACCOUNT, fetchPage)).toEqual({
      missing: [`${FACILITATOR}@1796000001.000000001`],
      unmatched: [],
    });
    expect(asked).toEqual([
      `${MIRROR}/api/v1/transactions?account.id=${ACCOUNT}&limit=100&order=asc`,
      MIRROR + next(1),
      MIRROR + next(2),
    ]);
  });

  it('refuses pagination links that are not relative paths on the mirror node', async () => {
    for (const next of ['https://evil.example/api', '//evil.example/api', '/\\evil.example/api', 'api/v1/x', 7]) {
      const { asked, fetchPage } = mirror(page([], next as string), page([]));
      await expect(reconcile(ledger, ACCOUNT, fetchPage)).rejects.toThrow(/next link/);
      expect(asked).toHaveLength(1);
    }
  });

  it('gives up, rather than answer from part of the history, after too many pages', async () => {
    let asked = 0;
    const endless = (async () => {
      asked++;
      return new Response(page([], '/api/v1/transactions?again'));
    }) as typeof fetch;
    await expect(reconcile(ledger, ACCOUNT, endless)).rejects.toThrow(/pages/);
    expect(asked).toBe(500);
  });

  it('throws on an HTTP error or a body without transactions', async () => {
    await expect(reconcile(ledger, ACCOUNT, mirror().fetchPage)).rejects.toThrow(/HTTP 500/);
    await expect(reconcile(ledger, ACCOUNT, mirror('{"_status":{}}').fetchPage)).rejects.toThrow(/transactions/);
  });

  it('refuses a bad account id', async () => {
    await expect(reconcile(ledger, '0.0.1&x=1', mirror(page([])).fetchPage)).rejects.toThrow(TypeError);
  });

  it('counts only successful transfers', async () => {
    ledger.record(entry({ txId: `${FACILITATOR}@1796000002.000000002` }));
    const failed = (id: string) =>
      tx(id, [[FACILITATOR, -500n], ['0.0.802', 500n], [ACCOUNT, 100n], [OUTSIDER, -100n]], {
        result: 'INSUFFICIENT_ACCOUNT_BALANCE',
      });
    const { fetchPage } = mirror(
      page([failed(`${FACILITATOR}-1796000001-000000001`), failed(`${FACILITATOR}-1796000002-000000002`)]),
    );
    expect(await reconcile(ledger, ACCOUNT, fetchPage)).toEqual({
      missing: [],
      unmatched: [`${FACILITATOR}@1796000002.000000002`],
    });
  });

  it('does not call a fee-only transaction missing, but lets it match a booked fee', async () => {
    ledger.record(entry({ txId: `${ACCOUNT}@1796000002.000000002`, direction: 'out', kind: 'fee', amount: 466_595n }));
    const feeOnly = (id: string) => tx(id, [['0.0.802', 466_595n], [ACCOUNT, -466_595n]], { fee: 466_595n });
    const { fetchPage } = mirror(
      page([feeOnly(`${ACCOUNT}-1796000001-000000001`), feeOnly(`${ACCOUNT}-1796000002-000000002`)]),
    );
    expect(await reconcile(ledger, ACCOUNT, fetchPage)).toEqual({ missing: [], unmatched: [] });
  });

  it('calls a transfer missing when the account also paid its fee', async () => {
    const { fetchPage } = mirror(
      page([tx(`${ACCOUNT}-1796000001-000000001`, [['0.0.802', 500n], [ACCOUNT, -600n], [OUTSIDER, 100n]])]),
    );
    expect((await reconcile(ledger, ACCOUNT, fetchPage)).missing).toEqual([`${ACCOUNT}@1796000001.000000001`]);
  });

  it('keeps large amounts exact', async () => {
    // As doubles, 9007199254740993 and 9007199254740992 are equal and this transfer would look fee-only.
    const { fetchPage } = mirror(
      page([
        tx(`${ACCOUNT}-1796000001-000000001`, [[ACCOUNT, -9007199254740993n], [OUTSIDER, 1n]], {
          fee: 9007199254740992n,
        }),
      ]),
    );
    expect((await reconcile(ledger, ACCOUNT, fetchPage)).missing).toEqual([`${ACCOUNT}@1796000001.000000001`]);
  });

  it('tells child and scheduled transactions apart from their parent', async () => {
    ledger.record(entry({ txId: `${FACILITATOR}@1796000001.000000001` }));
    const id = `${FACILITATOR}-1796000001-000000001`;
    const lines: [string, bigint][] = [[ACCOUNT, 100n], [OUTSIDER, -100n]];
    const { fetchPage } = mirror(
      page([tx(id, lines), tx(id, lines, { nonce: 1 }), tx(id, lines, { scheduled: true })]),
    );
    expect((await reconcile(ledger, ACCOUNT, fetchPage)).missing).toEqual([
      `${FACILITATOR}@1796000001.000000001/1`,
      `${FACILITATOR}@1796000001.000000001?scheduled`,
    ]);
  });
});
