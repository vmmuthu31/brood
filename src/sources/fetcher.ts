// The only place a source URL is built. A model picks a source id from this list and nothing else:
// every host, path, contract address and call data is a constant here, and the only caller values that
// enter a request are a checked account id and a checked asOf.

const MIRROR_NODE = 'https://testnet.mirrornode.hedera.com';
const RPC_URL = 'https://testnet.hashio.io/api';
/** Chainlink HBAR/USD aggregator proxy on Hedera testnet. */
export const ORACLE_CONTRACT = '0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a';
/** latestRoundData() */
const ORACLE_CALLDATA = '0xfeaf968c';
const ORACLE_DECIMALS = 8;
const ORACLE_MAX_AGE_S = 3600;
const TIMEOUT_MS = 5000;
/** Far above what the routes answer with; a larger body is treated as a broken source. */
const MAX_BODY_BYTES = 1_000_000;
const ACCOUNT = /^0\.0\.\d{1,10}$/;
/** Consensus time as seconds.nanos. Nothing else is ever put into a timestamp query. */
const AS_OF = /^\d{1,10}\.\d{9}$/;

export const SOURCE_IDS = ['mirror.account', 'mirror.transactions', 'mirror.exchangerate', 'oracle.hbar_usd'] as const;
export type SourceId = (typeof SOURCE_IDS)[number];
export type Fetcher = (source: SourceId, params: Record<string, string>) => Promise<unknown>;

/** The source could not give an answer. Says nothing about the service that asked. */
export class SourceError extends Error {
  override name = 'SourceError';
}

/** The service description and the request or the answer do not fit together. */
export class MappingError extends Error {
  override name = 'MappingError';
}

/**
 * The service's code passed the sandbox's deadline. That is wall-clock time, so host load can cause it: one of
 * two identical runs ending this way says nothing for certain about the service.
 */
export class TimeoutError extends MappingError {
  override name = 'TimeoutError';
}

/** The params are not the ones the source takes. Nothing was fetched. */
export class ParamError extends MappingError {
  override name = 'ParamError';
}

interface Route {
  /** The source needs an account. */
  account: boolean;
  /** The source can answer as of a past time. The oracle only has its latest round. */
  asOf: boolean;
  /** Mirror path; the oracle has none. */
  path?: (account: string, asOf: string | undefined) => string;
}

const ROUTES: Record<SourceId, Route> = {
  'mirror.account': {
    account: true, asOf: true, path: (a, t) => `/api/v1/accounts/${a}${t ? `?timestamp=lte:${t}` : ''}`,
  },
  'mirror.transactions': {
    account: true, asOf: true,
    path: (a, t) => `/api/v1/transactions?account.id=${a}&limit=10${t ? `&timestamp=lte:${t}` : ''}`,
  },
  'mirror.exchangerate': {
    account: false, asOf: true, path: (_a, t) => `/api/v1/network/exchangerate${t ? `?timestamp=${t}` : ''}`,
  },
  'oracle.hbar_usd': { account: false, asOf: false },
};

function routeOf(source: SourceId): Route {
  if (!Object.hasOwn(ROUTES, source)) throw new MappingError('unknown source');
  return ROUTES[source];
}

function checkedAsOf(value: unknown): string {
  if (typeof value !== 'string' || !AS_OF.test(value)) throw new ParamError('asOf must look like 1700000000.000000000');
  return value;
}

/** Checks the params of one source; returns the checked account and asOf. */
function checkParams(source: SourceId, params: Record<string, string>): { account: string; asOf: string | undefined } {
  const route = routeOf(source);
  const names = Object.keys(params);
  const allowed = [...(route.account ? ['account'] : []), ...(route.asOf ? ['asOf'] : [])];
  // Every name must be allowed and a declared account must be there: nothing unknown and nothing missing.
  if (names.some((n) => !allowed.includes(n)) || (route.account && !names.includes('account'))) {
    const takes = allowed.map((n) => (n === 'asOf' ? 'optional asOf' : n)).join(', ') || 'none';
    throw new ParamError(`${source} takes exactly these params: ${takes}`);
  }
  let account = '';
  if (route.account) {
    const given: unknown = params.account;
    if (typeof given !== 'string' || !ACCOUNT.test(given)) throw new ParamError('account must look like 0.0.1234');
    account = given;
  }
  const asOf = names.includes('asOf') ? checkedAsOf(params.asOf) : undefined;
  return { account, asOf };
}

function urlFor(source: SourceId, params: Record<string, string>): string {
  const { account, asOf } = checkParams(source, params);
  const route = routeOf(source);
  return route.path ? MIRROR_NODE + route.path(account, asOf) : RPC_URL;
}

/**
 * Whether the source answers as of a pinned time (asOf). One that does not (the oracle has only its latest
 * round) gives live data even in a pinned run, so a pinned mismatch through it proves nothing.
 */
export function honoursAsOf(source: SourceId): boolean {
  return routeOf(source).asOf;
}

/**
 * The fields of each source's answer that the mirror node gives as they were at asOf. Anything else may show
 * the account as it is now even in a pinned answer (ethereum_nonce does, and pending_reward may), so a buyer
 * could change it after the exam. An allowlist: a field is historical only once it is known to be.
 * true keeps a value, an object keeps those keys, and [shape] keeps that shape for each element of an array.
 */
