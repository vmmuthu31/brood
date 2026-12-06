// The Underwriter: prices a service's warranty, holds collateral for it while the activation is paid, and
// once it is paid takes the premium from the Foundry, issues the cover on chain and activates the service.
// Its decisions are underwriting notes in its own event store. Everything issue does is read back from
// that store and the outbox, so a call after a crash or a restart resumes where the last one stopped.
import { randomUUID } from 'node:crypto';
import { TransactionId } from '@hiero-ledger/sdk';
import type { NewEvent } from '../domain/types.ts';
import { activate, loadService, type Service } from '../foundry/pipeline.ts';
import { type EventStore, hashOf } from '../kernel/events.ts';
import { transition } from '../kernel/machine.ts';
import type { Outbox } from '../kernel/outbox.ts';
import { SubmitError, type UnderwritingAction } from '../ledger/hcs.ts';
import { canonicalTxId, type Ledger } from '../ledger/ledger.ts';
import { coverIdOf, type Hex } from '../vault/breach.ts';
import type { Vault, VaultState } from '../vault/client.ts';
import type { DefenseGate } from './decisions.ts';
import {
  canCover, COVER_TERM_S, coverageOf, failureBps, MAX_COVER_TINYBARS, premiumOf, ratioBps, type RetestRecord,
} from './policy.ts';

/** The vault refuses a price older than this; so does the Underwriter, before anything is sent. */
export const MAX_PRICE_AGE_S = 3600;
/** Failed attempts (premium, cover, or no room before the premium) after which a cover is given up. */
export const MAX_FAILURES = 3;
/** How long an issued cover still counts as reserved, in case the vault's `required` read lags behind. */
export const ISSUE_SETTLE_MS = 5 * 60_000;
/** Calls on which a reverted cover's reason is looked for before the revert is counted as a failure. */
export const MAX_REASON_READS = 5;
/** Refusals at precheck that time can cure: the id's validity passed, or the payer was short. */
const WAIT_STATUSES = new Set(['TRANSACTION_EXPIRED', 'INSUFFICIENT_PAYER_BALANCE']);
/**
 * Refusals of a transfer from the Foundry (premium or refund) that a top-up or time can cure: those above, or
 * the Foundry holding less than the amount.
 */
const TRANSFER_WAITS = new Set([...WAIT_STATUSES, 'INSUFFICIENT_ACCOUNT_BALANCE']);
/** Vault reverts that time can cure: a stale or bad price, or not enough free collateral. */
const WAIT_REVERTS = new Set(['StalePrice', 'BadPrice', 'Undercollateralized']);

/** A settled activation payment. */
export interface Payment {
  txId: string;
  payer: string;
  amount: bigint;
}

/** What a cover for a service costs and promises now. coverTinybars is the activation fee, capped. */
export interface Terms {
  premium: bigint;
  coverageUsdE8: bigint;
  ratioBps: number;
  coverTinybars: bigint;
  priceE8: bigint;
}

/** A cover as issued on chain. */
export interface Cover {
  coverId: Hex;
  beneficiary: Hex;
  coverageUsdE8: bigint;
  /** Unix seconds. */
  expiry: number;
  txId: string;
  /** Milliseconds, when the issue was recorded. */
  issuedAt: number;
}

/** none: no activation paid. pending: paid, cover not yet issued. issued: cover on chain. abandoned: given up. */
export type CoverStatus = 'none' | 'pending' | 'issued' | 'abandoned';

/**
 * The cover was given up after MAX_FAILURES attempts. The service stays bonded until its activation fee is
 * refunded (refund), if a refund sender is wired.
 */
export class CoverAbandoned extends Error {
  override name = 'CoverAbandoned';
}

/** The vault has no free collateral for this cover now. Nothing was sent; try again later. */
export class NoRoom extends Error {
  override name = 'NoRoom';
}

/** The premium would exceed the activation fee. Nothing was sent; try again later. */
export class PremiumAboveFee extends NoRoom {
  override name = 'PremiumAboveFee';
}

/**
 * A send was refused for a reason time can cure (an expired id, a short payer, a stale price, no collateral),
 * or was refused and its reason is not known yet. Counted as no failure, and that attempt can never land;
 * try again later.
 */
export class RefusedForNow extends NoRoom {
  override name = 'RefusedForNow';
  /** The status the send was refused with, if one is known. */
  readonly status: string | undefined;

  constructor(message: string, status?: string) {
    super(message);
    this.status = status;
  }
}

/** The vault's price is missing, not positive or too old. Nothing was sent; try again later. */
export class PriceUnavailable extends Error {
  override name = 'PriceUnavailable';
}

