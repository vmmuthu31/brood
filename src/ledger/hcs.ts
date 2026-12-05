// The public record: what is published to the Hedera Consensus Service, and the check of the ledger
// against what the chain says happened.
import {
  Client, PrecheckStatusError, PrivateKey, ReceiptStatusError, Status, TopicCreateTransaction,
  TopicMessageSubmitTransaction, type Transaction, TransactionId,
} from '@hiero-ledger/sdk';
import { setTimeout } from 'node:timers/promises';
import type { NewEvent } from '../domain/types.ts';
import type { Verdict } from '../foundry/examiner.ts';
import { type EventStore, hashOf } from '../kernel/events.ts';
import type { Outbox } from '../kernel/outbox.ts';
import { canonicalTxId, isTxId, type Ledger } from './ledger.ts';

const MIRROR = 'https://testnet.mirrornode.hedera.com';
const MIRROR_TIMEOUT_MS = 30_000;
// A quiet account still takes one page per 60 days of history, empty or not.
const MAX_HISTORY_PAGES = 500;
const MAX_TOPIC_PAGES = 100;
const MAX_MESSAGE_BYTES = 1024; // a published message is smaller than this
const MAX_ID_BYTES = 130; // as a JSON string, quotes included
const VALID_SECONDS = 120; // how long a message transaction can still reach consensus
const MARGIN_SECONDS = 60; // waited on top of that before an attempt is written off

const ENTITY_ID = /^\d+\.\d+\.\d+$/;
// The only words a verdict message may carry. The types make a new one fail the type check here.
const VERDICTS: Record<Verdict['verdict'], true> = { pass: true, fail: true, inconclusive: true };
const REASONS: Record<NonNullable<Verdict['reason']>, true> = { defective_exam: true, source_unavailable: true };
const isOne = (words: object, value: unknown) => typeof value === 'string' && Object.hasOwn(words, value);

/** What an underwriting note may say the Underwriter did. */
export type UnderwritingAction =
  | 'reserve' | 'refuse' | 'premium' | 'issue' | 'release' | 'payout' | 'expire' | 'claim' | 'refund' | 'top_up' | 'swap';
const ACTIONS: Record<UnderwritingAction, true> = {
  reserve: true, refuse: true, premium: true, issue: true, release: true, payout: true, expire: true,
  claim: true, refund: true, top_up: true, swap: true,
};

// Statuses that do not say whether the transaction can still land.
export const AMBIGUOUS = new Set(['DUPLICATE_TRANSACTION', 'UNKNOWN', 'RECEIPT_NOT_FOUND', 'BUSY', 'OK']);
// Statuses that are about one message. Any other failure is taken to affect every message.
const ONE_MESSAGE = new Set([
  'DUPLICATE_TRANSACTION', 'INVALID_TOPIC_MESSAGE', 'MESSAGE_SIZE_TOO_LARGE', 'TRANSACTION_OVERSIZE',
]);

/**
 * Sends one message to a topic in the transaction txId, and returns once the network has accepted it.
 * It must never send under any other id, or let txId live longer than VALID_SECONDS. Throwing a
 * SubmitError with rejected set promises that txId can never succeed; any other error promises nothing.
 */
export type Submit = (topicId: string, message: string, txId: string) => Promise<void>;

export class SubmitError extends Error {
  override name = 'SubmitError';
  readonly rejected: boolean;
  readonly status: string | undefined;

  constructor(message: string, rejected: boolean, status?: string) {
    super(message);
    this.rejected = rejected;
    this.status = status;
  }
}

