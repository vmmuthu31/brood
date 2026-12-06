import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodePaymentResponseHeader } from '@x402/core/http';
import { PrivateKey } from '@hiero-ledger/sdk';
import type { RequestHandler } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { State } from '../src/domain/types.ts';
import type { Exam } from '../src/foundry/examiner.ts';
import { loadService, openRequest, type PipelineDeps } from '../src/foundry/pipeline.ts';
import { signerFor } from '../src/foundry/verdict.ts';
import { gatewayApp } from '../src/gateway/server.ts';
import { EventStore, hashOf } from '../src/kernel/events.ts';
import { transition } from '../src/kernel/machine.ts';
import { NeedsReview, Outbox } from '../src/kernel/outbox.ts';
import { SubmitError } from '../src/ledger/hcs.ts';
import { Ledger } from '../src/ledger/ledger.ts';
import {
  activationPaidOf, CoverAbandoned, MAX_FAILURES, MAX_REASON_READS, NoRoom, type Payment, PriceUnavailable, recordActivationPaid,
  RefusedForNow, underwriter, type Underwriter,
} from '../src/underwriter/agent.ts';
import { COVER_TERM_S } from '../src/underwriter/policy.ts';
import { coverIdOf, type Hex } from '../src/vault/breach.ts';
import type { CoverState, TxStatus, Vault, VaultState } from '../src/vault/client.ts';

// Offline: the vault, the transfer and the paywall are fakes.
const FOUNDRY = '0.0.100';
const UW = '0.0.200';
const VAULT = '0.0.300';
const BUYER = '0.0.400';
const BUYER_EVM = `0x${'ab'.repeat(20)}` as Hex;
const E8 = 100_000_000n;
const FEE = 1_000_000n;
const PRICE = 10_000_000n; // 0.10 USD per HBAR
// Flat prices and no retests: failure 500 bps, ratio 15500.
const PREMIUM = 75_000n + 1_550n;
const COLLATERAL = 1_550_000n;
const COVERAGE = 100_000n; // 0.01 HBAR at 0.10 USD
const NOW = 1_800_000_000_000;
const SPEC = { kind: 'map', source: 'mirror.account', fields: { balance: '/balance/balance' } };
const exam: Exam = {
  outputSchema: { balance: 'number' },
  rules: [{ field: 'balance', op: 'min', value: 0 }],
  maxLatencyMs: 5000,
  visible: [{ params: { account: '0.0.1001' }, expect: { balance: 500 } }],
  hiddenHash: hashOf('cases'),
};

let dir: string;
let foundryStore: EventStore;
let uwStore: EventStore;
let foundryLedger: Ledger;
let uwLedger: Ledger;
let vaultLedger: Ledger;
let outbox: Outbox;
let servers: Server[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brood-uw-'));
  foundryStore = new EventStore(join(dir, 'foundry.db'));
  uwStore = new EventStore(join(dir, 'uw.db'));
  const own = [FOUNDRY, UW, VAULT];
  foundryLedger = new Ledger(join(dir, 'foundry-ledger.db'), own);
  uwLedger = new Ledger(join(dir, 'uw-ledger.db'), own);
  vaultLedger = new Ledger(join(dir, 'vault-ledger.db'), own);
  outbox = new Outbox(join(dir, 'outbox.db'));
  servers = [];
});

afterEach(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  rmSync(dir, { recursive: true, force: true });
});

interface ChainOptions {
  balance?: bigint;
  priceE8?: bigint;
  updatedAt?: number;
}

/** A vault and a transfer that share one view of which transactions landed. */
function fakeChain(o: ChainOptions = {}) {
  const txs = new Map<string, TxStatus>();
  const reverts = new Map<string, string | null>();
  const covers = new Map<Hex, CoverState>();
  const transfers: { txId: string; to: string; amount: bigint }[] = [];
  const issues: { txId: string; coverId: Hex; beneficiary: Hex; coverageUsdE8: bigint; expiry: number }[] = [];
  const state: VaultState = { balance: o.balance ?? 10n * E8, required: 0n, priceE8: o.priceE8 ?? PRICE, updatedAt: o.updatedAt ?? NOW / 1000 };
  const chain = {
    txs, covers, transfers, issues, state,
    stale: false,
    /** What the next transfer or issue does: land and then throw, be refused, or hang until released. */
    transferFault: undefined as undefined | 'throw-after' | 'throw-before' | 'reject' | Promise<void>,
    /** Called on every state() read; may throw. */
    onState: undefined as undefined | (() => void),
    /** The price at each issue, to check the coverage against. */
    issuePrices: [] as bigint[],
    /** reject: the vault reverts with revertReason. status: refused at precheck with issueStatus. */
    issueFault: undefined as undefined | 'throw-after' | 'reject' | 'status',
    issueStatus: 'TRANSACTION_EXPIRED',
    /** What revertOf names for a reverted issue: an error, or null for a result that names none. */
    revertReason: null as string | null,
    /** How many revertOf reads find nothing yet, as right after a receipt. */
    revertLag: 0,
    /** Every transaction id an issue was sent under, landed or not. */
    issueCalls: [] as string[],
    /** Refuses every transfer with this status while set. */
    transferStatus: undefined as string | undefined,
    /** The clock in seconds; when set, an issue under an id older than 120 s is refused as expired. */
    nowS: undefined as undefined | (() => number),
    /** What txStatus says of an id it has not seen, and of every id when set. */
    lag: false,
    stateReads: 0,
  };
  const vault: Vault = {
    vaultId: VAULT,
    evmAddress: `0x${'00'.repeat(19)}01` as Hex,
    async issue(txId, a) {
      chain.issueCalls.push(txId);
      const validStart = Number(/@(\d+)\./.exec(txId)![1]);
      if (chain.nowS !== undefined && chain.nowS() - validStart > 120) {
        throw new SubmitError('vault issue failed: TRANSACTION_EXPIRED', true, 'TRANSACTION_EXPIRED');
      }
      if (chain.issueFault === 'status') throw new SubmitError(`vault issue failed: ${chain.issueStatus}`, true, chain.issueStatus);
      if (chain.issueFault === 'reject') {
        txs.set(txId, 'failed');
        reverts.set(txId, chain.revertReason);
        throw new SubmitError('vault issue failed: CONTRACT_REVERT_EXECUTED', true, 'CONTRACT_REVERT_EXECUTED');
      }
      issues.push({ txId, ...a });
      chain.issuePrices.push(state.priceE8);
      covers.set(a.coverId, { beneficiary: a.beneficiary, coverageUsdE8: a.coverageUsdE8, expiry: a.expiry, status: 1 });
      state.required += ((a.coverageUsdE8 * E8) / state.priceE8) * 3n / 2n;
      txs.set(txId, 'success');
      if (chain.issueFault === 'throw-after') {
        chain.issueFault = undefined;
        throw new Error('connection reset');
      }
      return { txId };
    },
    payout: async () => {
      throw new Error('not in this stage');
    },
    expire: async () => {
      throw new Error('not in this stage');
    },
    deposit: async () => {
      throw new Error('not in this stage');
    },
    payoutOf: async () => {
      throw new Error('not in this stage');
    },
    async revertOf(txId) {
      if (!reverts.has(txId)) return undefined;
      if (chain.revertLag > 0) {
        chain.revertLag--;
        return undefined;
      }
      return reverts.get(txId);
    },
    consensusTimeOf: async () => undefined,
    async cover(id) {
      return covers.get(id) ?? { beneficiary: `0x${'00'.repeat(20)}` as Hex, coverageUsdE8: 0n, expiry: 0, status: 0 };
    },
    async state() {
      chain.stateReads++;
      chain.onState?.();
      if (chain.stale) throw new Error('mirror node: required() reverted: StalePrice');
      return { ...state };
    },
    async evmAddressOf(accountId) {
      if (accountId !== BUYER) throw new Error('unknown account');
      return BUYER_EVM;
    },
    async txStatus(txId) {
      if (chain.lag) return 'unknown';
      return txs.get(txId) ?? 'unknown';
    },
  };
  const payPremium = vi.fn(async (txId: string, to: string, amount: bigint) => {
    const fault = chain.transferFault;
    if (fault instanceof Promise) await fault;
    if (chain.transferStatus !== undefined) {
      txs.set(txId, 'failed');
      throw new SubmitError(`transfer failed: ${chain.transferStatus}`, true, chain.transferStatus);
    }
    if (fault === 'throw-before') {
      chain.transferFault = undefined;
      throw new Error('connection reset before sending');
    }
    if (fault === 'reject') {
      chain.transferFault = undefined;
      txs.set(txId, 'failed');
      throw new SubmitError('transfer failed: INSUFFICIENT_PAYER_BALANCE', true, 'INSUFFICIENT_PAYER_BALANCE');
    }
    transfers.push({ txId, to, amount });
    txs.set(txId, 'success');
    if (fault === 'throw-after') {
      chain.transferFault = undefined;
      throw new Error('connection reset');
    }
  });
  return { chain, vault, payPremium };
}

