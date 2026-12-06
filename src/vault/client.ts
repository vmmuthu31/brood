// The WarrantyVault on Hedera testnet: writes as ContractExecuteTransactions under caller-supplied ids,
// reads through the mirror node.
//
// Recovery after a write whose outcome is unknown: issue and expire are checked with cover() (status 1 / 3).
// payout and deposit cannot be: a payout may be partial and leave the cover live, and a deposit leaves no
// per-transaction state, so those are looked up by id with txStatus(). What a payout moved is read with
// payoutOf().
import { readFileSync } from 'node:fs';
import {
  Client, ContractExecuteTransaction, ContractId, Hbar, PrecheckStatusError, ReceiptStatusError, Status, TransactionId,
} from '@hiero-ledger/sdk';
import { Interface, type InterfaceAbi } from 'ethers';
import { AMBIGUOUS, operatorKey, SubmitError } from '../ledger/hcs.ts';
import { canonicalTxId } from '../ledger/ledger.ts';
import { checkClaim, isAddress, isBytes32, type Hex, type SignedBreach } from './breach.ts';

const MIRROR = 'https://testnet.mirrornode.hedera.com';
const MIRROR_TIMEOUT_MS = 30_000;
/** How long a write can still reach consensus after its valid start; every write is sent with exactly this. */
export const VALID_SECONDS = 120;
/** Waited past that window before a transaction the mirror node does not show is written off. */
export const MARGIN_SECONDS = 60;
const MAX_TINYBARS = 2n ** 63n - 1n;
const ENTITY_ID = /^\d+\.\d+\.\d+$/;
const TX_ID = /^(\d+\.\d+\.\d+)@(\d+)\.(\d{9})$/;
const MAX_UINT64 = 2n ** 64n - 1n;
const MAX_UINT256 = 2n ** 256n - 1n;

/**
 * Gas limits per write, at least twice what each used on the in-process EVM (checked by a test). Payout is
 * the largest: it pushes HBAR to the beneficiary, which on Hedera may create a hollow account.
 */
export const GAS = { deposit: 60_000, issue: 300_000, payout: 600_000, expire: 120_000, claimFor: 120_000 } as const;

const ARTIFACT = new URL('../../contracts/out/WarrantyVault.json', import.meta.url);
const VAULT = new Interface((JSON.parse(readFileSync(ARTIFACT, 'utf8')) as { abi: InterfaceAbi }).abi);
const FEED = new Interface([
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
]);

export interface VaultTx {
  txId: string;
}

export interface CoverState {
  beneficiary: Hex;
  coverageUsdE8: bigint;
  expiry: number;
  /** 0 none, 1 live (also after a partial payout), 2 paid, 3 expired. */
  status: 0 | 1 | 2 | 3;
}

export interface VaultState {
  /** Contract balance less what is owed to beneficiaries, in tinybars. */
  balance: bigint;
  required: bigint;
  priceE8: bigint;
  updatedAt: number;
  /** Unix seconds (with fraction) of the mirror node's balance snapshot, when it gives one. */
  balanceAt?: number;
}

/**
 * What the mirror node says of one transaction id. failed: it failed at consensus, or the mirror node is past
 * its validity window plus a margin and does not show it, so it can never land. unknown: it may still land, or
 * the mirror node shows only a duplicate of it.
 */
export type TxStatus = 'success' | 'failed' | 'unknown';

/**
 * Rules for callers:
 * - Each write takes a transaction id the caller saved before the call. An id is passed to a write at most
 *   once: a write that throws anything other than a SubmitError with rejected set may still land, and is
 *   recovered only by lookup (txStatus, or cover() where it applies), never by sending under that id again.
 * - state() is advisory: the balance and the contract values come from separate, non-atomic mirror reads.
 * - A cover() status read soon after a send does not prove the send will not land; txStatus settles it.
 */