/** The operator's key, and a function that removes it from a text. */
export function operatorKey(accountId: string, privateKey: string) {
  // Checked first and never echoed: a swapped call would put the key here.
  if (!ENTITY_ID.test(accountId)) throw new Error('invalid Hedera account id');
  let key: PrivateKey;
  try {
    key = PrivateKey.fromStringECDSA(privateKey);
  } catch {
    // The SDK's parse errors echo their input.
    throw new Error(`invalid ECDSA private key for account ${accountId}`);
  }
  // Longest first, since the DER form contains the raw one.
  const secrets = [key.toStringDer(), key.toStringRaw(), privateKey.replace(/^0x/i, '')];
  const redact = (text: string) =>
    secrets.reduce((out, secret) => out.replace(new RegExp(RegExp.escape(secret), 'gi'), '[private key]'), text);
  return { key, redact };
}

/**
 * Creates a testnet topic that only this account's key can write to, and returns its id. Each call
 * makes a new topic, so the caller keeps the id.
 */
export async function createTopic(accountId: string, privateKey: string): Promise<string> {
  const { key, redact } = operatorKey(accountId, privateKey);
  let client: Client | undefined;
  try {
    client = Client.forTestnet({ scheduleNetworkUpdate: false }).setOperator(accountId, key);
    const response = await new TopicCreateTransaction()
      .setSubmitKey(key.publicKey)
      .setTopicMemo('Brood public record')
      .execute(client);
    const { topicId } = await response.getReceipt(client);
    if (topicId === null) throw new Error('the receipt names no topic');
    return topicId.toString();
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    // No cause: whatever the SDK attached has not been through redact.
    throw new Error(redact(`could not create an HCS topic: ${why}`));
  } finally {
    client?.close();
  }
}

/**
 * Sends the transaction build makes, under txId, and returns once its receipt says it succeeded. One
 * attempt, never under another id; throws only SubmitError, redacted and without a cause. what names the
 * action in the error.
 */
export async function sendOnce(
  accountId: string,
  { key, redact }: ReturnType<typeof operatorKey>,
  what: string,
  txId: string,
  build: () => Transaction,
): Promise<void> {
  // A definitive answer is a refusal at precheck, or a receipt saying the transaction failed.
  const failure = (error: unknown, definitive: boolean) => {
    const status = (error as { status?: Status } | null)?.status?.toString();
    const why = error instanceof Error ? error.message : String(error);
    // No cause: whatever the SDK attached has not been through redact.
    return new SubmitError(
      redact(`${what} failed (transaction ${txId}): ${why}`),
      definitive && status !== undefined && !AMBIGUOUS.has(status),
      status,
    );
  };
  let client: Client | undefined;
  try {
    if (!txId.startsWith(`${accountId}@`)) throw failure(new Error(`not a transaction of ${accountId}`), false);
    client = Client.forTestnet({ scheduleNetworkUpdate: false }).setOperator(accountId, key);
    let response;
    try {
      response = await build()
        .setTransactionId(TransactionId.fromString(txId))
        .setTransactionValidDuration(VALID_SECONDS)
        // The SDK would otherwise send again under an id of its own once this one expired.
        .setRegenerateTransactionId(false)
        // One node, once: so a refusal cannot hide an earlier send that may have got through.
        .setMaxAttempts(1)
        .execute(client);
    } catch (error) {
      throw failure(error, error instanceof PrecheckStatusError);
    }
    try {
      // Not response.getReceipt: when throttled it sends again under a new transaction id.
      const receipt = await response.getReceiptQuery(client).execute(client);
      if (receipt.status !== Status.Success) {
        throw new ReceiptStatusError({
          status: receipt.status,
          transactionId: response.transactionId,
          transactionReceipt: receipt,
        });
      }
    } catch (error) {
      throw failure(error, error instanceof ReceiptStatusError);
    }
  } catch (error) {
    throw error instanceof SubmitError ? error : failure(error, false);
  } finally {
    client?.close();
  }
}

/** The Submit that writes to testnet, paid and signed by this account. */
export function hederaSubmit(accountId: string, privateKey: string): Submit {
  const operator = operatorKey(accountId, privateKey);

  return (topicId, message, txId) =>
    sendOnce(accountId, operator, `HCS submit to topic ${topicId}`, txId, () =>
      new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(message).setMaxChunks(1));
}