export interface Underwriter {
  /** The terms of a cover issued now. Throws PriceUnavailable if the vault's price is unusable. */
  quote(service: Service): Promise<Terms>;
  /** The premium the Foundry quotes a request with, from what is already known: no network read. */
  premiumFor(activationFee: bigint): bigint;
  /** Holds collateral for the service. false: the price is unusable or the vault has no room. */
  reserve(service: Service): Promise<boolean>;
  /** Whether reserve would succeed now, with no hold taken and no note written. */
  canReserve(service: Service): Promise<boolean>;
  /** Drops a hold whose activation was not paid. */
  release(serviceId: string): void;
  /** Premium, cover, activation; each at most once. Resumable: call it again after any failure. */
  issue(serviceId: string, payment: Payment): Promise<void>;
  status(serviceId: string): CoverStatus;
  /** The cover issued for a service, if any. */
  coverOf(serviceId: string): Cover | undefined;
  /** Paid activations whose cover is neither issued nor given up, or whose service is not yet alive. */
  pending(): { serviceId: string; payment: Payment }[];
  /**
   * Pays the buyer's activation fee back, once, from the Foundry, when the cover was given up and the service is
   * still bonded; then moves it to refunded. Resumable like issue. Throws RefusedForNow while the refund waits
   * (an empty wallet, an expired id), and an Error when an attempt was refused for good; after MAX_FAILURES of
   * those it reports once and sends nothing more. Present only when a refund sender is wired.
   */
  refund?(serviceId: string): Promise<void>;
}

export interface UnderwriterDeps {
  /** The Underwriter's own event store and ledger. */
  store: EventStore;
  ledger: Ledger;
  /** The vault's ledger: payouts are booked there (Task 6). */
  vaultLedger: Ledger;
  outbox: Outbox;
  vault: Vault;
  /** Sends amount tinybars from the Foundry to `to` in the transaction txId, under the Submit rules. */
  payPremium: (txId: string, to: string, amount: bigint) => Promise<void>;
  /**
   * Sends amount tinybars from the Foundry to `to` in the transaction txId, under the Submit rules: the refund of
   * an abandoned cover's activation fee. Without it nothing is refunded.
   */
  refundActivation?: (txId: string, to: string, amount: bigint) => Promise<void>;
  foundryStore: EventStore;
  foundryLedger: Ledger;
  foundryId: string;
  underwriterId: string;
  now?: () => number;
  newTxId?: (accountId: string) => string;
  report?: (message: string) => void;
  /**
   * The vault defense (decisions.ts defense()): while it refuses, reserve and canReserve refuse new cover. Covers
   * already paid for are still issued.
   */
  defense?: DefenseGate;
}

const BPS = 10_000n;
const ceilDiv = (n: bigint, d: bigint): bigint => (n + d - 1n) / d;
const collateralOf = (coverTinybars: bigint, ratio: number): bigint => ceilDiv(coverTinybars * BigInt(ratio), BPS);
const capped = (fee: bigint): bigint => (fee < MAX_COVER_TINYBARS ? fee : MAX_COVER_TINYBARS);
const defaultTxId = (accountId: string): string => canonicalTxId(TransactionId.generate(accountId).toString());

// The Foundry's record that an activation was paid. It is what makes a hold survive a restart.
const PAID = ':activationPaid';
type Stored<T> = { [K in keyof T]: T[K] extends bigint ? string : T[K] };

/** Records in the Foundry's store that the activation of serviceId was paid. false if already recorded. */
export function recordActivationPaid(store: EventStore, foundryId: string, serviceId: string, p: Payment): boolean {
  const data = { activationPaid: { txId: p.txId, payer: p.payer, amount: p.amount.toString() } };
  return store.append({
    id: `${serviceId}${PAID}`, serviceId, type: 'note', actor: foundryId,
    inputHash: hashOf(data), outputHash: hashOf(data), cost: 0n, data,
  });
}

/** The paid activation of serviceId, if one was recorded. */
export function activationPaidOf(store: EventStore, serviceId: string): Payment | undefined {
  const found = store.all(serviceId).find((e) => e.id === `${serviceId}${PAID}`);
  if (found === undefined) return undefined;
  const p = (found.data as { activationPaid: Stored<Payment> }).activationPaid;
  return { txId: p.txId, payer: p.payer, amount: BigInt(p.amount) };
}

const sourcesKey = (spec: Service['spec']): string =>
  spec === undefined ? '' : (spec.kind === 'map' ? [spec.source] : [...spec.sources]).sort().join(',');

