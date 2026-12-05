// Deploys the WarrantyVault on testnet with the Underwriter as its underwriter (the deployer) and the
// Examiner's key as the only breach signer, then reads its settings back from the chain. Spends testnet HBAR.
//   pnpm vault:deploy [--force]
import { underwriterFrom } from '../src/app/config.ts';
import { examinerKeyFrom } from '../src/foundry/verdict.ts';
import { hashscanAccount } from '../src/payments/hashscan.ts';
import { ORACLE_CONTRACT } from '../src/sources/fetcher.ts';
import { breachSigner, type Hex } from '../src/vault/breach.ts';
import { deployVault, longZeroOf, mirrorEvmAddress, settingsProblems, vaultSettings } from '../src/vault/deploy.ts';

try {
  const env = process.env;
  const missing = ['UNDERWRITER_ID', 'UNDERWRITER_KEY', 'EXAMINER_KEY'].filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`missing env vars: ${missing.join(', ')}. Copy .env.example to .env and fill them in.`);
  // An Underwriter that is the Foundry, meter or buyer, or shares a key with one, is refused before anything is sent.
  const { id: operatorId, key: operatorKey } = underwriterFrom(env);
  // A second vault would leave the collateral of the first behind the old VAULT_ID.
  if (env.VAULT_ID) {
    if (!process.argv.includes('--force')) {
      throw new Error('VAULT_ID is already set: a vault is deployed. Pass --force to deploy another one.');
    }
    console.warn(`vault:deploy: WARNING: the data directory (${env.DATA_DIR || 'data'}) still holds the records of vault ${env.VAULT_ID}: its ledger, deposits and the covers issued on it. They stay there and do not move to the new vault; use a new DATA_DIR for the new vault, or keep the old vault's collateral in mind.`);
  }
  // Refused if it equals the Foundry, buyer or Underwriter key.
  const examiner = breachSigner(examinerKeyFrom(env)).evmAddress;
  const feed = ORACLE_CONTRACT.toLowerCase() as Hex;
  console.log(`deploying a vault: underwriter ${operatorId}, examiner ${examiner}, feed ${feed}`);
  const vaultId = await deployVault({ operatorId, operatorKey, examiner, feed });
  console.log(`vault ${vaultId}: ${hashscanAccount(vaultId)}`);

  // A HAPI ContractCreate gives the long-zero address; breach signatures name whatever the chain says it is.
  const evm = await mirrorEvmAddress(fetch, vaultId);
  const longZero = longZeroOf(vaultId);
  console.log(`EVM address ${evm} (${evm === longZero ? 'the long-zero form of the id' : `NOT the long-zero form ${longZero}`})`);

  const settings = await vaultSettings(fetch, evm);
  console.log(`settings: ${JSON.stringify(settings, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
  const problems = settingsProblems(settings, { examiner, feed });
  console.log('Add these lines to .env:');
  console.log(`VAULT_ID=${vaultId}`);
  if (evm !== longZero) console.log(`VAULT_EVM_ADDRESS=${evm}`);
  if (problems.length > 0) {
    console.error(`vault:deploy: the vault does not have the expected settings:\n  ${problems.join('\n  ')}`);
    process.exitCode = 1;
  } else {
    console.log('Then put collateral in it: pnpm vault:deposit <tinybars>');
  }
} catch (error) {
  console.error(`vault:deploy: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