/** One answer from the mirror node. With orNothing, a 404 gives undefined instead of an error. */
async function mirrorGet(path: string, mirrorFetch: typeof fetch, orNothing = false): Promise<unknown> {
  const url = MIRROR + path;
  const res = await mirrorFetch(url, { redirect: 'error', signal: AbortSignal.timeout(MIRROR_TIMEOUT_MS) });
  if (res.status === 404 && orNothing) return undefined;
  if (!res.ok) throw new Error(`mirror node answered HTTP ${res.status} for ${url}`);
  // Tinybar amounts can pass 2^53, so they are read from the source text, not from the parsed number.
  const exact = (key: string, value: unknown, context?: { source: string }) =>
    key === 'amount' || key === 'charged_tx_fee' ? BigInt(context!.source) : value;
  return JSON.parse(await res.text(), exact);
}

/**
 * The objects the mirror node returns for path and every page linked from it. Throws rather than stop
 * early, so a caller never takes part of a history for all of it.
 */
async function* mirrorPages(path: string, mirrorFetch: typeof fetch, maxPages: number) {
  let at = path;
  for (let page = 0; page < maxPages; page++) {
    const body = (await mirrorGet(at, mirrorFetch)) as { links?: { next?: unknown } };
    yield body as unknown;
    const next = body.links?.next;
    if (next === null || next === undefined) return;
    // Only a path on the same host: one leading slash, and no backslash, which URLs read as a slash.
    if (typeof next !== 'string' || !/^\/(?!\/)[^\\\s]*$/.test(next)) {
      throw new Error(`mirror node sent an unusable next link: ${JSON.stringify(next)}`);
    }
    at = next;
  }
  throw new Error(`mirror node history is longer than ${maxPages} pages: ${path}`);
}

// Ids and hashes are short. One that is not is replaced by its hash, so every message fits.
const short = (id: string): string =>
  Buffer.byteLength(JSON.stringify(id)) <= MAX_ID_BYTES ? id : `sha256:${hashOf(id)}`;

interface Item {
  key: string;
  /** Throws if the item cannot be published. */
  message: () => string;
}

// An id inside an outbox key must not look like the suffix of another item's attempt.
const part = (id: string): string => id.replaceAll(':', '%3A');

