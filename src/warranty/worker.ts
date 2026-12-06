// The warranty worker. Each tick it first runs the Underwriter's vault defense (if wired), then finishes covers
// still being issued, refunds covers given up, retests every warranted service,
// quarantines one that fails, confirms the failure CONFIRM_DELAY_MS later on the same cases, and then signs
// the breach and collects the payout from the vault; it expires covers after their grace and retires their
// services.
//
// Everything it does is read back from the stores and the outbox, so a tick after a crash or a restart
// carries on where the last one stopped. Vault writes follow the rules of src/vault/client.ts: the
// transaction id is saved before the send, each id is sent at most once, and an unknown outcome is settled
// by txStatus before any new id is made.
import { TransactionId } from '@hiero-ledger/sdk';
import type { NewEvent, State } from '../domain/types.ts';
import { loadService } from '../foundry/pipeline.ts';
import { type EventStore, hashOf } from '../kernel/events.ts';
import { transition } from '../kernel/machine.ts';
import { NeedsReview, type Outbox } from '../kernel/outbox.ts';
import { SubmitError, type UnderwritingAction } from '../ledger/hcs.ts';
import { canonicalTxId, type Ledger } from '../ledger/ledger.ts';
import type { Fetcher } from '../sources/fetcher.ts';
import {
  activationPaidOf, MAX_PRICE_AGE_S, NoRoom, PriceUnavailable, RefusedForNow, type Underwriter,
} from '../underwriter/agent.ts';
import type { DefenseDecision } from '../underwriter/decisions.ts';
import { type BreachClaim, coverIdOf, HEDERA_TESTNET_CHAIN_ID, type Hex, type SignedBreach } from '../vault/breach.ts';
import type { CoverState, Vault } from '../vault/client.ts';
import {
  type CaseResult, caseKey, checksBeyondSchema, CONFIRM_DELAY_MS, freshParams, retest, RETEST_INTERVAL_MS, type RetestResult,
} from './retest.ts';

export { CONFIRM_DELAY_MS, RETEST_INTERVAL_MS } from './retest.ts';

/** The vault lets a cover be expired only this long after its expiry. */
export const GRACE_S = 86_400;
/** After this long past expiry the vault expires a cover without reading the price. */
export const DEAD_FEED_S = 30 * 86_400;
/** Payout refusals in a row, for reasons that are not a known wait, after which no more are sent. */
export const MAX_PAYOUT_REFUSALS = 3;
/** Reverts that no later attempt with the same signed breach can get past. */
const TERMINAL = new Set(['BadBreachTime', 'BadSignature']);
/** Reverts that time can cure: nothing to pay yet, or a stale price. */
const WAITS = new Set(['Undercollateralized', 'StalePrice', 'BadPrice']);
/** Ticks on which a refusal's reason is looked for before it is taken as never having reached consensus. */
export const MAX_REASON_READS = 5;
/** Waits in a row (RefusedForNow) after which a cover or refund is reported to the operator. */
export const WAIT_REPORT_AFTER = 5;
/** A wait that goes on is reported again at most this often. */
export const WAIT_REPORT_EVERY_MS = 3_600_000;

export interface WarrantyDeps {
  /** The Foundry's store: where services live and move. */
  foundryStore: EventStore;
  foundryId: string;
  /** The Underwriter's store: retest, breach, payout and expiry notes. */
  store: EventStore;
  underwriterId: string;
  underwriter: Underwriter;
  vault: Vault;
  /** Payouts actually sent to a beneficiary are booked here. */
  vaultLedger: Ledger;
  outbox: Outbox;
  fetcher: Fetcher;
  mirrorFetch: typeof fetch;
  /** Signs breach claims with the examiner's key (breachSigner); the key itself never reaches the worker. */
  breachSigner: { sign(claim: BreachClaim): SignedBreach };
  /** The clock in milliseconds, read whenever a time matters: per service, per retest, per price check. */
  now?: () => number;
  newTxId?: (accountId: string) => string;
  report?: (message: string) => void;
  /**
   * One pass of the vault defense (decisions.ts defense().run), run once per tick before pending covers. Its
   * errors are reported and stop nothing.
   */
  defend?: () => Promise<DefenseDecision>;
}

