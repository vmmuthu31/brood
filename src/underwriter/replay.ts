// Proof of smartness: replays identical price and failure histories through the Underwriter agent
// and a fixed-rule baseline, reporting breaches, capital used, premiums earned, and min collateral
// ratio. Published honestly even if the agent loses.
import {
  collateralRatioBps, computeCandidates, fallbackChoice, type Guardrails, shortfallFor,
} from './decisions.ts';
import { failureBps, premiumOf, ratioBps } from './policy.ts';
import type { SwapAdapter } from './swap.ts';
import { VAULT_MIN_RATIO_BPS } from '../vault/deploy.ts';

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
  /**
   * Steps where the vault balance was below the vault contract's required collateral (the fixed VAULT_MIN_RATIO_BPS)
   * for the cover sold so far at that step's price, measured before the step's action. The same rule for both sides.
   */
  breaches: number;
  /** Steps where the balance was below 100% of the value of the cover sold so far at that price (same timing). */
  underfundedSteps: number;
  /** Steps where the side halted or asked for a human (the agent only). */
  haltedTicks: number;
  coversRequested: number;
  coversSold: number;
  /** Requested covers not sold: the side could not or would not hold enough collateral. */
  coversRefused: number;
  coveredTinybars: bigint;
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
  /** Per metric, who did better: 'agent', 'baseline' or 'equal'. */
  verdicts: Record<ReplayMetricName, ReplayVerdict>;
  summary: string;
}

export type ReplayVerdict = 'agent' | 'baseline' | 'equal';
export type ReplayMetricName =
  | 'breaches' | 'underfundedSteps' | 'minCollateralRatioBps' | 'coversSold' | 'capitalUsed' | 'premiumsEarned';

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
  let underfundedSteps = 0;
  let haltedTicks = 0;
  let coversSold = 0;
  let coversRefused = 0;
  let coveredTinybars = 0n;
  let capitalUsed = 0n;
  let premiumsEarned = 0n;
  let actionsTaken = 0;
  let minRatio = 100_000;

  // The one breach rule, from the vault contract: collateral for cover at the step's price at the fixed minimum ratio.
  const requiredAt = (usdE8: bigint, priceE8: bigint, bps: number) =>
    usdE8 === 0n ? 0n : ceilDiv(usdE8 * E8 * BigInt(bps), priceE8 * BPS);

  for (const step of scenario.steps) {
    prices.push(step.priceE8);
    passes += step.passes;
    fails += step.fails;

    // Pricing differs by side (that is what is being tested); judging does not.
    const failBps = mode === 'agent' ? failureBps({ passes, fails }) : 500; // baseline assumes static 5%
    const pricingRatioBps = mode === 'agent' ? ratioBps({ prices, failureBps: failBps }) : VAULT_MIN_RATIO_BPS;

    let required = requiredAt(totalCoverageUsdE8, step.priceE8, VAULT_MIN_RATIO_BPS);
    const ratioBefore = collateralRatioBps(balance, required);
    if (ratioBefore < minRatio) minRatio = ratioBefore;
    if (required > 0n && balance < required) breaches++;
    if (balance < requiredAt(totalCoverageUsdE8, step.priceE8, 10_000)) underfundedSteps++;

    let halted = false;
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
          halted = true;
          actionsTaken++;
        }
      }
    } else if (required > 0n && balance < required) {
      // Fixed-rule baseline: tops up only after a breach, back to the minimum, from the whole reserve.
      const deficit = required - balance;
      const topUp = deficit <= reserve ? deficit : reserve;
      if (topUp > 0n) {
        reserve -= topUp;
        balance += topUp;
        capitalUsed += topUp;
        actionsTaken++;
      }
    }

    // A new cover is sold only if the vault, after this step's action, holds the side's own required collateral for
    // it (the agent's dynamic ratio, the baseline's fixed one) and the side is not halted.
    const newUsdE8 = (step.newCoverTinybars * step.priceE8) / E8;
    const nextOwnRequired = requiredAt(totalCoverageUsdE8 + newUsdE8, step.priceE8, pricingRatioBps);
    const nextFixedRequired = requiredAt(totalCoverageUsdE8 + newUsdE8, step.priceE8, VAULT_MIN_RATIO_BPS);
    if (!halted && balance >= nextOwnRequired && balance >= nextFixedRequired) {
      totalCoverageUsdE8 += newUsdE8;
      coversSold++;
      coveredTinybars += step.newCoverTinybars;
      const prem = premiumOf({ coverage: step.newCoverTinybars, failureBps: failBps, ratioBps: pricingRatioBps });
      premiumsEarned += prem;
      reserve += prem;
      required = nextFixedRequired;
    } else {
      coversRefused++;
    }

    const ratioAfter = collateralRatioBps(balance, required);
    if (ratioAfter < minRatio) minRatio = ratioAfter;
  }

  return {
    mode,
    breaches,
    underfundedSteps,
    haltedTicks,
    coversRequested: scenario.steps.length,
    coversSold,
    coversRefused,
    coveredTinybars,
    capitalUsed,
    premiumsEarned,
    actionsTaken,
    minCollateralRatioBps: minRatio,
    finalVaultTinybars: balance,
    finalReserveTinybars: reserve,
  };
}

