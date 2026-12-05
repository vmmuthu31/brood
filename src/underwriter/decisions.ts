// Underwriter autonomous defense: evaluates vault solvency, computes legal candidate actions with
// exact costs and resulting collateral ratios, asks the model to choose among them (with a deterministic
// rule-based fallback), enforces guardrails, and executes top-ups or optional swaps.
import { randomUUID } from 'node:crypto';
import { TransactionId } from '@hiero-ledger/sdk';
import { type EventStore, hashOf } from '../kernel/events.ts';
import type { Outbox } from '../kernel/outbox.ts';
import { SubmitError } from '../ledger/hcs.ts';
import { canonicalTxId, type Ledger } from '../ledger/ledger.ts';
import type { Vault, VaultState } from '../vault/client.ts';
import { MAX_PRICE_AGE_S } from './agent.ts';
import { checkSwapQuote, DEFAULT_MAX_SLIPPAGE_BPS, DEFAULT_MIN_POOL_DEPTH_TINYBARS, type SwapAdapter, type SwapQuote } from './swap.ts';

const BPS = 10_000n;
const DAY_MS = 86_400_000;
const ceilDiv = (n: bigint, d: bigint): bigint => (n + d - 1n) / d;

export type DefenseKind = 'hold' | 'reprice' | 'halt' | 'top_up' | 'swap' | 'request_human';

export interface CandidateAction {
  id: string;
  kind: DefenseKind;
  /** Tinybars added to the vault (0n for hold/reprice/halt/request_human). */
  depositTinybars: bigint;
  /** Resulting collateral ratio in bps after this action (relative to state.required). */
  resultingRatioBps: number;
  /** Swap quote if kind === 'swap'. */
  swapQuote?: SwapQuote;
  note: string;
}

export interface Guardrails {
  /** Target ratio above vault minimum (e.g. 12_000 = 120% of required). */
  targetBufferBps: number;
  /** Max tinybars a single autonomous top-up or swap may deposit. */
  maxActionTinybars: bigint;
  /** Max tinybars deposited autonomously in any rolling 24-hour window. */
  dailyCapTinybars: bigint;
  /** Max slippage allowed for an optional swap. */
  maxSlippageBps: number;
  /** Minimum pool depth required for an optional swap. */
  minPoolDepthTinybars: bigint;
}

export const DEFAULT_GUARDRAILS: Guardrails = {
  targetBufferBps: 12_000,
  maxActionTinybars: 5_000_000n,
  dailyCapTinybars: 20_000_000n,
  maxSlippageBps: DEFAULT_MAX_SLIPPAGE_BPS,
  minPoolDepthTinybars: DEFAULT_MIN_POOL_DEPTH_TINYBARS,
};

export interface DefenseDecision {
  kind: DefenseKind;
  reason: string;
  chosenBy: 'model' | 'fallback';
  depositTinybars: bigint;
  resultingRatioBps: number;
  txId?: string;
  halted: boolean;
  needsHuman: boolean;
}

/** Collateral ratio in bps relative to `required` (10_000 = 100% of required). */
export function collateralRatioBps(balance: bigint, required: bigint): number {
  if (required <= 0n) return 100_000;
  if (balance <= 0n) return 0;
  return Number((balance * BPS) / required);
}

/** Computes the shortfall to reach targetBufferBps above `required`, or 0n if already healthy. */
export function shortfallFor(state: VaultState, targetBufferBps: number): bigint {
  if (state.required <= 0n) return 0n;
  const target = ceilDiv(state.required * BigInt(targetBufferBps), BPS);
  return target > state.balance ? target - state.balance : 0n;
}

/**
 * Builds the deterministic list of legal candidate actions for the current vault state and guardrails.
 * Invalid or unsafe swaps are excluded (with reason noted).
 */
