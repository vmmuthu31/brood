import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrivateKey } from '@hiero-ledger/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// The sandbox, real unless a test makes one call of it unavailable.
const sandbox = vi.hoisted(() => ({ calls: 0, downOnCall: 0 }));
vi.mock('../src/sandbox/run.ts', async (original) => {
  const actual = await original<typeof import('../src/sandbox/run.ts')>();
  return {
    ...actual,
    runTransform: async (...args: Parameters<typeof actual.runTransform>) => {
      if (++sandbox.calls === sandbox.downOnCall) return { ok: false, kind: 'unavailable' } as const;
      return actual.runTransform(...args);
    },
  };
});
import type { State } from '../src/domain/types.ts';
import type { Exam } from '../src/foundry/examiner.ts';
import { loadService, openRequest, type PipelineDeps } from '../src/foundry/pipeline.ts';
import { EventStore, hashOf } from '../src/kernel/events.ts';
import { transition } from '../src/kernel/machine.ts';
import { Outbox } from '../src/kernel/outbox.ts';
import { SubmitError } from '../src/ledger/hcs.ts';
import { Ledger } from '../src/ledger/ledger.ts';
import { MappingError, SourceError, type Fetcher } from '../src/sources/fetcher.ts';
import { type Payment, recordActivationPaid, underwriter, type Underwriter } from '../src/underwriter/agent.ts';
import { COVER_TERM_S } from '../src/underwriter/policy.ts';
import { breachSigner, coverIdOf, type Hex, type SignedBreach } from '../src/vault/breach.ts';
import type { CoverState, PayoutResult, TxStatus, Vault, VaultState } from '../src/vault/client.ts';
import type { DefenseDecision } from '../src/underwriter/decisions.ts';
import { caseKey, freshParams, retest } from '../src/warranty/retest.ts';
import {
  CONFIRM_DELAY_MS, DEAD_FEED_S, GRACE_S, RETEST_INTERVAL_MS, warrantyNoteId, warrantyTick, type WarrantyDeps,
} from '../src/warranty/worker.ts';

// Offline: the vault, the transfers and the sources are fakes; the breach is signed with a real ECDSA key.
const FOUNDRY = '0.0.100';
const UW = '0.0.200';
const VAULT = '0.0.300';
const BUYER = '0.0.400';
const BUYER_EVM = `0x${'ab'.repeat(20)}` as Hex;
const VAULT_EVM = `0x${'00'.repeat(19)}01` as Hex;
const E8 = 100_000_000n;
const FEE = 1_000_000n;
const PRICE = 10_000_000n; // 0.10 USD per HBAR
const FULL = 1_000_000n; // what the cover pays in full at PRICE: the fee
const T0 = 1_800_000_000_000;
// The exam's pinned time: an hour ago by the real clock, which is what the exam schema checks it against.
const AS_OF = `${Math.floor(Date.now() / 1000) - 3600}.000000000`;
const SPEC = { kind: 'map', source: 'mirror.account', fields: { balance: '/balance/balance' } };
const exam: Exam = {
  outputSchema: { balance: 'number' },
  rules: [{ field: 'balance', op: 'min', value: 0 }],
  maxLatencyMs: 5000,
  visible: [{ params: { account: '0.0.1001' }, expect: { balance: 500 } }],
  hiddenHash: hashOf('cases'),
};

/** The worker's services sat an exam pinned at AS_OF, as the demo's do. */
const WEXAM: Exam = { ...exam, asOf: AS_OF };

let dir: string;
let foundryStore: EventStore;
let uwStore: EventStore;
let foundryLedger: Ledger;
let uwLedger: Ledger;
let vaultLedger: Ledger;
let outbox: Outbox;
let clock: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brood-wr-'));
  foundryStore = new EventStore(join(dir, 'foundry.db'));
  uwStore = new EventStore(join(dir, 'uw.db'));
  const own = [FOUNDRY, UW, VAULT];
  foundryLedger = new Ledger(join(dir, 'foundry-ledger.db'), own);
  uwLedger = new Ledger(join(dir, 'uw-ledger.db'), own);
  vaultLedger = new Ledger(join(dir, 'vault-ledger.db'), own);
  outbox = new Outbox(join(dir, 'outbox.db'));
  clock = T0;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

type Fault = 'throw-after' | 'reject' | 'credit';