const defaultTxId = (accountId: string): string => canonicalTxId(TransactionId.generate(accountId).toString());
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Not now: nothing was sent that could still land; a later tick tries again. */
class Wait extends Error {
  override name = 'Wait';
  /** The status a send was refused with, if one is known. */
  readonly status: string | undefined;

  constructor(message: string, status?: string) {
    super(message);
    this.status = status;
  }
}

/** Counts a wait and reports it once it has lasted (waited), or forgets it once it is over (over). */
interface Waits {
  waited: (label: string, status: string | undefined, message: string) => void;
  over: (label: string) => void;
}

const running = new WeakMap<WarrantyDeps, Promise<void>>();
/** Waits in a row per cover or refund, and when each was last reported. In memory: a restart counts afresh. */
const waits = new WeakMap<WarrantyDeps, Map<string, { count: number; reportedAt?: number }>>();
/** The last warning of the vault defense and when it was given. In memory: a restart warns afresh. */
const defenseWarned = new WeakMap<WarrantyDeps, { kind: string; at: number }>();

/** One pass over every service. A call while a pass is running shares that pass. */
export function warrantyTick(deps: WarrantyDeps): Promise<void> {
  let run = running.get(deps);
  if (run === undefined) {
    run = tick(deps).finally(() => running.delete(deps));
    running.set(deps, run);
  }
  return run;
}

async function tick(deps: WarrantyDeps): Promise<void> {
  const { foundryStore, underwriter } = deps;
  const report = deps.report ?? ((m: string) => console.error(`warranty: ${m}`));
  const clock = deps.now ?? Date.now;
  let waiting = waits.get(deps);
  if (waiting === undefined) waits.set(deps, (waiting = new Map()));
  /** A wait is silent until it has lasted WAIT_REPORT_AFTER tries, then reported at most once an hour. */
  const tracker: Waits = {
    waited(label, status, message) {
      const w = waiting.get(label) ?? { count: 0 };
      w.count++;
      const now = clock();
      if (w.count >= WAIT_REPORT_AFTER && (w.reportedAt === undefined || now - w.reportedAt >= WAIT_REPORT_EVERY_MS)) {
        report(`${label} is waiting after ${w.count} tries (${status ?? 'status not known'}): ${message}`);
        w.reportedAt = now;
      }
      waiting.set(label, w);
    },
    over: (label) => void waiting.delete(label),
  };
  const waited = (label: string, error: RefusedForNow) => tracker.waited(label, error.status, error.message);
  if (deps.defend !== undefined) await defendOnce(deps, deps.defend, report, clock);
  for (const { serviceId, payment } of underwriter.pending()) {
    const label = `cover of ${serviceId}`;
    try {
      await underwriter.issue(serviceId, payment);
      waiting.delete(label);
    } catch (error) {
      if (error instanceof RefusedForNow) waited(label, error);
      // Sent, and nobody can tell yet whether it landed: nothing more is sent until it is known.
      else if (error instanceof NeedsReview) tracker.waited(label, 'outcome unknown', messageOf(error));
      else if (!(error instanceof NoRoom || error instanceof PriceUnavailable)) report(`${label}: ${messageOf(error)}`);
    }
  }
  const ids = [...new Set(foundryStore.all().map((e) => e.serviceId))];
  // Refunds are their own step: one that waits or fails holds back nothing else.
  if (underwriter.refund !== undefined) {
    for (const id of ids) {
      if (underwriter.status(id) !== 'abandoned') continue;
      const label = `refund of ${id}`;
      try {
        await underwriter.refund(id);
        waiting.delete(label);
      } catch (error) {
        if (error instanceof RefusedForNow) waited(label, error);
        // Sent, and nobody can tell yet whether it landed: nothing more is sent until it is known.
        else if (error instanceof NeedsReview) tracker.waited(label, 'outcome unknown', messageOf(error));
        else report(`${label}: ${messageOf(error)}`);
      }
    }
  }
  for (const id of ids) {
    try {
      await serviceTick(deps, id, report, tracker);
    } catch (error) {
      if (error instanceof Wait || error instanceof NeedsReview) continue;
      report(`service ${id}: ${messageOf(error)}`);
    }
  }
}

/**
 * One defense pass. A warning (an error, a halt, a request for a human, or a vault still below its buffer, each
 * of which means new cover is refused) is reported at once, then at most once an hour while it stays of the same
 * kind, and forgotten once a pass has none.
 */
