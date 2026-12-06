// Live run of the Underwriter's vault defense on testnet, on a throwaway vault: deploy, fund it just above the
// collateral a cover needs but below the defense's 120 % buffer, issue the cover, then run the app's own
// defendVault (rule-based fallback, default guardrails) and check on the mirror node that the top-up landed.
// Spends testnet HBAR (about 1 HBAR stays in the throwaway vault). Takes the data directory's lock: stop serve first.
//   pnpm defense:live
import { setTimeout as sleep } from 'node:timers/promises';
import { PrivateKey, TransactionId } from '@hiero-ledger/sdk';
import { checkId, underwriterFrom } from '../src/app/config.ts';
import { lockDataDir } from '../src/app/lock.ts';
import { openData, openWarrantyData } from '../src/app/stack.ts';
import { depositToVault } from '../src/app/vault.ts';
import { llmComplete } from '../src/meter/server.ts';
import { defendVault, mirrorReserve } from '../src/underwriter/decisions.ts';
import { canonicalTxId, Ledger } from '../src/ledger/ledger.ts';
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
  if (missing.length > 0) throw new Error(`missing env vars: ${missing.join(', ')}`);
  checkId('BUYER_ID', env.BUYER_ID!);
  const { id: uw, key: uwKey } = underwriterFrom(env);
  const buyer = env.BUYER_ID!;
  const dataDir = env.DATA_DIR || 'data';
  release = lockDataDir(dataDir);
  const own = [uw, buyer, ...['FOUNDRY_ID', 'METER_ID'].flatMap((name) => (env[name] ? [env[name]!] : []))];
  for (const account of own) checkId('own account', account);
  const { outbox } = openData(dataDir, own);
  const uwData = openWarrantyData(dataDir, own);
  // The throwaway vault is not ours to keep: its side of every deposit goes in a scratch ledger, never in the real
  // vault ledger (that one is reconciled against VAULT_ID, and would show these entries as unmatched).
  const scratchVaultLedger = new Ledger(':memory:', own);
  const newTxId = () => canonicalTxId(TransactionId.generate(uw).toString());
  const signer = breachSigner(PrivateKey.generateECDSA());
  const feed = ORACLE_CONTRACT.toLowerCase() as Hex;

  console.log('1. deploy a throwaway vault');
  const vaultId = await deployVault({ operatorId: uw, operatorKey: uwKey, examiner: signer.evmAddress, feed });
  const evm = await mirrorEvmAddress(fetch, vaultId);
  await poll('vault settings', () => vaultSettings(fetch, evm));
  const vault = hederaVault({ operatorId: uw, operatorKey: uwKey, vaultId, ...(evm !== longZeroOf(vaultId) && { evmAddress: evm }) });
  console.log(`   vault ${vaultId}`);

  console.log('2. deposit 0.8 HBAR: above the 0.75 HBAR a half-HBAR cover will need, below its 0.9 HBAR (120 %) target');
  const { deposited } = await depositToVault({
    store: uwData.store, ledger: uwData.ledger, vaultLedger: scratchVaultLedger, outbox, vault, underwriterId: uw,
    amount: (ONE_HBAR * 8n) / 10n, log: (l) => console.log(`   ${l}`),
  });
  console.log(`   ${hashscanTx(deposited!.txId)}`);
  await poll('the deposit', async () => ((await balanceOf(vaultId)) > 0n ? true : undefined));

  console.log('3. issue a cover worth half an HBAR to the buyer');
  const state0 = await poll('vault state', () => vault.state());
  const issueTx = newTxId();
  await vault.issue(issueTx, {
    coverId: coverIdOf(`defense-live:${vaultId}`), beneficiary: await vault.evmAddressOf(buyer),
    coverageUsdE8: state0.priceE8 / 2n, expiry: Math.floor(Date.now() / 1000) + 3600,
  });
  console.log(`   ${hashscanTx(issueTx)}`);
  const before = await poll('required after issue', async () => {
    const s = await vault.state();
    return s.required > 0n ? s : undefined;
  });
  console.log(`   before: balance=${before.balance} required=${before.required} ratio=${(Number(before.balance) * 10000) / Number(before.required)} bps (target 12000)`);

  console.log('4. run the defense (the app\'s own defendVault; a model picks among the allowed actions, rule-based fallback)');
  const decision = await defendVault({
    store: uwData.store, ledger: uwData.ledger, vaultLedger: scratchVaultLedger, outbox, vault, underwriterId: uw,
    availableReserve: () => mirrorReserve(uw, fetch),
    ...(env.LLM_BASE_URL || env.NVIDIA_API_KEY ? { askModel: (prompt: string) => llmComplete(env, 90_000)(prompt, "fast") } : {}),
  });
  console.log(`   decision: ${decision.kind} chosenBy=${decision.chosenBy} deposit=${decision.depositTinybars} tinybars`);
  console.log(`   reason: ${decision.reason}`);
  if (decision.txId) console.log(`   ${hashscanTx(decision.txId)}`);

  console.log('5. check it on the mirror node');
  const after = await poll('the topped-up vault', async () => {
    const s = await vault.state();
    return s.balance >= before.balance + decision.depositTinybars && decision.depositTinybars > 0n ? s : undefined;
  }).catch(() => undefined);
  if (after === undefined || decision.kind !== 'top_up') {
    console.error('defense:live: the defense did not top the vault up');
    process.exitCode = 1;
  } else {
    console.log(`   after: balance=${after.balance} required=${after.required} ratio=${(Number(after.balance) * 10000) / Number(after.required)} bps`);
    console.log('   the defense topped the vault back above its target buffer.');
  }
} catch (error) {
  console.error(`defense:live: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  release?.();
}