export async function computeCandidates(opts: {
  state: VaultState;
  reserveTinybars: bigint;
  dailySpentTinybars: bigint;
  guardrails: Guardrails;
  swap?: SwapAdapter;
}): Promise<{ candidates: CandidateAction[]; shortfall: bigint; skippedSwapReason?: string }> {
  const { state, reserveTinybars, dailySpentTinybars, guardrails, swap } = opts;
  const currentRatio = collateralRatioBps(state.balance, state.required);
  const shortfall = shortfallFor(state, guardrails.targetBufferBps);

  if (shortfall === 0n) {
    return {
      shortfall: 0n,
      candidates: [{
        id: 'hold',
        kind: 'hold',
        depositTinybars: 0n,
        resultingRatioBps: currentRatio,
        note: 'collateral ratio meets target buffer',
      }],
    };
  }

  const candidates: CandidateAction[] = [
    {
      id: 'reprice',
      kind: 'reprice',
      depositTinybars: 0n,
      resultingRatioBps: currentRatio,
      note: 'raise required ratio on new covers without adding collateral',
    },
    {
      id: 'halt',
      kind: 'halt',
      depositTinybars: 0n,
      resultingRatioBps: currentRatio,
      note: 'halt new cover reservations until collateral is restored',
    },
  ];

  const remainingDaily = guardrails.dailyCapTinybars > dailySpentTinybars
    ? guardrails.dailyCapTinybars - dailySpentTinybars
    : 0n;
  const maxAllowed = [shortfall, reserveTinybars, guardrails.maxActionTinybars, remainingDaily]
    .reduce((a, b) => (a < b ? a : b));

  if (maxAllowed > 0n) {
    const afterTopUp = collateralRatioBps(state.balance + maxAllowed, state.required);
    candidates.push({
      id: 'top_up',
      kind: 'top_up',
      depositTinybars: maxAllowed,
      resultingRatioBps: afterTopUp,
      note: `deposit ${maxAllowed} tinybars from underwriter reserve`,
    });
  }

  let skippedSwapReason: string | undefined;
  if (swap !== undefined && maxAllowed > 0n) {
    const q = await swap.quote(maxAllowed, guardrails.maxSlippageBps).catch(() => null);
    const bad = checkSwapQuote(q, {
      maxSlippageBps: guardrails.maxSlippageBps,
      minPoolDepthTinybars: guardrails.minPoolDepthTinybars,
    });
    if (bad === undefined && q !== null) {
      const afterSwap = collateralRatioBps(state.balance + q.expectedOutTinybars, state.required);
      candidates.push({
        id: 'swap',
        kind: 'swap',
        depositTinybars: q.expectedOutTinybars,
        resultingRatioBps: afterSwap,
        swapQuote: q,
        note: `swap via SaucerSwap (${q.slippageBps} bps slippage) for ~${q.expectedOutTinybars} tinybars`,
      });
    } else {
      skippedSwapReason = bad;
    }
  }

  if (maxAllowed < shortfall) {
    candidates.push({
      id: 'request_human',
      kind: 'request_human',
      depositTinybars: 0n,
      resultingRatioBps: currentRatio,
      note: `shortfall ${shortfall} exceeds autonomous cap/reserve (${maxAllowed}); human signature needed`,
    });
  }

  return { candidates, shortfall, skippedSwapReason };
}

/** Deterministic fallback: tops up when shortfall exists and funds/caps allow, otherwise halts or requests human. */
export function fallbackChoice(candidates: CandidateAction[], shortfall: bigint): { id: string; reason: string } {
  if (shortfall === 0n) return { id: 'hold', reason: 'vault is sufficiently collateralized' };
  const topUp = candidates.find((c) => c.kind === 'top_up');
  if (topUp && topUp.resultingRatioBps >= 10_000) {
    return { id: topUp.id, reason: `restores ratio to ${topUp.resultingRatioBps} bps via direct top-up` };
  }
  const swap = candidates.find((c) => c.kind === 'swap');
  if (swap && swap.resultingRatioBps >= 10_000) {
    return { id: swap.id, reason: `restores ratio to ${swap.resultingRatioBps} bps via swap` };
  }
  const human = candidates.find((c) => c.kind === 'request_human');
  if (human && topUp === undefined) {
    return { id: human.id, reason: human.note };
  }
  if (topUp) {
    return { id: topUp.id, reason: `partial top-up (${topUp.depositTinybars} tinybars) while caps/reserve constrain full recovery` };
  }
  return { id: 'halt', reason: 'halting new cover until collateral is topped up' };
}

export interface DefenseDeps {
  store: EventStore;
  ledger: Ledger;
  outbox: Outbox;
  vault: Vault;
  underwriterId: string;
  /** Available liquid HBAR reserve held by the Underwriter outside the vault. */
  availableReserve: () => Promise<bigint> | bigint;
  guardrails?: Guardrails;
  swap?: SwapAdapter;
  /** Optional model selector: returns JSON { "choice": "<candidate.id>", "reason": "..." }. */
  askModel?: (prompt: string) => Promise<string>;
  now?: () => number;
  newTxId?: (accountId: string) => string;
}

function parseModelChoice(raw: string, candidates: CandidateAction[]): { id: string; reason: string } | undefined {
  try {
    const match = /\{[\s\S]*\}/.exec(raw);
    if (!match) return undefined;
    const parsed = JSON.parse(match[0]) as { choice?: unknown; reason?: unknown };
    if (typeof parsed.choice !== 'string') return undefined;
    if (!candidates.some((c) => c.id === parsed.choice)) return undefined;
    const reason = typeof parsed.reason === 'string' && parsed.reason.trim() !== ''
      ? parsed.reason.trim().slice(0, 240)
      : 'selected by underwriter model';
    return { id: parsed.choice, reason };
  } catch {
    return undefined;
  }
}

/**
 * Evaluates vault solvency and executes one defensive step if needed.
 * Stale-oracle block: refuses to move funds when the oracle price is missing, non-positive, or older than MAX_PRICE_AGE_S.
 */