async function defendOnce(
  deps: WarrantyDeps, defend: () => Promise<DefenseDecision>, report: (m: string) => void, clock: () => number,
): Promise<void> {
  let warning: { kind: string; message: string } | undefined;
  try {
    const d = await defend();
    if (d.halted) warning = { kind: `halt:${d.kind}`, message: `chose ${d.kind}: ${d.reason}; new cover is refused until it is resolved` };
    else if (d.refused !== undefined) {
      warning = { kind: `refused:${d.refused}`, message: `top-up refused (${d.refused}): ${d.reason}; new cover is refused until the vault is topped up` };
    } else if (d.belowTarget) {
      const moved = d.depositTinybars > 0n ? `topped up ${d.depositTinybars} tinybars, but ` : '';
      warning = { kind: 'below', message: `${moved}the vault is still below its target buffer (${d.resultingRatioBps} bps of required); new cover is refused until it is restored` };
    }
  } catch (error) {
    warning = { kind: `error:${messageOf(error)}`, message: `failed: ${messageOf(error)}` };
  }
  if (warning === undefined) {
    defenseWarned.delete(deps);
    return;
  }
  const last = defenseWarned.get(deps);
  const now = clock();
  if (last !== undefined && last.kind === warning.kind && now - last.at < WAIT_REPORT_EVERY_MS) return;
  report(`vault defense ${warning.message}`);
  defenseWarned.set(deps, { kind: warning.kind, at: now });
}

type Case = Pick<CaseResult, 'label' | 'params' | 'outcome' | 'pinned'>;
type RetestNote = {
  k: number; phase: 'watch' | 'confirm'; at: number; outcome: RetestResult['outcome']; evidence: Hex;
  cases: Case[]; fresh: Record<string, string>[];
};
const failedKeys = (r: RetestNote): string[] => r.cases.filter((c) => c.outcome === 'fail').map(caseKey);
/**
 * Whether a retest clears a quarantined service (R16): no case failed and every pinned case passed. Live and
 * fresh doubts do not hold it back; a pinned case in doubt, or that cannot be pinned, does.
 */
const cleared = (r: RetestNote): boolean => {
  const pinned = r.cases.filter((c) => c.pinned);
  if (r.cases.some((c) => c.outcome === 'fail')) return false;
  return pinned.length > 0 ? pinned.every((c) => c.outcome === 'pass') : r.outcome === 'pass';
};