/** A vault that behaves like WarrantyVault, on the test clock: partial payouts, credits, grace, a dead feed. */
function fakeChain(o: { balance?: bigint } = {}) {
  const txs = new Map<string, TxStatus>();
  const covers = new Map<Hex, CoverState & { issuedAt: number }>();
  const results = new Map<string, PayoutResult>();
  const sent: { txId: string; to: Hex; amount: bigint }[] = [];
  const payouts: { txId: string; breach: SignedBreach }[] = [];
  const expires: string[] = [];
  const state: VaultState = { balance: o.balance ?? 10n * E8, required: 0n, priceE8: PRICE, updatedAt: T0 / 1000 };
  const chain = {
    txs, covers, results, sent, payouts, expires, state,
    stale: false,
    payoutFault: undefined as Fault | undefined,
    expireFault: undefined as 'throw-after' | undefined,
    resultLag: false,
    owed: 0n,
    /** Why each failed call reverted, as the mirror node would say. */
    reasons: new Map<string, string>(),
    /** Every payout reverts with this error while set. */
    rejectAll: undefined as string | undefined,
    /** The next this many revertOf reads find nothing yet, as right after a receipt. */
    reasonsHiddenFor: 0,
    /** Payouts refused at precheck while this is above zero. */
    prechecks: 0,
    /** Consensus time of each issue, unless overridden. */
    issueTimes: new Map<string, number>(),
    /** Every premium or refund transfer is refused with this status while set. */
    transferStatus: undefined as string | undefined,
    /** Transfers from the Foundry that landed. */
    transfers: [] as { txId: string; to: string; amount: bigint }[],
    /** Every claimFor call, landed or not. */
    claims: [] as string[],
    claimFault: undefined as undefined | 'throw-after' | 'throw-before',
    /** Claims refused at precheck with this status: the next claimPrechecks of them, or all while claimStatus is set. */
    claimPrechecks: 0,
    claimStatus: undefined as string | undefined,
    /** Every payout is credited to owed while set. */
    creditAll: false,
    /** Transfers throw without landing while set: an outcome nobody can tell yet. */
    transferAmbiguous: false,
  };
  const nowS = () => Math.floor(clock / 1000);
  // The feed is fresh unless it is stale: then reads revert, as the vault's do.
  const priceOk = () => !chain.stale;
  const revert = (txId: string, why: string): never => {
    txs.set(txId, 'failed');
    chain.reasons.set(txId, why);
    throw new SubmitError(`vault call failed: CONTRACT_REVERT_EXECUTED (${why})`, true, 'CONTRACT_REVERT_EXECUTED');
  };
  const vault: Vault = {
    vaultId: VAULT,
    evmAddress: VAULT_EVM,
    async issue(txId, a) {
      covers.set(a.coverId, { beneficiary: a.beneficiary, coverageUsdE8: a.coverageUsdE8, expiry: a.expiry, status: 1, issuedAt: nowS() });
      state.required += ((a.coverageUsdE8 * E8) / state.priceE8) * 155n / 100n;
      chain.issueTimes.set(txId, nowS());
      txs.set(txId, 'success');
      return { txId };
    },
    async payout(txId, b) {
      if (txs.has(txId)) throw new Error(`transaction id ${txId} sent twice`);
      payouts.push({ txId, breach: b });
      const c = covers.get(b.claim.coverId);
      if (b.claim.vault !== VAULT_EVM || b.claim.chainId !== 296) revert(txId, 'BadSignature');
      if (c === undefined || c.status !== 1) return revert(txId, 'NotLive');
      const at = b.claim.breachedAt;
      if (at > c.expiry || at > nowS() || at < c.issuedAt) revert(txId, 'BadBreachTime');
      if (chain.prechecks > 0) {
        chain.prechecks--;
        throw new SubmitError('vault payout failed: INSUFFICIENT_PAYER_BALANCE', true, 'INSUFFICIENT_PAYER_BALANCE');
      }
      if (chain.rejectAll !== undefined) revert(txId, chain.rejectAll);
      if (chain.payoutFault === 'reject') {
        chain.payoutFault = undefined;
        revert(txId, 'SomethingElse');
      }
      if (!priceOk()) revert(txId, 'StalePrice');
      const price = state.priceE8;
      const full = (c.coverageUsdE8 * E8) / price;
      const amount = full < state.balance ? full : state.balance;
      if (amount === 0n) revert(txId, 'Undercollateralized');
      let consumed = c.coverageUsdE8;
      if (amount < full) {
        const paidUsd = (amount * price - 1n) / E8 + 1n;
        const rest = c.coverageUsdE8 - paidUsd;
        if ((rest * E8) / price > 0n) consumed = paidUsd;
      }
      if (consumed === c.coverageUsdE8) {
        c.coverageUsdE8 = 0n;
        c.status = 2;
      } else c.coverageUsdE8 -= consumed;
      state.balance -= amount;
      const credit = chain.payoutFault === 'credit' || chain.creditAll;
      if (credit) chain.owed += amount;
      else sent.push({ txId, to: c.beneficiary, amount });
      results.set(txId, { paid: amount, credited: credit ? amount : 0n });
      txs.set(txId, 'success');
      if (chain.payoutFault === 'throw-after') {
        chain.payoutFault = undefined;
        throw new Error('connection reset');
      }
      if (credit) chain.payoutFault = undefined;
      return { txId };
    },
    async expire(txId, coverId) {
      if (txs.has(txId)) throw new Error(`transaction id ${txId} sent twice`);
      expires.push(txId);
      const c = covers.get(coverId);
      if (c === undefined || c.status !== 1) return revert(txId, 'NotLive');
      if (nowS() <= c.expiry + GRACE_S) revert(txId, 'TooEarly');
      if (nowS() <= c.expiry + DEAD_FEED_S && !priceOk()) revert(txId, 'StalePrice');
      c.status = 3;
      txs.set(txId, 'success');
      if (chain.expireFault === 'throw-after') {
        chain.expireFault = undefined;
        throw new Error('connection reset');
      }
      return { txId };
    },
    deposit: async () => {
      throw new Error('not used');
    },
    async cover(id) {
      const c = covers.get(id);
      if (c === undefined) return { beneficiary: `0x${'00'.repeat(20)}` as Hex, coverageUsdE8: 0n, expiry: 0, status: 0 };
      const { issuedAt: _issuedAt, ...rest } = c;
      return { ...rest };
    },
    async state() {
      if (chain.stale) throw new Error('mirror node: required() reverted: StalePrice');
      return { ...state, updatedAt: nowS() };
    },
    async evmAddressOf(accountId) {
      if (accountId !== BUYER) throw new Error('unknown account');
      return BUYER_EVM;
    },
    async txStatus(txId) {
      return txs.get(txId) ?? 'unknown';
    },
    async payoutOf(txId) {
      return chain.resultLag ? undefined : results.get(txId);
    },
    async revertOf(txId) {
      if (chain.reasonsHiddenFor > 0) {
        chain.reasonsHiddenFor--;
        return undefined;
      }
      // A refusal at precheck never reached consensus: the mirror node has no result for it.
      if (!chain.reasons.has(txId)) return undefined;
      return chain.reasons.get(txId) ?? null;
    },
    async consensusTimeOf(txId) {
      return chain.issueTimes.get(txId);
    },
  };
  /** claimFor and owed, as WarrantyVault has them; added by tests that use them. */
  const claiming: Pick<Vault, 'claimFor' | 'owed'> = {
    async claimFor(txId, beneficiary) {
      if (txs.has(txId)) throw new Error(`transaction id ${txId} sent twice`);
      chain.claims.push(txId);
      if (chain.claimFault === 'throw-before') throw new Error('connection reset before sending');
      if (chain.claimStatus !== undefined || chain.claimPrechecks > 0) {
        if (chain.claimPrechecks > 0) chain.claimPrechecks--;
        const status = chain.claimStatus ?? 'INSUFFICIENT_PAYER_BALANCE';
        throw new SubmitError(`vault claimFor failed: ${status}`, true, status);
      }
      if (chain.owed === 0n) return revert(txId, 'NothingOwed');
      sent.push({ txId, to: beneficiary, amount: chain.owed });
      chain.owed = 0n;
      txs.set(txId, 'success');
      if (chain.claimFault === 'throw-after') {
        chain.claimFault = undefined;
        throw new Error('connection reset');
      }
      return { txId };
    },
    async owed() {
      return chain.owed;
    },
  };
  const payPremium = async (txId: string, to: string, amount: bigint) => {
    if (chain.transferAmbiguous) throw new Error('connection reset');
    if (chain.transferStatus !== undefined) {
      txs.set(txId, 'failed');
      throw new SubmitError(`transfer failed: ${chain.transferStatus}`, true, chain.transferStatus);
    }
    chain.transfers.push({ txId, to, amount });
    txs.set(txId, 'success');
  };
  return { chain, vault, payPremium, claiming };
}

let txCount = 0;
const newTxId = (account: string) => `${account}@1700000000.${String(++txCount).padStart(9, '0')}`;
const meta = (data: unknown = {}) => ({ id: randomUUID(), actor: FOUNDRY, inputHash: 'in', outputHash: 'out', cost: 0n, data });

function bonded(e: Exam = WEXAM, spec: object = SPEC): string {
  const deps = { store: foundryStore, foundryId: FOUNDRY, meterPrice: 100_000n } as unknown as PipelineDeps;
  const { id } = openRequest(deps, { need: 'the HBAR balance of an account', exam: e, pricePerCall: 50_000n, activationFee: FEE });
  for (const [to, data] of [['building', {}], ['red_team', { round: 1, spec }], ['exam', {}], ['bonded', {}]] as [State, object][]) {
    transition(foundryStore, id, to, meta(data));
  }
  return id;
}

const payment = (n = 1): Payment => ({ txId: `0.0.9@1.${String(n).padStart(9, '0')}`, payer: BUYER, amount: FEE });

/**
 * The balance source, with history: what each account held at the exam's asOf (`pinned`, which only a broken
 * source changes) and what it holds now (`balance`, which the buyer can change).
 */
function source() {
  const s = {
    balance: 500 as number | undefined,
    pinned: { '0.0.1001': 500, '0.0.1002': 600 } as Record<string, number>,
    /** The account's Ethereum nonce: the mirror node shows the current one even as of asOf. */
    nonce: 0,
    down: false, stale: false, calls: 0,
    onCall: undefined as undefined | (() => void),
  };
  const fetcher: Fetcher = async (_source, params) => {
    s.calls++;
    s.onCall?.();
    if (s.down) throw new SourceError('mirror.account did not answer');
    const then = s.pinned[params.account!];
    if (then === undefined) return { account: params.account };
    const balance = params.asOf === undefined ? s.balance : then;
    return { account: params.account, ethereum_nonce: s.nonce, balance: { balance, timestamp: '1' }, ...(s.stale && { stale: true }) };
  };
  return { s, fetcher };
}

const noFresh = (async () => new Response('{}', { status: 503 })) as typeof fetch;

function world(o: { balance?: bigint; e?: Exam; claims?: boolean } = {}) {
  const c = fakeChain(o);
  if (o.claims) Object.assign(c.vault, c.claiming);
  const src = source();
  const signer = breachSigner(PrivateKey.generateECDSA());
  const reports: string[] = [];
  const uw: Underwriter = underwriter({
    store: uwStore, ledger: uwLedger, vaultLedger, outbox, vault: c.vault, payPremium: c.payPremium,
    foundryStore, foundryLedger, foundryId: FOUNDRY, underwriterId: UW, now: () => clock, newTxId,
    refundActivation: c.payPremium, report: (m) => reports.push(m),
  });
  const deps = (): WarrantyDeps => ({
    foundryStore, foundryId: FOUNDRY, store: uwStore, underwriterId: UW, underwriter: uw, vault: c.vault, vaultLedger, outbox,
    fetcher: src.fetcher, mirrorFetch: noFresh, breachSigner: signer, newTxId, report: (m) => reports.push(m),
    now: () => clock,
  });
  const d = deps();
  const tick = (at: number, with_ = d) => {
    clock = at;
    return warrantyTick(with_);
  };
  const { payouts, sent, expires } = c.chain;
  return { ...c, payouts, sent, expires, src, uw, signer, reports, deps, d, tick };
}