let txCount = 0;
const newTxId = (account: string) => `${account}@1700000000.${String(++txCount).padStart(9, '0')}`;

function makeUnderwriter(
  c: ReturnType<typeof fakeChain>, now = () => NOW, ids = newTxId,
  extra: { refundActivation?: (txId: string, to: string, amount: bigint) => Promise<void>; report?: (m: string) => void } = {},
): Underwriter {
  return underwriter({
    store: uwStore, ledger: uwLedger, vaultLedger, outbox, vault: c.vault, payPremium: c.payPremium,
    foundryStore, foundryLedger, foundryId: FOUNDRY, underwriterId: UW, now, newTxId: ids, ...extra,
  });
}

const meta = (data: unknown = {}) => ({ id: randomUUID(), actor: FOUNDRY, inputHash: 'in', outputHash: 'out', cost: 0n, data });

/** A service that passed its exam, quoted with the given premium. */
function bonded(premium?: (fee: bigint) => bigint, activationFee = FEE): string {
  const deps = { store: foundryStore, foundryId: FOUNDRY, meterPrice: 100_000n, premium } as unknown as PipelineDeps;
  const { id, state } = openRequest(deps, { need: 'the HBAR balance of an account', exam, pricePerCall: 50_000n, activationFee });
  expect(state).toBe('quoted');
  for (const [to, data] of [['building', {}], ['red_team', { round: 1, spec: SPEC }], ['exam', {}], ['bonded', {}]] as [State, object][]) {
    transition(foundryStore, id, to, meta(data));
  }
  return id;
}

const payment = (n = 1): Payment => ({ txId: `0.0.9@1.${String(n).padStart(9, '0')}`, payer: BUYER, amount: FEE });
const stateOf = (id: string) => loadService(foundryStore, id)!.state;
/** The failed attempts counted towards giving a cover up. */
const failures = (id: string) => uwStore.all(id).filter((e) => e.id.includes(':uw:fail:'));
/** Reserves and records the paid activation, as the gateway does before issue is called. */
async function paid(uw: Underwriter, id: string, p = payment()) {
  expect(await uw.reserve(loadService(foundryStore, id)!)).toBe(true);
  recordActivationPaid(foundryStore, FOUNDRY, id, p);
}
const actions = (store: EventStore, id?: string) =>
  store.all(id).map((e) => (e.data as { underwriting?: { action: string } }).underwriting?.action).filter(Boolean);

/** Reserves, records the paid activation and issues: what the gateway does. */
async function sell(uw: Underwriter, id: string, p = payment()) {
  expect(await uw.reserve(loadService(foundryStore, id)!)).toBe(true);
  recordActivationPaid(foundryStore, FOUNDRY, id, p);
  return uw.issue(id, p);
}

