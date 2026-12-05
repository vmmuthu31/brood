// Deploying a WarrantyVault on Hedera testnet, and reading back the settings it was deployed with. Used by
// `pnpm vault:deploy` and `pnpm vault:probe`; nothing here runs in serve.
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  Client, ContractCreateTransaction, ContractId, FileAppendTransaction, FileCreateTransaction, Hbar,
} from '@hiero-ledger/sdk';
import { Interface, type InterfaceAbi } from 'ethers';
import { operatorKey } from '../ledger/hcs.ts';
import { MAX_PRICE_AGE_S } from '../underwriter/agent.ts';
import { isAddress, type Hex } from './breach.ts';

/**
 * Vault units per HBAR. Assumed: Hedera's docs disagree on whether `msg.value` and `balance` in the EVM are
 * tinybars or 18-decimal units. `pnpm vault:probe` settles it; until it has run on testnet this is unverified.
 */
export const VAULT_UNITS_PER_HBAR = 100_000_000n;
/** The collateral the vault itself insists on: 150 %, the floor of the Underwriter's own ratio (policy.ratioBps). */
export const VAULT_MIN_RATIO_BPS = 15_000;
/** Gas for the contract creation. The bytecode is about 6 KB; this leaves a wide margin. */
export const DEPLOY_GAS = 3_000_000;

const MIRROR = 'https://testnet.mirrornode.hedera.com';
const ARTIFACT = JSON.parse(readFileSync(new URL('../../contracts/out/WarrantyVault.json', import.meta.url), 'utf8')) as {
  abi: InterfaceAbi;
  bytecode: string;
};
const VAULT = new Interface(ARTIFACT.abi);

/** The constructor arguments, ABI-encoded: feed, examiner, unitsPerHbar, maxPriceAge, minRatioBps. */
export function constructorArgs(o: { feed: Hex; examiner: Hex; unitsPerHbar?: bigint }): Uint8Array {
  if (!isAddress(o.feed) || !isAddress(o.examiner)) throw new TypeError('feed and examiner must be 20-byte hex addresses');
  const encoded = VAULT.encodeDeploy([
    o.feed, o.examiner, o.unitsPerHbar ?? VAULT_UNITS_PER_HBAR, MAX_PRICE_AGE_S, VAULT_MIN_RATIO_BPS,
  ]);
  return Buffer.from(encoded.slice(2), 'hex');
}

/** What a deployed vault was built with. */
export interface VaultSettings {
  examiner: Hex;
  feed: Hex;
  unitsPerHbar: bigint;
  maxPriceAge: bigint;
  minRatioBps: bigint;
}

/**
 * Every way the deployed settings differ from what the client assumes. maxPriceAge matters most: the
 * Underwriter refuses a price older than MAX_PRICE_AGE_S before it sends anything, and the vault refuses one
 * older than its own maxPriceAge, so the two must agree or covers are sent only to be refused.
 */
export function settingsProblems(
  s: VaultSettings,
  expected: { examiner: Hex; feed?: Hex; unitsPerHbar?: bigint },
): string[] {
  const problems: string[] = [];
  const want = {
    examiner: expected.examiner.toLowerCase(),
    feed: expected.feed?.toLowerCase(),
    unitsPerHbar: expected.unitsPerHbar ?? VAULT_UNITS_PER_HBAR,
  };
  if (s.examiner.toLowerCase() !== want.examiner) problems.push(`examiner is ${s.examiner}, expected ${want.examiner} (the EXAMINER_KEY address)`);
  if (want.feed !== undefined && s.feed.toLowerCase() !== want.feed) problems.push(`feed is ${s.feed}, expected ${want.feed}`);
  if (s.unitsPerHbar !== want.unitsPerHbar) problems.push(`unitsPerHbar is ${s.unitsPerHbar}, expected ${want.unitsPerHbar}`);
  if (s.maxPriceAge !== BigInt(MAX_PRICE_AGE_S)) {
    problems.push(`maxPriceAge is ${s.maxPriceAge}, but the client refuses prices older than ${MAX_PRICE_AGE_S} s (MAX_PRICE_AGE_S)`);
  }
  if (s.minRatioBps !== BigInt(VAULT_MIN_RATIO_BPS)) problems.push(`minRatioBps is ${s.minRatioBps}, expected ${VAULT_MIN_RATIO_BPS}`);
  return problems;
}

async function mirrorJson(mirrorFetch: typeof fetch, path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const res = await mirrorFetch(MIRROR + path, { ...init, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`mirror node answered HTTP ${res.status} for ${path}`);
  return (await res.json()) as Record<string, unknown>;
}

/** Reads one view of the vault through the mirror node's contract call. */
async function view(mirrorFetch: typeof fetch, to: Hex, fn: string): Promise<unknown> {
  const body = await mirrorJson(mirrorFetch, '/api/v1/contracts/call', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ block: 'latest', estimate: false, to, data: VAULT.encodeFunctionData(fn, []) }),
  });
  if (typeof body['result'] !== 'string') throw new Error(`mirror node: ${fn}() gave no result`);
  return VAULT.decodeFunctionResult(fn, body['result'])[0];
}