/**
 * A service sold and alive at T0. With baseline, it was retested once healthy before T0, so its pinned cases
 * have passed on historical fields: only then can a later pinned failure count.
 */
async function sold(w: ReturnType<typeof world>, e?: Exam, baseline = true, spec?: object): Promise<string> {
  const id = bonded(e, spec);
  expect(await w.uw.reserve(loadService(foundryStore, id)!)).toBe(true);
  recordActivationPaid(foundryStore, FOUNDRY, id, payment());
  await w.uw.issue(id, payment());
  expect(stateOf(id)).toBe('alive');
  if (baseline) {
    await w.tick(T0 - RETEST_INTERVAL_MS);
    expect(outcomes(id).at(-1)).toBe('pass');
    clock = T0;
  }
  return id;
}

const stateOf = (id: string) => loadService(foundryStore, id)!.state;
const notes = (id: string, key: string) =>
  uwStore.all(id).filter((e) => (e.data as Record<string, unknown> | null)?.[key] !== undefined);
const outcomes = (id: string) => notes(id, 'retest').map((e) => (e.data as { retest: { outcome: string } }).retest.outcome);
const actionsOf = (id: string) =>
  notes(id, 'underwriting').map((e) => (e.data as { underwriting: { action: string } }).underwriting.action);
const payoutEntries = () => vaultLedger.entries().filter((e) => e.kind === 'payout');
const expiryMs = () => (T0 / 1000 + COVER_TERM_S) * 1000;

describe('retest', () => {
  const spec = SPEC as never;
  const pinned: Exam = { ...exam, asOf: AS_OF };
  /** A source with history: what an account held at the exam's asOf, and what it holds now. */
  const history = (then: unknown, now: unknown): Fetcher => async (_s, p) => {
    if (p.account !== '0.0.1001') return {};
    return { balance: { balance: p.asOf === undefined ? now : then } };
  };

  it('passes a healthy service and commits to every case it ran', async () => {
    const r = await retest(spec, pinned, [], history(500, 7));
    expect(r.outcome).toBe('pass');
    expect(r.cases.map((c) => [c.label, c.pinned, c.outcome])).toEqual([
      ['pinned case 1', true, 'pass'], ['visible case 1', false, 'pass'],
    ]);
    expect(r.evidence).toBe(`0x${hashOf({ cases: r.cases.map((c) => c.hash), failures: r.failures })}`);
    expect((await retest(spec, pinned, [], history(500, 7))).evidence).toBe(r.evidence);
  });

  // The pinned case passed on historical fields before: the evidence that a later failure is a change of source.
  const baseline = [caseKey({ label: 'pinned case 1', params: { account: '0.0.1001' } })];

  it('fails a deliberately broken source through the pinned rerun', async () => {
    const broken: Fetcher = async () => ({ balance: { balance: 42 } });
    const r = await retest(spec, pinned, [], broken, { baseline });
    expect(r.outcome).toBe('fail');
    expect(r.cases.filter((c) => c.outcome === 'fail').map((c) => c.label)).toEqual(['pinned case 1']);
    expect(r.failures).toContain('pinned case 1: field balance is not as expected');
    expect((await retest(spec, pinned, [], async () => ({}), { baseline })).outcome).toBe('fail'); // pinned mapping error
    expect((await retest(spec, pinned, [], history(-1, 7), { baseline })).outcome).toBe('fail'); // pinned rule breach
  });

  it('does not fail a pinned case that never passed on historical fields', async () => {
    const r = await retest(spec, pinned, [], async () => ({ balance: { balance: 42 } }));
    expect(r.outcome).toBe('inconclusive');
    expect(r.failures).toContain('pinned case 1: no earlier pass on historical fields to compare with');
  });

  it('never fails on a field the mirror node shows as it is now, such as ethereum_nonce', async () => {
    // A buyer bumps their nonce with an EthereumTransaction; the mirror node shows the new nonce even as of asOf.
    const nonceSpec = { kind: 'map', source: 'mirror.account', fields: { nonce: '/ethereum_nonce' } } as never;
    const e: Exam = { ...pinned, outputSchema: { nonce: 'number' }, rules: [], visible: [{ params: { account: '0.0.1001' }, expect: { nonce: 0 } }] };
    const nonce = (n: number): Fetcher => async () => ({ account: '0.0.1001', ethereum_nonce: n, balance: { balance: 500, timestamp: '1' } });
    const key = [caseKey({ label: 'pinned case 1', params: { account: '0.0.1001' } })];
    expect((await retest(nonceSpec, e, [], nonce(0))).outcome).toBe('inconclusive');
    const r = await retest(nonceSpec, e, [], nonce(5), { baseline: key });
    expect(r.outcome).toBe('inconclusive');
    expect(r.failures).toContain('pinned case 1: reads fields that are not historical');
    // Code that only hides its use of the nonce gets no further: it never passed on historical fields.
    const sly = { kind: 'code', sources: ['mirror.account'], code: "function transform(i) { const a = i['mirror.account']; return { balance: a.ethereum_nonce === 0 ? a.balance.balance : -1 }; }" } as never;
    const s2: Exam = { ...pinned, rules: [] };
    expect((await retest(sly, s2, [], nonce(0))).cases[0]!.outcome).toBe('inconclusive');
    expect((await retest(sly, s2, [], nonce(5))).outcome).toBe('inconclusive');
  }, 20_000);

  it('doubts a pinned case whose run on historical fields could not reach the sandbox', async () => {
    // The code fails only once the nonce is bumped; its third run, on historical fields, finds the sandbox down.
    const picky = { kind: 'code', sources: ['mirror.account'], code: "function transform(i) { const a = i['mirror.account']; if (a.ethereum_nonce > 0) throw new Error('nonce'); return { balance: a.balance.balance }; }" } as never;
    const e: Exam = { ...pinned, rules: [], visible: [{ params: { account: '0.0.1001' }, expect: { balance: 500 } }] };
    const f: Fetcher = async () => ({ account: '0.0.1001', ethereum_nonce: 5, balance: { balance: 500, timestamp: '1' } });
    sandbox.calls = 0;
    sandbox.downOnCall = 3;
    try {
      const r = await retest(picky, e, [], f, { baseline });
      expect(r.cases[0]).toMatchObject({ label: 'pinned case 1', outcome: 'inconclusive' });
      expect(r.outcome).toBe('inconclusive');
    } finally {
      sandbox.downOnCall = 0;
    }
  }, 20_000);

  it('keeps the historical fields of every source that answers as of a time', async () => {
    const rate = { kind: 'code', sources: ['mirror.exchangerate', 'mirror.transactions'], code: "function transform(i) { return { cents: i['mirror.exchangerate'].next_rate.cent_equivalent + i['mirror.transactions'].transactions[0].charged_tx_fee }; }" } as never;
    const e: Exam = { ...exam, asOf: AS_OF, outputSchema: { cents: 'number' }, rules: [], visible: [{ params: { account: '0.0.1001' }, expect: { cents: 15 } }] };
    const f: Fetcher = async (s) => (s === 'mirror.exchangerate'
      ? { current_rate: { cent_equivalent: 1, hbar_equivalent: 1, expiration_time: 1 }, next_rate: { cent_equivalent: 12, hbar_equivalent: 1, expiration_time: 2 }, timestamp: '1' }
      : { transactions: [{ transaction_id: 't', name: 'CRYPTOTRANSFER', result: 'SUCCESS', charged_tx_fee: 3, consensus_timestamp: '1.1', nonce: 9 }], links: { next: null } });
    expect((await retest(rate, e, [], f)).cases[0]!.outcome).toBe('pass');
  }, 20_000);

  it('never fails on what the buyer can change: live and fresh data', async () => {
    // The buyer empties or alters their own account after issue; the pinned history does not change.
    expect((await retest(spec, pinned, [], history(500, -1))).outcome).toBe('inconclusive');
    expect((await retest(spec, pinned, [], async (_s, p) => (p.asOf ? { balance: { balance: 500 } } : {}))).outcome).toBe('inconclusive');
    // Without a pinned time nothing on live data can fail.
    expect((await retest(spec, exam, [], async () => ({ balance: { balance: -1 } }))).outcome).toBe('inconclusive');
    expect((await retest(spec, exam, [{ account: '0.0.5555' }], history(500, 7))).outcome).toBe('inconclusive');
    expect((await retest(spec, exam, [{ account: '0.0.5555' }], async () => ({ balance: { balance: -3 } }))).outcome).toBe('inconclusive');
  });

  it('is inconclusive on a pinned mismatch through a source that ignores asOf', async () => {
    const oracle = { kind: 'map', source: 'oracle.hbar_usd', fields: { price: '/price_usd' } } as never;
    const e: Exam = { ...exam, outputSchema: { price: 'number' }, rules: [], asOf: AS_OF, visible: [{ params: {}, expect: { price: 0.1 } }] };
    expect((await retest(oracle, e, [], async () => ({ price_usd: 0.2 }))).outcome).toBe('inconclusive');
  });

  it('fails only non-determinism on identical documents, and doubts drift', async () => {
    let n = 0;
    expect((await retest(spec, exam, [], async () => ({ balance: { balance: ++n } }))).outcome).toBe('inconclusive');
    // The documents compare equal; a hidden part the service reads changes on every read.
    const shifty: Fetcher = async () => {
      const balance = { timestamp: '1.2' };
      Object.defineProperty(balance, 'balance', { enumerable: false, get: () => ++n });
      return { balance };
    };
    const r = await retest(spec, exam, [], shifty);
    expect(r.outcome).toBe('fail');
    expect(r.failures).toEqual(['visible case 1: not deterministic']);
  });

  it('is inconclusive when the code runs out of time, in one run or both', async () => {
    const slow = { kind: 'code', sources: ['mirror.exchangerate'], code: 'function transform() { for (;;) {} }' } as never;
    // Pinned, through a source that honours asOf: anything else that ran both runs this way would be a fail.
    const e: Exam = { ...exam, outputSchema: { rate: 'number' }, rules: [], asOf: AS_OF, visible: [{ params: {}, expect: { rate: 1 } }] };
    const r = await retest(slow, e, [], async () => ({ x: 1 }));
    expect(r.outcome).toBe('inconclusive');
    expect(r.failures).toContain('pinned case 1: the code ran out of time');
  }, 20_000);

  it('doubts a cross-check that disagrees or finds nothing', async () => {
    const e: Exam = { ...pinned, crossChecks: [{ field: 'balance', source: 'mirror.transactions', pointer: '/n', tolerancePct: 1 }] };
    const f = (n: unknown): Fetcher => async (s) => (s === 'mirror.account' ? { balance: { balance: 500 } } : { n });
    expect((await retest(spec, e, [], f(500))).outcome).toBe('pass');
    expect((await retest(spec, e, [], f(900))).outcome).toBe('inconclusive');
    expect((await retest(spec, e, [], f('x'))).outcome).toBe('inconclusive');
  });

  it.each([
    ['an outage', async () => { throw new SourceError('down'); }],
    ['a stale document', async () => ({ balance: { balance: 42 }, stale: true })],
  ])('is inconclusive on %s, even with a broken value', async (_name, f) => {
    expect((await retest(spec, pinned, [], f as Fetcher)).outcome).toBe('inconclusive');
  });

  it('takes fresh accounts from recent transactions, and none when no case takes params', async () => {
    const mirror = (async () => new Response(JSON.stringify({ transactions: [
      { transaction_id: '0.0.1001-1-1' }, { transaction_id: '0.0.7-1-2' }, { transaction_id: '0.0.7-1-3' }, { transaction_id: 'x' },
      { transaction_id: '0.0.8-1-4' }, { transaction_id: '0.0.9-1-5' },
    ] }))) as typeof fetch;
    expect(await freshParams(exam, mirror)).toEqual([{ account: '0.0.7' }, { account: '0.0.8' }]);
    expect(await freshParams({ ...exam, visible: [{ params: {} }] }, mirror)).toEqual([]);
    expect(await freshParams(exam, noFresh)).toEqual([]);
  });
});

