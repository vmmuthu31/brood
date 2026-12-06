// Live testnet run: our test buyer buys one warranted service. It spends testnet HBAR and writes to HCS.
// Stop `pnpm serve` first: one process per data directory. The vault must hold collateral (pnpm vault:deposit).
//   pnpm e2e            buy, cover, one healthy retest, publish, reconcile
//   pnpm e2e --breach   also break the source on purpose after that retest: over 16 minutes, ends in a payout
import { readFile } from 'node:fs/promises';
import { configFrom, WARRANTY_ENV } from '../src/app/config.ts';
import { breakable, runEndToEnd } from '../src/app/e2e.ts';
import { publicationCostFrom } from '../src/app/stack.ts';
import { testnetWarranty } from '../src/app/vault.ts';
import { loadRequest } from '../src/buyer/cli.ts';
import { examinerKeyFrom } from '../src/foundry/verdict.ts';
import { DEFAULT_ECONOMY_CONFIG } from '../src/kernel/economy.ts';
import { createTopic, hederaSubmit } from '../src/ledger/hcs.ts';
import { llmComplete } from '../src/meter/server.ts';
import { mirrorFetcher } from '../src/sources/fetcher.ts';

try {
  const env = process.env;
  const breach = process.argv.slice(2).includes('--breach');
  const llmReq = env.NVIDIA_API_KEY ? [] : ['LLM_BASE_URL'];
  const { warranty, ...config } = configFrom(env, ['BUYER_ID', 'BUYER_KEY', ...llmReq, ...WARRANTY_ENV]);
  const { id, key } = config.foundry;
  const uw = warranty!.underwriter;
  const request = new URL('../examples/balance-request-priced.json', import.meta.url);
  // Breaking it changes every answer, as of any time: what a pinned retest can prove.
  const source = breakable(mirrorFetcher());
  const { problems } = await runEndToEnd({
    stack: {
      ...config, complete: llmComplete(env), examinerKey: examinerKeyFrom(env), fetcher: source.fetcher,
      economy: DEFAULT_ECONOMY_CONFIG,
      publicationCost: publicationCostFrom(env),
      // The run drives the worker itself; no timer.
      warranty: { ...testnetWarranty(config.foundry, warranty!), tickMs: 0 },
    },
    buyer: { id: env.BUYER_ID!, key: env.BUYER_KEY! },
    request: loadRequest(JSON.parse(await readFile(request, 'utf8'))),
    topicId: config.topicId,
    createTopic: () => createTopic(id, key),
    submit: hederaSubmit(id, key),
    mirrorFetch: fetch,
    warranty: {
      topicId: warranty!.topicId,
      createTopic: () => createTopic(uw.id, uw.key),
      submit: hederaSubmit(uw.id, uw.key),
      ...(breach && { breakSource: source.break }),
    },
  });
  if (problems.length > 0) {
    console.error(`e2e: not the expected result:\n  ${problems.join('\n  ')}`);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`e2e: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}
