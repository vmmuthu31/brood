// Proof of smartness: replays identical price and failure histories through the Underwriter agent
// and a fixed-rule baseline, reporting breaches, capital used, premiums earned, and min collateral
// ratio. Published honestly even if the agent loses.
import {
  collateralRatioBps, computeCandidates, fallbackChoice, type Guardrails, shortfallFor,
} from './decisions.ts';
import { failureBps, premiumOf, ratioBps } from './policy.ts';
import type { SwapAdapter } from './swap.ts';

const BPS = 10_000n;
const E8 = 100_000_000n;
const ceilDiv = (n: bigint, d: bigint): bigint => (n + d - 1n) / d;

export interface ReplayStep {
  label: string;
  priceE8: bigint;
  /** New cover requested at this step (in tinybars at current price). */
  newCoverTinybars: bigint;
  /** Retest passes/fails observed at this step. */
  passes: number;
  fails: number;
}

export interface ReplayScenario {
  name: string;
  initialVaultTinybars: bigint;
  initialReserveTinybars: bigint;
  steps: ReplayStep[];
  guardrails?: Guardrails;
  swap?: SwapAdapter;
}

export interface ReplayMetrics {
  mode: 'agent' | 'baseline';
  /** Number of steps where vault balance < required collateral at the step's price. */
  breaches: number;
  haltedTicks: number;
  capitalUsed: bigint;
  premiumsEarned: bigint;
  actionsTaken: number;
  minCollateralRatioBps: number;
  finalVaultTinybars: bigint;
  finalReserveTinybars: bigint;
}

export interface ReplayComparison {
  scenario: string;
  agent: ReplayMetrics;
  baseline: ReplayMetrics;
  agentBeatBaseline: boolean;
  summary: string;
}

export const PRICE_SHOCK_SCENARIO: ReplayScenario = {
  name: 'HBAR -45% price shock with retest failures',
  initialVaultTinybars: 12_000_000n,
  initialReserveTinybars: 15_000_000n,
  steps: [
    { label: 't0: calm', priceE8: 5_500_000n, newCoverTinybars: 3_000_000n, passes: 3, fails: 0 },
    { label: 't1: dip -15%', priceE8: 4_675_000n, newCoverTinybars: 3_000_000n, passes: 2, fails: 0 },
    { label: 't2: drop -30%', priceE8: 3_850_000n, newCoverTinybars: 2_000_000n, passes: 1, fails: 1 },
    { label: 't3: shock -45%', priceE8: 3_025_000n, newCoverTinybars: 2_000_000n, passes: 1, fails: 1 },
    { label: 't4: trough', priceE8: 3_000_000n, newCoverTinybars: 1_000_000n, passes: 2, fails: 0 },
    { label: 't5: rebound', priceE8: 4_200_000n, newCoverTinybars: 2_000_000n, passes: 3, fails: 0 },
  ],
};

/**
 * The replay's own guardrails, pinned so its published numbers do not change when the app's defaults do. They
 * are the defaults the replay was first run with, sized to its small scenario amounts.
 */
export const REPLAY_GUARDRAILS: Guardrails = {
  targetBufferBps: 12_000,
  maxActionTinybars: 5_000_000n,
  dailyCapTinybars: 20_000_000n,
  maxSlippageBps: 200,
  minPoolDepthTinybars: 500_000_000n,
};

