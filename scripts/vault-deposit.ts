// Moves collateral from the Underwriter into the vault and books it in both ledgers. Spends testnet HBAR.
// Stop `pnpm serve` first: one process per data directory. A deposit an earlier run left halfway is finished
// instead, and nothing new is sent unless --new is given.
//   pnpm vault:deposit <tinybars> [--new]
import { configFrom, WARRANTY_ENV } from '../src/app/config.ts';
import { lockDataDir } from '../src/app/lock.ts';
import { openData, openWarrantyData } from '../src/app/stack.ts';
import { depositToVault, testnetWarranty } from '../src/app/vault.ts';
import { hashscanTx } from '../src/payments/hashscan.ts';

try {
  const args = process.argv.slice(2);
  const alsoNew = args.includes('--new');
  const [raw, ...extra] = args.filter((a) => a !== '--new');
  const usage = 'usage: pnpm vault:deposit <tinybars> [--new], a positive whole number up to 2^63 - 1 (100000000 is 1 HBAR)';
  if (raw === undefined || extra.length > 0 || !/^[1-9]\d{0,18}$/.test(raw)) throw new Error(usage);
  const amount = BigInt(raw);
  if (amount > 2n ** 63n - 1n) throw new Error(usage);
  const { warranty, ...config } = configFrom(process.env, [...WARRANTY_ENV]);
  const release = lockDataDir(config.dataDir);
  try {
    const own = [config.foundry.id, config.meterId, ...config.ownAccounts];
    const { outbox } = openData(config.dataDir, own);
    const data = openWarrantyData(config.dataDir, own);
    const { vault } = testnetWarranty(config.foundry, warranty!);
    const done = await depositToVault({ ...data, outbox, vault, underwriterId: warranty!.underwriter.id, amount, alsoNew });
    for (const d of done.resumed) console.log(`finished an earlier deposit of ${d.amount} tinybars: ${hashscanTx(d.txId)}`);
    for (const d of done.refused) console.log(`an earlier deposit of ${d.amount} tinybars was refused, nothing moved: ${hashscanTx(d.txId)}`);
    if (done.deposited !== undefined) {
      console.log(`deposited ${done.deposited.amount} tinybars: ${hashscanTx(done.deposited.txId)}`);
    } else {
      console.log(`no new deposit of ${amount} tinybars was sent: run again with --new if it is still wanted`);
    }
    console.log(`vault ledger: deposited=${data.vaultLedger.books().deposited} tinybars`);
  } finally {
    release();
  }
} catch (error) {
  console.error(`vault:deposit: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
