// Underwriter autonomous defense: evaluates vault solvency, computes legal candidate actions with
// exact costs and resulting collateral ratios, lets a model choose among them if one is given (with a
// deterministic rule-based fallback), enforces guardrails, and executes top-ups (or a swap, if an adapter
// is given: none is wired in the app). While it halts or the vault is below its target buffer, the
// Underwriter takes no new cover (defense().refusal).
import { randomUUID } from 'node:crypto';
import { TransactionId } from '@hiero-ledger/sdk';
import { DepositRefused, depositedSince, depositToVault, finishDeposits, lastDeposit } from '../app/vault.ts';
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

/** No reprice: nothing would apply it to new covers, so it would change nothing. */
export type DefenseKind = 'hold' | 'halt' | 'top_up' | 'swap' | 'request_human';

export interface CandidateAction {
  id: string;
  kind: DefenseKind;
  /** Tinybars added to the vault (0n for hold/halt/request_human). */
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
  maxActionTinybars: 200_000_000n, // 2 HBAR
  dailyCapTinybars: 1_000_000_000n, // 10 HBAR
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
  /** halt or request_human: new cover is refused while this is the latest decision. */
  halted: boolean;
  needsHuman: boolean;
  /** After this decision the vault is still below the target buffer: new cover is refused until it is not. */
  belowTarget: boolean;
  /** The status the latest top-up was refused with, while the defense backs off after it. */
  refused?: string;
}

/**
 * After a defense top-up lands, no new one starts for this long unless the vault read is provably newer than
 * its consensus time; after a refused one, none starts for this long, so a revert costs a fee at most this often.
 */
export const DEFENSE_COOLDOWN_MS = 5 * 60_000;

/** Tinybars of the Underwriter's account kept back for network fees: never spent on a top-up. */
export const DEFENSE_FEE_BUFFER_TINYBARS = 100_000_000n;
const MIRROR = 'https://testnet.mirrornode.hedera.com';
const MIRROR_TIMEOUT_MS = 30_000;
/** The store's service id for the defense's own notes. */
export const DEFENSE_NOTES = 'underwriter:defense';

/**
 * The reserve a top-up may spend: the account's balance on the mirror node minus feeBuffer, never negative.
 * Throws if the mirror node does not answer with a usable balance.
 */