// Messages name their fields one by one: nothing else in a row or an event can reach the topic.
function items({ ledger, store, topicId }: PublishDeps): Item[] {
  // A fee entry is derivable from the chain (the transaction that paid it is public), so it is never
  // published on its own. reconcile still matches it with that transaction.
  const entries = ledger.entries().filter((e) => e.kind !== 'fee').map((e) => ({
    key: `hcs:${topicId}:entry:${e.direction}:${part(e.txId)}`,
    message: () =>
      JSON.stringify({
        v: 1,
        type: 'entry',
        txId: short(e.txId),
        serviceId: e.serviceId === null ? null : short(e.serviceId),
        direction: e.direction,
        kind: e.kind,
        counterparty: short(e.counterparty),
        amount: e.amount.toString(),
        internal: e.internal,
      }),
  }));
  type Stated = { verdict?: unknown; reason?: unknown } | null;
  const verdictOf = (e: NewEvent) => (e.data as Stated)?.verdict;
  const verdicts = store
    .all()
    .filter((e) => e.type === 'note' && verdictOf(e) !== undefined)
    .map((e) => ({
      key: `hcs:${topicId}:verdict:${part(e.id)}`,
      message: () => {
        const { verdict, reason, signed } = e.data as NonNullable<Stated> & { signed?: { signature?: unknown } };
        if (!isOne(VERDICTS, verdict)) throw new TypeError(`event ${e.id}: unknown verdict`);
        if (reason !== undefined && !isOne(REASONS, reason)) throw new TypeError(`event ${e.id}: unknown reason`);
        return JSON.stringify({
          v: 1,
          type: 'verdict',
          eventId: short(e.id),
          serviceId: short(e.serviceId),
          verdict,
          reason,
          cost: e.cost.toString(),
          inputHash: short(e.inputHash),
          outputHash: short(e.outputHash),
          // Only a hash of the signature: the signed verdict itself is served by the gateway.
          ...(typeof signed?.signature === 'string' && { signatureHash: hashOf(signed.signature) }),
        });
      },
    }));
  // Notes of the warranty. Their data is checked here, because only what passes may reach the topic.
  const notes = (type: 'underwriting' | 'retest', fields: (e: NewEvent, body: Record<string, unknown>) => object) =>
    store
      .all()
      .filter((e) => e.type === 'note' && (e.data as Record<string, unknown> | null)?.[type] !== undefined)
      .map((e) => ({
        key: `hcs:${topicId}:${type}:${part(e.id)}`,
        message: () => {
          const body = (e.data as Record<string, unknown>)[type];
          if (typeof body !== 'object' || body === null) throw new TypeError(`event ${e.id}: ${type} is not an object`);
          return JSON.stringify({
            v: 1,
            type,
            eventId: short(e.id),
            serviceId: short(e.serviceId),
            ...fields(e, body as Record<string, unknown>),
          });
        },
      }));
  // The bad value is not echoed.
  const need = (ok: boolean, e: NewEvent, field: string): void => {
    if (!ok) throw new TypeError(`event ${e.id}: bad ${field}`);
  };
  const underwriting = notes('underwriting', (e, { action, coverageUsdE8, premium, ratioBps, txId }) => {
    need(isOne(ACTIONS, action), e, 'action');
    // Absent where the action has none: a refusal has no transaction.
    const amount = (value: unknown, field: string): string | undefined => {
      if (value === undefined) return undefined;
      need(typeof value === 'string' && /^\d{1,78}$/.test(value), e, field);
      return value as string;
    };
    need(ratioBps === undefined || Number.isSafeInteger(ratioBps), e, 'ratioBps');
    need(txId === undefined || typeof txId === 'string', e, 'txId');
    return {
      action,
      coverageUsdE8: amount(coverageUsdE8, 'coverageUsdE8'),
      premium: amount(premium, 'premium'),
      ratioBps,
      // Only a transaction id goes out: any other string could be anything.
      txId: typeof txId === 'string' && isTxId(txId) ? short(canonicalTxId(txId)) : undefined,
    };
  });
  const retests = notes('retest', (e, { outcome, evidence }) => {
    // A retest ends in the same words as a verdict.
    need(isOne(VERDICTS, outcome), e, 'outcome');
    need(typeof evidence === 'string' && /^0x[0-9a-f]{64}$/.test(evidence), e, 'evidence');
    return { outcome, evidence };
  });
  return [...entries, ...verdicts, ...underwriting, ...retests];
}

/** Nanoseconds in a seconds.nanos timestamp. */
const nanosOf = (timestamp: string): bigint => {
  const [seconds = '', nanos = ''] = timestamp.split('.');
  return BigInt(seconds) * 1_000_000_000n + BigInt(nanos.padEnd(9, '0'));
};
const timestampOf = (nanos: bigint): string =>
  `${nanos / 1_000_000_000n}.${String(nanos % 1_000_000_000n).padStart(9, '0')}`;

/** What became of one attempt: the transaction that published the message, or why none ever will. */
type Attempt = { txId: string } | { rejected: string };

interface Sent {
  topicId: string;
  payer: string;
  message: string;
  txId: string;
}