export interface Vault {
  vaultId: string;
  evmAddress: Hex;
  issue(txId: string, a: { coverId: Hex; beneficiary: Hex; coverageUsdE8: bigint; expiry: number }): Promise<VaultTx>;
  payout(txId: string, b: SignedBreach): Promise<VaultTx>;
  expire(txId: string, coverId: Hex): Promise<VaultTx>;
  deposit(txId: string, amount: bigint): Promise<VaultTx>;
  claimFor?(txId: string, beneficiary: Hex): Promise<VaultTx>;
  owed?(beneficiary: Hex): Promise<bigint>;
  cover(coverId: Hex): Promise<CoverState>;
  state(): Promise<VaultState>;
  evmAddressOf(accountId: string): Promise<Hex>;
  txStatus(txId: string): Promise<TxStatus>;
  /**
   * What the payout transaction txId did, from its contract result on the mirror node: paid is the sum of
   * its Paid events, credited the part of that the push could not deliver (Credited events), which stays
   * in the vault as owed. undefined while the mirror node does not show the result yet.
   */
  payoutOf(txId: string): Promise<PayoutResult | undefined>;
  /**
   * The vault error a failed call reverted with ('BadBreachTime', ...), from the mirror node. null: the mirror node
   * shows the call's result but no error it can name. undefined: it shows no result, either not yet or because
   * the call never reached consensus (a refusal at precheck).
   */
  revertOf(txId: string): Promise<string | null | undefined>;
  /** Unix seconds of the consensus time of a successful transaction: the block time the vault saw. undefined if not shown. */
  consensusTimeOf(txId: string): Promise<number | undefined>;
}

/** Tinybars a payout transaction paid, and how much of that was credited to `owed` instead of sent. */
export interface PayoutResult {
  paid: bigint;
  credited: bigint;
}

export interface VaultCall {
  fn: 'issue' | 'payout' | 'expire' | 'deposit' | 'claimFor';
  data: Hex;
  gas: number;
  /** Tinybars sent with the call. */
  value: bigint;
}

/**
 * The parts of a vault that touch a network. execute sends one call in the transaction txId and returns once
 * it succeeded, under the Submit rules of src/ledger/hcs.ts: never another id, one attempt, and a SubmitError
 * with rejected set only when txId can never succeed.
 */
export interface VaultConnection {
  vaultId: string;
  evmAddress: Hex;
  execute(txId: string, call: VaultCall): Promise<void>;
  mirrorFetch: typeof fetch;
  /** Awaited before anything that depends on evmAddress; throws if the address cannot be trusted. */
  ready?: () => Promise<void>;
}

// Tinybar balances can pass 2^53, so a numeric balance is read from the source text.
const exact = (key: string, value: unknown, context?: { source: string }) =>
  key === 'balance' && typeof value === 'number' ? BigInt(context!.source) : value;

async function mirror(mirrorFetch: typeof fetch, path: string, init?: RequestInit, orNothing = false): Promise<unknown> {
  const url = MIRROR + path;
  const res = await mirrorFetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(MIRROR_TIMEOUT_MS) });
  if (res.status === 404 && orNothing) return undefined;
  if (!res.ok) throw new Error(`mirror node answered HTTP ${res.status} for ${url}`);
  const text = await res.text();
  try {
    return JSON.parse(text, exact);
  } catch {
    throw new Error(`mirror node sent a body that is not JSON for ${url}`);
  }
}

const object = (value: unknown, what: string): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`mirror node: ${what} is not an object`);
  return value as Record<string, unknown>;
};