export async function defendVault(deps: DefenseDeps): Promise<DefenseDecision> {
  const { store, ledger, outbox, vault, underwriterId } = deps;
  const guardrails = deps.guardrails ?? DEFAULT_GUARDRAILS;
  const now = deps.now ?? Date.now;
  const newTxId = deps.newTxId ?? ((id: string) => canonicalTxId(TransactionId.generate(id).toString()));

  const state = await vault.state();
  const ageS = Math.floor(now() / 1000) - state.updatedAt;
  if (state.priceE8 <= 0n || ageS > MAX_PRICE_AGE_S) {
    const currentRatio = collateralRatioBps(state.balance, state.required);
    return {
      kind: 'halt',
      reason: 'stale or invalid oracle price; autonomous fund movement blocked',
      chosenBy: 'fallback',
      depositTinybars: 0n,
      resultingRatioBps: currentRatio,
      halted: true,
      needsHuman: false,
    };
  }

  const since = now() - DAY_MS;
  const dailySpentTinybars = store
    .all('underwriter:defense')
    .filter((e) => e.type === 'note' && (e.data as { at?: number })?.at !== undefined && (e.data as { at: number }).at >= since)
    .reduce((sum, e) => sum + BigInt((e.data as { deposited?: string })?.deposited ?? '0'), 0n);

  const reserveTinybars = await deps.availableReserve();
  const { candidates, shortfall, skippedSwapReason } = await computeCandidates({
    state,
    reserveTinybars,
    dailySpentTinybars,
    guardrails,
    swap: deps.swap,
  });

  let picked: { id: string; reason: string } | undefined;
  let chosenBy: 'model' | 'fallback' = 'fallback';
  if (deps.askModel !== undefined && shortfall > 0n) {
    const summary = candidates.map((c) => ({
      id: c.id,
      kind: c.kind,
      depositTinybars: c.depositTinybars.toString(),
      resultingRatioBps: c.resultingRatioBps,
      note: c.note,
    }));
    const prompt = [
      'You are the Underwriter defending the WarrantyVault against a collateral shortfall.',
      `Vault balance=${state.balance}, required=${state.required}, shortfall=${shortfall}, priceE8=${state.priceE8}.`,
      `Candidates: ${JSON.stringify(summary)}`,
      'Reply with JSON only: {"choice":"<id>","reason":"<short explanation>"}.',
    ].join('\n');
    const raw = await deps.askModel(prompt).catch(() => '');
    const modelPick = parseModelChoice(raw, candidates);
    if (modelPick !== undefined) {
      picked = modelPick;
      chosenBy = 'model';
    }
  }
  if (picked === undefined) {
    picked = fallbackChoice(candidates, shortfall);
    chosenBy = 'fallback';
  }

  const action = candidates.find((c) => c.id === picked.id)!;
  let txId: string | undefined;
  let deposited = 0n;

  if ((action.kind === 'top_up' || action.kind === 'swap') && action.depositTinybars > 0n) {
    const round = store.all('underwriter:defense').length + 1;
    const key = `uw:defend:${round}`;
    const mk = async () => ({ txId: newTxId(underwriterId) });
    const plan = await outbox.run(`${key}:plan`, mk, mk);
    txId = plan.txId;
    const outcome = await outbox.run<{ ok: boolean; amount: string; status?: string }>(
      key,
      async () => {
        try {
          if (action.kind === 'swap' && action.swapQuote !== undefined && deps.swap !== undefined) {
            const out = await deps.swap.execute(plan.txId, action.swapQuote);
            return { ok: true, amount: out.toString() };
          }
          await vault.deposit(plan.txId, action.depositTinybars);
          return { ok: true, amount: action.depositTinybars.toString() };
        } catch (error) {
          if (error instanceof SubmitError && error.rejected) {
            return { ok: false, amount: '0', status: error.status ?? 'rejected' };
          }
          throw error;
        }
      },
      async () => {
        const s = await vault.txStatus(plan.txId);
        return s === 'unknown' ? null : { ok: s === 'success', amount: action.depositTinybars.toString() };
      },
    );
    if (outcome.ok) {
      deposited = BigInt(outcome.amount);
      ledger.record({
        txId: plan.txId,
        serviceId: null,
        direction: 'out',
        kind: 'deposit',
        counterparty: vault.vaultId,
        amount: deposited,
      });
    }
  }

  const decision: DefenseDecision = {
    kind: action.kind,
    reason: picked.reason,
    chosenBy,
    depositTinybars: deposited,
    resultingRatioBps: deposited > 0n
      ? collateralRatioBps(state.balance + deposited, state.required)
      : action.resultingRatioBps,
    ...(txId !== undefined && { txId }),
    halted: action.kind === 'halt' || action.kind === 'request_human',
    needsHuman: action.kind === 'request_human',
  };

  const noteData = {
    underwriting: { action: action.kind === 'swap' ? 'swap' : 'top_up', txId },
    decision: { ...decision, depositTinybars: decision.depositTinybars.toString() },
    deposited: deposited.toString(),
    ...(skippedSwapReason !== undefined && { skippedSwapReason }),
    at: now(),
  };
  store.append({
    id: randomUUID(),
    serviceId: 'underwriter:defense',
    type: 'note',
    actor: underwriterId,
    inputHash: hashOf({ balance: state.balance.toString(), required: state.required.toString() }),
    outputHash: hashOf(noteData),
    cost: 0n,
    data: noteData,
  });

  return decision;
}