async function runSingle(mode: 'agent' | 'baseline', scenario: ReplayScenario): Promise<ReplayMetrics> {
  const guardrails = scenario.guardrails ?? REPLAY_GUARDRAILS;
  let balance = scenario.initialVaultTinybars;
  let reserve = scenario.initialReserveTinybars;
  let totalCoverageUsdE8 = 0n;
  let passes = 0;
  let fails = 0;
  const prices: bigint[] = [];

  let breaches = 0;
  let haltedTicks = 0;
  let capitalUsed = 0n;
  let premiumsEarned = 0n;
  let actionsTaken = 0;
  let minRatio = 100_000;

  for (const step of scenario.steps) {
    prices.push(step.priceE8);
    passes += step.passes;
    fails += step.fails;

    const failBps = mode === 'agent' ? failureBps({ passes, fails }) : 500; // baseline assumes static 5%
    const reqRatioBps = mode === 'agent' ? ratioBps({ prices, failureBps: failBps }) : 15_000;

    // Required collateral for existing USD coverage at the new price.
    const requiredFor = (usdE8: bigint) => (usdE8 === 0n ? 0n : ceilDiv(usdE8 * E8 * BigInt(reqRatioBps), step.priceE8 * BPS));
    let required = requiredFor(totalCoverageUsdE8);
    const ratioBefore = collateralRatioBps(balance, required);
    if (ratioBefore < minRatio) minRatio = ratioBefore;
    if (required > 0n && balance < required) breaches++;

    if (mode === 'agent') {
      const state = { balance, required, priceE8: step.priceE8, updatedAt: 1_000_000 };
      const { candidates, shortfall } = await computeCandidates({
        state,
        reserveTinybars: reserve,
        dailySpentTinybars: 0n,
        guardrails,
        swap: scenario.swap,
      });
      if (shortfall > 0n) {
        const picked = fallbackChoice(candidates, shortfall);
        const action = candidates.find((c) => c.id === picked.id)!;
        if ((action.kind === 'top_up' || action.kind === 'swap') && action.depositTinybars > 0n) {
          const spent = action.depositTinybars <= reserve ? action.depositTinybars : reserve;
          reserve -= spent;
          balance += spent;
          capitalUsed += spent;
          actionsTaken++;
        } else if (action.kind === 'halt' || action.kind === 'request_human') {
          haltedTicks++;
          actionsTaken++;
        }
      }
      // Agent only issues new cover if not halted and vault has room at dynamic ratio.
      const newUsdE8 = (step.newCoverTinybars * step.priceE8) / E8;
      const nextRequired = requiredFor(totalCoverageUsdE8 + newUsdE8);
      if (shortfallFor({ balance, required: nextRequired, priceE8: step.priceE8, updatedAt: 1_000_000 }, 10_000) === 0n) {
        totalCoverageUsdE8 += newUsdE8;
        const prem = premiumOf({ coverage: step.newCoverTinybars, failureBps: failBps, ratioBps: reqRatioBps });
        premiumsEarned += prem;
        reserve += prem;
        required = nextRequired;
      } else {
        haltedTicks++;
      }
    } else {
      // Fixed-rule baseline: only tops up reactively if already breached (< 100% of required), and always issues cover if balance >= required.
      if (required > 0n && balance < required) {
        const deficit = required - balance;
        const topUp = deficit <= reserve ? deficit : reserve;
        if (topUp > 0n) {
          reserve -= topUp;
          balance += topUp;
          capitalUsed += topUp;
          actionsTaken++;
        }
      }
      const newUsdE8 = (step.newCoverTinybars * step.priceE8) / E8;
      const nextRequired = requiredFor(totalCoverageUsdE8 + newUsdE8);
      if (balance >= nextRequired) {
        totalCoverageUsdE8 += newUsdE8;
        const prem = premiumOf({ coverage: step.newCoverTinybars, failureBps: failBps, ratioBps: reqRatioBps });
        premiumsEarned += prem;
        reserve += prem;
        required = nextRequired;
      } else {
        haltedTicks++;
      }
    }

    const ratioAfter = collateralRatioBps(balance, required);
    if (ratioAfter < minRatio) minRatio = ratioAfter;
  }

  return {
    mode,
    breaches,
    haltedTicks,
    capitalUsed,
    premiumsEarned,
    actionsTaken,
    minCollateralRatioBps: minRatio,
    finalVaultTinybars: balance,
    finalReserveTinybars: reserve,
  };
}

/** Replays a price/failure scenario through both the Underwriter agent and a fixed-rule baseline. */
export async function replayComparison(scenario: ReplayScenario = PRICE_SHOCK_SCENARIO): Promise<ReplayComparison> {
  const [agent, baseline] = await Promise.all([
    runSingle('agent', scenario),
    runSingle('baseline', scenario),
  ]);
  const agentBeatBaseline =
    agent.breaches < baseline.breaches ||
    (agent.breaches === baseline.breaches && agent.minCollateralRatioBps > baseline.minCollateralRatioBps);
  const summary = agentBeatBaseline
    ? `Agent beat baseline: ${agent.breaches} vs ${baseline.breaches} breaches, min ratio ${agent.minCollateralRatioBps} vs ${baseline.minCollateralRatioBps} bps.`
    : `Baseline matched or beat agent: ${agent.breaches} vs ${baseline.breaches} breaches, min ratio ${agent.minCollateralRatioBps} vs ${baseline.minCollateralRatioBps} bps.`;
  return { scenario: scenario.name, agent, baseline, agentBeatBaseline, summary };
}