describe('underwriter', () => {
  it('quotes the premium the Foundry prices requests with', () => {
    const uw = makeUnderwriter(fakeChain());
    expect(uw.premiumFor(FEE)).toBe(PREMIUM);
    const id = bonded((fee) => uw.premiumFor(fee));
    const quoted = foundryStore.all(id).find((e) => e.to === 'quoted')!.data as { premium: string };
    expect(quoted.premium).toBe(PREMIUM.toString());
  });

  it('takes one premium, issues one cover to the payer and activates', async () => {
    const c = fakeChain();
    const uw = makeUnderwriter(c);
    const id = bonded();
    await sell(uw, id);

    expect(stateOf(id)).toBe('alive');
    expect(c.chain.transfers).toEqual([{ txId: expect.stringMatching(/^0\.0\.100@/), to: UW, amount: PREMIUM }]);
    expect(c.chain.issues).toEqual([
      { txId: expect.stringMatching(/^0\.0\.200@/), coverId: coverIdOf(id), beneficiary: BUYER_EVM, coverageUsdE8: COVERAGE, expiry: NOW / 1000 + COVER_TERM_S },
    ]);
    // One premium, internal, in both ledgers.
    const [paid] = foundryLedger.entries();
    expect(foundryLedger.entries()).toEqual([
      { txId: c.chain.transfers[0]!.txId, serviceId: id, direction: 'out', kind: 'premium', counterparty: UW, amount: PREMIUM, internal: true },
    ]);
    expect(uwLedger.entries()).toEqual([{ ...paid, direction: 'in', counterparty: FOUNDRY }]);
    expect(foundryLedger.books().internalCosts).toBe(PREMIUM);
    expect(uwLedger.books()).toMatchObject({ internalIn: PREMIUM, externalRevenue: 0n });
    // Decisions are the Underwriter's notes, never the Foundry's.
    expect(actions(uwStore, id)).toEqual(['reserve', 'premium', 'issue']);
    expect(actions(foundryStore)).toEqual([]);
    expect(uw.status(id)).toBe('issued');
    expect(uw.coverOf(id)).toEqual({
      coverId: coverIdOf(id), beneficiary: BUYER_EVM, coverageUsdE8: COVERAGE, expiry: NOW / 1000 + COVER_TERM_S,
      txId: c.chain.issues[0]!.txId, issuedAt: NOW,
    });
    expect(uw.pending()).toEqual([]);

    // Calling it again does nothing more.
    await uw.issue(id, payment());
    expect(c.chain.transfers).toHaveLength(1);
    expect(c.chain.issues).toHaveLength(1);
  });

  it('caps the cover and never promises more than the fee is worth', async () => {
    const c = fakeChain({ balance: 100n * E8 });
    const uw = makeUnderwriter(c);
    const id = bonded(undefined, 3n * E8);
    const terms = await uw.quote(loadService(foundryStore, id)!);
    expect(terms.coverTinybars).toBe(E8);
    expect(terms.coverageUsdE8).toBe(PRICE); // 1 HBAR at the price, below the 3 HBAR fee
  });

  it('reserves for only one of two services when the vault has room for one', async () => {
    const c = fakeChain({ balance: 2n * COLLATERAL - 1n });
    const uw = makeUnderwriter(c);
    const [a, b] = [bonded(), bonded()];
    expect(await uw.reserve(loadService(foundryStore, a)!)).toBe(true);
    expect(await uw.reserve(loadService(foundryStore, b)!)).toBe(false);
    expect(actions(uwStore, b)).toEqual(['refuse']);
    // An unpaid hold that is released frees the room.
    uw.release(a);
    expect(actions(uwStore, a)).toEqual(['reserve', 'release']);
    expect(await uw.reserve(loadService(foundryStore, b)!)).toBe(true);
  });

  it('refuses when two reservations race for the last room', async () => {
    const c = fakeChain({ balance: COLLATERAL });
    const uw = makeUnderwriter(c);
    const [a, b] = [bonded(), bonded()];
    const both = await Promise.all([uw.reserve(loadService(foundryStore, a)!), uw.reserve(loadService(foundryStore, b)!)]);
    expect(both.filter(Boolean)).toHaveLength(1);
  });

  it('keeps a paid reservation across a restart', async () => {
    const c = fakeChain({ balance: 2n * COLLATERAL - 1n });
    const [a, b] = [bonded(), bonded()];
    const first = makeUnderwriter(c);
    expect(await first.reserve(loadService(foundryStore, a)!)).toBe(true);
    recordActivationPaid(foundryStore, FOUNDRY, a, payment());
    // The process dies before the cover is issued.
    const second = makeUnderwriter(c);
    expect(second.status(a)).toBe('pending');
    expect(second.pending()).toEqual([{ serviceId: a, payment: payment() }]);
    expect(await second.reserve(loadService(foundryStore, b)!)).toBe(false);
    await second.issue(a, activationPaidOf(foundryStore, a)!);
    expect(stateOf(a)).toBe('alive');
  });

  it('counts a cover just issued while the vault read may not show it yet', async () => {
    const c = fakeChain({ balance: 2n * COLLATERAL - 1n });
    const uw = makeUnderwriter(c);
    const [a, b] = [bonded(), bonded()];
    await sell(uw, a);
    c.chain.state.required = 0n; // a mirror node that lags
    expect(await uw.reserve(loadService(foundryStore, b)!)).toBe(false);
  });

  it.each([
    ['a vault that cannot read its price', (c: ReturnType<typeof fakeChain>) => { c.chain.stale = true; }],
    ['a price older than an hour', (c: ReturnType<typeof fakeChain>) => { c.chain.state.updatedAt = NOW / 1000 - 3601; }],
    ['a zero price', (c: ReturnType<typeof fakeChain>) => { c.chain.state.priceE8 = 0n; }],
  ])('refuses on %s', async (_name, spoil) => {
    const c = fakeChain();
    spoil(c);
    const uw = makeUnderwriter(c);
    const id = bonded();
    expect(await uw.reserve(loadService(foundryStore, id)!)).toBe(false);
    expect(actions(uwStore, id)).toEqual(['refuse']);
  });

  it('pays no premium while the price is stale, and carries on once it is fresh', async () => {
    const c = fakeChain();
    const uw = makeUnderwriter(c);
    const id = bonded();
    expect(await uw.reserve(loadService(foundryStore, id)!)).toBe(true);
    recordActivationPaid(foundryStore, FOUNDRY, id, payment());
    c.chain.stale = true;
    await expect(uw.issue(id, payment())).rejects.toThrow(PriceUnavailable);
    expect(c.payPremium).not.toHaveBeenCalled();
    c.chain.stale = false;
    await uw.issue(id, payment());
    expect(stateOf(id)).toBe('alive');
  });

  it('resumes after a crash once the premium is sent, without paying it again', async () => {
    const c = fakeChain();
    const uw = makeUnderwriter(c);
    const id = bonded();
    c.chain.transferFault = 'throw-after';
    await expect(sell(uw, id)).rejects.toThrow('connection reset');
    expect(stateOf(id)).toBe('bonded');
    // A new process, on the same stores.
    await makeUnderwriter(c).issue(id, payment());
    expect(stateOf(id)).toBe('alive');
    expect(c.payPremium).toHaveBeenCalledTimes(1);
    expect(c.chain.issues).toHaveLength(1);
    expect(foundryLedger.entries()).toHaveLength(1);
    expect(uwLedger.entries()).toHaveLength(1);
  });

  it('resumes after a crash once the cover is sent, without issuing it again', async () => {
    const c = fakeChain();
    const uw = makeUnderwriter(c);
    const id = bonded();
    c.chain.issueFault = 'throw-after';
    await expect(sell(uw, id)).rejects.toThrow('connection reset');
    expect(stateOf(id)).toBe('bonded');
    expect(uw.status(id)).toBe('pending');
    await makeUnderwriter(c).issue(id, payment());
    expect(stateOf(id)).toBe('alive');
    expect(c.chain.issues).toHaveLength(1);
    expect(c.payPremium).toHaveBeenCalledTimes(1);
    expect(actions(uwStore, id)).toEqual(['reserve', 'premium', 'issue']);
  });

  it('waits for a lagging mirror node rather than paying again', async () => {
    const c = fakeChain();
    const uw = makeUnderwriter(c);
    const id = bonded();
    c.chain.transferFault = 'throw-after';
    await expect(sell(uw, id)).rejects.toThrow('connection reset');
    c.chain.lag = true;
    await expect(uw.issue(id, payment())).rejects.toThrow(NeedsReview);
    await expect(uw.issue(id, payment())).rejects.toThrow(NeedsReview);
    expect(c.payPremium).toHaveBeenCalledTimes(1);
    c.chain.lag = false;
    await uw.issue(id, payment());
    expect(stateOf(id)).toBe('alive');
    expect(c.payPremium).toHaveBeenCalledTimes(1);
  });

  it('sends a refused premium again under a new transaction id, once', async () => {
    const c = fakeChain();
    const uw = makeUnderwriter(c);
    const id = bonded();
    c.chain.transferFault = 'reject';
    await expect(sell(uw, id)).rejects.toThrow('refused');
    await uw.issue(id, payment());
    const [first, second] = c.payPremium.mock.calls.map(([txId]) => txId);
    expect(first).not.toBe(second);
    expect(c.chain.transfers).toEqual([{ txId: second, to: UW, amount: PREMIUM }]);
    expect(foundryLedger.entries().map((e) => e.txId)).toEqual([second]);
    expect(stateOf(id)).toBe('alive');
  });

  it('gives the cover up after repeated refusals, leaving the service bonded', async () => {
    const c = fakeChain();
    const uw = makeUnderwriter(c);
    const id = bonded();
    c.chain.issueFault = 'reject';
    await expect(sell(uw, id)).rejects.toThrow('refused');
    for (let n = 2; n < MAX_FAILURES; n++) await expect(uw.issue(id, payment())).rejects.toThrow('refused');
    await expect(uw.issue(id, payment())).rejects.toThrow(CoverAbandoned);
    expect(uw.status(id)).toBe('abandoned');
    expect(stateOf(id)).toBe('bonded');
    expect(uw.pending()).toEqual([]);
    expect(c.payPremium).toHaveBeenCalledTimes(1);
    expect(actions(uwStore, id).at(-1)).toBe('release');
    await uw.issue(id, payment());
    expect(c.payPremium).toHaveBeenCalledTimes(1);
  });

  it('waits, counting no failure, when the vault has no room at issue time', async () => {
    const c = fakeChain();
    const uw = makeUnderwriter(c);
    const id = bonded();
    expect(await uw.reserve(loadService(foundryStore, id)!)).toBe(true);
    recordActivationPaid(foundryStore, FOUNDRY, id, payment());
    const balance = c.chain.state.balance;
    c.chain.state.balance = COLLATERAL - 1n;
    for (let n = 0; n <= MAX_FAILURES; n++) await expect(uw.issue(id, payment())).rejects.toThrow(NoRoom);
    expect(c.payPremium).not.toHaveBeenCalled();
    expect(uw.status(id)).toBe('pending');
    c.chain.state.balance = balance;
    await uw.issue(id, payment());
    expect(stateOf(id)).toBe('alive');
  });

  it('lets a paid cover use room that later unpaid holds were given', async () => {
    const c = fakeChain({ balance: 2n * COLLATERAL });
    const uw = makeUnderwriter(c);
    const [a, b] = [bonded(), bonded()];
    expect(await uw.reserve(loadService(foundryStore, a)!)).toBe(true);
    expect(await uw.reserve(loadService(foundryStore, b)!)).toBe(true);
    recordActivationPaid(foundryStore, FOUNDRY, a, payment());
    c.chain.state.balance = COLLATERAL; // room for one now
    await uw.issue(a, payment());
    expect(stateOf(a)).toBe('alive');
  });

  it('does not count a cover twice when it is in the vault but its note was never written', async () => {
    const c = fakeChain({ balance: 2n * COLLATERAL });
    const uw = makeUnderwriter(c);
    const [a, b] = [bonded(), bonded()];
    expect(await uw.reserve(loadService(foundryStore, a)!)).toBe(true);
    expect(await uw.reserve(loadService(foundryStore, b)!)).toBe(true);
    recordActivationPaid(foundryStore, FOUNDRY, a, payment(1));
    recordActivationPaid(foundryStore, FOUNDRY, b, payment(2));
    c.chain.issueFault = 'throw-after';
    await expect(uw.issue(a, payment(1))).rejects.toThrow('connection reset');
    c.chain.state.required = COLLATERAL; // what the vault holds for a's cover
    await uw.issue(b, payment(2));
    expect(stateOf(b)).toBe('alive');
    expect(actions(uwStore).filter((x) => x === 'refuse')).toEqual([]);
  });

  it('never covers more than the fee is worth at issue, even after a failed read', async () => {
    const c = fakeChain();
    const uw = makeUnderwriter(c);
    const id = bonded();
    expect(await uw.reserve(loadService(foundryStore, id)!)).toBe(true);
    recordActivationPaid(foundryStore, FOUNDRY, id, payment());
    let reads = 0;
    // Once the premium is paid, every second state read fails.
    c.chain.onState = () => {
      if (c.payPremium.mock.calls.length > 0 && ++reads % 2 === 0) throw new Error('mirror node timeout');
    };
    await uw.issue(id, payment()).catch(() => {});
    c.chain.onState = undefined;
    c.chain.state.priceE8 = PRICE / 2n;
    await uw.issue(id, payment()).catch(() => {});
    await uw.issue(id, payment());
    expect(c.chain.issues).toHaveLength(1);
    expect(c.chain.issues[0]!.coverageUsdE8).toBeLessThanOrEqual((FEE * c.chain.issuePrices[0]!) / E8);
  });

  it('sends under a new id once an ambiguous send is found to have failed', async () => {
    const c = fakeChain();
    const uw = makeUnderwriter(c);
    const id = bonded();
    c.chain.transferFault = 'throw-before';
    await expect(sell(uw, id)).rejects.toThrow('before sending');
    const [first] = c.payPremium.mock.calls.map(([txId]) => txId);
    await expect(uw.issue(id, payment())).rejects.toThrow(NeedsReview);
    c.chain.txs.set(first!, 'failed'); // its validity window passed
    await uw.issue(id, payment());
    const second = c.payPremium.mock.calls[1]![0];
    expect(second).not.toBe(first);
    expect(c.chain.transfers).toEqual([{ txId: second, to: UW, amount: PREMIUM }]);
    expect(stateOf(id)).toBe('alive');
  });

  it('refuses before payment when the premium would exceed the fee', async () => {
    const c = fakeChain();
    const uw = makeUnderwriter(c);
    const [failing, id] = [bonded(), bonded()];
    for (let n = 0; n < 100; n++) {
      const data = { retest: { outcome: 'fail', evidence: `0x${'0'.repeat(64)}` } };
      uwStore.append({ id: randomUUID(), serviceId: failing, type: 'note', actor: 'examiner', inputHash: 'i', outputHash: 'o', cost: 0n, data });
    }
    expect((await uw.quote(loadService(foundryStore, id)!)).premium).toBeGreaterThan(FEE);
    expect(await uw.reserve(loadService(foundryStore, id)!)).toBe(false);
    expect(actions(uwStore, id)).toEqual(['refuse']);
  });

  it('issues the earlier of two paid covers when there is room for one, and the later waits', async () => {
    const c = fakeChain({ balance: 2n * COLLATERAL });
    const uw = makeUnderwriter(c);
    const [a, b] = [bonded(), bonded()];
    expect(await uw.reserve(loadService(foundryStore, a)!)).toBe(true);
    expect(await uw.reserve(loadService(foundryStore, b)!)).toBe(true);
    recordActivationPaid(foundryStore, FOUNDRY, a, payment(1));
    recordActivationPaid(foundryStore, FOUNDRY, b, payment(2));
    c.chain.state.balance = COLLATERAL; // room for one now
    await expect(uw.issue(b, payment(2))).rejects.toThrow(NoRoom);
    await uw.issue(a, payment(1));
    expect(stateOf(a)).toBe('alive');
    await expect(uw.issue(b, payment(2))).rejects.toThrow(NoRoom);
    expect(stateOf(b)).toBe('bonded');
    expect(c.payPremium).toHaveBeenCalledTimes(1);
  });

  it('waits rather than pay a premium above the activation fee', async () => {
    const c = fakeChain();
    const uw = makeUnderwriter(c);
    const [failing, id] = [bonded(), bonded()];
    expect(await uw.reserve(loadService(foundryStore, id)!)).toBe(true);
    recordActivationPaid(foundryStore, FOUNDRY, id, payment());
    for (let n = 0; n < 100; n++) {
      const data = { retest: { outcome: 'fail', evidence: `0x${'0'.repeat(64)}` } };
      uwStore.append({ id: randomUUID(), serviceId: failing, type: 'note', actor: 'examiner', inputHash: 'i', outputHash: 'o', cost: 0n, data });
    }
    await expect(uw.issue(id, payment())).rejects.toThrow(NoRoom);
    expect(c.payPremium).not.toHaveBeenCalled();
    expect(uw.status(id)).toBe('pending');
  });

  it('recovers an ambiguous cover send without waiting for a fresh price', async () => {
    const c = fakeChain();
    const uw = makeUnderwriter(c);
    const id = bonded();
    c.chain.issueFault = 'throw-after';
    await expect(sell(uw, id)).rejects.toThrow('connection reset');
    c.chain.covers.clear(); // the cover read lags behind the landed send
    c.chain.stale = true;
    await expect(uw.issue(id, payment())).rejects.toThrow(NeedsReview);
    c.chain.covers.set(coverIdOf(id), { beneficiary: BUYER_EVM, coverageUsdE8: COVERAGE, expiry: NOW / 1000 + COVER_TERM_S, status: 1 });
    await uw.issue(id, payment());
    expect(stateOf(id)).toBe('alive');
    expect(c.chain.issues).toHaveLength(1);
  });

  it('makes the issue transaction id only when the cover is sent, so a long wait for room does not expire it', async () => {
    let clock = NOW;
    const c = fakeChain();
    c.chain.nowS = () => Math.floor(clock / 1000);
    const ids = (account: string) => `${account}@${Math.floor(clock / 1000)}.${String(++txCount).padStart(9, '0')}`;
    const uw = makeUnderwriter(c, () => clock, ids);
    const id = bonded();
    await paid(uw, id);
    // Room for the premium, but none left by the time the cover would be sent.
    const balance = c.chain.state.balance;
    c.chain.onState = () => {
      if (c.payPremium.mock.calls.length > 0) c.chain.state.balance = COLLATERAL - 1n;
    };
    await expect(uw.issue(id, payment())).rejects.toThrow(NoRoom);
    expect(c.payPremium).toHaveBeenCalledTimes(1);
    expect(c.chain.issueCalls).toEqual([]);
    // Ten minutes later, far past the validity of an id made back then, the room is back.
    c.chain.onState = undefined;
    c.chain.state.balance = balance;
    clock += 10 * 60_000;
    await uw.issue(id, payment());
    expect(stateOf(id)).toBe('alive');
    expect(c.chain.issueCalls).toHaveLength(1);
    expect(c.chain.issueCalls[0]).toMatch(new RegExp(`^0\\.0\\.200@${Math.floor(clock / 1000)}\\.`));
    expect(failures(id)).toEqual([]);
  });

  it.each(['TRANSACTION_EXPIRED', 'INSUFFICIENT_PAYER_BALANCE'])('waits, counting no failure, when a cover send is refused with %s', async (status) => {
    const c = fakeChain();
    const uw = makeUnderwriter(c);
    const id = bonded();
    await paid(uw, id);
    c.chain.issueFault = 'status';
    c.chain.issueStatus = status;
    for (let n = 0; n <= MAX_FAILURES; n++) await expect(uw.issue(id, payment())).rejects.toThrow(RefusedForNow);
    expect(uw.status(id)).toBe('pending');
    expect(failures(id)).toEqual([]);
    // Each refused attempt went under its own id, once.
    expect(new Set(c.chain.issueCalls).size).toBe(MAX_FAILURES + 1);
    expect(c.chain.issueCalls).toHaveLength(MAX_FAILURES + 1);
    c.chain.issueFault = undefined;
    await uw.issue(id, payment());
    expect(stateOf(id)).toBe('alive');
    expect(c.chain.issues).toHaveLength(1);
    expect(c.payPremium).toHaveBeenCalledTimes(1);
  });

  it.each(['TRANSACTION_EXPIRED', 'INSUFFICIENT_PAYER_BALANCE'])('waits, counting no failure, when a premium is refused with %s', async (status) => {
    const c = fakeChain();
    const uw = makeUnderwriter(c);
    const id = bonded();
    await paid(uw, id);
    c.chain.transferStatus = status;
    for (let n = 0; n <= MAX_FAILURES; n++) await expect(uw.issue(id, payment())).rejects.toThrow(RefusedForNow);
    expect(uw.status(id)).toBe('pending');
    expect(failures(id)).toEqual([]);
    const sent = c.payPremium.mock.calls.map(([txId]) => txId);
    expect(new Set(sent).size).toBe(sent.length);
    c.chain.transferStatus = undefined;
    await uw.issue(id, payment());
    expect(stateOf(id)).toBe('alive');
    expect(c.chain.transfers).toHaveLength(1);
    expect(foundryLedger.entries()).toHaveLength(1);
  });

  it.each(['StalePrice', 'BadPrice', 'Undercollateralized'])('waits on a %s revert, sending nothing until its reason is read', async (reason) => {
    const c = fakeChain();
    const uw = makeUnderwriter(c);
    const id = bonded();
    await paid(uw, id);
    c.chain.issueFault = 'reject';
    c.chain.revertReason = reason;
    c.chain.revertLag = 2; // the mirror node does not show the result for two reads
    await expect(uw.issue(id, payment())).rejects.toThrow(RefusedForNow);
    await expect(uw.issue(id, payment())).rejects.toThrow(RefusedForNow);
    expect(c.chain.issueCalls).toHaveLength(1);
    // Once the reason shows, the refusal is a wait and the next attempt goes under a new id.
    for (let n = 0; n <= MAX_FAILURES; n++) await expect(uw.issue(id, payment())).rejects.toThrow(RefusedForNow);
    expect(uw.status(id)).toBe('pending');
    expect(failures(id)).toEqual([]);
    expect(new Set(c.chain.issueCalls).size).toBe(c.chain.issueCalls.length);
    c.chain.issueFault = undefined;
    await uw.issue(id, payment());
    expect(stateOf(id)).toBe('alive');
    expect(c.chain.issues).toHaveLength(1);
  });

  it('counts a revert as a failure once its reason has not shown for MAX_REASON_READS calls', async () => {
    const c = fakeChain();
    const uw = makeUnderwriter(c);
    const id = bonded();
    await paid(uw, id);
    c.chain.issueFault = 'reject';
    c.chain.revertReason = 'StalePrice';
    c.chain.revertLag = Number.MAX_SAFE_INTEGER;
    for (let n = 1; n < MAX_REASON_READS; n++) await expect(uw.issue(id, payment())).rejects.toThrow(RefusedForNow);
    expect(c.chain.issueCalls).toHaveLength(1);
    expect(failures(id)).toEqual([]);
    // The last read finds nothing either: counted, and a second attempt is sent.
    await expect(uw.issue(id, payment())).rejects.toThrow(RefusedForNow);
    expect(failures(id)).toHaveLength(1);
    expect(c.chain.issueCalls).toHaveLength(2);
  });

  it('reserves nothing while the vault defense refuses new cover, and says why', async () => {
    const c = fakeChain();
    let why: string | undefined = 'the vault is below its target buffer';
    const seen: VaultState[] = [];
    const uw = underwriter({
      store: uwStore, ledger: uwLedger, vaultLedger, outbox, vault: c.vault, payPremium: c.payPremium,
      foundryStore, foundryLedger, foundryId: FOUNDRY, underwriterId: UW, now: () => NOW, newTxId,
      defense: { refusal: (state) => (seen.push(state), why) },
    });
    const id = bonded();
    const service = loadService(foundryStore, id)!;
    expect(await uw.canReserve(service)).toBe(false);
    expect(await uw.reserve(service)).toBe(false);
    expect(seen[0]).toMatchObject({ balance: 10n * E8, required: 0n });
    expect(uwStore.all(id).map((e) => (e.data as { reason?: string }).reason)).toEqual(['the vault is below its target buffer']);
    why = undefined;
    expect(await uw.canReserve(service)).toBe(true);
    expect(await uw.reserve(service)).toBe(true);
  });

  it('runs one issue at a time for a service', async () => {
    const c = fakeChain();
    const uw = makeUnderwriter(c);
    const id = bonded();
    expect(await uw.reserve(loadService(foundryStore, id)!)).toBe(true);
    recordActivationPaid(foundryStore, FOUNDRY, id, payment());
    await Promise.all([uw.issue(id, payment()), uw.issue(id, payment())]);
    expect(c.payPremium).toHaveBeenCalledTimes(1);
    expect(c.chain.issues).toHaveLength(1);
  });

  it.each(['INSUFFICIENT_PAYER_BALANCE', 'INSUFFICIENT_ACCOUNT_BALANCE'])('waits on an empty wallet (%s) for as long as it lasts, never counting it as a failure', async (status) => {
    const c = fakeChain();
    const reports: string[] = [];
    const uw = makeUnderwriter(c, () => NOW, newTxId, { report: (m) => reports.push(m) });
    const id = bonded();
    await paid(uw, id);
    c.chain.transferStatus = status;
    for (let n = 1; n <= 3 * MAX_FAILURES; n++) {
      const error = await uw.issue(id, payment()).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RefusedForNow);
      expect((error as RefusedForNow).status).toBe(status);
    }
    expect(failures(id)).toEqual([]);
    expect(uw.status(id)).toBe('pending');
    // Reporting a wait is the worker's job, throttled there.
    expect(reports).toEqual([]);
    c.chain.transferStatus = undefined;
    await uw.issue(id, payment());
    expect(stateOf(id)).toBe('alive');
  });
});