describe('warranty worker', () => {
  it('keeps a healthy service alive and retests it every interval', async () => {
    const w = world();
    const id = await sold(w, undefined, false);
    await w.tick(T0 + 1000);
    await w.tick(T0 + 2000);
    expect(outcomes(id)).toEqual(['pass']);
    await w.tick(T0 + 1000 + RETEST_INTERVAL_MS);
    expect(outcomes(id)).toEqual(['pass', 'pass']);
    expect(stateOf(id)).toBe('alive');
    expect(w.payouts).toEqual([]);
    expect(notes(id, 'retest').every((e) => e.actor === 'examiner')).toBe(true);
    // A retest note never uses the verdict key.
    expect(uwStore.all().some((e) => (e.data as Record<string, unknown>)['verdict'] !== undefined)).toBe(false);
  });

  it('pays a broken service once, after the failure is confirmed', async () => {
    const w = world();
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    const first = T0 + 5000;
    await w.tick(first);
    expect(stateOf(id)).toBe('quarantined');
    await w.tick(first + CONFIRM_DELAY_MS - 1);
    expect(outcomes(id)).toEqual(['pass', 'fail']);
    expect(w.payouts).toEqual([]);
    await w.tick(first + CONFIRM_DELAY_MS);
    expect(outcomes(id)).toEqual(['pass', 'fail', 'fail']);
    expect(stateOf(id)).toBe('retired');
    expect(foundryStore.all(id).map((e) => e.to).filter(Boolean).slice(-3)).toEqual(['quarantined', 'settled', 'retired']);
    expect(w.payouts).toHaveLength(1);
    const { claim } = w.payouts[0]!.breach;
    expect(claim).toMatchObject({ chainId: 296, vault: VAULT_EVM, coverId: coverIdOf(id), breachedAt: Math.floor(first / 1000) });
    expect(claim.evidence).toBe((notes(id, 'retest')[1]!.data as { retest: { evidence: string } }).retest.evidence);
    expect(w.sent).toEqual([{ txId: w.payouts[0]!.txId, to: BUYER_EVM, amount: FULL }]);
    expect(payoutEntries()).toEqual([
      { txId: w.payouts[0]!.txId, serviceId: id, direction: 'out', kind: 'payout', counterparty: BUYER, amount: FULL, internal: false },
    ]);
    expect(actionsOf(id)).toEqual(['reserve', 'premium', 'issue', 'payout']);
    for (let t = 1; t <= 3; t++) await w.tick(first + CONFIRM_DELAY_MS + t * RETEST_INTERVAL_MS);
    expect(w.payouts).toHaveLength(1);
    expect(payoutEntries()).toHaveLength(1);
  });

  it('returns a service to alive when the failure is not confirmed', async () => {
    const w = world();
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    expect(stateOf(id)).toBe('quarantined');
    w.src.s.pinned['0.0.1001'] = 500;
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS);
    expect(stateOf(id)).toBe('alive');
    expect(outcomes(id)).toEqual(['pass', 'fail', 'pass']);
    expect(w.payouts).toEqual([]);
    expect(uwStore.all(id).some((e) => e.id === warrantyNoteId(id, 'breach'))).toBe(false);
  });

  it('never pays or releases on an outage', async () => {
    const w = world();
    const id = await sold(w);
    w.src.s.down = true;
    for (let t = 0; t < 4; t++) await w.tick(T0 + 1000 + t * RETEST_INTERVAL_MS);
    expect(stateOf(id)).toBe('alive');
    expect(outcomes(id)).toEqual(['pass', 'inconclusive', 'inconclusive', 'inconclusive', 'inconclusive']);
    // A quarantined service whose confirmation is lost to an outage is neither paid nor released.
    w.src.s.down = false;
    w.src.s.pinned['0.0.1001'] = 42;
    const at = T0 + 10 * RETEST_INTERVAL_MS;
    await w.tick(at);
    w.src.s.down = true;
    for (let t = 1; t <= 5; t++) await w.tick(at + t * CONFIRM_DELAY_MS);
    expect(stateOf(id)).toBe('quarantined');
    expect(w.payouts).toEqual([]);
    expect(w.expires).toEqual([]);
    expect(payoutEntries()).toEqual([]);
  });

  it('waits out a stale price at payout and pays on a later tick', async () => {
    const w = world();
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    w.chain.stale = true;
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS);
    expect(stateOf(id)).toBe('quarantined');
    expect(w.payouts).toEqual([]); // nothing sent while the price is stale
    expect(w.reports).toEqual([]);
    w.chain.stale = false;
    await w.tick(T0 + 1000 + 2 * CONFIRM_DELAY_MS);
    expect(stateOf(id)).toBe('retired');
    expect(w.payouts).toHaveLength(1);
    expect(payoutEntries().map((e) => e.amount)).toEqual([FULL]);
  });

  it('treats a refused payout as a wait and sends the next attempt under a new id', async () => {
    const w = world();
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    w.chain.payoutFault = 'reject';
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS);
    expect(stateOf(id)).toBe('quarantined');
    await w.tick(T0 + 2000 + CONFIRM_DELAY_MS);
    expect(w.payouts.map((p) => p.txId)).toHaveLength(2);
    expect(new Set(w.payouts.map((p) => p.txId)).size).toBe(2);
    expect(w.payouts[0]!.breach).toEqual(w.payouts[1]!.breach);
    expect(stateOf(id)).toBe('retired');
    expect(payoutEntries()).toHaveLength(1);
  });

  it('does not pay again after a crash once the payout was sent', async () => {
    const w = world();
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    w.chain.payoutFault = 'throw-after';
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS);
    expect(w.payouts).toHaveLength(1);
    expect(w.reports.some((m) => m.includes('connection reset'))).toBe(true);
    // A restart: new worker deps over the same stores and outbox.
    await w.tick(T0 + 2000 + CONFIRM_DELAY_MS, w.deps());
    expect(w.payouts).toHaveLength(1);
    expect(stateOf(id)).toBe('retired');
    expect(payoutEntries()).toEqual([expect.objectContaining({ txId: w.payouts[0]!.txId, amount: FULL })]);
  });

  it('books a payout only once the mirror node shows what it moved', async () => {
    const w = world();
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    w.chain.resultLag = true;
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS);
    expect(w.payouts).toHaveLength(1);
    expect(payoutEntries()).toEqual([]);
    expect(stateOf(id)).toBe('quarantined');
    w.chain.resultLag = false;
    await w.tick(T0 + 2000 + CONFIRM_DELAY_MS);
    expect(w.payouts).toHaveLength(1);
    expect(payoutEntries().map((e) => e.amount)).toEqual([FULL]);
    expect(stateOf(id)).toBe('retired');
  });

  it('collects a partial payout and the rest later with the same breach', async () => {
    const w = world();
    const id = await sold(w);
    w.chain.state.balance = 400_000n; // less than the full payout
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS);
    expect(payoutEntries().map((e) => e.amount)).toEqual([400_000n]);
    expect((await w.vault.cover(coverIdOf(id))).status).toBe(1);
    expect(stateOf(id)).toBe('quarantined');
    // Nothing left to pay: no send, only a wait.
    await w.tick(T0 + 2000 + CONFIRM_DELAY_MS);
    expect(w.payouts).toHaveLength(1);
    expect(w.reports).toEqual([]);
    w.chain.state.balance = 5n * E8; // collateral comes in
    await w.tick(T0 + 3000 + CONFIRM_DELAY_MS);
    expect(w.payouts).toHaveLength(2);
    expect(w.payouts[1]!.breach).toEqual(w.payouts[0]!.breach);
    expect(payoutEntries().map((e) => e.amount)).toEqual([400_000n, FULL - 400_000n]);
    expect(new Set(payoutEntries().map((e) => e.txId)).size).toBe(2);
    expect(stateOf(id)).toBe('retired');
  });

  it('books nothing for a payout credited to owed, only a note', async () => {
    const w = world();
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    w.chain.payoutFault = 'credit';
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS);
    expect(w.sent).toEqual([]);
    expect(payoutEntries()).toEqual([]);
    const paid = uwStore.all(id).find((e) => e.id === warrantyNoteId(id, 'payout:1'))!.data as Record<string, string>;
    expect(paid).toMatchObject({ paid: FULL.toString(), sent: '0', credited: FULL.toString() });
    expect(stateOf(id)).toBe('retired');
  });

  it('stops retesting at expiry and expires the cover after its grace', async () => {
    const w = world();
    const id = await sold(w, undefined, false);
    await w.tick(T0 + 1000);
    const end = expiryMs();
    await w.tick(end);
    await w.tick(end + GRACE_S * 1000);
    expect(outcomes(id)).toEqual(['pass']);
    expect(w.expires).toEqual([]);
    expect(stateOf(id)).toBe('alive');
    // Past the grace with a stale price: the vault would refuse, so nothing is sent.
    w.chain.stale = true;
    await w.tick(end + GRACE_S * 1000 + 1000);
    expect(w.expires).toEqual([]);
    w.chain.stale = false;
    await w.tick(end + GRACE_S * 1000 + 2000);
    expect(w.expires).toHaveLength(1);
    expect(stateOf(id)).toBe('retired');
    expect(actionsOf(id).at(-1)).toBe('expire');
    expect(w.payouts).toEqual([]);
  });

  it('expires once after a crash that followed the send', async () => {
    const w = world();
    const id = await sold(w);
    w.chain.expireFault = 'throw-after';
    await w.tick(expiryMs() + GRACE_S * 1000 + 1000);
    expect(w.expires).toHaveLength(1);
    await w.tick(expiryMs() + GRACE_S * 1000 + 2000, w.deps());
    expect(w.expires).toHaveLength(1);
    expect(stateOf(id)).toBe('retired');
    const expired = notes(id, 'underwriting').at(-1)!.data as { underwriting: { action: string; txId: string } };
    expect(expired.underwriting).toEqual({ action: 'expire', txId: w.expires[0] });
  });

  it('expires without a price once the feed has been dead for 30 days', async () => {
    const w = world();
    const id = await sold(w);
    w.chain.stale = true;
    await w.tick(expiryMs() + DEAD_FEED_S * 1000 + 1000);
    expect(w.expires).toHaveLength(1);
    expect(stateOf(id)).toBe('retired');
  });

  it('keeps collecting an unpaid breach until the grace is over, then releases it', async () => {
    const w = world();
    const id = await sold(w);
    w.chain.state.balance = 0n;
    w.src.s.pinned['0.0.1001'] = 42;
    const late = expiryMs() - 2 * CONFIRM_DELAY_MS;
    await w.tick(late);
    await w.tick(late + CONFIRM_DELAY_MS);
    expect(uwStore.all(id).some((e) => e.id === warrantyNoteId(id, 'breach'))).toBe(true);
    await w.tick(expiryMs() + GRACE_S * 1000);
    expect(w.payouts).toEqual([]);
    expect(w.expires).toEqual([]);
    expect(stateOf(id)).toBe('quarantined');
    // Collateral comes in after expiry but within the grace: the breach is still paid.
    w.chain.state.balance = 300_000n;
    await w.tick(expiryMs() + 100_000);
    expect(payoutEntries().map((e) => e.amount)).toEqual([300_000n]);
    await w.tick(expiryMs() + GRACE_S * 1000 + 1000);
    expect(w.expires).toHaveLength(1);
    expect(stateOf(id)).toBe('retired');
  });

  it('retires a service whose cover someone else expired', async () => {
    const w = world();
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    w.chain.covers.get(coverIdOf(id))!.status = 3;
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS);
    expect(w.payouts).toEqual([]);
    expect(stateOf(id)).toBe('retired');
  });

  it('notes when a cover can be retested on schema and determinism only', async () => {
    const w = world();
    const id = await sold(w, { ...WEXAM, rules: [] });
    await w.tick(T0 + 1000);
    const cover = uwStore.all(id).find((e) => e.id === warrantyNoteId(id, 'cover'))!.data as { retests: string };
    expect(cover.retests).toBe('schema and determinism only');
  });

  it('finishes a cover still being issued, after a restart, and waits while there is no room', async () => {
    const w = world();
    const [a, b] = [bonded(), bonded()];
    for (const id of [a, b]) {
      expect(await w.uw.reserve(loadService(foundryStore, id)!)).toBe(true);
      recordActivationPaid(foundryStore, FOUNDRY, id, payment(id === a ? 1 : 2));
    }
    w.chain.state.balance = 1_600_000n; // room for one
    await w.tick(T0 + 1000);
    expect([stateOf(a), stateOf(b)].sort()).toEqual(['alive', 'bonded']);
    expect(w.reports).toEqual([]);
  });

  it('never pays because the buyer changed their own account after issue', async () => {
    const w = world();
    const id = await sold(w);
    w.src.s.balance = -5; // breaks the rule on live data only
    for (let t = 0; t < 4; t++) await w.tick(T0 + 1000 + t * RETEST_INTERVAL_MS);
    expect(outcomes(id)).toEqual(['pass', 'inconclusive', 'inconclusive', 'inconclusive', 'inconclusive']);
    expect(stateOf(id)).toBe('alive');
    expect(w.payouts).toEqual([]);
  });

  it('confirms a breach only when the same case fails again', async () => {
    const w = world();
    const two: Exam = { ...WEXAM, visible: [{ params: { account: '0.0.1001' }, expect: { balance: 500 } }, { params: { account: '0.0.1002' }, expect: { balance: 600 } }] };
    const id = await sold(w, two);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    expect(stateOf(id)).toBe('quarantined');
    // The confirmation fails, but on another case: not the same breach.
    w.src.s.pinned['0.0.1001'] = 500;
    w.src.s.pinned['0.0.1002'] = 7;
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS);
    expect(outcomes(id)).toEqual(['pass', 'fail', 'fail']);
    expect(stateOf(id)).toBe('quarantined');
    expect(uwStore.all(id).some((e) => e.id === warrantyNoteId(id, 'breach'))).toBe(false);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000 + 2 * CONFIRM_DELAY_MS);
    expect(stateOf(id)).toBe('retired');
    expect(w.payouts).toHaveLength(1);
  });

  it('keeps with each retest what its evidence hashes, and the fresh params it ran', async () => {
    const w = world();
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    const d = notes(id, 'retest')[1]!.data as {
      retest: { evidence: string }; failures: string[]; fresh: unknown[]; cases: { label: string; params: unknown; outcome: string; hash: string }[];
    };
    expect(d.fresh).toEqual([]);
    expect(d.cases.map((c) => [c.label, c.outcome])).toEqual([['pinned case 1', 'fail'], ['visible case 1', 'pass']]);
    expect(d.retest.evidence).toBe(`0x${hashOf({ cases: d.cases.map((c) => c.hash), failures: d.failures })}`);
  });

  it('stamps each retest with the clock when it runs, per service', async () => {
    const w = world();
    const [a, b] = [await sold(w, undefined, false), await sold(w, undefined, false)];
    w.src.s.onCall = () => { clock += 1000; };
    // Finding fresh accounts takes time too: the retest is dated after it, when it starts to run.
    const slowMirror = (async () => {
      clock += 500;
      return new Response('{}', { status: 503 });
    }) as typeof fetch;
    await w.tick(T0 + 1000, { ...w.d, mirrorFetch: slowMirror });
    const at = (id: string) => (notes(id, 'retest')[0]!.data as { at: number }).at;
    expect(at(a)).toBe(T0 + 1500);
    expect(at(b)).toBe(T0 + 1500 + 4000 + 500); // after a's four reads and b's own mirror read
  });

  it('signs no breach from before the cover was on chain, reports it once, and still expires', async () => {
    const w = world();
    const id = await sold(w);
    w.chain.issueTimes.set(w.uw.coverOf(id)!.txId, T0 / 1000 + 3600); // the chain says the cover came later
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS);
    await w.tick(T0 + 1000 + 2 * CONFIRM_DELAY_MS);
    expect(w.payouts).toEqual([]);
    expect(uwStore.all(id).some((e) => e.id === warrantyNoteId(id, 'breach'))).toBe(false);
    expect(w.reports.filter((m) => m.includes('before the cover'))).toHaveLength(1);
    expect(stateOf(id)).toBe('quarantined');
    await w.tick(expiryMs() + GRACE_S * 1000 + 1000);
    expect(w.expires).toHaveLength(1);
    expect(stateOf(id)).toBe('retired');
  });

  it.each(['BadBreachTime', 'BadSignature'])('stops sending a payout the vault refuses with %s', async (reason) => {
    const w = world();
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    w.chain.rejectAll = reason;
    for (let t = 1; t <= 4; t++) await w.tick(T0 + 1000 + t * CONFIRM_DELAY_MS);
    expect(w.payouts).toHaveLength(1);
    expect(w.reports.filter((m) => m.includes(reason))).toHaveLength(1);
    expect(stateOf(id)).toBe('quarantined');
    await w.tick(expiryMs() + GRACE_S * 1000 + 1000);
    expect(w.expires).toHaveLength(1);
    expect(stateOf(id)).toBe('retired');
  });

  it('stops after three refusals in a row for a reason it cannot read', async () => {
    const w = world();
    await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    w.chain.rejectAll = 'SomethingElse';
    for (let t = 1; t <= 6; t++) await w.tick(T0 + 1000 + t * CONFIRM_DELAY_MS);
    expect(w.payouts).toHaveLength(3);
    expect(w.reports.filter((m) => m.includes('refused'))).toHaveLength(1);
  });

  it('never pays because the buyer bumped their Ethereum nonce after issue', async () => {
    const w = world();
    const nonceExam: Exam = { ...WEXAM, outputSchema: { nonce: 'number' }, rules: [], visible: [{ params: { account: '0.0.1001' }, expect: { nonce: 0 } }] };
    const id = await sold(w, nonceExam, false, { kind: 'map', source: 'mirror.account', fields: { nonce: '/ethereum_nonce' } });
    await w.tick(T0 + 1000);
    w.src.s.nonce = 5;
    for (let t = 1; t <= 3; t++) await w.tick(T0 + 1000 + t * RETEST_INTERVAL_MS);
    expect(outcomes(id)).toEqual(['inconclusive', 'inconclusive', 'inconclusive', 'inconclusive']);
    expect(stateOf(id)).toBe('alive');
    expect(w.payouts).toEqual([]);
  });

  it('returns to alive on clean pinned and determinism checks, whatever live data doubts', async () => {
    const w = world();
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    expect(stateOf(id)).toBe('quarantined');
    w.src.s.pinned['0.0.1001'] = 500;
    w.src.s.balance = -5; // the live rerun doubts; the pinned one passes
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS);
    expect(outcomes(id).at(-1)).toBe('inconclusive');
    expect(stateOf(id)).toBe('alive');
  });

  it('stays quarantined while the pinned case is in doubt', async () => {
    const w = world();
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    w.src.s.pinned['0.0.1001'] = 500;
    w.src.s.stale = true;
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS);
    expect(stateOf(id)).toBe('quarantined');
  });

  it('dates the breach by the confirming retest when only clock skew puts the first before the cover', async () => {
    const w = world();
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    const first = T0 + 1000;
    w.chain.issueTimes.set(w.uw.coverOf(id)!.txId, Math.floor(first / 1000) + 30);
    await w.tick(first);
    await w.tick(first + CONFIRM_DELAY_MS);
    expect(w.payouts).toHaveLength(1);
    const confirm = notes(id, 'retest').at(-1)!.data as { at: number; retest: { evidence: string } };
    expect(w.payouts[0]!.breach.claim).toMatchObject({ breachedAt: Math.floor(confirm.at / 1000), evidence: confirm.retest.evidence });
    expect(stateOf(id)).toBe('retired');
  });

  it('reads a refusal reason again on later ticks, sending nothing meanwhile, before it counts', async () => {
    const w = world();
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    w.chain.rejectAll = 'BadBreachTime';
    w.chain.reasonsHiddenFor = 3; // read right after the receipt and on the next two ticks: nothing yet
    for (let t = 1; t <= 5; t++) await w.tick(T0 + 1000 + t * CONFIRM_DELAY_MS);
    expect(w.payouts).toHaveLength(1);
    expect(w.reports.filter((m) => m.includes('BadBreachTime'))).toHaveLength(1);
    expect(stateOf(id)).toBe('quarantined');
  });

  it('does not count refusals at precheck, which never reached consensus', async () => {
    const w = world();
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    w.chain.prechecks = 3;
    for (let t = 1; t <= 30 && stateOf(id) !== 'retired'; t++) await w.tick(T0 + 1000 + t * CONFIRM_DELAY_MS);
    expect(w.payouts).toHaveLength(4);
    expect(stateOf(id)).toBe('retired');
    expect(w.reports).toEqual([]);
  });

  it('runs once when two ticks overlap', async () => {
    const w = world();
    const id = await sold(w, undefined, false);
    const both = [w.tick(T0 + 1000), w.tick(T0 + 1000)];
    await Promise.all(both);
    expect(outcomes(id)).toEqual(['pass']);
    expect(w.src.s.calls).toBe(4); // pinned and live, twice each
  });

});

