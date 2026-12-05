// Optional SaucerSwap testnet integration: quotes and executes a swap only when pool depth and
// slippage limits allow. If liquidity is too thin or the router is unavailable, returns null so the
// Underwriter falls back to a direct HBAR top-up.

export const SAUCERSWAP_TESTNET_ROUTER = '0.0.1414040';
export const DEFAULT_MAX_SLIPPAGE_BPS = 200; // 2%
export const DEFAULT_MIN_POOL_DEPTH_TINYBARS = 500_000_000n; // 5 HBAR

export interface SwapQuote {
  routerId: string;
  amountIn: bigint;
  expectedOutTinybars: bigint;
  minOutTinybars: bigint;
  slippageBps: number;
  poolDepthTinybars: bigint;
}

export interface SwapGuardrails {
  maxSlippageBps: number;
  minPoolDepthTinybars: bigint;
}

export interface SwapAdapter {
  /** Quotes a swap into HBAR tinybars. Returns null if no pool or route is usable. */
  quote(amountIn: bigint, maxSlippageBps: number): Promise<SwapQuote | null>;
  /** Executes a quoted swap under txId, returning tinybars received. */
  execute(txId: string, q: SwapQuote): Promise<bigint>;
}

/**
 * Checks whether a swap quote satisfies pool depth and slippage guardrails. Returns a rejection
 * reason if not, or undefined if safe to execute.
 */
export function checkSwapQuote(q: SwapQuote | null, g: SwapGuardrails): string | undefined {
  if (q === null) return 'no swap route available';
  if (q.amountIn <= 0n || q.expectedOutTinybars <= 0n) return 'non-positive swap quote';
  if (q.poolDepthTinybars < g.minPoolDepthTinybars) {
    return `pool depth ${q.poolDepthTinybars} below minimum ${g.minPoolDepthTinybars}`;
  }
  if (q.slippageBps > g.maxSlippageBps) {
    return `slippage ${q.slippageBps} bps exceeds limit ${g.maxSlippageBps} bps`;
  }
  const minRequired = (q.expectedOutTinybars * BigInt(10_000 - g.maxSlippageBps)) / 10_000n;
  if (q.minOutTinybars < minRequired) {
    return `minOut ${q.minOutTinybars} below slippage floor ${minRequired}`;
  }
  return undefined;
}
