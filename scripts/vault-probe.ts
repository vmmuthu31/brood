// Live probe of the vault on testnet, on a throwaway vault whose examiner key lives only in this process:
// deploy, deposit 1 HBAR, issue a cover to the buyer, pay it out, and print what settles the assumptions
// the client makes (docs/probe-results.md): the units of `balance` and `msg.value` in the EVM (unitsPerHbar),
// whether the push to the buyer goes through with the 60k gas kept back, and how the mirror node lists the
// vault's transfers. Spends testnet HBAR; half an HBAR stays in the throwaway vault.
// The 1 HBAR it deposits leaves the Underwriter account, so it is booked in the Underwriter's ledger (under the
// data directory's lock: stop `pnpm serve` first); the Underwriter's account then still reconciles. Its fees
// (deploy, issue, payout) are fee-only transactions, booked by the next e2e or publish-books.
// Exits non-zero only if the units check fails; a credited push is inconclusive.
//   pnpm vault:probe
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { PrivateKey, TransactionId } from '@hiero-ledger/sdk';
import { checkId, underwriterFrom } from '../src/app/config.ts';
import { lockDataDir } from '../src/app/lock.ts';
import { openData, openWarrantyData } from '../src/app/stack.ts';
import { depositToVault } from '../src/app/vault.ts';
import { canonicalTxId } from '../src/ledger/ledger.ts';
import { hashscanTx } from '../src/payments/hashscan.ts';
import { ORACLE_CONTRACT } from '../src/sources/fetcher.ts';
import { breachSigner, coverIdOf, type Hex } from '../src/vault/breach.ts';
import { GAS, hederaVault } from '../src/vault/client.ts';
import {
  deployVault, longZeroOf, mirrorEvmAddress, settingsProblems, unitsVerdict, VAULT_UNITS_PER_HBAR, vaultSettings,
} from '../src/vault/deploy.ts';

const MIRROR = 'https://testnet.mirrornode.hedera.com';
const ONE_HBAR = 100_000_000n;
const SEND_RESERVE = 60_000;

const mirror = async (path: string): Promise<any> => {
  const res = await fetch(MIRROR + path, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`mirror node answered HTTP ${res.status} for ${path}`);
  return res.json();
};
const balanceOf = async (id: string): Promise<bigint> => BigInt((await mirror(`/api/v1/accounts/${id}`)).balance.balance);
/** Polls until found returns something, or gives up after tries. */
async function poll<T>(what: string, found: () => Promise<T | undefined>, tries = 20, delayMs = 3000): Promise<T> {
  for (let n = 1; ; n++) {
    const value = await found().catch(() => undefined);
    if (value !== undefined) return value;
    if (n >= tries) throw new Error(`${what}: not seen on the mirror node after ${tries} tries`);
    await sleep(delayMs);
  }
}

