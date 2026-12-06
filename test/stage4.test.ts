import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventStore } from '../src/kernel/events.ts';
import { Outbox } from '../src/kernel/outbox.ts';
import { SubmitError } from '../src/ledger/hcs.ts';
import { Ledger } from '../src/ledger/ledger.ts';
import { openRequest, loadService } from '../src/foundry/pipeline.ts';
import { transition } from '../src/kernel/machine.ts';
import { hashOf } from '../src/kernel/events.ts';
import {
  MAX_FAILURES, recordActivationPaid, RefusedForNow, underwriter,
} from '../src/underwriter/agent.ts';
import {
  collateralRatioBps, computeCandidates, DEFAULT_GUARDRAILS, defendVault, fallbackChoice, shortfallFor,
} from '../src/underwriter/decisions.ts';
import { failureBps, ratioBps } from '../src/underwriter/policy.ts';
import { PRICE_SHOCK_SCENARIO, REPLAY_GUARDRAILS, replayComparison, type ReplayScenario } from '../src/underwriter/replay.ts';
import { checkSwapQuote, type SwapAdapter, type SwapQuote } from '../src/underwriter/swap.ts';
import type { Vault, VaultState } from '../src/vault/client.ts';
import { warrantyTick } from '../src/warranty/worker.ts';
import { breachSigner, type Hex } from '../src/vault/breach.ts';
import { PrivateKey } from '@hiero-ledger/sdk';

let dir: string;
const FOUNDRY = '0.0.100';
const UNDERWRITER = '0.0.200';
const BUYER = '0.0.300';
const VAULT_ID = '0.0.400';
const VAULT_EVM = '0x0000000000000000000000000000000000000400' as Hex;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brood-s4-'));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function stores() {
  const fStore = new EventStore(join(dir, 'f-events.db'));
  const fLedger = new Ledger(join(dir, 'f-ledger.db'), [FOUNDRY, UNDERWRITER, VAULT_ID]);
  const uStore = new EventStore(join(dir, 'u-events.db'));
  const uLedger = new Ledger(join(dir, 'u-ledger.db'), [FOUNDRY, UNDERWRITER, VAULT_ID]);
  const vLedger = new Ledger(join(dir, 'v-ledger.db'), [FOUNDRY, UNDERWRITER, VAULT_ID]);
  const outbox = new Outbox(join(dir, 'outbox.db'));
  return { fStore, fLedger, uStore, uLedger, vLedger, outbox };
}

function makeVault(stateRef: { state: VaultState }, opts: {
  owedAmount?: bigint;
  onClaim?: (beneficiary: Hex) => void;
  onDeposit?: (amount: bigint) => void;
} = {}): Vault {
  let owedVal = opts.owedAmount ?? 0n;
  return {
    vaultId: VAULT_ID,
    evmAddress: VAULT_EVM,
    async issue(txId) { return { txId }; },
    async payout(txId) { return { txId }; },
    async expire(txId) { return { txId }; },
    async deposit(txId, amount) {
      stateRef.state = { ...stateRef.state, balance: stateRef.state.balance + amount };
      opts.onDeposit?.(amount);
      return { txId };
    },
    async claimFor(txId, beneficiary) {
      owedVal = 0n;
      opts.onClaim?.(beneficiary);
      return { txId };
    },
    async owed() { return owedVal; },
    async cover() {
      return { beneficiary: '0x0000000000000000000000000000000000000300', coverageUsdE8: 0n, expiry: 0, status: 0 };
    },
    async state() { return stateRef.state; },
    async evmAddressOf() { return '0x0000000000000000000000000000000000000300'; },
    async txStatus() { return 'success'; },
    async payoutOf() { return { paid: 100n, credited: 0n }; },
    async revertOf() { return null; },
    async consensusTimeOf() { return Math.floor(Date.now() / 1000); },
  };
}

function createBondedService(fStore: EventStore): string {
  const { id } = openRequest(
    { store: fStore, foundryId: FOUNDRY, meterPrice: 100_000n, askLimit: {} as never, fetcher: {} as never, signer: {} as never, ask: async () => '' },
    {
      need: 'balance check',
      exam: {
        outputSchema: { account: 'string', balance: 'number' },
        rules: [],
        maxLatencyMs: 5000,
        visible: [{ params: { account: '0.0.3' }, expect: { account: '0.0.3' } }],
        hiddenHash: 'a'.repeat(64),
      },
      pricePerCall: 50_000n,
      activationFee: 1_000_000n,
    },
  );
  const meta = (data: unknown) => ({ id: `${id}:${Math.random()}`, actor: FOUNDRY, inputHash: hashOf(data), outputHash: hashOf(data), cost: 0n, data });
  transition(fStore, id, 'building', meta({}));
  transition(fStore, id, 'red_team', meta({ spec: { kind: 'map', source: 'mirror.account', fields: { account: '/account', balance: '/balance/balance' } } }));
  transition(fStore, id, 'exam', meta({}));
  transition(fStore, id, 'bonded', meta({}));
  return id;
}

