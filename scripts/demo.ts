// Offline demo, no keys, no network, spends nothing: the whole Brood lifecycle against fakes of the facilitator,
// mirror node, model, HCS and vault. It runs the offline breach test of test/e2e.test.ts with its log shown:
// quote, hidden-test exam, paid activation and call, on-chain cover (fake vault), retest, a source broken on
// purpose, quarantine, confirmation, signed breach, payout, retirement, revoked ENS name, three reconciled books.
// Time is simulated (the 15-minute retest wait does not really wait). For the real testnet runs see docs/live-*.txt.
//   pnpm demo
import { spawnSync } from 'node:child_process';

console.log('Brood offline demo: all fakes, nothing leaves this machine, no testnet.');
console.log('Account ids, topic ids, settlement ids and HashScan links printed below are FAKE (they exist only in this demo).');
console.log('The real testnet runs, with real links, are in docs/live-e2e-run.txt, docs/live-breach-run.txt, docs/live-defense-run.txt.\n');
const run = spawnSync(
  'pnpm',
  ['exec', 'vitest', 'run', 'test/e2e.test.ts', '-t', 'covers the sale; a broken source', '--disable-console-intercept', '--reporter=dot'],
  { stdio: 'inherit', env: { ...process.env, BROOD_DEMO: '1' } },
);
process.exitCode = run.status ?? 1;