describe('refund of an abandoned cover', () => {
  /** A cover given up after MAX_FAILURES reverted issues, its premium paid and its activation booked. */
  async function abandoned(c: ReturnType<typeof fakeChain>, uw: Underwriter): Promise<string> {
    const id = bonded();
    foundryLedger.record({ txId: payment().txId, serviceId: id, direction: 'in', kind: 'activation', counterparty: BUYER, amount: FEE });
    c.chain.issueFault = 'reject';
    await expect(sell(uw, id)).rejects.toThrow('refused');
    for (let n = 2; n < MAX_FAILURES; n++) await expect(uw.issue(id, payment())).rejects.toThrow('refused');
    await expect(uw.issue(id, payment())).rejects.toThrow(CoverAbandoned);
    c.chain.issueFault = undefined;
    return id;
  }
  const refunds = (c: ReturnType<typeof fakeChain>) => c.chain.transfers.filter((t) => t.to === BUYER);

  it('pays the activation fee back once, from the Foundry, and books it against revenue', async () => {
    const c = fakeChain();
    const uw = makeUnderwriter(c, () => NOW, newTxId, { refundActivation: c.payPremium });
    const id = await abandoned(c, uw);
    await uw.refund!(id);
    const [sent] = refunds(c);
    expect(refunds(c)).toEqual([{ txId: expect.stringMatching(/^0\.0\.100@/), to: BUYER, amount: FEE }]);
    expect(foundryLedger.entries().filter((e) => e.kind === 'refund')).toEqual([
      { txId: sent!.txId, serviceId: id, direction: 'out', kind: 'refund', counterparty: BUYER, amount: FEE, internal: false },
    ]);
    // The fee was given back, so it is no revenue; the premium paid for a cover never issued stays a cost.
    expect(foundryLedger.books()).toMatchObject({ externalRevenue: 0n, externalCosts: 0n, internalCosts: PREMIUM, netMargin: -PREMIUM });
    // Nothing of it is in the Underwriter's or the vault's ledger.
    expect(uwLedger.entries().map((e) => e.kind)).toEqual(['premium']);
    expect(vaultLedger.entries()).toEqual([]);
    expect(actions(uwStore, id).at(-1)).toBe('refund');
    expect(stateOf(id)).toBe('refunded');
    const moved = foundryStore.all(id).findLast((e) => e.to === 'refunded')!.data as Record<string, unknown>;
    expect(moved).toMatchObject({ reason: 'cover_abandoned', refundTxId: sent!.txId, failures: [expect.any(String)] });
    await uw.refund!(id);
    expect(refunds(c)).toHaveLength(1);
  });

  it('recovers a refund sent before a crash without sending it again', async () => {
    const c = fakeChain();
    const uw = makeUnderwriter(c, () => NOW, newTxId, { refundActivation: c.payPremium });
    const id = await abandoned(c, uw);
    c.chain.transferFault = 'throw-after';
    await expect(uw.refund!(id)).rejects.toThrow('connection reset');
    // A restart: a new underwriter on the same stores and outbox.
    const again = makeUnderwriter(c, () => NOW, newTxId, { refundActivation: c.payPremium });
    await again.refund!(id);
    expect(refunds(c)).toHaveLength(1);
    expect(foundryLedger.entries().filter((e) => e.kind === 'refund')).toHaveLength(1);
    expect(stateOf(id)).toBe('refunded');
  });

  it('waits on an unknown outcome, sending nothing more', async () => {
    const c = fakeChain();
    const uw = makeUnderwriter(c, () => NOW, newTxId, { refundActivation: c.payPremium });
    const id = await abandoned(c, uw);
    c.chain.transferFault = 'throw-before';
    await expect(uw.refund!(id)).rejects.toThrow('connection reset');
    await expect(makeUnderwriter(c, () => NOW, newTxId, { refundActivation: c.payPremium }).refund!(id)).rejects.toThrow(NeedsReview);
    expect(c.payPremium.mock.calls.filter(([, to]) => to === BUYER)).toHaveLength(1);
    expect(stateOf(id)).toBe('bonded');
  });

  it('sends a refused refund again under a new id, and gives up after MAX_FAILURES', async () => {
    const c = fakeChain();
    const reports: string[] = [];
    const uw = makeUnderwriter(c, () => NOW, newTxId, { refundActivation: c.payPremium, report: (m) => reports.push(m) });
    const id = await abandoned(c, uw);
    const tries = () => c.payPremium.mock.calls.filter(([, to]) => to === BUYER).map(([txId]) => txId);
    c.chain.transferStatus = 'INVALID_ACCOUNT_ID';
    for (let n = 1; n < MAX_FAILURES; n++) await expect(uw.refund!(id)).rejects.toThrow('INVALID_ACCOUNT_ID');
    expect(reports).toEqual([]);
    // The last refusal gives the refund up: reported, not thrown.
    await uw.refund!(id);
    expect(new Set(tries()).size).toBe(MAX_FAILURES);
    expect(reports.filter((m) => m.includes('refund'))).toHaveLength(1);
    // Given up: nothing more is sent, nothing more is reported.
    await uw.refund!(id);
    await uw.refund!(id);
    expect(tries()).toHaveLength(MAX_FAILURES);
    expect(reports.filter((m) => m.includes('refund'))).toHaveLength(1);
    expect(foundryLedger.entries().filter((e) => e.kind === 'refund')).toEqual([]);
    expect(stateOf(id)).toBe('bonded');
  });

  it.each(['INSUFFICIENT_PAYER_BALANCE', 'INSUFFICIENT_ACCOUNT_BALANCE'])('waits, counting nothing, while the Foundry cannot pay (%s), then refunds under a new id', async (status) => {
    const c = fakeChain();
    const uw = makeUnderwriter(c, () => NOW, newTxId, { refundActivation: c.payPremium });
    const id = await abandoned(c, uw);
    c.chain.transferStatus = status;
    for (let n = 1; n <= MAX_FAILURES + 1; n++) {
      const error = await uw.refund!(id).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RefusedForNow);
      expect((error as RefusedForNow).status).toBe(status);
      expect((error as RefusedForNow).message).toContain(status);
    }
    c.chain.transferStatus = undefined;
    await uw.refund!(id);
    expect(refunds(c)).toHaveLength(1);
    expect(stateOf(id)).toBe('refunded');
  });

  it('refunds nothing for a service the operator activated by hand', async () => {
    const c = fakeChain();
    const uw = makeUnderwriter(c, () => NOW, newTxId, { refundActivation: c.payPremium });
    const id = await abandoned(c, uw);
    transition(foundryStore, id, 'alive', meta());
    await uw.refund!(id);
    expect(refunds(c)).toEqual([]);
  });
});