describe('smaller known gaps', () => {
  it('waits on an empty wallet (INSUFFICIENT_PAYER_BALANCE) without giving the cover up or refunding', async () => {
    const s = stores();
    const id = createBondedService(s.fStore);
    const warnings: string[] = [];
    const refunds: { to: string; amount: bigint }[] = [];
    const stateRef = { state: { balance: 50_000_000n, required: 0n, priceE8: 5_000_000n, updatedAt: Math.floor(Date.now() / 1000) } };
    const vault = makeVault(stateRef);
    let seq = 0;

    const uw = underwriter({
      store: s.uStore,
      ledger: s.uLedger,
      vaultLedger: s.vLedger,
      outbox: s.outbox,
      vault,
      payPremium: async () => {
        throw new SubmitError('transfer failed: INSUFFICIENT_PAYER_BALANCE', true, 'INSUFFICIENT_PAYER_BALANCE');
      },
      refundActivation: async (_txId, to, amount) => {
        refunds.push({ to, amount });
      },
      foundryStore: s.fStore,
      foundryLedger: s.fLedger,
      foundryId: FOUNDRY,
      underwriterId: UNDERWRITER,
      newTxId: (acc) => `${acc}@1700000000.${String(++seq).padStart(9, '0')}`,
      report: (m) => warnings.push(m),
    });

    const payment = { txId: `${BUYER}@1700000000.000000001`, payer: BUYER, amount: 1_000_000n };
    recordActivationPaid(s.fStore, FOUNDRY, id, payment);

    // However long the wallet stays empty, each attempt is a wait: never a failure, so never abandoned.
    for (let i = 0; i < 3 * MAX_FAILURES; i++) await expect(uw.issue(id, payment)).rejects.toThrow(RefusedForNow);
    expect(uw.status(id)).toBe('pending');
    await uw.refund!(id);
    expect(refunds).toEqual([]);
    expect(loadService(s.fStore, id)?.state).toBe('bonded');
    // The worker, not the underwriter, reports a long wait (test/warranty.test.ts).
    expect(warnings).toEqual([]);
  });

  it('claims credited payouts held in the contract via claimFor', async () => {
    const s = stores();
    const id = createBondedService(s.fStore);
    const claimed: Hex[] = [];
    const stateRef = { state: { balance: 50_000_000n, required: 0n, priceE8: 5_000_000n, updatedAt: Math.floor(Date.now() / 1000) } };
    const vault = makeVault(stateRef, { owedAmount: 400_000n, onClaim: (b) => claimed.push(b) });
    let seq = 0;

    const uw = underwriter({
      store: s.uStore,
      ledger: s.uLedger,
      vaultLedger: s.vLedger,
      outbox: s.outbox,
      vault,
      payPremium: async () => {},
      foundryStore: s.fStore,
      foundryLedger: s.fLedger,
      foundryId: FOUNDRY,
      underwriterId: UNDERWRITER,
      newTxId: (acc) => `${acc}@1700000000.${String(++seq).padStart(9, '0')}`,
    });
    const payment = { txId: `${BUYER}@1700000000.000000001`, payer: BUYER, amount: 1_000_000n };
    recordActivationPaid(s.fStore, FOUNDRY, id, payment);
    await uw.issue(id, payment);

    // Move to settled and record a payout note with credited > 0.
    transition(s.fStore, id, 'quarantined', { id: `${id}:q`, actor: FOUNDRY, inputHash: 'a', outputHash: 'b', cost: 0n, data: {} });
    transition(s.fStore, id, 'settled', { id: `${id}:s`, actor: FOUNDRY, inputHash: 'a', outputHash: 'b', cost: 0n, data: {} });
    s.uStore.append({
      id: `${id}:wr:payout:1`,
      serviceId: id,
      type: 'note',
      actor: UNDERWRITER,
      inputHash: 'a',
      outputHash: 'b',
      cost: 0n,
      data: { paid: '400000', sent: '0', credited: '400000', at: Date.now() },
    });

    await warrantyTick({
      foundryStore: s.fStore,
      foundryId: FOUNDRY,
      store: s.uStore,
      underwriterId: UNDERWRITER,
      underwriter: uw,
      vault,
      vaultLedger: s.vLedger,
      outbox: s.outbox,
      fetcher: async () => ({}),
      mirrorFetch: fetch,
      breachSigner: breachSigner(PrivateKey.generateECDSA()),
      newTxId: (acc) => `${acc}@1700000000.${String(++seq).padStart(9, '0')}`,
    });

    expect(claimed).toEqual(['0x0000000000000000000000000000000000000300']);
    expect(loadService(s.fStore, id)?.state).toBe('retired');
    expect(s.vLedger.entries().some((e) => e.kind === 'payout' && e.amount === 400_000n)).toBe(true);
  });
});