/** The id of a transaction of ours that put exactly this message on the topic between from and to. */
async function findOnTopic(
  { topicId, payer, message }: Sent,
  from: bigint,
  to: bigint,
  mirrorFetch: typeof fetch,
): Promise<string | undefined> {
  const wanted = Buffer.from(message).toString('base64');
  const range = `timestamp=gte:${timestampOf(from)}&timestamp=lte:${timestampOf(to)}`;
  const path = `/api/v1/topics/${topicId}/messages?limit=100&order=asc&${range}`;
  for await (const body of mirrorPages(path, mirrorFetch, MAX_TOPIC_PAGES)) {
    const { messages } = body as {
      messages?: {
        message: string;
        payer_account_id: string;
        chunk_info?: {
          total: number;
          initial_transaction_id?: { account_id: string; transaction_valid_start: string };
        } | null;
      }[];
    };
    if (!Array.isArray(messages)) throw new Error('mirror node answer has no messages');
    // Anyone may be able to write to the topic, so only a message we paid for counts.
    const found = messages.find((m) => m.payer_account_id === payer && m.message === wanted && m.chunk_info?.total === 1);
    const id = found?.chunk_info?.initial_transaction_id;
    if (id) return canonicalTxId(`${id.account_id}@${id.transaction_valid_start}`);
  }
  return undefined;
}

/**
 * Asks the mirror node about an attempt that did not finish. null means it may still land, or the
 * mirror node is not far enough along to say that it did not.
 */
async function lookUp(sent: Sent, mirrorFetch: typeof fetch): Promise<Attempt | null> {
  const [account, validStart = ''] = sent.txId.split('@');
  const from = nanosOf(validStart);
  const to = from + BigInt(VALID_SECONDS + MARGIN_SECONDS) * 1_000_000_000n;
  // Read before the lookups, so they see at least this much of the history.
  const newest = (await mirrorGet('/api/v1/transactions?limit=1&order=desc', mirrorFetch)) as {
    transactions?: { consensus_timestamp: string }[];
  };
  const reached = newest.transactions?.[0]?.consensus_timestamp;
  const onTopic = await findOnTopic(sent, from, to, mirrorFetch);
  if (onTopic !== undefined) return { txId: onTopic };
  const path = `/api/v1/transactions/${account}-${validStart.replace('.', '-')}`;
  const known = (await mirrorGet(path, mirrorFetch, true)) as { transactions?: { result: string }[] } | undefined;
  if (known?.transactions?.some((t) => t.result === 'SUCCESS')) return { txId: sent.txId };
  return reached !== undefined && nanosOf(reached) > to ? { rejected: 'EXPIRED' } : null;
}

export interface PublishDeps {
  ledger: Ledger;
  store: EventStore;
  outbox: Outbox;
  submit: Submit;
  /** The account submit pays and signs with. */
  payer: string;
  topicId: string;
  mirrorFetch?: typeof fetch;
}

/** Some items were not published, or may not have been. */
export class PublishIncomplete extends Error {
  override name = 'PublishIncomplete';
  readonly published: number;
  readonly stuck: { key: string; error: unknown }[];
  /** True if a failure that would hit any message ended the run before every item was tried. */
  readonly halted: boolean;

  constructor(published: number, stuck: { key: string; error: unknown }[], halted: boolean) {
    const each = stuck.map(({ key, error }) => `${key}: ${error instanceof Error ? error.message : String(error)}`);
    const why = halted ? ', stopped early' : '';
    super(`published ${published}, could not publish ${stuck.length}${why}:\n${each.join('\n')}`);
    this.published = published;
    this.stuck = stuck;
    this.halted = halted;
  }
}

/**
 * Publishes every ledger entry, verdict, underwriting note and retest note not yet published to this
 * topic, one message each, and returns how many it completed.
 *
 * An item is sent in attempts, each under a transaction id saved before the send. The next attempt
 * starts only once the last one can no longer land: the network rejected it, or its validity window
 * has passed and a mirror node that is past that time shows neither the transaction nor the message.
 *
 * Throws PublishIncomplete if any item is left. A failed item does not stop the others, unless the
 * failure would hit them too: then nothing more is claimed in this run.
 */