describe('waiting covers, refunds and claims', () => {
  /** A paid activation whose cover is not issued yet. */
  async function paidFor(w: ReturnType<typeof world>): Promise<string> {
    const id = bonded();
    expect(await w.uw.reserve(loadService(foundryStore, id)!)).toBe(true);
    recordActivationPaid(foundryStore, FOUNDRY, id, payment());
    return id;
  }
  const waitReports = (w: ReturnType<typeof world>) => w.reports.filter((m) => m.includes('waiting'));

  it('reports a waiting cover after 5 waits, naming the status, then at most once an hour', async () => {
    const w = world();
    const id = await paidFor(w);
    w.chain.transferStatus = 'INSUFFICIENT_PAYER_BALANCE';
    for (let n = 1; n <= 4; n++) await w.tick(T0 + n * 60_000);
    expect(waitReports(w)).toEqual([]);
    await w.tick(T0 + 5 * 60_000);
    expect(waitReports(w)).toHaveLength(1);
    expect(waitReports(w)[0]).toContain(id);
    expect(waitReports(w)[0]).toContain('INSUFFICIENT_PAYER_BALANCE');
    await w.tick(T0 + 6 * 60_000);
    expect(waitReports(w)).toHaveLength(1);
    await w.tick(T0 + 5 * 60_000 + 3_600_000);
    expect(waitReports(w)).toHaveLength(2);
    expect(w.reports).toEqual(waitReports(w));
    // The wallet is topped up: the cover is issued, and a later wait counts from zero.
    w.chain.transferStatus = undefined;
    await w.tick(T0 + 5 * 60_000 + 3_660_000);
    expect(stateOf(id)).toBe('alive');
  });

  it('refunds an abandoned cover in its own step, once', async () => {
    const w = world();
    const id = await paidFor(w);
    w.chain.transferStatus = 'INVALID_ACCOUNT_ID'; // every premium refused: the cover is given up
    for (let n = 1; n <= 3; n++) await w.tick(T0 + n * 60_000);
    expect(w.uw.status(id)).toBe('abandoned');
    w.chain.transferStatus = undefined;
    await w.tick(T0 + 4 * 60_000);
    await w.tick(T0 + 5 * 60_000);
    expect(w.chain.transfers).toEqual([{ txId: expect.stringMatching(/^0\.0\.100@/), to: BUYER, amount: FEE }]);
    expect(foundryLedger.entries().map((e) => e.kind)).toEqual(['refund']);
    expect(stateOf(id)).toBe('refunded');
  });

  it('claims a credited payout once and books what the claim moved in the vault ledger', async () => {
    const w = world({ claims: true });
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    w.chain.payoutFault = 'credit';
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS);
    expect(w.chain.claims).toHaveLength(1);
    const claimTx = w.chain.claims[0]!;
    expect(w.sent).toEqual([{ txId: claimTx, to: BUYER_EVM, amount: FULL }]);
    expect(payoutEntries()).toEqual([
      { txId: claimTx, serviceId: id, direction: 'out', kind: 'payout', counterparty: BUYER, amount: FULL, internal: false },
    ]);
    expect(actionsOf(id)).toEqual(['reserve', 'premium', 'issue', 'payout', 'claim']);
    for (let t = 1; t <= 3; t++) await w.tick(T0 + 1000 + CONFIRM_DELAY_MS + t * RETEST_INTERVAL_MS);
    expect(w.chain.claims).toHaveLength(1);
    expect(payoutEntries()).toHaveLength(1);
    expect(w.reports).toEqual([]);
  });

  it('books a claim sent before a crash, though nothing is owed any more, and never sends it again', async () => {
    const w = world({ claims: true });
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    w.chain.payoutFault = 'credit';
    w.chain.claimFault = 'throw-after';
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS);
    expect(w.chain.claims).toHaveLength(1);
    expect(w.chain.owed).toBe(0n);
    for (let t = 1; t <= 3; t++) await w.tick(T0 + 1000 + CONFIRM_DELAY_MS + t * RETEST_INTERVAL_MS);
    expect(w.chain.claims).toHaveLength(1);
    expect(payoutEntries()).toEqual([
      { txId: w.chain.claims[0], serviceId: id, direction: 'out', kind: 'payout', counterparty: BUYER, amount: FULL, internal: false },
    ]);
    expect(stateOf(id)).toBe('retired');
  });

  it('sends no claim when the credit was already collected, and says so once', async () => {
    const w = world({ claims: true });
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    w.chain.payoutFault = 'credit';
    const owed = w.vault.owed!;
    // The beneficiary calls claim() itself just before the worker looks.
    w.vault.owed = async () => {
      w.chain.owed = 0n;
      return owed(BUYER_EVM);
    };
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS);
    for (let t = 1; t <= 3; t++) await w.tick(T0 + 1000 + CONFIRM_DELAY_MS + t * RETEST_INTERVAL_MS);
    expect(w.chain.claims).toEqual([]);
    expect(payoutEntries()).toEqual([]);
    const said = w.reports.filter((m) => m.includes(id));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/outside Brood/);
    expect(stateOf(id)).toBe('retired');
  });

  it('names the claim of another cover that took this credit too', async () => {
    const w = world({ claims: true });
    const a = await sold(w);
    const b = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    w.chain.creditAll = true;
    w.chain.claimPrechecks = 1; // the first claim waits, so the second takes both credits
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS);
    await w.tick(T0 + 2000 + CONFIRM_DELAY_MS);
    expect(payoutEntries().map((e) => e.amount)).toEqual([2n * FULL]);
    const [taker] = payoutEntries();
    const other = taker!.serviceId === a ? b : a;
    const said = w.reports.filter((m) => m.includes(`service ${other}`));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(taker!.txId);
    expect(said[0]).not.toMatch(/beneficiary/);
  });

  it('keeps a service moving while its claim outcome is unknown, and reports the stuck claim after 5 tries', async () => {
    const w = world({ claims: true });
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    w.chain.payoutFault = 'credit';
    w.chain.claimFault = 'throw-before'; // never lands: txStatus stays unknown
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS);
    expect(stateOf(id)).toBe('retired');
    const stuck = () => w.reports.filter((m) => m.includes(`claim of ${id}`) && m.includes('waiting'));
    for (let t = 1; t <= 4; t++) await w.tick(T0 + 1000 + CONFIRM_DELAY_MS + t * 60_000);
    expect(stuck()).toEqual([]);
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS + 5 * 60_000);
    expect(stuck()).toHaveLength(1);
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS + 6 * 60_000);
    expect(stuck()).toHaveLength(1);
    expect(w.chain.claims).toHaveLength(1);
  });

  it('reports a claim that waits on an empty Underwriter wallet after 5 tries, naming the status', async () => {
    const w = world({ claims: true });
    const id = await sold(w);
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    w.chain.payoutFault = 'credit';
    w.chain.claimStatus = 'INSUFFICIENT_PAYER_BALANCE';
    const stuck = () => w.reports.filter((m) => m.includes(`claim of ${id}`) && m.includes('waiting'));
    for (let t = 0; t < 4; t++) await w.tick(T0 + 1000 + CONFIRM_DELAY_MS + t * 60_000);
    expect(stateOf(id)).toBe('retired');
    expect(stuck()).toEqual([]);
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS + 4 * 60_000);
    expect(stuck()).toHaveLength(1);
    expect(stuck()[0]).toContain('INSUFFICIENT_PAYER_BALANCE');
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS + 5 * 60_000);
    expect(stuck()).toHaveLength(1);
    expect(new Set(w.chain.claims).size).toBe(6);
    // Topped up: the next attempt claims it.
    w.chain.claimStatus = undefined;
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS + 6 * 60_000);
    expect(payoutEntries().map((e) => e.amount)).toEqual([FULL]);
  });

  it('reports a cover whose premium outcome stays unknown after 5 tries, not every tick', async () => {
    const w = world();
    const id = await paidFor(w);
    w.chain.transferAmbiguous = true;
    await w.tick(T0 + 60_000); // sent, outcome unknown
    const stuck = () => w.reports.filter((m) => m.includes(`cover of ${id}`) && m.includes('waiting'));
    const others = () => w.reports.filter((m) => m.includes(`cover of ${id}`) && !m.includes('waiting'));
    for (let t = 2; t <= 5; t++) await w.tick(T0 + t * 60_000);
    expect(stuck()).toEqual([]);
    await w.tick(T0 + 6 * 60_000);
    expect(stuck()).toHaveLength(1);
    expect(stuck()[0]).toContain('outcome unknown');
    await w.tick(T0 + 7 * 60_000);
    expect(stuck()).toHaveLength(1);
    // Only the first send's own error is reported as such, once.
    expect(others()).toHaveLength(1);
    expect(w.chain.transfers).toEqual([]);
  });

  it('names a retried claim of the same service that took a later credit too, not an outside claim', async () => {
    const w = world({ claims: true });
    const id = await sold(w);
    w.chain.state.balance = 400_000n; // the first payout is partial
    w.chain.creditAll = true;
    w.chain.claimStatus = 'INSUFFICIENT_PAYER_BALANCE'; // claims wait while both credits come in
    w.src.s.pinned['0.0.1001'] = 42;
    await w.tick(T0 + 1000);
    await w.tick(T0 + 1000 + CONFIRM_DELAY_MS);
    w.chain.state.balance = 5n * E8;
    await w.tick(T0 + 2000 + CONFIRM_DELAY_MS);
    expect(w.chain.owed).toBe(FULL);
    w.chain.claimStatus = undefined;
    await w.tick(T0 + 3000 + CONFIRM_DELAY_MS);
    await w.tick(T0 + 4000 + CONFIRM_DELAY_MS);
    expect(payoutEntries().map((e) => e.amount)).toEqual([FULL]);
    const [taker] = payoutEntries();
    const said = w.reports.filter((m) => m.includes(`service ${id}`) && !m.includes('waiting'));
    expect(said).toHaveLength(1);
    expect(said[0]).not.toMatch(/outside Brood/);
    expect(said[0]).toContain(taker!.txId);
  });

  it('reports a refund whose outcome stays unknown after 5 tries, sending nothing more', async () => {
    const w = world();
    const id = await paidFor(w);
    w.chain.transferStatus = 'INVALID_ACCOUNT_ID';
    for (let n = 1; n <= 3; n++) await w.tick(T0 + n * 60_000);
    expect(w.uw.status(id)).toBe('abandoned');
    w.chain.transferStatus = undefined;
    w.chain.transferAmbiguous = true;
    await w.tick(T0 + 4 * 60_000); // sent, outcome unknown
    const stuck = () => w.reports.filter((m) => m.includes(`refund of ${id}`) && m.includes('waiting'));
    for (let t = 5; t <= 8; t++) await w.tick(T0 + t * 60_000);
    expect(stuck()).toEqual([]);
    await w.tick(T0 + 9 * 60_000);
    expect(stuck()).toHaveLength(1);
    expect(stuck()[0]).toContain('unknown');
    expect(stateOf(id)).toBe('bonded');
  });
});