let release: (() => void) | undefined;
try {
  const env = process.env;
  const missing = ['UNDERWRITER_ID', 'UNDERWRITER_KEY', 'BUYER_ID'].filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`missing env vars: ${missing.join(', ')}. Copy .env.example to .env and fill them in.`);
  checkId('BUYER_ID', env.BUYER_ID!);
  // The same checks as serve: not the Foundry, meter or buyer account, and not their key.
  const { id: uw, key: uwKey } = underwriterFrom(env);
  const buyer = env.BUYER_ID!;
  const dataDir = env.DATA_DIR || 'data';
  release = lockDataDir(dataDir);
  // The ledger's own accounts only decide what is internal; the throwaway vault is not ours either way.
  const own = [uw, buyer, ...['FOUNDRY_ID', 'METER_ID'].flatMap((name) => (env[name] ? [env[name]!] : []))];
  for (const account of own) checkId('own account', account);
  const { outbox } = openData(dataDir, own);
  const uwData = openWarrantyData(dataDir, own);
  const newTxId = () => canonicalTxId(TransactionId.generate(uw).toString());
  // Throwaway: never written anywhere, never funded. Only this process can sign a breach for this vault.
  const signer = breachSigner(PrivateKey.generateECDSA());
  const feed = ORACLE_CONTRACT.toLowerCase() as Hex;

  console.log('1. deploy');
  const vaultId = await deployVault({ operatorId: uw, operatorKey: uwKey, examiner: signer.evmAddress, feed });
  const evm = await mirrorEvmAddress(fetch, vaultId);
  console.log(`   vault ${vaultId}, EVM address ${evm}, long-zero: ${evm === longZeroOf(vaultId)}`);
  const settings = await poll('vault settings', () => vaultSettings(fetch, evm));
  console.log(`   settings problems: ${JSON.stringify(settingsProblems(settings, { examiner: signer.evmAddress, feed }))}`);
  const vault = hederaVault({ operatorId: uw, operatorKey: uwKey, vaultId, ...(evm !== longZeroOf(vaultId) && { evmAddress: evm }) });

  console.log('2. deposit 1 HBAR (booked in the Underwriter ledger only: this vault is not ours to keep)');
  const { deposited } = await depositToVault({
    store: uwData.store, ledger: uwData.ledger, outbox, vault, underwriterId: uw, amount: ONE_HBAR, log: (l) => console.log(`   ${l}`),
  });
  console.log(`   ${hashscanTx(deposited!.txId)}`);
  const held = await poll('the deposit', async () => {
    const b = await balanceOf(vaultId);
    return b > 0n ? b : undefined;
  });
  console.log(`   mirror balance of the vault: ${held} tinybars (1 HBAR = ${ONE_HBAR})`);
  const state = await poll('vault state', () => vault.state());
  console.log(`   state: balance=${state.balance} required=${state.required} priceE8=${state.priceE8} updatedAt=${state.updatedAt}`);

  console.log('3. issue a cover worth half an HBAR to the buyer');
  const beneficiary = await vault.evmAddressOf(buyer);
  const coverId = coverIdOf(`probe:${vaultId}`);
  const coverageUsdE8 = state.priceE8 / 2n; // half an HBAR at the current price
  const issueTx = newTxId();
  await vault.issue(issueTx, { coverId, beneficiary, coverageUsdE8, expiry: Math.floor(Date.now() / 1000) + 3600 });
  console.log(`   ${hashscanTx(issueTx)}`);
  const issuedAt = await poll('the issue', () => vault.consensusTimeOf(issueTx));
  const required = (await poll('vault state', () => vault.state())).required;
  // required = ceil(coverage * unitsPerHbar * 1.5 / price): with the assumed units, 0.75 HBAR in tinybars.
  console.log(`   required after issue: ${required} (expected about ${(ONE_HBAR * 3n) / 4n} if unitsPerHbar = ${VAULT_UNITS_PER_HBAR})`);

  console.log('4. pay it out');
  await sleep(3000); // breachedAt must lie after the issue and before the payout's block time
  const before = await balanceOf(buyer);
  const evidence = `0x${createHash('sha256').update('brood vault probe').digest('hex')}` as Hex;
  const signed = signer.sign({ chainId: 296, vault: evm, coverId, evidence, breachedAt: issuedAt + 1 });
  const payoutTx = newTxId();
  await vault.payout(payoutTx, signed);
  console.log(`   ${hashscanTx(payoutTx)}`);
  const moved = await poll('the payout result', () => vault.payoutOf(payoutTx));
  const result = await mirror(`/api/v1/contracts/results/${payoutTx.replace('@', '-').replace(/\.(\d{9})$/, '-$1')}`);
  console.log(`   Paid ${moved.paid} vault units, of which credited (not pushed) ${moved.credited}`);
  console.log(`   gas used ${result.gas_used} of ${GAS.payout}; ${SEND_RESERVE} kept back from the push: ${moved.credited === 0n ? 'the push went through' : 'the push FAILED and was credited'}`);
  // From the payout's own record, its child transactions included: final once the contract result is shown.
  const record = await mirror(`/api/v1/transactions/${payoutTx.replace('@', '-').replace(/\.(\d{9})$/, '-$1')}`);
  let toBuyer = 0n;
  for (const t of record.transactions ?? []) {
    for (const line of t.transfers ?? []) if (line.account === buyer) toBuyer += BigInt(line.amount);
    console.log(`   payout record nonce=${t.nonce} ${t.result} transfers=${JSON.stringify(t.transfers)}`);
  }
  console.log(`   moved to the buyer by the payout: ${toBuyer} tinybars (expected about ${ONE_HBAR / 2n})`);
  const after = await poll('the buyer balance change', async () => {
    const b = await balanceOf(buyer);
    return b !== before ? b : undefined;
  }, 20).catch(() => before);
  console.log(`   buyer balance change on the mirror node: ${after - before} tinybars (may lag)`);
  const { verdict, message } = unitsVerdict({ paid: moved.paid, credited: moved.credited, toBuyer });
  console.log(`   ${message}`);
  if (verdict === 'fails') process.exitCode = 1;

  console.log('5. the vault on the mirror node');
  const listed = await mirror(`/api/v1/transactions?account.id=${vaultId}&order=asc&limit=100`);
  for (const t of listed.transactions ?? []) {
    const lines = (t.transfers ?? []).filter((l: { account: string }) => l.account === vaultId || l.account === buyer);
    console.log(`   ${t.transaction_id} nonce=${t.nonce} ${t.name} ${t.result} ${JSON.stringify(lines)}`);
  }
  console.log(`   cover after payout: ${JSON.stringify(await vault.cover(coverId), (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
} catch (error) {
  console.error(`vault:probe: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  release?.();
}