const safeNumber = (value: bigint, what: string): number => {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${what} does not fit a number`);
  return Number(value);
};

/** A vault over a connection; hederaVault is the one for testnet. */
export function vaultClient(c: VaultConnection): Vault {
  const { vaultId, evmAddress, mirrorFetch } = c;
  const ready = c.ready ?? (async () => {});

  const call = async (to: Hex, iface: Interface, fn: string, args: unknown[] = []) => {
    const data = iface.encodeFunctionData(fn, args);
    const body = object(
      await mirror(mirrorFetch, '/api/v1/contracts/call', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ block: 'latest', estimate: false, to, data }),
      }),
      'contract call answer',
    );
    const result = body['result'];
    if (typeof result !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(result)) throw new Error(`mirror node: ${fn}() gave no hex result`);
    try {
      return iface.decodeFunctionResult(fn, result);
    } catch {
      throw new Error(`mirror node: ${fn}() result could not be decoded`);
    }
  };
  const read = async (fn: string, args: unknown[] = []) => {
    await ready();
    return call(evmAddress, VAULT, fn, args);
  };

  const send = async (txId: string, fn: VaultCall['fn'], args: unknown[], value = 0n): Promise<VaultTx> => {
    await ready();
    await c.execute(txId, { fn, data: VAULT.encodeFunctionData(fn, args) as Hex, gas: GAS[fn], value });
    return { txId };
  };

  const idParts = (txId: string): [string, string, string] => {
    const match = TX_ID.exec(canonicalTxId(txId));
    if (!match) throw new TypeError('not a plain Hedera transaction id');
    return [match[1]!, match[2]!, match[3]!];
  };
  /** The mirror node's contract result of a transaction, or undefined while it does not show one. */
  const contractResult = async (txId: string): Promise<Record<string, unknown> | undefined> => {
    const [account, seconds, nanos] = idParts(txId);
    await ready();
    const found = await mirror(mirrorFetch, `/api/v1/contracts/results/${account}-${seconds}-${nanos}`, undefined, true);
    return found === undefined ? undefined : object(found, 'contract result');
  };

  const coverId = (id: Hex): Hex => {
    if (!isBytes32(id)) throw new TypeError('cover id is not 32 bytes of hex');
    return id;
  };

  return {
    vaultId,
    evmAddress,

    async issue(txId, a) {
      if (!isAddress(a.beneficiary)) throw new TypeError('beneficiary is not a 20-byte hex address');
      if (typeof a.coverageUsdE8 !== 'bigint' || a.coverageUsdE8 <= 0n || a.coverageUsdE8 > MAX_UINT256) {
        throw new RangeError('coverageUsdE8 must be a positive uint256');
      }
      if (!Number.isSafeInteger(a.expiry) || a.expiry <= 0 || BigInt(a.expiry) > MAX_UINT64) throw new RangeError('expiry is not a uint64 of seconds');
      return send(txId, 'issue', [coverId(a.coverId), a.beneficiary, a.coverageUsdE8, a.expiry]);
    },

    async payout(txId, b) {
      checkClaim(b.claim);
      if (b.claim.vault.toLowerCase() !== evmAddress.toLowerCase()) throw new Error('the breach is signed for another vault');
      if ((b.v !== 27 && b.v !== 28) || !isBytes32(b.r) || !isBytes32(b.s)) throw new TypeError('malformed breach signature');
      const { coverId: id, evidence, breachedAt } = b.claim;
      return send(txId, 'payout', [id, evidence, breachedAt, b.v, b.r, b.s]);
    },

    async expire(txId, id) {
      return send(txId, 'expire', [coverId(id)]);
    },

    async deposit(txId, amount) {
      if (typeof amount !== 'bigint' || amount <= 0n || amount > MAX_TINYBARS) {
        throw new RangeError('deposit must be a positive number of tinybars no larger than 2^63 - 1');
      }
      return send(txId, 'deposit', [], amount);
    },

    async claimFor(txId, beneficiary) {
      if (!isAddress(beneficiary)) throw new TypeError('beneficiary is not a 20-byte hex address');
      return send(txId, 'claimFor', [beneficiary]);
    },

    async owed(beneficiary) {
      if (!isAddress(beneficiary)) throw new TypeError('beneficiary is not a 20-byte hex address');
      const [amount] = await read('owed', [beneficiary]);
      return amount as bigint;
    },

    async cover(id) {
      const [beneficiary, coverageUsdE8, expiry, status] = await read('covers', [coverId(id)]);
      const s = Number(status);
      if (s !== 0 && s !== 1 && s !== 2 && s !== 3) throw new Error(`vault reported an unknown cover status ${s}`);
      return {
        beneficiary: (beneficiary as string).toLowerCase() as Hex,
        coverageUsdE8: coverageUsdE8 as bigint,
        expiry: safeNumber(expiry as bigint, 'expiry'),
        status: s,
      };
    },

    async state() {
      await ready();
      const account = object(await mirror(mirrorFetch, `/api/v1/accounts/${vaultId}`), 'vault account');
      const snapshot = object(account['balance'], 'vault balance');
      const contractBalance = snapshot['balance'];
      if (typeof contractBalance !== 'bigint') throw new Error('mirror node: vault balance is not a number');
      const stamp = snapshot['timestamp'];
      const balanceAt = typeof stamp === 'string' && /^\d{1,12}(\.\d{1,9})?$/.test(stamp) ? Number(stamp) : undefined;
      const [[owed], [required], [feed]] = await Promise.all([read('totalOwed'), read('required'), read('feed')]);
      const [, answer, , updatedAt] = await call((feed as string) as Hex, FEED, 'latestRoundData');
      return {
        balance: contractBalance - (owed as bigint),
        required: required as bigint,
        priceE8: answer as bigint,
        updatedAt: safeNumber(updatedAt as bigint, 'updatedAt'),
        ...(balanceAt !== undefined && { balanceAt }),
      };
    },

    async evmAddressOf(accountId) {
      if (!ENTITY_ID.test(accountId)) throw new TypeError('not a Hedera account id');
      const evm = object(await mirror(mirrorFetch, `/api/v1/accounts/${accountId}`), 'account')['evm_address'];
      if (!isAddress(evm)) throw new Error(`mirror node: account ${accountId} has no EVM address`);
      return evm.toLowerCase() as Hex;
    },

    async txStatus(txId) {
      const match = TX_ID.exec(canonicalTxId(txId));
      if (!match) throw new TypeError('not a plain Hedera transaction id');
      const [, account, seconds = '', nanos = ''] = match;
      const lastChance = (BigInt(seconds) + BigInt(VALID_SECONDS + MARGIN_SECONDS)) * 1_000_000_000n + BigInt(nanos);
      // Read before the lookup, so the lookup sees at least this much of the history.
      const newest = object(await mirror(mirrorFetch, '/api/v1/transactions?limit=1&order=desc'), 'newest transaction answer');
      const latest = (newest['transactions'] as { consensus_timestamp?: unknown }[] | undefined)?.[0]?.consensus_timestamp;
      let reached: bigint | undefined;
      if (latest !== undefined) {
        const m = typeof latest === 'string' ? /^(\d+)\.(\d{1,9})$/.exec(latest) : null;
        if (!m) throw new Error('mirror node sent an unusable consensus timestamp');
        reached = BigInt(m[1]!) * 1_000_000_000n + BigInt(m[2]!.padEnd(9, '0'));
      }
      const gone = reached !== undefined && reached > lastChance;
      const found = await mirror(mirrorFetch, `/api/v1/transactions/${account}-${seconds}-${nanos}`, undefined, true);
      if (found === undefined) return gone ? 'failed' : 'unknown';
      const list = object(found, 'transaction answer')['transactions'];
      if (!Array.isArray(list)) throw new Error('mirror node answer has no transactions');
      // The transaction itself, not a child it made or a scheduled one.
      const own = (list as { result?: unknown; nonce?: unknown; scheduled?: unknown }[]).filter(
        (t) => (t.nonce ?? 0) === 0 && t.scheduled !== true,
      );
      if (own.some((t) => t.result === 'SUCCESS')) return 'success';
      // A duplicate only says another copy reached consensus; that copy decides.
      if (own.some((t) => typeof t.result === 'string' && t.result !== 'DUPLICATE_TRANSACTION')) return 'failed';
      // Seen only as a duplicate: the copy that reached consensus decides, whatever the time.
      if (own.length > 0) return 'unknown';
      return gone ? 'failed' : 'unknown';
    },

    async payoutOf(txId) {
      const body = await contractResult(txId);
      if (body === undefined) return undefined;
      if (typeof body['result'] !== 'string') return undefined;
      // A payout that did not succeed moved nothing.
      if (body['result'] !== 'SUCCESS') return { paid: 0n, credited: 0n };
      const logs = body['logs'];
      if (!Array.isArray(logs)) throw new Error('mirror node: contract result has no logs');
      let paid = 0n;
      let credited = 0n;
      for (const raw of logs as unknown[]) {
        const log = object(raw, 'log');
        // Only the vault's own events: a beneficiary contract could emit look-alikes.
        const address = typeof log['address'] === 'string' ? log['address'].toLowerCase() : undefined;
        if (log['contract_id'] !== vaultId && address !== evmAddress.toLowerCase()) continue;
        const { topics, data } = log;
        if (!Array.isArray(topics) || !topics.every((t) => typeof t === 'string') || typeof data !== 'string') continue;
        let parsed;
        try {
          parsed = VAULT.parseLog({ topics: topics as string[], data });
        } catch {
          continue;
        }
        if (parsed?.name === 'Paid') paid += parsed.args.getValue('amount') as bigint;
        else if (parsed?.name === 'Credited') credited += parsed.args.getValue('amount') as bigint;
      }
      if (credited > paid) throw new Error('mirror node: a payout credited more than it paid');
      return { paid, credited };
    },

    async revertOf(txId) {
      const found = await contractResult(txId);
      if (found === undefined) return undefined;
      const error = found['error_message'];
      if (typeof error !== 'string' || !/^0x[0-9a-fA-F]{8,}$/.test(error)) return null;
      try {
        return VAULT.parseError(error)?.name ?? null;
      } catch {
        return null;
      }
    },

    async consensusTimeOf(txId) {
      const [account, seconds, nanos] = idParts(txId);
      const found = await mirror(mirrorFetch, `/api/v1/transactions/${account}-${seconds}-${nanos}`, undefined, true);
      if (found === undefined) return undefined;
      const list = object(found, 'transaction answer')['transactions'];
      if (!Array.isArray(list)) throw new Error('mirror node answer has no transactions');
      const own = (list as { result?: unknown; nonce?: unknown; scheduled?: unknown; consensus_timestamp?: unknown }[]).find(
        (t) => (t.nonce ?? 0) === 0 && t.scheduled !== true && t.result === 'SUCCESS',
      );
      const m = typeof own?.consensus_timestamp === 'string' ? /^(\d+)\.\d{1,9}$/.exec(own.consensus_timestamp) : null;
      return m ? Number(m[1]) : undefined;
    },
  };
}

/** The vault vaultId on testnet, written to as operatorId. evmAddress defaults to the contract's long-zero address. */
export function hederaVault(o: {
  operatorId: string;
  operatorKey: string;
  vaultId: string;
  mirrorFetch?: typeof fetch;
  evmAddress?: Hex;
}): Vault {
  const { operatorId, vaultId } = o;
  const { key, redact } = operatorKey(operatorId, o.operatorKey);
  // Not echoed: a swapped argument would put the key here.
  if (!ENTITY_ID.test(vaultId)) throw new Error('invalid vault contract id');
  if (o.evmAddress !== undefined && !isAddress(o.evmAddress)) throw new Error('invalid vault EVM address');
  const evmAddress = (o.evmAddress ?? `0x${ContractId.fromString(vaultId).toEvmAddress()}`).toLowerCase() as Hex;
  const mirrorFetch = o.mirrorFetch ?? fetch;

  // An address given explicitly is checked against the mirror node once, before the first use. A failed
  // lookup is tried again next time; a mismatch refuses every later call too.
  let verified: Promise<void> | undefined;
  const ready =
    o.evmAddress === undefined
      ? undefined
      : () =>
          (verified ??= (async () => {
            const named = object(await mirror(mirrorFetch, `/api/v1/contracts/${vaultId}`), 'vault contract')['evm_address'];
            if (!isAddress(named) || named.toLowerCase() !== evmAddress) {
              throw new Error(`the mirror node names another EVM address for vault ${vaultId} than the one given`);
            }
          })().catch((error: unknown) => {
            const mismatch = error instanceof Error && error.message.startsWith('the mirror node names another');
            if (!mismatch) verified = undefined;
            throw error;
          }));

  const execute = async (txId: string, { fn, data, gas, value }: VaultCall): Promise<void> => {
    // A definitive answer is a refusal at precheck, or a receipt saying the transaction failed.
    const failure = (error: unknown, definitive: boolean) => {
      const status = (error as { status?: Status } | null)?.status?.toString();
      const why = error instanceof Error ? error.message : String(error);
      // No cause: whatever the SDK attached has not been through redact.
      return new SubmitError(
        redact(`vault ${fn} on ${vaultId} failed (transaction ${txId}): ${why}`),
        definitive && status !== undefined && !AMBIGUOUS.has(status),
        status,
      );
    };
    let client: Client | undefined;
    try {
      if (!txId.startsWith(`${operatorId}@`)) throw failure(new Error(`not a transaction of ${operatorId}`), false);
      client = Client.forTestnet({ scheduleNetworkUpdate: false }).setOperator(operatorId, key);
      const tx = new ContractExecuteTransaction()
        .setTransactionId(TransactionId.fromString(txId))
        .setTransactionValidDuration(VALID_SECONDS)
        // The SDK would otherwise send again under an id of its own once this one expired.
        .setRegenerateTransactionId(false)
        // One node, once: so a refusal cannot hide an earlier send that may have got through.
        .setMaxAttempts(1)
        .setContractId(vaultId)
        .setGas(gas)
        .setFunctionParameters(Buffer.from(data.slice(2), 'hex'));
      if (value > 0n) tx.setPayableAmount(Hbar.fromTinybars(value.toString()));
      let response;
      try {
        response = await tx.execute(client);
      } catch (error) {
        throw failure(error, error instanceof PrecheckStatusError);
      }
      try {
        // Not response.getReceipt: when throttled it sends again under a new transaction id.
        const receipt = await response.getReceiptQuery(client).execute(client);
        if (receipt.status !== Status.Success) {
          throw new ReceiptStatusError({ status: receipt.status, transactionId: response.transactionId, transactionReceipt: receipt });
        }
      } catch (error) {
        throw failure(error, error instanceof ReceiptStatusError);
      }
    } catch (error) {
      throw error instanceof SubmitError ? error : failure(error, false);
    } finally {
      client?.close();
    }
  };

  return vaultClient({ vaultId, evmAddress, execute, mirrorFetch, ...(ready && { ready }) });
}