// The activate route with an underwriter.
const EXAMINER = PrivateKey.generateECDSA();
let paidCount = 0;

/** A paywall that takes an x-pay header as a verified payment and settles it after an answer below 400. */
function fakePaywall(payer: string | null = BUYER, onVerified?: () => void) {
  const asked: bigint[] = [];
  const paywall = (amount: bigint): RequestHandler => (req, res, next) => {
    asked.push(amount);
    if (req.get('x-pay') === undefined) {
      res.status(402).json({ price: amount.toString() });
      return;
    }
    onVerified?.();
    const end = res.end;
    res.end = function (this: typeof res, ...args: unknown[]) {
      if (res.statusCode < 400) {
        const transaction = `0.0.9@2.${String(++paidCount).padStart(9, '0')}`;
        res.setHeader('PAYMENT-RESPONSE', encodePaymentResponseHeader({ success: true, transaction, network: 'hedera:testnet', ...(payer && { payer }) } as never));
      }
      return (end as (...a: unknown[]) => typeof res).apply(this, args);
    } as typeof res.end;
    next();
  };
  return { paywall, asked };
}

async function gateway(c: ReturnType<typeof fakeChain>, payer: string | null = BUYER, now = () => NOW, onVerified?: () => void) {
  const uw = makeUnderwriter(c);
  const fake = fakePaywall(payer, onVerified);
  const app = gatewayApp({
    store: foundryStore, ledger: foundryLedger, fetcher: async () => ({ balance: { balance: 5 } }), ask: async () => '', paywall: fake.paywall,
    foundryId: FOUNDRY, meterPrice: 100_000n, signer: signerFor(EXAMINER), underwriter: uw, now,
  });
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const send = async (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) => {
    const res = await fetch(url + path, {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as any };
  };
  const activate = (id: string, pay = true) => send('POST', `/requests/${id}/activate`, pay ? { 'x-pay': '1' } : {});
  return { uw, asked: fake.asked, send, activate };
}

const activations = () => foundryLedger.entries().filter((e) => e.kind === 'activation');

describe('activation with a warranty', () => {
  it('quotes new requests with the premium', async () => {
    const g = await gateway(fakeChain());
    const body = { need: 'the HBAR balance of an account', exam, pricePerCall: '50000', activationFee: FEE.toString() };
    const { json } = await g.send('POST', '/requests', {}, body);
    const quoted = foundryStore.all(json.id).find((e) => e.to === 'quoted')!.data as { premium: string };
    expect(quoted.premium).toBe(PREMIUM.toString());
    // What the cover is worth: the USD value of the fee, up to the cap, when it is issued.
    expect(json).toMatchObject({ coverTinybars: FEE.toString(), coverageCapTinybars: E8.toString(), coverage: expect.stringContaining('USD value') });
  });

  it('activates once the cover is on chain', async () => {
    const c = fakeChain();
    const g = await gateway(c);
    const id = bonded();
    const res = await g.activate(id);
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(stateOf(id)).toBe('alive'));
    expect(activations()).toHaveLength(1);
    expect(foundryLedger.entries().filter((e) => e.kind === 'premium')).toHaveLength(1);
    expect(c.chain.issues).toHaveLength(1);
    expect(c.chain.issues[0]!.beneficiary).toBe(BUYER_EVM);
    // A paid activation is never charged again.
    expect((await g.activate(id)).status).toBe(409);
    expect(g.asked).toEqual([FEE]);
  });

  it('stops selling calls at the expiry of the cover, not at the end of its grace', async () => {
    let clock = NOW;
    const g = await gateway(fakeChain(), BUYER, () => clock);
    const id = bonded();
    expect((await g.activate(id)).status).toBe(200);
    await vi.waitFor(() => expect(stateOf(id)).toBe('alive'));
    const call = () => g.send('GET', `/services/${id}?account=0.0.1001`, { 'x-pay': '1' });
    clock = (NOW / 1000 + COVER_TERM_S) * 1000 - 1;
    expect((await call()).status).toBe(200);
    expect(g.asked).toEqual([FEE, 50_000n]);
    clock += 1;
    const late = await call();
    expect(late.status).toBe(409);
    expect(late.json.error).toMatch(/expired/);
    expect(g.asked).toEqual([FEE, 50_000n]);
  });

  it('refuses the second buyer before payment when collateral covers only one', async () => {
    const c = fakeChain({ balance: 2n * COLLATERAL - 1n });
    const gate = Promise.withResolvers<void>();
    c.chain.transferFault = gate.promise;
    const g = await gateway(c);
    const [a, b] = [bonded(), bonded()];
    expect((await g.activate(a)).status).toBe(200);
    const second = await g.activate(b);
    expect(second.status).toBe(409);
    expect(second.json.error).toMatch(/collateral/);
    expect(g.asked).toEqual([FEE]);
    expect(activations().map((e) => e.serviceId)).toEqual([a]);
    // While the cover is pending the first service stays bonded and is not sold again.
    const again = await g.activate(a);
    expect(again).toMatchObject({ status: 409, json: { error: 'cover is being issued', state: 'bonded' } });
    expect(g.asked).toEqual([FEE]);
    gate.resolve();
    await vi.waitFor(() => expect(stateOf(a)).toBe('alive'));
  });

  it('refuses before payment when the price is stale', async () => {
    const c = fakeChain();
    c.chain.stale = true;
    const g = await gateway(c);
    const id = bonded();
    expect((await g.activate(id)).status).toBe(409);
    expect(g.asked).toEqual([]);
    expect(activations()).toEqual([]);
    // Refused before the paywall, by a check that holds nothing and writes no note.
    expect(uwStore.all()).toEqual([]);
  });

  it('answers an unpaid probe without reserving or writing a note', async () => {
    const c = fakeChain({ balance: COLLATERAL });
    const g = await gateway(c);
    const [a, b] = [bonded(), bonded()];
    expect((await g.activate(a, false)).status).toBe(402);
    expect(uwStore.all()).toEqual([]);
    expect((await g.activate(b)).status).toBe(200);
    await vi.waitFor(() => expect(stateOf(b)).toBe('alive'));
    // With no room, a probe is refused before the paywall, still without a note.
    const before = uwStore.all().length;
    expect((await g.activate(a, false)).status).toBe(409);
    expect(uwStore.all()).toHaveLength(before);
  });

  it('reserves nothing for a payment header the paywall does not verify', async () => {
    const g = await gateway(fakeChain());
    const id = bonded();
    for (const header of ['PAYMENT-SIGNATURE', 'X-PAYMENT']) {
      for (const junk of ['e30=', 'not base64 at all', 'x'.repeat(200)]) {
        expect((await g.send('POST', `/requests/${id}/activate`, { [header]: junk })).status).toBe(402);
      }
    }
    expect(uwStore.all()).toEqual([]);
    // A real buyer is not held back by them.
    expect((await g.activate(id)).status).toBe(200);
    await vi.waitFor(() => expect(stateOf(id)).toBe('alive'));
  });

  it('does not charge a verified payment when the room is gone by the time it would be reserved', async () => {
    const c = fakeChain();
    let take = true;
    // The room goes between the check before the paywall and the reservation after it.
    const g = await gateway(c, BUYER, () => NOW, () => {
      if (take) c.chain.state.balance = 0n;
    });
    const id = bonded();
    const res = await g.activate(id);
    expect(res).toMatchObject({ status: 409, json: { state: 'bonded' } });
    expect(res.json.error).toMatch(/collateral/);
    expect(activations()).toEqual([]);
    expect(activationPaidOf(foundryStore, id)).toBeUndefined();
    expect(actions(uwStore, id)).toEqual(['refuse']);
    // Once there is room again the same buyer can pay.
    take = false;
    c.chain.state.balance = 10n * E8;
    expect((await g.activate(id)).status).toBe(200);
    await vi.waitFor(() => expect(stateOf(id)).toBe('alive'));
    expect(activations()).toHaveLength(1);
  });

  it('does not charge twice when a settlement names no payer', async () => {
    const c = fakeChain();
    const g = await gateway(c, null);
    const id = bonded();
    expect((await g.activate(id)).status).toBe(200);
    const again = await g.activate(id);
    expect(again.status).toBe(409);
    expect(again.json.error).toMatch(/already paid/);
    expect(g.asked).toEqual([FEE]);
    expect(stateOf(id)).toBe('bonded');
  });

  it('does not charge again for an activation whose cover was given up', async () => {
    const c = fakeChain();
    c.chain.issueFault = 'reject';
    const g = await gateway(c);
    const id = bonded();
    expect((await g.activate(id)).status).toBe(200);
    await vi.waitFor(() => expect(uwStore.all(id).some((e) => e.id.includes(':uw:fail:issue:'))).toBe(true));
    for (let n = 2; n <= MAX_FAILURES; n++) await g.uw.issue(id, activationPaidOf(foundryStore, id)!).catch(() => {});
    expect(g.uw.status(id)).toBe('abandoned');
    const again = await g.activate(id);
    expect(again).toMatchObject({ status: 409, json: { state: 'bonded' } });
    expect(again.json.error).toMatch(/already paid/);
    expect(g.asked).toEqual([FEE]);
  });
});