export async function mirrorReserve(
  accountId: string, mirrorFetch: typeof fetch, feeBuffer: bigint = DEFENSE_FEE_BUFFER_TINYBARS,
): Promise<bigint> {
  const url = `${MIRROR}/api/v1/accounts/${accountId}`;
  const res = await mirrorFetch(url, { redirect: 'error', signal: AbortSignal.timeout(MIRROR_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`mirror node answered HTTP ${res.status} for ${url}`);
  const balance = ((await res.json()) as { balance?: { balance?: unknown } } | null)?.balance?.balance;
  if (typeof balance !== 'number' || !Number.isSafeInteger(balance) || balance < 0) {
    throw new Error(`mirror node gave no usable balance for ${accountId}`);
  }
  const free = BigInt(balance) - feeBuffer;
  return free > 0n ? free : 0n;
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
  /** The Underwriter's store and ledger, and the vault's ledger: a top-up is booked in both, as vault:deposit books it. */
  store: EventStore;
  ledger: Ledger;
  vaultLedger: Ledger;
  outbox: Outbox;
  vault: Vault;
  underwriterId: string;
  /** Liquid HBAR the Underwriter may spend outside the vault (mirrorReserve in the app). Read only in a shortfall. */
  availableReserve: () => Promise<bigint> | bigint;
  guardrails?: Guardrails;
  /** Not wired in the app: no real swap adapter exists. */
  swap?: SwapAdapter;
  /** Optional model selector: returns JSON { "choice": "<candidate.id>", "reason": "..." }. Not wired in the app. */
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

/** Whether a ratio in bps (relative to required) is below the target buffer. */
const below = (ratioBps: number, state: VaultState, g: Guardrails): boolean => state.required > 0n && ratioBps < g.targetBufferBps;

/**
 * Evaluates vault solvency and executes at most one defensive step.
 *
 * - A stale, missing or non-positive oracle price moves nothing and reads no reserve: halt.
 * - A deposit an earlier pass left halfway is finished first (booked if it landed, never sent again), and is
 *   then this pass's only step. While its outcome is unknown this throws NeedsReview and sends nothing.
 * - A top-up goes through depositToVault, as `pnpm vault:deposit` sends and books it, tagged 'defense' so the
 *   daily cap counts it.
 * - When a top-up or swap is a candidate, the model may choose only among those.
 * - A hold writes no note; every other decision writes one note in DEFENSE_NOTES.
 */
/** The swap path is not safe to run (see the note at its execution below): refused before anything is read or moved. */
function refuseSwap(deps: DefenseDeps): void {
  if (deps.swap !== undefined) throw new Error('defendVault: a swap adapter is set, but the swap path is not safe to run; no swap is wired');
}

export async function defendVault(deps: DefenseDeps): Promise<DefenseDecision> {
  refuseSwap(deps);
  const { store, ledger, vaultLedger, outbox, vault, underwriterId } = deps;
  const guardrails = deps.guardrails ?? DEFAULT_GUARDRAILS;
  const now = deps.now ?? Date.now;
  const newTxId = deps.newTxId ?? ((id: string) => canonicalTxId(TransactionId.generate(id).toString()));
  const depositDeps = { store, ledger, vaultLedger, outbox, vault, underwriterId, newTxId, now, log: () => {} };

  const state = await vault.state();
  const currentRatio = collateralRatioBps(state.balance, state.required);
  const ageS = Math.floor(now() / 1000) - state.updatedAt;
  if (state.priceE8 <= 0n || ageS > MAX_PRICE_AGE_S) {
    return {
      kind: 'halt',
      reason: 'stale or invalid oracle price; autonomous fund movement blocked',
      chosenBy: 'fallback',
      depositTinybars: 0n,
      resultingRatioBps: currentRatio,
      halted: true,
      needsHuman: false,
      belowTarget: below(currentRatio, state, guardrails),
    };
  }

  const record = (decision: DefenseDecision, extra: Record<string, unknown> = {}): DefenseDecision => {
    const data = {
      ...(decision.depositTinybars > 0n && { underwriting: { action: decision.kind === 'swap' ? 'swap' : 'top_up', txId: decision.txId } }),
      defense: { ...decision, depositTinybars: decision.depositTinybars.toString() },
      deposited: decision.depositTinybars.toString(),
      ...extra,
      at: now(),
    };
    store.append({
      id: randomUUID(),
      serviceId: DEFENSE_NOTES,
      type: 'note',
      actor: underwriterId,
      inputHash: hashOf({ balance: state.balance.toString(), required: state.required.toString() }),
      outputHash: hashOf(data),
      cost: 0n,
      data,
    });
    return decision;
  };

  // Finished before anything new is decided: the state read above may not show it yet, so nothing new is sent.
  const unfinished = await finishDeposits(depositDeps);
  if (unfinished.resumed.length + unfinished.refused.length > 0) {
    const deposited = unfinished.resumed.reduce((sum, d) => sum + d.amount, 0n);
    const last = unfinished.resumed.at(-1) ?? unfinished.refused.at(-1)!;
    // As read: the read may or may not show the finished deposit yet. The next pass reads it again.
    const ratio = currentRatio;
    return record({
      kind: 'top_up',
      reason: deposited > 0n
        ? `finished a deposit of ${deposited} tinybars that an earlier pass left halfway`
        : 'a deposit an earlier pass left halfway was refused; nothing moved',
      chosenBy: 'fallback',
      depositTinybars: deposited,
      resultingRatioBps: ratio,
      txId: last.txId,
      halted: false,
      needsHuman: false,
      belowTarget: below(ratio, state, guardrails),
      ...(deposited === 0n && { refused: lastDeposit(store, vault.vaultId, 'defense')?.refused ?? 'refused' }),
    });
  }

  if (shortfallFor(state, guardrails.targetBufferBps) === 0n) {
    return {
      kind: 'hold', reason: 'vault is sufficiently collateralized', chosenBy: 'fallback', depositTinybars: 0n,
      resultingRatioBps: currentRatio, halted: false, needsHuman: false, belowTarget: false,
    };
  }

  // A lagging read must never cause a second top-up, and a refused one is not retried every pass.
  const previous = lastDeposit(store, vault.vaultId, 'defense');
  if (previous !== undefined && now() - previous.at < DEFENSE_COOLDOWN_MS) {
    const wait = {
      kind: 'hold' as const, chosenBy: 'fallback' as const, depositTinybars: 0n, resultingRatioBps: currentRatio,
      halted: false, needsHuman: false,
    };
    if (previous.refused !== undefined) {
      return {
        ...wait, kind: 'top_up', belowTarget: true, refused: previous.refused,
        reason: `the last top-up was refused (${previous.refused}); the next is tried ${DEFENSE_COOLDOWN_MS / 60_000} minutes after it`,
      };
    }
    if (previous.landed && !(await readAfter(vault, state, previous.txId!))) {
      return { ...wait, belowTarget: false, reason: `cooldown: the vault read may not show top-up ${previous.txId} yet` };
    }
  }

  const since = now() - DAY_MS;
  const swapped = store
    .all(DEFENSE_NOTES)
    .map((e) => e.data as { defense?: { kind?: string }; deposited?: string; at?: number })
    .filter((d) => d.defense?.kind === 'swap' && (d.at ?? 0) >= since)
    .reduce((sum, d) => sum + BigInt(d.deposited ?? '0'), 0n);
  const dailySpentTinybars = depositedSince(store, vault.vaultId, 'defense', since) + swapped;

  const reserveTinybars = await deps.availableReserve();
  const { candidates, shortfall, skippedSwapReason } = await computeCandidates({
    state,
    reserveTinybars,
    dailySpentTinybars,
    guardrails,
    swap: deps.swap,
  });

  // When funds can move, the model may only choose how: a shortfall must end in a top-up or swap.
  const moving = candidates.filter((c) => c.kind === 'top_up' || c.kind === 'swap');
  const allowed = moving.length > 0 ? moving : candidates;
  let picked: { id: string; reason: string } | undefined;
  let chosenBy: 'model' | 'fallback' = 'fallback';
  if (deps.askModel !== undefined) {
    const summary = allowed.map((c) => ({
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
    // One retry: the hosted model times out now and then; after that the deterministic fallback decides.
    const raw = await deps.askModel(prompt).catch(() => deps.askModel!(prompt)).catch(() => '');
    const modelPick = parseModelChoice(raw, allowed);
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
  let refused: string | undefined;

  if (action.kind === 'top_up' && action.depositTinybars > 0n) {
    try {
      const done = await depositToVault({ ...depositDeps, amount: action.depositTinybars, purpose: 'defense' });
      txId = done.deposited!.txId;
      deposited = done.deposited!.amount;
    } catch (error) {
      // Refused by the network: nothing moved, and the intent is closed. Anything else (unknown outcome) is thrown.
      if (!(error instanceof DepositRefused)) throw error;
      refused = error.status;
    }
  } else if (action.kind === 'swap' && action.swapQuote !== undefined && deps.swap !== undefined) {
    // NOT WIRED, and must not be wired until fixed: the key counts swap notes, so a crash after the swap and
    // before its note reuses an old plan (and its stale quote) on the next pass, and nothing books the swap in
    // either ledger. Give it its own intent note with the amount (as depositToVault does) and a booking first.
    const swap = deps.swap;
    const n = store.all(DEFENSE_NOTES).filter((e) => (e.data as { defense?: { kind?: string } }).defense?.kind === 'swap').length + 1;
    const key = `uw:defend:swap:${n}`;
    // The quote is saved with the id, so a recovery books what was planned, not a quote made later.
    const mk = async () => ({ txId: newTxId(underwriterId), expected: action.swapQuote!.expectedOutTinybars.toString() });
    const plan = await outbox.run(`${key}:plan`, mk, mk);
    txId = plan.txId;
    const outcome = await outbox.run<{ ok: boolean; amount: string; status?: string }>(
      key,
      async () => {
        try {
          return { ok: true, amount: (await swap.execute(plan.txId, action.swapQuote!)).toString() };
        } catch (error) {
          if (error instanceof SubmitError && error.rejected) return { ok: false, amount: '0', status: error.status ?? 'rejected' };
          throw error;
        }
      },
      async () => {
        const s = await vault.txStatus(plan.txId);
        return s === 'unknown' ? null : { ok: s === 'success', amount: s === 'success' ? plan.expected : '0' };
      },
    );
    if (outcome.ok) deposited = BigInt(outcome.amount);
    else refused = outcome.status ?? 'failed';
  }

  const resultingRatioBps = deposited > 0n ? collateralRatioBps(state.balance + deposited, state.required) : action.resultingRatioBps;
  return record({
    kind: action.kind,
    reason: refused === undefined ? picked.reason : `${picked.reason}; refused: ${refused}`,
    chosenBy,
    depositTinybars: deposited,
    resultingRatioBps,
    ...(txId !== undefined && { txId }),
    halted: action.kind === 'halt' || action.kind === 'request_human',
    needsHuman: action.kind === 'request_human',
    belowTarget: below(deposited > 0n ? resultingRatioBps : currentRatio, state, guardrails),
    ...(refused !== undefined && { refused }),
  }, skippedSwapReason !== undefined ? { skippedSwapReason } : {});
}

/**
 * Whether the vault read is provably newer than the consensus time of txId: its balance snapshot is at least a
 * second after it (consensusTimeOf gives whole seconds). Unknown either way counts as not newer.
 */
async function readAfter(vault: Vault, state: VaultState, txId: string): Promise<boolean> {
  if (state.balanceAt === undefined) return false;
  const consensus = await vault.consensusTimeOf(txId).catch(() => undefined);
  return consensus !== undefined && state.balanceAt >= consensus + 1;
}

/** What the Underwriter asks before taking new cover. */
export interface DefenseGate {
  /** Why new cover is refused now, given the vault's state, or undefined if it is not. */
  refusal(state: VaultState): string | undefined;
}

/**
 * The defense as the app runs it: run() is one defendVault pass (the warranty worker calls it once per tick),
 * and refusal() refuses new cover while the latest decision halts or asks for a human, or while the vault is
 * below the target buffer. The latest decision is kept in memory: after a restart the buffer alone decides
 * until the first pass, which runs at the start.
 */
export function defense(deps: DefenseDeps): DefenseGate & { run(): Promise<DefenseDecision>; latest(): DefenseDecision | undefined } {
  const guardrails = deps.guardrails ?? DEFAULT_GUARDRAILS;
  let latest: DefenseDecision | undefined;
  return {
    async run() {
      latest = await defendVault({ ...deps, guardrails });
      return latest;
    },
    latest: () => latest,
    refusal(state) {
      if (latest?.halted) return `the vault defense chose ${latest.kind} (${latest.reason}); no new cover until it is resolved`;
      if (shortfallFor(state, guardrails.targetBufferBps) > 0n) {
        return `the vault is below its target buffer of ${guardrails.targetBufferBps} bps of required collateral`;
      }
      return undefined;
    },
  };
}