type Shape = true | { [key: string]: Shape } | [Shape];
const RATE: Shape = { cent_equivalent: true, hbar_equivalent: true, expiration_time: true };
const HISTORICAL: Partial<Record<SourceId, Shape>> = {
  // created_timestamp never changes; the balance is the one at the timestamp asked for.
  'mirror.account': { account: true, created_timestamp: true, balance: { balance: true, timestamp: true } },
  // Transactions at or before asOf are final records.
  'mirror.transactions': {
    transactions: [{ transaction_id: true, name: true, result: true, charged_tx_fee: true, consensus_timestamp: true }],
  },
  'mirror.exchangerate': { current_rate: RATE, next_rate: RATE, timestamp: true },
};

function cut(value: unknown, shape: Shape): unknown {
  if (shape === true) return value;
  if (Array.isArray(shape)) return Array.isArray(value) ? value.map((v) => cut(v, shape[0])) : undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(shape)) {
    if (!Object.hasOwn(value, key)) continue;
    const kept = cut((value as Record<string, unknown>)[key], inner);
    if (kept !== undefined) out[key] = kept;
  }
  return out;
}

/**
 * Only the fields of a pinned answer that are known to be historical; {} for a source with none (one that does
 * not honour asOf at all).
 */
export function historicalPart(source: SourceId, document: unknown): unknown {
  const shape = HISTORICAL[source];
  return shape === undefined || !honoursAsOf(source) ? {} : (cut(document, shape) ?? {});
}

/** Whether the source could be asked with exactly these params. */
export function takesParams(source: SourceId, params: Record<string, string>): boolean {
  try {
    checkParams(source, params);
    return true;
  } catch (error) {
    if (error instanceof ParamError) return false;
    throw error;
  }
}

/**
 * The params of a case, cut down to what one source takes. The account goes only to a source that declares
 * it, asOf only to a source that can answer as of a past time. A case never carries asOf itself.
 */
export function paramsFor(source: SourceId, caseParams: Record<string, string>, asOf?: string): Record<string, string> {
  // The account's format is not checked here; takesParams and urlFor check it when the params are used.
  const route = routeOf(source);
  if (Object.hasOwn(caseParams, 'asOf')) throw new ParamError('a case must not carry asOf');
  const pinned = asOf === undefined ? undefined : checkedAsOf(asOf);
  const out: Record<string, string> = {};
  if (route.account) {
    const account: unknown = Object.hasOwn(caseParams, 'account') ? caseParams.account : undefined;
    if (typeof account !== 'string') throw new ParamError(`${source} needs an account`);
    out.account = account;
  }
  if (route.asOf && pinned !== undefined) out.asOf = pinned;
  return out;
}

async function readJson(res: Response): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) throw new Error('body too large'); // leaving the loop cancels the stream
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

async function request(source: SourceId, url: string, init: RequestInit, fetchImpl: typeof fetch): Promise<unknown> {
  try {
    // The signal also limits the time to read the body.
    const res = await fetchImpl(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    return await readJson(res);
  } catch (cause) {
    throw new SourceError(`${source} did not answer`, { cause });
  }
}

const ORACLE_BODY = JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: ORACLE_CONTRACT, data: ORACLE_CALLDATA }, 'latest'],
});
/** Five 32-byte words: roundId, answer, startedAt, updatedAt, answeredInRound. */
const ROUND_DATA = /^0x[0-9a-fA-F]{320}$/;

/** Reads the 5-word latestRoundData() result by hand. Throws on anything that is not a positive answer. */
function decodeRound(result: unknown, nowMs: number): { price_usd: number; updated_at: number; stale: boolean } {
  if (typeof result !== 'string' || !ROUND_DATA.test(result)) throw new Error('malformed round data');
  const word = (i: number) => BigInt(`0x${result.slice(2 + i * 64, 2 + (i + 1) * 64)}`);
  const roundId = word(0);
  const answer = word(1); // int256: a set top bit is negative, and that is above the bound below too
  const updatedAt = word(3);
  const answeredInRound = word(4);
  // A price above 2^53 would become a lossy double.
  if (answer <= 0n || answer > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('answer not a positive safe integer');
  // The usual Chainlink guards: a round that exists, and an answer that belongs to it.
  if (roundId === 0n || updatedAt === 0n || answeredInRound < roundId) throw new Error('incomplete round');
  if (updatedAt > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('updatedAt out of range');
  if (updatedAt > BigInt(Math.floor(nowMs / 1000)) + 60n) throw new Error('updatedAt in the future');
  const updated_at = Number(updatedAt);
  return {
    price_usd: Number(answer) / 10 ** ORACLE_DECIMALS,
    updated_at,
    stale: nowMs / 1000 - updated_at > ORACLE_MAX_AGE_S,
  };
}

async function readOracle(fetchImpl: typeof fetch, now: () => number) {
  const source: SourceId = 'oracle.hbar_usd';
  const reply = await request(
    source, RPC_URL,
    { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: ORACLE_BODY },
    fetchImpl,
  );
  try {
    if (typeof reply !== 'object' || reply === null || Array.isArray(reply)) throw new Error('bad JSON-RPC reply');
    if ('error' in reply) throw new Error('RPC error');
    return decodeRound((reply as { result?: unknown }).result, now());
  } catch (cause) {
    throw new SourceError(`${source} gave an unusable answer`, { cause });
  }
}

/** Reads the allowlisted sources: the Hedera testnet mirror node and the Chainlink HBAR/USD feed. */
export function mirrorFetcher(fetchImpl: typeof fetch = fetch, now: () => number = Date.now): Fetcher {
  return async (source, params) => {
    const url = urlFor(source, params); // checks the params, for the oracle too
    if (source === 'oracle.hbar_usd') return readOracle(fetchImpl, now);
    return request(source, url, { headers: { accept: 'application/json' } }, fetchImpl);
  };
}