export function underwriter(o: UnderwriterDeps): Underwriter {
  const { store, ledger, outbox, vault, foundryStore, foundryLedger, foundryId, underwriterId } = o;
  const now = o.now ?? Date.now;
  const newTxId = o.newTxId ?? defaultTxId;
  const report = o.report ?? ((m: string) => console.error(`underwriter: ${m}`));
  /** Collateral held for activations not yet paid, by service. In memory: an unpaid hold dies with the process. */
  const holds = new Map<string, bigint>();
  const running = new Map<string, Promise<void>>();

  const noteId = (serviceId: string, what: string) => `${serviceId}:uw:${what}`;
  const note = (serviceId: string, data: Record<string, unknown>, id: string = randomUUID()): boolean =>
    store.append({
      id, serviceId, type: 'note', actor: underwriterId,
      inputHash: hashOf(data), outputHash: hashOf(data), cost: 0n, data: { ...data, at: now() },
    });
  const underwriting = (action: UnderwritingAction, f: { coverageUsdE8?: bigint; premium?: bigint; ratioBps?: number; txId?: string } = {}) => ({
    action,
    coverageUsdE8: f.coverageUsdE8?.toString(),
    premium: f.premium?.toString(),
    ratioBps: f.ratioBps,
    txId: f.txId,
  });
  const find = (serviceId: string, what: string): NewEvent | undefined =>
    store.all(serviceId).find((e) => e.id === noteId(serviceId, what));
  const dataOf = (e: NewEvent) => e.data as Record<string, any>;

  /** The vault's state, refused if its price is unusable. state() itself throws on a stale feed. */
  const freshState = async (): Promise<VaultState> => {
    let s: VaultState;
    try {
      s = await vault.state();
    } catch (cause) {
      throw new PriceUnavailable('the vault price could not be read or is stale', { cause });
    }
    const age = Math.floor(now() / 1000) - s.updatedAt;
    if (s.priceE8 <= 0n || age > MAX_PRICE_AGE_S) throw new PriceUnavailable('the vault price is not positive or is stale');
    return s;
  };

  /** Retests pooled: over every service, or over those whose sources are `key`. */
  const record = (key?: string): RetestRecord => {
    const r = { passes: 0, fails: 0 };
    const specs = new Map<string, string>();
    for (const e of store.all()) {
      const outcome = (e.data as { retest?: { outcome?: unknown } } | null)?.retest?.outcome;
      if (e.type !== 'note' || (outcome !== 'pass' && outcome !== 'fail')) continue;
      if (key !== undefined) {
        if (!specs.has(e.serviceId)) specs.set(e.serviceId, sourcesKey(loadService(foundryStore, e.serviceId)?.spec));
        if (specs.get(e.serviceId) !== key) continue;
      }
      if (outcome === 'pass') r.passes++;
      else r.fails++;
    }
    return r;
  };

  /** Prices the Underwriter has seen within a cover term, oldest first. */
  const recentPrices = (): bigint[] => {
    const since = now() - COVER_TERM_S * 1000;
    return store
      .all()
      .map(dataOf)
      .filter((d) => typeof d?.priceE8 === 'string' && typeof d.at === 'number' && d.at >= since)
      .map((d) => BigInt(d.priceE8));
  };

  const assess = async (service: Service): Promise<{ terms: Terms; state: VaultState }> => {
    const state = await freshState();
    const failure = failureBps(record(sourcesKey(service.spec)));
    const ratio = ratioBps({ prices: [...recentPrices(), state.priceE8], failureBps: failure });
    const coverTinybars = capped(service.activationFee);
    const terms: Terms = {
      premium: premiumOf({ coverage: coverTinybars, failureBps: failure, ratioBps: ratio }),
      coverageUsdE8: coverageOf(coverTinybars, state.priceE8),
      ratioBps: ratio,
      coverTinybars,
      priceE8: state.priceE8,
    };
    return { terms, state };
  };

  /** Issue notes younger than ISSUE_SETTLE_MS, whose cover the vault's `required` may not show yet. */
  const issuedRecently = (): Map<string, bigint> => {
    const out = new Map<string, bigint>();
    for (const e of store.all()) {
      if (e.id !== noteId(e.serviceId, 'issue')) continue;
      const d = dataOf(e);
      if (d.at >= now() - ISSUE_SETTLE_MS) out.set(e.serviceId, BigInt(d.collateral));
    }
    return out;
  };

  const heldFor = (serviceId: string): bigint => {
    const held = holds.get(serviceId);
    if (held !== undefined) return held;
    const reserved = store.all(serviceId).findLast((e) => dataOf(e)?.underwriting?.action === 'reserve');
    return reserved === undefined ? 0n : BigInt(dataOf(reserved).collateral);
  };

  /** Collateral earmarked for covers other than serviceId's, in tinybars. */
  const reservedExcept = (serviceId: string, withRecent: boolean): bigint => {
    const counted = new Map<string, bigint>();
    for (const [id, amount] of holds) counted.set(id, amount);
    for (const { serviceId: id } of paidWithoutCover()) counted.set(id, heldFor(id));
    if (withRecent) for (const [id, amount] of issuedRecently()) counted.set(id, amount);
    counted.delete(serviceId);
    let sum = 0n;
    for (const amount of counted.values()) sum += amount;
    return sum;
  };

  const status = (serviceId: string): CoverStatus => {
    if (find(serviceId, 'issue') !== undefined) return 'issued';
    if (find(serviceId, 'abandoned') !== undefined) return 'abandoned';
    return activationPaidOf(foundryStore, serviceId) === undefined ? 'none' : 'pending';
  };

  const paidWithoutCover = () =>
    foundryStore
      .all()
      .filter((e) => e.id === `${e.serviceId}${PAID}` && status(e.serviceId) === 'pending')
      .map((e) => ({ serviceId: e.serviceId, payment: activationPaidOf(foundryStore, e.serviceId)! }));

  const fits = (state: VaultState, terms: Pick<Terms, 'coverTinybars' | 'ratioBps'>, reserved: bigint): boolean => {
    try {
      return canCover({ balance: state.balance, required: state.required, reserved, coverage: terms.coverTinybars, ratioBps: terms.ratioBps });
    } catch {
      return false; // a negative balance from the vault: no room
    }
  };

  /**
   * Room for a paid cover: only other paid covers the vault does not show yet count against it. Unpaid
   * holds do not, and a cover the vault shows is already in its required.
   */
  const roomFor = async (serviceId: string, terms: Pick<Terms, 'coverTinybars' | 'ratioBps'>, state: VaultState): Promise<boolean> => {
    const others = new Map<string, bigint>();
    // Paid covers go in the order they were paid, so two waiting covers never wait for each other: a later
    // one counts against this one only once its cover may be in flight.
    const paid = paidWithoutCover();
    const mine = paid.findIndex((p) => p.serviceId === serviceId);
    paid.forEach(({ serviceId: other }, i) => {
      if ((mine >= 0 && i < mine) || inFlight(other) !== undefined) others.set(other, heldFor(other));
    });
    for (const [other, amount] of issuedRecently()) others.set(other, amount);
    others.delete(serviceId);
    let reserved = 0n;
    for (const [other, amount] of others) {
      if ((await vault.cover(coverIdOf(other))).status === 0) reserved += amount;
    }
    return fits(state, terms, reserved);
  };

  /** The issue attempt of serviceId that may have been sent and has not been found refused, if any. */
  const inFlight = (serviceId: string): number | undefined => {
    const ids = new Set(store.all(serviceId).map((e) => e.id));
    for (let n = 1; ids.has(noteId(serviceId, `issuing:${n}`)); n++) {
      if (!ids.has(noteId(serviceId, `fail:issue:${n}`)) && !ids.has(noteId(serviceId, `wait:issue:${n}`))) return n;
    }
    return undefined;
  };

  /** Records a failed attempt once, and gives the cover up after MAX_FAILURES. */
  const failed = (serviceId: string, id: string, data: Record<string, unknown>): void => {
    note(serviceId, data, id);
    const failures = store.all(serviceId).filter((e) => e.id.startsWith(noteId(serviceId, 'fail:'))).length;
    if (failures >= MAX_FAILURES && find(serviceId, 'abandoned') === undefined) {
      holds.delete(serviceId);
      note(serviceId, { underwriting: underwriting('release'), reason: 'cover could not be issued' }, noteId(serviceId, 'abandoned'));
      throw new CoverAbandoned(`the cover of ${serviceId} was given up after ${failures} failed attempts`);
    }
  };

  /**
   * Whether refused attempt n of `what`, sent as txId, is a wait or a failure. A wait is noted as such and counts
   * towards nothing. A vault revert is named by the mirror node, often not right after the receipt: until it is,
   * for up to MAX_REASON_READS calls, this throws RefusedForNow, so no later attempt is sent; a reason that never
   * shows counts as a failure. Neither outcome can land later: the attempt was refused.
   */
  const refusal = async (serviceId: string, what: 'premium' | 'issue', n: number, txId: string, status: string): Promise<'wait' | 'fail'> => {
    if (find(serviceId, `wait:${what}:${n}`) !== undefined) return 'wait';
    if (find(serviceId, `fail:${what}:${n}`) !== undefined) return 'fail';
    // An empty wallet is waited out however long it lasts; the warranty worker reports a long wait. A premium
    // is a transfer from the Foundry: the Foundry holding less than it is a wait too, as for a refund.
    if ((what === 'premium' ? TRANSFER_WAITS : WAIT_STATUSES).has(status)) return 'wait';
    // A premium is a plain transfer: it has no revert to read.
    if (what !== 'issue' || (status !== 'CONTRACT_REVERT_EXECUTED' && status !== 'failed')) return 'fail';
    const known = find(serviceId, `reason:${what}:${n}`);
    let reason: string | null | undefined = known === undefined ? undefined : dataOf(known).reason;
    if (known === undefined) {
      let tries = 0;
      while (find(serviceId, `reason-try:${what}:${n}:${tries + 1}`) !== undefined) tries++;
      if (tries >= MAX_REASON_READS) return 'fail';
      reason = await vault.revertOf(txId).catch(() => undefined);
      if (reason === undefined) {
        note(serviceId, { txId }, noteId(serviceId, `reason-try:${what}:${n}:${tries + 1}`));
        if (tries + 1 >= MAX_REASON_READS) return 'fail';
        throw new RefusedForNow(`the ${what} for ${serviceId} was refused (${status}) and why is not known yet; try again later`, status);
      }
      // null: the mirror node shows the result but names no error.
      reason = reason ?? 'unreadable';
      note(serviceId, { txId, reason }, noteId(serviceId, `reason:${what}:${n}`));
    }
    return WAIT_REVERTS.has(reason!) ? 'wait' : 'fail';
  };

  /** Settles refused attempt n: returns to go on to the next attempt, throws if this call sent it. */
  const refused = async (
    serviceId: string, what: 'premium' | 'issue', n: number, txId: string, status: string, sent: boolean,
  ): Promise<void> => {
    const refusedFor = { underwriting: underwriting('refuse', { txId }) };
    const label = what === 'premium' ? `the premium for ${serviceId}` : `the cover of ${serviceId}`;
    if ((await refusal(serviceId, what, n, txId, status)) === 'wait') {
      note(
        serviceId,
        { ...refusedFor, reason: `${what} refused for now (${status})`, ...(status === 'INSUFFICIENT_PAYER_BALANCE' && { walletEmpty: true }) },
        noteId(serviceId, `wait:${what}:${n}`),
      );
      if (sent) throw new RefusedForNow(`${label} was refused for now (${status}); try again later`, status);
      return;
    }
    failed(serviceId, noteId(serviceId, `fail:${what}:${n}`), { ...refusedFor, reason: what === 'premium' ? 'premium transfer failed' : 'cover issue failed' });
    if (sent) throw new Error(`${label} was refused (${status}); try again later`);
  };

  type Plan = { txId: string; premium: string; coverageUsdE8: string; ratioBps: number; coverTinybars: string; priceE8: string };

  /** Pays the premium once, Foundry to Underwriter, and returns the terms it was paid on. */
  const payPremium = async (service: Service): Promise<Plan> => {
    const id = service.id;
    const paid = find(id, 'premium');
    if (paid !== undefined) return dataOf(paid).terms as Plan;
    for (let n = 1; ; n++) {
      const key = `uw:${id}:premium:${n}`;
      // Saved before anything is sent, so recomputing it is always a safe recovery. Made only when no
      // earlier attempt can still land, so giving up here never leaves a premium unbooked.
      const plan = async (): Promise<Plan> => {
        const { terms: t, state } = await assess(service);
        // No premium for a cover the vault has no room for now: wait, it is not a failure.
        if (t.premium > service.activationFee) throw new PremiumAboveFee(`the premium for ${id} would exceed its activation fee; try again later`);
        if (!(await roomFor(id, t, state))) throw new NoRoom(`no room in the vault for the cover of ${id}; try again later`);
        return {
          txId: newTxId(foundryId), premium: t.premium.toString(), coverageUsdE8: t.coverageUsdE8.toString(),
          ratioBps: t.ratioBps, coverTinybars: t.coverTinybars.toString(), priceE8: t.priceE8.toString(),
        };
      };
      const p = await outbox.run(`${key}:plan`, plan, plan);
      let sent = false;
      const outcome = await outbox.run<{ paid: true } | { failed: string }>(
        key,
        async () => {
          sent = true;
          try {
            await o.payPremium(p.txId, underwriterId, BigInt(p.premium));
          } catch (error) {
            if (error instanceof SubmitError && error.rejected) return { failed: error.status ?? 'rejected' };
            throw error;
          }
          return { paid: true };
        },
        async () => {
          const s = await vault.txStatus(p.txId);
          return s === 'success' ? { paid: true } : s === 'failed' ? { failed: 'failed' } : null;
        },
      );
      if ('paid' in outcome) {
        const amount = BigInt(p.premium);
        foundryLedger.record({ txId: p.txId, serviceId: id, direction: 'out', kind: 'premium', counterparty: underwriterId, amount });
        ledger.record({ txId: p.txId, serviceId: id, direction: 'in', kind: 'premium', counterparty: foundryId, amount });
        const f = { coverageUsdE8: BigInt(p.coverageUsdE8), premium: amount, ratioBps: p.ratioBps, txId: p.txId };
        note(id, { underwriting: underwriting('premium', f), terms: p, priceE8: p.priceE8 }, noteId(id, 'premium'));
        return p;
      }
      await refused(id, 'premium', n, p.txId, outcome.failed, sent);
    }
  };

  /** Issues the cover once, for the payer's EVM address, at the price of the moment it is sent. */
  const putCover = async (service: Service, payment: Payment, terms: Plan): Promise<void> => {
    const id = service.id;
    const coverId = coverIdOf(id);
    const coverTinybars = BigInt(terms.coverTinybars);
    type Issued = { issued: true; beneficiary: Hex; coverageUsdE8: string; expiry: number };
    for (let n = 1; ; n++) {
      const key = `uw:${id}:issue:${n}`;
      // Only the beneficiary is saved ahead: it does not go stale. (Plans saved by earlier code also hold a txId.)
      const plan = async () => ({ beneficiary: await vault.evmAddressOf(payment.payer) });
      const p: { beneficiary: Hex; txId?: string } = await outbox.run(`${key}:plan`, plan, plan);
      /** The id attempt n went or goes under, from its issuing note: fixed once the attempt may be sent. */
      const sentAs = (): string | undefined => {
        const issuing = find(id, `issuing:${n}`);
        return issuing === undefined ? undefined : (dataOf(issuing).txId ?? p.txId);
      };
      // Read just before the send, so the coverage is what the fee is worth now. Skipped once the cover is
      // on chain: then the vault's required already holds it, and only recovery is left.
      let args: { txId: string; coverageUsdE8: bigint; expiry: number } | undefined;
      // An attempt that may have been sent, or was refused, is only recovered, with no price or room read in the way.
      if (find(id, `issuing:${n}`) === undefined && (await vault.cover(coverId)).status === 0) {
        const state = await freshState();
        if (!(await roomFor(id, { coverTinybars, ratioBps: terms.ratioBps }, state))) throw new NoRoom(`no room in the vault for the cover of ${id}; try again later`);
        // Made only now, after any wait for room or price: a transaction id is valid for a short time only.
        const txId = newTxId(underwriterId);
        args = { txId, coverageUsdE8: coverageOf(coverTinybars, state.priceE8), expiry: Math.floor(now() / 1000) + COVER_TERM_S };
        // Written just before the claim: from here the cover may be in flight, so later covers count it.
        note(id, { issuing: n, txId }, noteId(id, `issuing:${n}`));
      }
      let sent = false;
      const outcome = await outbox.run<Issued | { failed: string }>(
        key,
        async () => {
          if (args === undefined) throw new Error(`the cover of ${id} is on chain but this attempt was never sent`);
          sent = true;
          const { txId, coverageUsdE8, expiry } = args;
          try {
            await vault.issue(txId, { coverId, beneficiary: p.beneficiary, coverageUsdE8, expiry });
          } catch (error) {
            if (error instanceof SubmitError && error.rejected) return { failed: error.status ?? 'rejected' };
            throw error;
          }
          return { issued: true, beneficiary: p.beneficiary, coverageUsdE8: coverageUsdE8.toString(), expiry };
        },
        async () => {
          // Earlier attempts can never land, so a cover under this id is this attempt's.
          const c = await vault.cover(coverId);
          if (c.status !== 0) {
            return { issued: true, beneficiary: c.beneficiary, coverageUsdE8: c.coverageUsdE8.toString(), expiry: c.expiry };
          }
          // A success the cover read does not show yet is waited for: its terms are read from the chain.
          const txId = sentAs();
          if (txId === undefined) return null;
          return (await vault.txStatus(txId)) === 'failed' ? { failed: 'failed' } : null;
        },
      );
      const txId = sentAs();
      if ('issued' in outcome) {
        const coverageUsdE8 = BigInt(outcome.coverageUsdE8);
        const f = { coverageUsdE8, premium: BigInt(terms.premium), ratioBps: terms.ratioBps, txId };
        note(id, {
          underwriting: underwriting('issue', f), coverId, beneficiary: outcome.beneficiary, expiry: outcome.expiry,
          collateral: collateralOf(coverTinybars, terms.ratioBps).toString(),
        }, noteId(id, 'issue'));
        return;
      }
      // A refused attempt was claimed, so it has its issuing note and its id.
      await refused(id, 'issue', n, txId!, outcome.failed, sent);
    }
  };

  /**
   * The refund of an abandoned cover. Attempt n is sent under a transaction id saved before the send; a new
   * attempt is made only once the last one can never land: refused, or found failed by txStatus, which works
   * for a plain transfer as for a contract call. The refund, its booking and the move to refunded are each
   * done at most once, so a call after a crash between them finishes what is left.
   */
  const refund = async (serviceId: string, send: NonNullable<UnderwriterDeps['refundActivation']>): Promise<void> => {
    if (status(serviceId) !== 'abandoned') return;
    const payment = activationPaidOf(foundryStore, serviceId);
    if (payment === undefined) return;
    let done = find(serviceId, 'refund');
    if (done === undefined) {
      // Activated by hand, or refunded already: nothing to give back.
      if (loadService(foundryStore, serviceId)?.state !== 'bonded') return;
      if (find(serviceId, 'refund-stopped') !== undefined) return;
      for (let n = 1; done === undefined; n++) {
        if (find(serviceId, `refund-fail:${n}`) !== undefined || find(serviceId, `refund-wait:${n}`) !== undefined) continue;
        // Attempt 1 keeps the keys of the first version of this code, so a refund it sent is recovered, not repeated.
        const key = n === 1 ? `uw:${serviceId}:refund` : `uw:${serviceId}:refund:${n}`;
        const plan = async () => ({ txId: newTxId(foundryId) });
        const { txId } = await outbox.run(`${key}:plan`, plan, plan);
        let sent = false;
        const outcome = await outbox.run<{ ok: boolean; status?: string }>(
          key,
          async () => {
            sent = true;
            try {
              await send(txId, payment.payer, payment.amount);
              return { ok: true };
            } catch (error) {
              if (error instanceof SubmitError && error.rejected) return { ok: false, status: error.status ?? 'rejected' };
              throw error;
            }
          },
          async () => {
            const s = await vault.txStatus(txId);
            return s === 'unknown' ? null : s === 'success' ? { ok: true } : { ok: false, status: 'failed' };
          },
        );
        if (outcome.ok) {
          note(serviceId, {
            underwriting: underwriting('refund', { txId }), to: payment.payer, amount: payment.amount.toString(),
          }, noteId(serviceId, 'refund'));
          done = find(serviceId, 'refund');
          break;
        }
        const why = outcome.status ?? 'failed';
        if (TRANSFER_WAITS.has(why)) {
          note(serviceId, { refused: 'refund', txId, status: why }, noteId(serviceId, `refund-wait:${n}`));
          if (sent) throw new RefusedForNow(`the refund for ${serviceId} was refused for now (${why}); try again later`, why);
          continue;
        }
        note(serviceId, { refused: 'refund', txId, status: why }, noteId(serviceId, `refund-fail:${n}`));
        const fails = store.all(serviceId).filter((e) => e.id.startsWith(noteId(serviceId, 'refund-fail:'))).length;
        if (fails >= MAX_FAILURES) {
          if (note(serviceId, { reason: `refund refused ${fails} times` }, noteId(serviceId, 'refund-stopped'))) {
            report(`the refund of ${payment.amount} tinybars to ${payment.payer} for ${serviceId} was refused ${fails} times (last: ${why}); none is sent any more, refund it by hand`);
          }
          return;
        }
        if (sent) throw new Error(`the refund for ${serviceId} was refused (${why}); try again later`);
      }
    }
    const txId = dataOf(done!).underwriting.txId as string;
    // A refund gives back an outsider's payment: the Foundry's books count it against revenue.
    foundryLedger.record({ txId, serviceId, direction: 'out', kind: 'refund', counterparty: payment.payer, amount: payment.amount });
    if (loadService(foundryStore, serviceId)?.state === 'bonded' && !foundryStore.all(serviceId).some((e) => e.id === `${serviceId}:refunded`)) {
      const data = { reason: 'cover_abandoned', failures: ['the warranty cover could not be issued'], refundTxId: txId };
      transition(foundryStore, serviceId, 'refunded', {
        id: `${serviceId}:refunded`, actor: foundryId, inputHash: hashOf(data), outputHash: hashOf(data), cost: 0n, data,
      });
    }
  };

  const issueOnce = async (serviceId: string, payment: Payment): Promise<void> => {
    if (status(serviceId) === 'abandoned') return;
    const service = loadService(foundryStore, serviceId);
    if (service === undefined) throw new Error(`no such service ${serviceId}`);
    if (find(serviceId, 'issue') === undefined) {
      if (service.state !== 'bonded') throw new Error(`service ${serviceId} is ${service.state}, not bonded`);
      const terms = await payPremium(service);
      await putCover(service, payment, terms);
    }
    holds.delete(serviceId);
    if (loadService(foundryStore, serviceId)!.state === 'bonded') activate({ store: foundryStore, foundryId }, serviceId, payment);
  };

  return {
    async quote(service) {
      return (await assess(service)).terms;
    },

    premiumFor(activationFee) {
      const failure = failureBps(record());
      const last = store.all().findLast((e) => Number.isSafeInteger(dataOf(e)?.underwriting?.ratioBps));
      const ratio = last === undefined ? ratioBps({ prices: [], failureBps: failure }) : (dataOf(last).underwriting.ratioBps as number);
      return premiumOf({ coverage: capped(activationFee), failureBps: failure, ratioBps: ratio });
    },

    async reserve(service) {
      const id = service.id;
      let assessed: Awaited<ReturnType<typeof assess>>;
      try {
        assessed = await assess(service);
      } catch {
        note(id, { underwriting: underwriting('refuse'), reason: 'price unavailable or stale' });
        return false;
      }
      const { terms, state } = assessed;
      const gated = o.defense?.refusal(state);
      if (gated !== undefined) {
        note(id, { underwriting: underwriting('refuse', terms), reason: gated });
        return false;
      }
      // Checked and held with no await between, so two reservations cannot both take the last room.
      if (terms.premium > service.activationFee) {
        note(id, { underwriting: underwriting('refuse', terms), reason: 'the premium would exceed the activation fee' });
        return false;
      }
      if (terms.coverageUsdE8 === 0n || !fits(state, terms, reservedExcept(id, true))) {
        note(id, { underwriting: underwriting('refuse', terms), reason: 'not enough free collateral' });
        return false;
      }
      const collateral = collateralOf(terms.coverTinybars, terms.ratioBps);
      holds.set(id, collateral);
      note(id, {
        underwriting: underwriting('reserve', terms), collateral: collateral.toString(),
        coverTinybars: terms.coverTinybars.toString(), priceE8: terms.priceE8.toString(),
      });
      return true;
    },

    async canReserve(service) {
      try {
        const { terms, state } = await assess(service);
        if (o.defense?.refusal(state) !== undefined) return false;
        return terms.premium <= service.activationFee && terms.coverageUsdE8 > 0n && fits(state, terms, reservedExcept(service.id, true));
      } catch {
        return false;
      }
    },

    release(serviceId) {
      if (!holds.delete(serviceId)) return;
      note(serviceId, { underwriting: underwriting('release'), reason: 'activation not paid' });
    },

    issue(serviceId, payment) {
      let run = running.get(serviceId);
      if (run === undefined) {
        run = issueOnce(serviceId, payment).finally(() => running.delete(serviceId));
        running.set(serviceId, run);
      }
      return run;
    },

    status,

    coverOf(serviceId) {
      const issued = find(serviceId, 'issue');
      if (issued === undefined) return undefined;
      const d = dataOf(issued);
      return {
        coverId: d.coverId, beneficiary: d.beneficiary, coverageUsdE8: BigInt(d.underwriting.coverageUsdE8),
        expiry: d.expiry, txId: d.underwriting.txId, issuedAt: d.at,
      };
    },

    pending() {
      const out = paidWithoutCover();
      for (const e of foundryStore.all()) {
        if (e.id !== `${e.serviceId}${PAID}` || status(e.serviceId) !== 'issued') continue;
        if (loadService(foundryStore, e.serviceId)?.state === 'bonded') {
          out.push({ serviceId: e.serviceId, payment: activationPaidOf(foundryStore, e.serviceId)! });
        }
      }
      return out;
    },

    ...(o.refundActivation !== undefined && { refund: (serviceId: string) => refund(serviceId, o.refundActivation!) }),
  };
}