const compare = (agent: number | bigint, baseline: number | bigint, higherIsBetter: boolean): ReplayVerdict => {
  if (agent === baseline) return 'equal';
  return (agent > baseline) === higherIsBetter ? 'agent' : 'baseline';
};

const LABELS: Record<ReplayMetricName, string> = {
  breaches: 'breaches (fewer is better)',
  underfundedSteps: 'steps below 100% of coverage value (fewer is better)',
  minCollateralRatioBps: 'minimum collateral ratio (higher is better)',
  coversSold: 'covers sold (more is better)',
  capitalUsed: 'capital used (less is better)',
  premiumsEarned: 'premiums earned (more is better)',
};

/** Replays a price/failure scenario through both the Underwriter agent and a fixed-rule baseline. */
export async function replayComparison(scenario: ReplayScenario = PRICE_SHOCK_SCENARIO): Promise<ReplayComparison> {
  const [agent, baseline] = await Promise.all([
    runSingle('agent', scenario),
    runSingle('baseline', scenario),
  ]);
  const verdicts: Record<ReplayMetricName, ReplayVerdict> = {
    breaches: compare(agent.breaches, baseline.breaches, false),
    underfundedSteps: compare(agent.underfundedSteps, baseline.underfundedSteps, false),
    minCollateralRatioBps: compare(agent.minCollateralRatioBps, baseline.minCollateralRatioBps, true),
    coversSold: compare(agent.coversSold, baseline.coversSold, true),
    capitalUsed: compare(agent.capitalUsed, baseline.capitalUsed, false),
    premiumsEarned: compare(agent.premiumsEarned, baseline.premiumsEarned, true),
  };
  // A win needs the safety metrics to favour the agent: breaches first, then steps below full cover, then min ratio.
  let agentBeatBaseline = false;
  for (const m of ['breaches', 'underfundedSteps', 'minCollateralRatioBps'] as const) {
    if (verdicts[m] === 'equal') continue;
    agentBeatBaseline = verdicts[m] === 'agent';
    break;
  }
  const show = (m: ReplayMetricName): string => {
    const v = verdicts[m];
    const who = v === 'equal' ? 'equal' : v === 'agent' ? 'agent better' : 'baseline better';
    return `${LABELS[m]}: agent ${agent[m]}, baseline ${baseline[m]} (${who})`;
  };
  const headline = agentBeatBaseline
    ? 'On safety the agent did better than the baseline.'
    : (['breaches', 'underfundedSteps', 'minCollateralRatioBps'] as const).every((m) => verdicts[m] === 'equal')
      ? 'On safety the agent and the baseline came out equal.'
      : 'On safety the baseline did better than the agent.';
  const summary = `Simulated, not live. Both sides are judged by one breach rule (balance below ${VAULT_MIN_RATIO_BPS} bps of the value of cover sold) and start from the same vault, reserve and cover requests. ${headline} ` +
    (Object.keys(LABELS) as ReplayMetricName[]).map(show).join('; ') + '.';
  return { scenario: scenario.name, agent, baseline, agentBeatBaseline, verdicts, summary };
}