/** The settings of the vault at evmAddress, read from the chain. */
export async function vaultSettings(mirrorFetch: typeof fetch, evmAddress: Hex): Promise<VaultSettings & { underwriter: Hex }> {
  const [underwriter, examiner, feed, unitsPerHbar, maxPriceAge, minRatioBps] = await Promise.all(
    ['underwriter', 'examiner', 'feed', 'unitsPerHbar', 'maxPriceAge', 'minRatioBps'].map((fn) => view(mirrorFetch, evmAddress, fn)),
  );
  const lower = (a: unknown) => String(a).toLowerCase() as Hex;
  return {
    underwriter: lower(underwriter), examiner: lower(examiner), feed: lower(feed),
    unitsPerHbar: unitsPerHbar as bigint, maxPriceAge: maxPriceAge as bigint, minRatioBps: minRatioBps as bigint,
  };
}

/** The long-zero EVM address of a contract id: what a contract made by a HAPI ContractCreate is reached at. */
export const longZeroOf = (contractId: string): Hex => `0x${ContractId.fromString(contractId).toEvmAddress()}`.toLowerCase() as Hex;

/** The EVM address the mirror node names for a contract, waiting while it does not know the contract yet. */
export async function mirrorEvmAddress(mirrorFetch: typeof fetch, contractId: string, attempts = 10, delayMs = 3000): Promise<Hex> {
  for (let n = 1; ; n++) {
    try {
      const evm = (await mirrorJson(mirrorFetch, `/api/v1/contracts/${contractId}`))['evm_address'];
      if (isAddress(evm)) return evm.toLowerCase() as Hex;
      throw new Error(`mirror node names no EVM address for ${contractId}`);
    } catch (error) {
      if (n >= attempts) throw error;
      await sleep(delayMs);
    }
  }
}

/**
 * Deploys a vault with the operator as its underwriter (the deployer is the only account that can issue
 * cover or withdraw). Spends testnet HBAR on fees. Returns the contract id.
 */
export async function deployVault(o: {
  operatorId: string;
  operatorKey: string;
  examiner: Hex;
  feed: Hex;
  unitsPerHbar?: bigint;
}): Promise<string> {
  const { key, redact } = operatorKey(o.operatorId, o.operatorKey);
  const client = Client.forTestnet({ scheduleNetworkUpdate: false }).setOperator(o.operatorId, key);
  try {
    const bytecode = ARTIFACT.bytecode.replace(/^0x/, '');
    const fileTx = await new FileCreateTransaction()
      .setKeys([key.publicKey])
      .setContents(bytecode.slice(0, 4096))
      .setMaxTransactionFee(new Hbar(20))
      .execute(client);
    const fileId = (await fileTx.getReceipt(client)).fileId;
    if (fileId === null) throw new Error('the file create receipt names no file');
    if (bytecode.length > 4096) {
      const appendTx = await new FileAppendTransaction()
        .setFileId(fileId)
        .setContents(bytecode.slice(4096))
        .setMaxTransactionFee(new Hbar(20))
        .execute(client);
      await appendTx.getReceipt(client);
    }
    const response = await new ContractCreateTransaction()
      .setBytecodeFileId(fileId)
      .setConstructorParameters(constructorArgs(o))
      .setGas(DEPLOY_GAS)
      .setMaxTransactionFee(new Hbar(100))
      .execute(client);
    const receipt = await response.getReceipt(client);
    if (receipt.contractId === null) throw new Error('the deploy receipt names no contract');
    return receipt.contractId.toString();
  } catch (error) {
    // The SDK's messages are not trusted to leave the key out.
    throw new Error(redact(`vault deploy failed: ${error instanceof Error ? error.message : String(error)}`));
  } finally {
    client.close();
  }
}

/**
 * What one probe payout says about VAULT_UNITS_PER_HBAR. paid and credited come from the vault's own events, in
 * vault units; toBuyer is what the payout transaction moved to the buyer, in tinybars, from its mirror record.
 * Only a payout that was pushed can settle the units: a credited one moved nothing to the buyer whatever the units.
 */
export function unitsVerdict(o: { paid: bigint; credited: bigint; toBuyer: bigint }): {
  verdict: 'holds' | 'fails' | 'inconclusive';
  message: string;
} {
  if (o.credited > 0n) {
    return {
      verdict: 'inconclusive',
      message: `inconclusive, the push was credited (${o.credited} vault units owed to the buyer, not sent), so the units are not settled; the 60k gas reserve or the beneficiary may be the cause`,
    };
  }
  if (o.paid === 0n) return { verdict: 'inconclusive', message: 'inconclusive, the vault paid nothing' };
  if (o.toBuyer === o.paid) {
    return { verdict: 'holds', message: `unitsPerHbar = ${VAULT_UNITS_PER_HBAR} holds: the buyer got ${o.toBuyer} tinybars for ${o.paid} vault units` };
  }
  return {
    verdict: 'fails',
    message: `unitsPerHbar = ${VAULT_UNITS_PER_HBAR} does NOT hold: the vault paid ${o.paid} units and the buyer got ${o.toBuyer} tinybars. Change VAULT_UNITS_PER_HBAR in src/vault/deploy.ts and probe again`,
  };
}