describe('vault defense in the warranty tick', () => {
  const decision = (o: Partial<DefenseDecision> = {}): DefenseDecision => ({
    kind: 'hold', reason: 'healthy', chosenBy: 'fallback', depositTinybars: 0n, resultingRatioBps: 20_000,
    halted: false, needsHuman: false, belowTarget: false, ...o,
  });
  async function paidFor(w: ReturnType<typeof world>): Promise<string> {
    const id = bonded();
    expect(await w.uw.reserve(loadService(foundryStore, id)!)).toBe(true);
    recordActivationPaid(foundryStore, FOUNDRY, id, payment());
    return id;
  }

  it('runs the defense once per pass, before pending covers are issued', async () => {
    const w = world();
    const id = await paidFor(w);
    const premiumsWhenDefended: number[] = [];
    const defend = vi.fn(async () => {
      premiumsWhenDefended.push(w.chain.transfers.length);
      return decision();
    });
    await w.tick(T0 + 60_000, { ...w.d, defend });
    expect(defend).toHaveBeenCalledTimes(1);
    expect(premiumsWhenDefended).toEqual([0]);
    expect(stateOf(id)).toBe('alive');
    expect(w.reports).toEqual([]);
  });

  it('reports a defense error, carries on with the pass, and repeats the same error at most once an hour', async () => {
    const w = world();
    const id = await paidFor(w);
    const defend = async (): Promise<DefenseDecision> => {
      throw new Error('mirror node answered HTTP 503');
    };
    const d = { ...w.d, defend };
    await w.tick(T0 + 60_000, d);
    expect(stateOf(id)).toBe('alive');
    const said = () => w.reports.filter((m) => m.includes('vault defense'));
    expect(said()).toHaveLength(1);
    expect(said()[0]).toContain('HTTP 503');
    await w.tick(T0 + 120_000, d);
    expect(said()).toHaveLength(1);
    await w.tick(T0 + 60_000 + 3_600_000, d);
    expect(said()).toHaveLength(2);
  });

  it('names the refusal when a top-up is refused, apart from other warnings', async () => {
    const w = world();
    let next = decision({ kind: 'top_up', depositTinybars: 5n, belowTarget: true });
    const d = { ...w.d, defend: async () => next };
    const said = () => w.reports.filter((m) => m.includes('vault defense'));
    await w.tick(T0, d);
    next = decision({ kind: 'top_up', reason: 'restore the buffer; refused: CONTRACT_REVERT_EXECUTED', refused: 'CONTRACT_REVERT_EXECUTED', belowTarget: true });
    await w.tick(T0 + 60_000, d);
    expect(said()).toHaveLength(2);
    expect(said()[1]).toContain('CONTRACT_REVERT_EXECUTED');
    await w.tick(T0 + 120_000, d);
    expect(said()).toHaveLength(2);
  });

  it('warns the operator when new cover is refused for a shortfall, once an hour, and again after it was over', async () => {
    const w = world();
    let next = decision({ kind: 'request_human', reason: 'shortfall exceeds the cap', halted: true, needsHuman: true, belowTarget: true });
    const defend = async () => next;
    const d = { ...w.d, defend };
    const said = () => w.reports.filter((m) => m.includes('vault defense'));
    await w.tick(T0, d);
    expect(said()).toHaveLength(1);
    expect(said()[0]).toContain('request_human');
    expect(said()[0]).toContain('new cover is refused');
    await w.tick(T0 + 60_000, d);
    expect(said()).toHaveLength(1);
    next = decision({ kind: 'top_up', depositTinybars: 5n, belowTarget: true });
    await w.tick(T0 + 120_000, d);
    expect(said()).toHaveLength(2);
    expect(said()[1]).toContain('below its target buffer');
    next = decision();
    await w.tick(T0 + 180_000, d);
    next = decision({ kind: 'top_up', depositTinybars: 5n, belowTarget: true });
    await w.tick(T0 + 240_000, d);
    expect(said()).toHaveLength(3);
  });
});