export async function publishPending(deps: PublishDeps): Promise<number> {
  const { outbox, submit, payer, topicId, mirrorFetch = fetch } = deps;
  // Checked before anything is claimed.
  if (!ENTITY_ID.test(topicId)) throw new TypeError('not a Hedera topic id');
  if (!ENTITY_ID.test(payer)) throw new TypeError('not a Hedera payer account id');
  let published = 0;
  let halted = false;
  const stuck: PublishIncomplete['stuck'] = [];

  /** Takes one item through its attempts until one has published it. Throws if none could. */
  const publish = async (key: string, message: string): Promise<void> => {
    for (let n = 1; ; n++) {
      const attempt = n === 1 ? key : `${key}:attempt:${n}`;
      // Saved first. Nothing is sent before this returns, so making a new id is always a safe recovery.
      const newId = async () => ({ txId: canonicalTxId(TransactionId.generate(payer).toString()) });
      const { txId } = await outbox.run(`${attempt}:txid`, newId, newId);
      let completed = false; // stays false for an attempt an earlier run finished
      let refusal: SubmitError | undefined;
      const outcome = await outbox.run<Attempt>(
        attempt,
        async () => {
          try {
            await submit(topicId, message, txId);
          } catch (error) {
            halted = !(error instanceof SubmitError && ONE_MESSAGE.has(error.status ?? ''));
            if (!(error instanceof SubmitError && error.rejected)) throw error;
            refusal = error;
            return { rejected: error.status ?? 'rejected' };
          }
          completed = true;
          return { txId };
        },
        async () => {
          const found = await lookUp({ topicId, payer, message, txId }, mirrorFetch);
          completed = found !== null && 'txId' in found;
          return found;
        },
      );
      // Refused just now: the next attempt is left to a later run.
      if (refusal !== undefined) throw refusal;
      if ('txId' in outcome) {
        if (completed) published++;
        return;
      }
    }
  };

  for (const item of items(deps)) {
    try {
      const message = item.message();
      // Cannot happen with ids cut by short, except for an absurdly large amount.
      if (Buffer.byteLength(message) >= MAX_MESSAGE_BYTES) throw new RangeError('message too long');
      await publish(item.key, message);
    } catch (error) {
      stuck.push({ key: item.key, error });
      if (halted) break;
    }
  }
  if (stuck.length > 0) throw new PublishIncomplete(published, stuck, halted);
  return published;
}

interface MirrorTransaction {
  transaction_id: string;
  result: string;
  nonce: number;
  scheduled: boolean;
  charged_tx_fee: bigint;
  transfers: { account: string; amount: bigint }[];
}

/**
 * The successful transactions that involve one account, oldest first. id is spelt as the ledger spells
 * it, and moved is what the transaction did to the balance, not counting a fee the account paid. fee
 * is what the account paid in network fees for it.
 *
 * With withFailed, also the failed transactions the account paid for and was charged a fee for, which
 * come with failed set. Those are real costs, and are never a payment: moved is 0 for them.
 */
export async function* accountHistory(accountId: string, mirrorFetch: typeof fetch, withFailed = false) {
  if (!ENTITY_ID.test(accountId)) throw new TypeError('not a Hedera account id');
  const path = `/api/v1/transactions?account.id=${accountId}&limit=100&order=asc`;
  for await (const body of mirrorPages(path, mirrorFetch, MAX_HISTORY_PAGES)) {
    const { transactions } = body as { transactions?: MirrorTransaction[] };
    if (!Array.isArray(transactions)) throw new Error('mirror node answer has no transactions');
    for (const t of transactions) {
      const failed = t.result !== 'SUCCESS';
      if (failed && !withFailed) continue;
      const own = t.transfers.filter((line) => line.account === accountId);
      if (own.length === 0) continue;
      // The SDK writes a scheduled or child transaction's id with a suffix; the mirror node uses fields.
      const base = canonicalTxId(t.transaction_id);
      const id = `${base}${t.scheduled ? '?scheduled' : ''}${t.nonce ? `/${t.nonce}` : ''}`;
      // The account named in the id paid the fee.
      const fee = base.startsWith(`${accountId}@`) ? t.charged_tx_fee : 0n;
      // A failed transaction only counts if the account paid for it and was charged: nothing else of
      // it touched the account's balance.
      if (failed && fee === 0n) continue;
      yield {
        id, failed, fee, child: t.nonce > 0,
        moved: failed ? 0n : own.reduce((sum, line) => sum + line.amount, fee),
        transfers: t.transfers,
      };
    }
  }
}