describe('stage 4: underwriter decisions, optional swap, and replay', () => {
  it('computes shortfall, enforces swap slippage/depth guardrails, and deposits top-up', async () => {
    const s = stores();
    const deposited: bigint[] = [];
    const nowSec = Math.floor(Date.now() / 1000);
    const stateRef = { state: { balance: 8_000_000n, required: 10_000_000n, priceE8: 5_000_000n, updatedAt: nowSec } };
    const vault = makeVault(stateRef, { onDeposit: (a) => deposited.push(a) });

    // Thin pool swap should be rejected by guardrails and fall back to top_up.
    const thinSwap: SwapAdapter = {
      async quote(amountIn): Promise<SwapQuote> {
        return {
          routerId: '0.0.1414040',
          amountIn,
          expectedOutTinybars: amountIn,
          minOutTinybars: amountIn,
          slippageBps: 50,
          poolDepthTinybars: 100_000n, // too shallow
        };
      },
      async execute() { throw new Error('must not execute thin swap'); },
    };

    expect(shortfallFor(stateRef.state, 12_000)).toBe(4_000_000n);
    const { candidates, skippedSwapReason } = await computeCandidates({
      state: stateRef.state,
      reserveTinybars: 10_000_000n,
      dailySpentTinybars: 0n,
      guardrails: DEFAULT_GUARDRAILS,
      swap: thinSwap,
    });
    expect(skippedSwapReason).toContain('pool depth');
    expect(candidates.some((c) => c.kind === 'swap')).toBe(false);
    expect(candidates.some((c) => c.kind === 'top_up' && c.depositTinybars === 4_000_000n)).toBe(true);

    const decision = await defendVault({
      store: s.uStore,
      ledger: s.uLedger,
      vaultLedger: s.vLedger,
      outbox: s.outbox,
      vault,
      underwriterId: UNDERWRITER,
      availableReserve: () => 10_000_000n,
      swap: thinSwap,
      askModel: async () => '{"choice":"top_up","reason":"direct top-up restores 120% buffer"}',
      newTxId: (acc) => `${acc}@1700000000.000000001`,
    });

    expect(decision.kind).toBe('top_up');
    expect(decision.chosenBy).toBe('model');
    expect(decision.depositTinybars).toBe(4_000_000n);
    expect(decision.resultingRatioBps).toBe(12_000);
    expect(deposited).toEqual([4_000_000n]);
    expect(s.uLedger.books().deposited).toBe(4_000_000n);
  });

  it('rejects invalid model choices, blocks on stale oracle, and validates swap guardrails', async () => {
    const s = stores();
    const staleState: VaultState = { balance: 5_000_000n, required: 10_000_000n, priceE8: 5_000_000n, updatedAt: 1000 };
    const vault = makeVault({ state: staleState });

    const blocked = await defendVault({
      store: s.uStore,
      ledger: s.uLedger,
      vaultLedger: s.vLedger,
      outbox: s.outbox,
      vault,
      underwriterId: UNDERWRITER,
      availableReserve: () => 10_000_000n,
      now: () => 10_000_000_000,
    });
    expect(blocked.kind).toBe('halt');
    expect(blocked.halted).toBe(true);
    expect(blocked.depositTinybars).toBe(0n);

    expect(checkSwapQuote(null, { maxSlippageBps: 200, minPoolDepthTinybars: 1000n })).toBe('no swap route available');
    expect(collateralRatioBps(12_000_000n, 10_000_000n)).toBe(12_000);
    expect(fallbackChoice([{ id: 'hold', kind: 'hold', depositTinybars: 0n, resultingRatioBps: 12000, note: '' }], 0n).id).toBe('hold');
  });

  it('runs the price-drop replay against the fixed-rule baseline, judging both by one rule', async () => {
    const cmp = await replayComparison(PRICE_SHOCK_SCENARIO);
    expect(cmp.scenario).toBe(PRICE_SHOCK_SCENARIO.name);
    // Same vault, reserve and requests on both sides.
    expect(cmp.agent.coversRequested).toBe(PRICE_SHOCK_SCENARIO.steps.length);
    expect(cmp.baseline.coversRequested).toBe(cmp.agent.coversRequested);
    for (const m of [cmp.agent, cmp.baseline]) expect(m.coversSold + m.coversRefused).toBe(m.coversRequested);
    // Pinned numbers under the fixed 15_000 bps rule.
    expect(cmp.agent).toMatchObject({ breaches: 0, underfundedSteps: 0, coversSold: 1, coversRefused: 5, minCollateralRatioBps: 14_545, capitalUsed: 0n });
    expect(cmp.baseline).toMatchObject({ breaches: 2, underfundedSteps: 0, coversSold: 3, coversRefused: 3, minCollateralRatioBps: 7_927, capitalUsed: 3_262_500n });
    expect(cmp.verdicts).toMatchObject({ breaches: 'agent', coversSold: 'baseline', premiumsEarned: 'baseline' });
    expect(cmp.agentBeatBaseline).toBe(true);
    expect(cmp.summary).toContain('Simulated');
    // Caution is not free: the summary says where the baseline did better.
    expect(cmp.summary).toContain('covers sold (more is better): agent 1, baseline 3 (baseline better)');
  });

  it('counts a breach by the fixed contract ratio for both sides, not by the agent\'s own larger ratio', async () => {
    // Balance 5_000_000 against cover worth exactly 15_000 bps at t1: no breach under the contract rule. The agent's own
    // dynamic ratio at t1 is far above that, so judging the agent by its own ratio would have called it a breach.
    const scenario: ReplayScenario = {
      name: 'own-ratio trap',
      initialVaultTinybars: 5_000_000n,
      initialReserveTinybars: 0n,
      steps: [
        { label: 't0', priceE8: 5_500_000n, newCoverTinybars: 3_000_000n, passes: 3, fails: 0 },
        { label: 't1', priceE8: 4_950_000n, newCoverTinybars: 1_000_000n, passes: 0, fails: 0 },
      ],
    };
    expect(ratioBps({ prices: [5_500_000n, 4_950_000n], failureBps: failureBps({ passes: 3, fails: 0 }) })).toBeGreaterThan(16_000);
    const cmp = await replayComparison(scenario);
    expect(cmp.agent.breaches).toBe(0);
    expect(cmp.baseline.breaches).toBe(0);
    // Below the contract rule at a deeper drop, both are counted the same way.
    const deeper = await replayComparison({ ...scenario, steps: [scenario.steps[0]!, { ...scenario.steps[1]!, priceE8: 4_400_000n }] });
    expect(deeper.agent.breaches).toBe(1);
    expect(deeper.baseline.breaches).toBe(1);
  });

  it('reports an agent loss when the agent breaches more than the baseline', async () => {
    // The agent is held to a 1-tinybar action cap and cannot top up; the baseline tops up after its first breach.
    const scenario: ReplayScenario = {
      name: 'agent cannot top up',
      initialVaultTinybars: 5_000_000n,
      initialReserveTinybars: 20_000_000n,
      guardrails: { ...REPLAY_GUARDRAILS, maxActionTinybars: 1n },
      steps: [
        { label: 't0', priceE8: 5_500_000n, newCoverTinybars: 3_000_000n, passes: 3, fails: 0 },
        { label: 't1', priceE8: 2_750_000n, newCoverTinybars: 0n, passes: 0, fails: 0 },
        { label: 't2', priceE8: 2_750_000n, newCoverTinybars: 0n, passes: 0, fails: 0 },
      ],
    };
    const cmp = await replayComparison(scenario);
    expect(cmp.agent.breaches).toBeGreaterThan(cmp.baseline.breaches);
    expect(cmp.verdicts.breaches).toBe('baseline');
    expect(cmp.agentBeatBaseline).toBe(false);
    expect(cmp.summary).toContain('the baseline did better than the agent');
    expect(cmp.summary).toContain('(baseline better)');
    expect(cmp.summary).not.toContain('agent did better');
  });
});