async function serviceTick(deps: WarrantyDeps, id: string, report: (m: string) => void, waits: Waits): Promise<void> {
  const { foundryStore, foundryId, store, underwriterId, underwriter, vault, vaultLedger, outbox } = deps;
  const newTxId = deps.newTxId ?? defaultTxId;
  const clock = deps.now ?? Date.now;
  const service = loadService(foundryStore, id);
  if (service === undefined) return;
  const cover = underwriter.coverOf(id);
  if (cover === undefined) return; // not warranted
  // Claims of credited payouts are settled in any state, retired included: a claim may be in flight.
  const active = ['alive', 'quarantined', 'settled'].includes(service.state);
  const claimable = store.all(id).some((e) => /:wr:payout:\d+$/.test(e.id));
  if (!active && !claimable) return;
  const paid = activationPaidOf(foundryStore, id);
  const coverId = coverIdOf(id);
  // One time for this service's decisions; retests and price checks read the clock again when they run.
  const now = clock();
  const nowS = Math.floor(now / 1000);
  const graceOver = nowS > cover.expiry + GRACE_S;

  const noteId = (what: string) => `${id}:wr:${what}`;
  const has = (s: EventStore, eventId: string) => s.all(id).some((e) => e.id === eventId);
  const find = (what: string): NewEvent | undefined => store.all(id).find((e) => e.id === noteId(what));
  const note = (what: string, data: Record<string, unknown>, actor = underwriterId): boolean =>
    store.append({
      id: noteId(what), serviceId: id, type: 'note', actor,
      inputHash: hashOf(data), outputHash: hashOf(data), cost: 0n, data: { ...data, at: clock() },
    });
  /** Notes once and reports once: a problem that holds every tick is not reported every tick. */
  const once = (what: string, message: string, data: Record<string, unknown> = {}) => {
    if (note(what, { problem: message, ...data })) report(`service ${id}: ${message}`);
  };
  const underwriting = (action: UnderwritingAction, txId?: string) => ({ action, txId });
  const move = (to: State, eventId: string, data: unknown = {}) => {
    if (has(foundryStore, eventId)) return;
    transition(foundryStore, id, to, {
      id: eventId, actor: foundryId, inputHash: hashOf(data), outputHash: hashOf(data), cost: 0n, data,
    });
  };
  const state = () => loadService(foundryStore, id)!.state;

  const retests = (): RetestNote[] =>
    store.all(id).flatMap((e) => {
      const d = e.data as Partial<RetestNote> & { retest?: { outcome: RetestNote['outcome']; evidence: Hex } };
      return e.type === 'note' && d?.retest !== undefined && typeof d.k === 'number'
        ? [{
          k: d.k, phase: d.phase!, at: d.at!, outcome: d.retest.outcome, evidence: d.retest.evidence,
          cases: d.cases ?? [], fresh: d.fresh ?? [],
        }]
        : [];
    });

  /** Retests and records it; decisions are made from the note, so a crash cannot lose one. */
  const runRetest = async (phase: RetestNote['phase'], fresh?: Record<string, string>[]): Promise<RetestNote> => {
    const k = (retests().at(-1)?.k ?? 0) + 1;
    const params = fresh ?? (await freshParams(service.exam, deps.mirrorFetch));
    // Pinned cases that passed before: only these can fail now (see retest's baseline).
    const baseline = [...new Set(retests().flatMap((x) => x.cases.filter((c) => c.pinned && c.outcome === 'pass').map(caseKey)))];
    // The time the retest runs: a breach is dated by it.
    const at = clock();
    const r = await retest(service.spec!, service.exam, params, deps.fetcher, { baseline });
    // The case hashes are the preimage of the evidence: hashOf({cases: hashes, failures}).
    const data = {
      retest: { outcome: r.outcome, evidence: r.evidence }, failures: r.failures, phase, k, fresh: params,
      cases: r.cases.map(({ label, params: p, pinned, outcome, hash }) => ({ label, params: p, pinned, outcome, hash })),
      ...(checksBeyondSchema(service.exam) ? {} : { scope: 'schema and determinism only' }),
    };
    store.append({
      id: noteId(`retest:${k}`), serviceId: id, type: 'note', actor: 'examiner',
      inputHash: hashOf({ spec: service.spec, fresh: params }), outputHash: hashOf(data), cost: 0n, data: { ...data, at },
    });
    return { k, phase, at, outcome: r.outcome, evidence: r.evidence, cases: data.cases, fresh: params };
  };

  // Once, so the cover's record says what its retests can and cannot see.
  if (active && !has(store, noteId('cover'))) {
    note('cover', {
      cover: { coverId, expiry: cover.expiry, txId: cover.txId },
      retests: checksBeyondSchema(service.exam) ? 'schema, determinism, rules and cross-checks' : 'schema and determinism only',
    });
  }

  /** The service leaves for good once its cover is paid or expired. */
  const finish = (c: CoverState, txId?: string) => {
    if (c.status === 2) {
      if (state() === 'quarantined') move('settled', noteId('settled'), { coverId });
      move('retired', noteId('retired'), { coverId, reason: 'paid' });
    } else if (c.status === 3) {
      if (find('expire') === undefined) note('expire', { underwriting: underwriting('expire', txId) });
      move('retired', noteId('retired'), { coverId, reason: state() === 'settled' ? 'paid' : 'expired' });
    }
  };

  /** Whether the vault's price is usable now, by a fresh clock read. */
  const priceFresh = async (): Promise<boolean> => {
    try {
      const s = await vault.state();
      return s.priceE8 > 0n && Math.floor(clock() / 1000) - s.updatedAt <= MAX_PRICE_AGE_S;
    } catch {
      return false;
    }
  };

  /** Attempt numbers: the first with neither an outcome note nor a refusal note. */
  const attempt = (what: 'payout' | 'expire'): number => {
    let n = 1;
    while (has(store, noteId(`${what}:${n}`)) || has(store, noteId(`${what}-fail:${n}`))) n++;
    return n;
  };

  /** What became of a transaction that may have been sent; null while it may still land. */
  const lookup = async (txId: string): Promise<'success' | 'failed' | null> => {
    const s = await vault.txStatus(txId);
    return s === 'unknown' ? null : s;
  };

  /**
   * One vault write under the outbox. check runs only for an attempt that cannot have been sent yet, and
   * throws Wait when the write should not be sent now.
   */
  const write = async (
    what: 'payout' | 'expire', send: (txId: string) => Promise<unknown>, check: () => Promise<void>,
  ): Promise<{ n: number; txId: string; ok: boolean }> => {
    const n = attempt(what);
    const key = `wr:${id}:${what}:${n}`;
    if (!has(store, noteId(`${what}-sending:${n}`))) await check();
    const mk = async () => ({ txId: newTxId(underwriterId) });
    const { txId } = await outbox.run(`${key}:plan`, mk, mk);
    // Written just before the claim: from here the write may be in flight, and is only ever recovered.
    note(`${what}-sending:${n}`, { sending: what, attempt: n, txId });
    const outcome = await outbox.run<{ ok: boolean; status?: string }>(
      key,
      async () => {
        try {
          await send(txId);
          return { ok: true };
        } catch (error) {
          if (error instanceof SubmitError && error.rejected) return { ok: false, status: error.status ?? 'rejected' };
          throw error;
        }
      },
      async () => {
        // By id, not by cover(): someone else may have expired the cover, or a payout been partial.
        const s = await lookup(txId);
        return s === null ? null : { ok: s === 'success' };
      },
    );
    if (!outcome.ok) {
      // Often not on the mirror node yet, right after the receipt: then it is read again on later ticks.
      const reason = await vault.revertOf(txId).catch(() => undefined);
      note(`${what}-fail:${n}`, {
        refused: what, txId, status: outcome.status, ...(reason !== undefined && { reason: reason ?? 'unreadable' }),
      });
    }
    return { n, txId, ok: outcome.ok };
  };

  /** Expires the cover once its grace is over, then retires the service. */
  const expire = async (): Promise<void> => {
    if (!graceOver) return;
    const { txId, ok } = await write('expire', (txId) => vault.expire(txId, coverId), async () => {
      const c = await vault.cover(coverId);
      if (c.status !== 1) {
        finish(c);
        throw new Wait('the cover is no longer live');
      }
      if (nowS <= c.expiry + DEAD_FEED_S && !(await priceFresh())) throw new Wait('the vault price is stale');
    });
    const c = await vault.cover(coverId);
    if (ok && c.status === 3) finish(c, txId);
    else if (!ok) finish(c); // refused: someone else may have expired or the cover been paid
  };

  /**
   * Why refused payout n reverted: the vault error, 'unreadable' if the mirror node shows the result but names
   * no error, 'pending' while it shows nothing yet, and 'unseen' once it has shown nothing for MAX_REASON_READS
   * ticks: a refusal at precheck, which never reached consensus.
   */
  const reasonOf = async (n: number): Promise<string> => {
    const refused = find(`payout-fail:${n}`)!.data as { reason?: string; txId: string };
    if (refused.reason !== undefined) return refused.reason;
    const known = find(`payout-reason:${n}`);
    if (known !== undefined) return (known.data as { reason: string }).reason;
    let tries = 0;
    while (has(store, noteId(`payout-reason-try:${n}:${tries + 1}`))) tries++;
    if (tries >= MAX_REASON_READS) return 'unseen';
    const reason = await vault.revertOf(refused.txId).catch(() => undefined);
    if (reason === undefined) {
      note(`payout-reason-try:${n}:${tries + 1}`, { txId: refused.txId });
      return tries + 1 >= MAX_REASON_READS ? 'unseen' : 'pending';
    }
    note(`payout-reason:${n}`, { txId: refused.txId, reason: reason ?? 'unreadable' });
    return reason ?? 'unreadable';
  };

  /** Reasons of the payout refusals since the last payout that went through. */
  const refusals = async (): Promise<string[]> => {
    const out: string[] = [];
    for (let n = 1; ; n++) {
      if (has(store, noteId(`payout:${n}`))) out.length = 0;
      else if (find(`payout-fail:${n}`) === undefined) return out;
      else out.push(await reasonOf(n));
    }
  };

  /**
   * Whether payouts are given up: a refusal no attempt can get past, or MAX_PAYOUT_REFUSALS in a row that
   * reached consensus for a reason that is not a known wait. Throws Wait while a reason is still unknown, so
   * nothing more is sent until it is.
   */
  const stopped = async (): Promise<boolean> => {
    if (find('payout-stopped') !== undefined) return true;
    const seen = await refusals();
    const terminal = seen.find((r) => TERMINAL.has(r));
    if (terminal === undefined && seen.includes('pending')) throw new Wait('the reason of a refused payout is not known yet');
    const counted = seen.filter((r) => r !== 'unseen' && !WAITS.has(r));
    if (terminal === undefined && counted.length < MAX_PAYOUT_REFUSALS) return false;
    const why = terminal !== undefined ? `the vault refused the payout with ${terminal}` : `the vault refused the payout ${counted.length} times in a row`;
    once('payout-stopped', `${why}; no more payouts are sent for this breach`, { reason: terminal ?? 'refused' });
    return true;
  };

  /**
   * Claims, once, the payout n credited to owed[beneficiary] in the vault, with claimFor, and books in the vault
   * ledger what the claim moves: all that is owed to the beneficiary when it is sent, which may include credits
   * of its other covers. owed is read only before the claim may be in flight; after that it is only recovered
   * by its transaction id, since a claim that landed leaves nothing owed. If nothing is owed any more (the
   * beneficiary called claim, or an earlier claimFor took this credit too), that is noted and reported once.
   */
  const claimCredited = async (n: number, beneficiary: Hex, credited: bigint): Promise<void> => {
    if (credited <= 0n || vault.claimFor === undefined || paid === undefined) return;
    if (has(store, noteId(`claim:${n}`)) || has(store, noteId(`claim-fail:${n}`))) return;
    // Attempt k of this claim; a new one only after the last was refused for now, so it can never land.
    let k = 1;
    while (has(store, noteId(`claim-wait:${n}:${k}`))) k++;
    const tag = k === 1 ? `${n}` : `${n}:${k}`;
    const key = `wr:${id}:claim:${tag}`;
    let sending = find(`claim-sending:${tag}`);
    if (sending === undefined) {
      const owedNow = vault.owed === undefined ? credited : await vault.owed(beneficiary).catch(() => undefined);
      // Unreadable: nothing is sent this tick.
      if (owedNow === undefined) throw new Wait('what the vault owes the beneficiary could not be read');
      if (owedNow === 0n) {
        // A claim made since this credit, of another cover of the same beneficiary or of another credit of this
        // one (a retried claim takes all owed), moved it and booked it.
        const since = (find(`payout:${n}`)?.data as { at?: number } | undefined)?.at ?? 0;
        const taker = store.all().find((e) => {
          const d = e.data as { underwriting?: { action?: string; txId?: string }; beneficiary?: string; at?: number } | null;
          return e.id !== noteId(`claim:${n}`) && /:wr:claim:\d+$/.test(e.id) && d?.underwriting?.action === 'claim'
            && d.beneficiary === beneficiary && (d.at ?? 0) >= since;
        });
        const txOf = (taker?.data as { underwriting: { txId: string } } | undefined)?.underwriting.txId;
        const whose = taker === undefined ? '' : taker.serviceId === id
          ? `of breach payout ${/:wr:claim:(\d+)$/.exec(taker.id)![1]} of this service`
          : `of service ${taker.serviceId}`;
        once(
          `claim:${n}`,
          taker !== undefined
            ? `the payout credited for breach payout ${n} was moved by claim ${txOf} ${whose}, which took all owed to ${beneficiary}; it is booked there in the vault ledger`
            : `the payout credited for breach payout ${n} was collected outside Brood (most likely by the buyer's own claim); the vault ledger does not show it`,
          { beneficiary, credited: credited.toString(), ...(txOf !== undefined && { takenBy: txOf }) },
        );
        return;
      }
      const mk = async () => ({ txId: newTxId(underwriterId) });
      const { txId } = await outbox.run(`${key}:plan`, mk, mk);
      // Written just before the claim, with what it will move: from here it may be in flight, and is only recovered.
      note(`claim-sending:${tag}`, { sending: 'claim', txId, amount: owedNow.toString() });
      sending = find(`claim-sending:${tag}`)!;
    }
    const { txId } = sending.data as { txId: string };
    const amount = BigInt((sending.data as { amount: string }).amount);
    const outcome = await outbox.run<{ ok: boolean; status?: string }>(
      key,
      async () => {
        try {
          await vault.claimFor!(txId, beneficiary);
          return { ok: true };
        } catch (error) {
          if (error instanceof SubmitError && error.rejected) return { ok: false, status: error.status ?? 'rejected' };
          throw error;
        }
      },
      async () => {
        const s = await lookup(txId);
        return s === null ? null : { ok: s === 'success' };
      },
    );
    if (outcome.ok) {
      vaultLedger.record({ txId, serviceId: id, direction: 'out', kind: 'payout', counterparty: paid.payer, amount });
      note(`claim:${n}`, { underwriting: underwriting('claim', txId), beneficiary, amount: amount.toString() });
    } else if (outcome.status === 'INSUFFICIENT_PAYER_BALANCE' || outcome.status === 'TRANSACTION_EXPIRED') {
      note(`claim-wait:${n}:${k}`, { refused: 'claim', txId, status: outcome.status });
      throw new Wait(`claimFor was refused for now (${outcome.status})`, outcome.status);
    } else {
      // Not sent again: the beneficiary can still call claim itself.
      once(`claim-fail:${n}`, `claimFor of the payout credited for breach payout ${n} was refused (${outcome.status ?? 'failed'}); the beneficiary can still claim it`, { refused: 'claim', txId, status: outcome.status });
    }
  };

  /** Claims every credited payout not yet claimed. */
  const claimAll = async (): Promise<void> => {
    for (const e of store.all(id)) {
      const m = /^.+:wr:payout:(\d+)$/.exec(e.id);
      const credited = m ? BigInt((e.data as { credited?: string })?.credited ?? '0') : 0n;
      if (m && credited > 0n) await claimCredited(Number(m[1]), cover.beneficiary, credited);
    }
  };

  /**
   * claimAll, but a claim that waits or whose outcome is unknown holds back nothing else: it is counted as a
   * wait, reported once it lasts, and tried again next tick.
   */
  const claims = async (): Promise<void> => {
    const label = `claim of ${id}`;
    try {
      await claimAll();
      waits.over(label);
    } catch (error) {
      if (error instanceof Wait) waits.waited(label, error.status, error.message);
      else if (error instanceof NeedsReview) waits.waited(label, 'outcome unknown', error.message);
      else throw error;
    }
  };

  /** One payout attempt with the signed breach. A partial payout leaves the cover live: later ticks collect the rest. */
  const collect = async (signed: SignedBreach): Promise<void> => {
    if (paid === undefined) throw new Error('the activation payment of this cover is not recorded');
    // Nothing more is sent; the cover is released once its grace is over.
    if (await stopped()) return expire();
    let blocked = false;
    const { n, txId, ok } = await write('payout', (txId) => vault.payout(txId, signed), async () => {
      const c = await vault.cover(coverId);
      if (c.status !== 1) {
        finish(c);
        throw new Wait('the cover is no longer live');
      }
      let canPay = false;
      try {
        const s = await vault.state();
        canPay = s.balance > 0n && s.priceE8 > 0n && Math.floor(clock() / 1000) - s.updatedAt <= MAX_PRICE_AGE_S;
      } catch {
        canPay = false;
      }
      if (!canPay) {
        blocked = true;
        throw new Wait('the vault cannot pay now');
      }
    }).catch(async (error: unknown) => {
      // The remainder is collectable only until the cover is expired: once the grace is over, release it.
      if (error instanceof Wait && blocked && graceOver) await expire();
      throw error;
    });
    if (ok) {
      const moved = await vault.payoutOf(txId);
      if (moved === undefined) throw new Wait('the payout result is not on the mirror node yet');
      const sent = moved.paid - moved.credited;
      // Only what reached the beneficiary is booked; a credit stays in the vault until claimed.
      if (sent > 0n) {
        vaultLedger.record({ txId, serviceId: id, direction: 'out', kind: 'payout', counterparty: paid.payer, amount: sent });
      }
      note(`payout:${n}`, {
        underwriting: underwriting('payout', txId), paid: moved.paid.toString(), sent: sent.toString(),
        credited: moved.credited.toString(),
        ...(moved.credited > 0n && { creditNote: 'credited to owed in the vault; claiming with claimFor' }),
      });
    } else await stopped().catch((error: unknown) => {
      if (!(error instanceof Wait)) throw error;
    });
    finish(await vault.cover(coverId));
    // After the move: a claim that waits holds back nothing else.
    if (ok) await claims();
  };

  // First, so a claim left in flight by a crash is settled before anything else is sent.
  await claims();
  if (!active) return;
  if (state() === 'settled') {
    move('retired', noteId('retired'), { coverId, reason: 'paid' });
    return;
  }
  const breach = find('breach');
  if (breach !== undefined) return collect((breach.data as { breach: SignedBreach }).breach);

  const last = retests().at(-1);
  if (state() === 'alive') {
    // An expired cover is not retested: the service is no longer sold, and leaves at the end of the grace.
    if (nowS >= cover.expiry) return expire();
    // A failing retest whose move was lost in a crash is acted on before a new one is made.
    let r = last;
    const decided = r === undefined || r.phase !== 'watch' || r.outcome !== 'fail' || has(foundryStore, noteId(`quarantine:${r.k}`));
    if (decided && (r === undefined || now - r.at >= RETEST_INTERVAL_MS)) r = await runRetest('watch');
    if (r !== undefined && r.phase === 'watch' && r.outcome === 'fail') {
      move('quarantined', noteId(`quarantine:${r.k}`), { retest: r.k, breachedAt: Math.floor(r.at / 1000), evidence: r.evidence });
    }
    return;
  }

  // Quarantined. Whatever else holds, a cover past its grace is released, so no service stays here for ever.
  if (graceOver) return expire();
  // The first failing retest is the one that moved it here.
  const moved = foundryStore.all(id).findLast((e) => e.to === 'quarantined');
  const firstK = (moved?.data as { retest?: number } | undefined)?.retest;
  const first = retests().find((x) => x.k === firstK);
  if (first === undefined) throw new Error('quarantined with no record of the failing retest');
  const breachedAt = Math.floor(first.at / 1000);
  // No breach can be signed for a failure after expiry: wait for the grace and release.
  if (breachedAt > cover.expiry) return;
  const wanted = failedKeys(first);
  /** A confirmation fails every case the first retest failed, with the same params. */
  const confirms = (r: RetestNote) => r.outcome === 'fail' && wanted.every((key) => failedKeys(r).includes(key));
  let r = last!;
  const pending = r.k > first.k && r.phase === 'confirm' && (cleared(r) || confirms(r));
  if (!pending) {
    if (clock() - r.at < CONFIRM_DELAY_MS) return;
    // The same fresh params as the first, so its cases can be failed again.
    r = await runRetest('confirm', first.fresh);
  }
  if (cleared(r)) {
    move('alive', noteId(`alive:${r.k}`), { retest: r.k });
    return;
  }
  // Inconclusive, or a failure of other cases: never pays and never releases; confirm again later.
  if (!confirms(r)) return;
  // The vault takes breachedAt only from the cover's issue time on chain, with no slack.
  const issuedAt = await vault.consensusTimeOf(cover.txId);
  if (issuedAt === undefined) throw new Wait('the issue time of the cover is not on the mirror node yet');
  // A first failure dated before the cover only by clock skew: the confirming retest, which failed the same
  // cases, dates the breach instead, with its own evidence.
  const dated = breachedAt >= issuedAt ? first : Math.floor(r.at / 1000) >= issuedAt ? r : undefined;
  if (dated === undefined || Math.floor(dated.at / 1000) > cover.expiry) {
    return once('unsigned', 'the failing retests are dated before the cover was on chain, so no breach is signed', { breachedAt, issuedAt });
  }
  const claim: BreachClaim = {
    chainId: HEDERA_TESTNET_CHAIN_ID, vault: vault.evmAddress, coverId, evidence: dated.evidence, breachedAt: Math.floor(dated.at / 1000),
  };
  // Stored before any use, so every payout attempt sends the same signed breach.
  note('breach', { breach: deps.breachSigner.sign(claim), confirmedBy: r.k, firstRetest: first.k, datedBy: dated.k });
  return collect((find('breach')!.data as { breach: SignedBreach }).breach);
}

/** The id of one of the worker's notes on a service, such as 'breach', 'payout:1' or 'retest:3'. */
export const warrantyNoteId = (serviceId: string, what: string): string => `${serviceId}:wr:${what}`;