/**
 * Books the money the account received before it first spent any as capital, and returns how many
 * entries it added. A new account cannot have sold anything before it paid for a build, so a sale is
 * never booked here. Money that arrives after the first spend is left for reconcile to report.
 *
 * With throughout (the Underwriter, which sells nothing to outsiders: its only income is premiums from the
 * Foundry), every payment received from an account that is not one of the ledger's own is capital, whenever it
 * came, so a top-up after the first spend is booked too. A payment from one of our own accounts never is.
 */
export async function bookCapital(
  ledger: Ledger,
  accountId: string,
  mirrorFetch: typeof fetch,
  { throughout = false }: { throughout?: boolean } = {},
): Promise<number> {
  let added = 0;
  for await (const { id, moved, transfers } of accountHistory(accountId, mirrorFetch)) {
    if (moved < 0n && !throughout) break;
    if (moved <= 0n) continue;
    // Whoever lost the most sent it.
    const funder = transfers.reduce((low, line) => (line.amount < low.amount ? line : low));
    if (throughout && ledger.owns(funder.account)) continue;
    const entry = { txId: id, serviceId: null, direction: 'in', kind: 'capital' } as const;
    if (ledger.record({ ...entry, counterparty: funder.account, amount: moved })) added++;
  }
  return added;
}

/**
 * Compares the ledger with one account's HBAR history. missing: successful transactions that moved
 * the account's balance and are not in the ledger. unmatched: ledger transaction ids with no
 * successful transaction that involves the account. A transaction in which the account only paid the
 * fee (an HCS submit, say) is not a ledger payment, so it is never missing; a booked one still
 * matches, as does a fee booked as <id>/fee beside a payment. The mirror node runs a few seconds behind.
 */
// Only ids are compared. Checking amounts and directions against the transfers is deferred.
export async function reconcile(
  ledger: Ledger,
  accountId: string,
  mirrorFetch: typeof fetch,
): Promise<{ missing: string[]; unmatched: string[] }> {
  const onChain = new Map<string, boolean>(); // id -> more than the fee moved
  // Failed transactions we were charged for too: a fee booked for one must still match.
  for await (const { id, moved } of accountHistory(accountId, mirrorFetch, true)) {
    // One id can come more than once (a duplicate that failed): any of them having moved money counts.
    onChain.set(id, onChain.get(id) === true || moved !== 0n);
  }
  // Read after the history, and in canonical form already. A fee entry <id>/fee is not the id itself, so
  // it never makes a payment look booked.
  const booked = new Set(ledger.entries().map((e) => e.txId));
  return {
    missing: [...onChain].filter(([id, moved]) => moved && !booked.has(id)).map(([id]) => id),
    unmatched: [...booked].filter((id) => !onChain.has(id.replace(/\/fee$/, ''))),
  };
}

/**
 * reconcile, repeated while it finds a difference or fails, to give the mirror node time to catch up.
 * Returns the last answer, or throws the last error.
 */
export async function reconcileSettled(
  ledger: Ledger,
  accountId: string,
  mirrorFetch: typeof fetch,
  { attempts = 10, delayMs = 3000 }: { attempts?: number; delayMs?: number } = {},
): ReturnType<typeof reconcile> {
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await reconcile(ledger, accountId, mirrorFetch);
      if (attempt >= attempts || (result.missing.length === 0 && result.unmatched.length === 0)) return result;
    } catch (error) {
      if (attempt >= attempts) throw error;
    }
    await setTimeout(delayMs);
  }
}
