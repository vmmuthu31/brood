// Runs the meter, the gateway and the warranty worker so that outside teams can buy warranted services.
// Testnet only.
//   pnpm serve
import { bookCapitalFirst, publicationCostFrom, startStack } from '../src/app/stack.ts';
import { configFrom, WARRANTY_ENV } from '../src/app/config.ts';
import { testnetWarranty } from '../src/app/vault.ts';
import { examinerKeyFrom } from '../src/foundry/verdict.ts';
import { DEFAULT_ECONOMY_CONFIG, economy } from '../src/kernel/economy.ts';
import { llmComplete } from '../src/meter/server.ts';
import { hashscanAccount } from '../src/payments/hashscan.ts';
import { mirrorFetcher } from '../src/sources/fetcher.ts';

/** Longer than the facilitator is given to settle a payment. An exam can still outlast it. */
const DRAIN_MS = 120_000;

try {
  const env = process.env;
  const { warranty, ...config } = configFrom(env, [...WARRANTY_ENV]);
  const underwriterId = warranty!.underwriter.id;
  const stack = await startStack({
    ...config,
    complete: llmComplete(env),
    examinerKey: examinerKeyFrom(env),
    fetcher: mirrorFetcher(),
    host: env.GATEWAY_HOST || '127.0.0.1',
    gatewayPort: Number(env.GATEWAY_PORT || 4020),
    meterPort: Number(env.METER_PORT || 4021),
    economy: DEFAULT_ECONOMY_CONFIG,
    publicationCost: publicationCostFrom(env),
    // The worker runs once at the start (covers left pending are issued) and then every minute.
    warranty: testnetWarranty(config.foundry, warranty!),
    // Before any request is taken; if it keeps failing and no capital is recorded, serve does not start.
    beforeListen: async (ledger, books) => {
      await bookCapitalFirst(ledger, config.foundry.id, fetch);
      await bookCapitalFirst(books!.ledger, underwriterId, fetch, { throughout: true, log: (line) => console.log(`underwriter ${line}`) });
    },
  });
  let stopping = false;
  const stop = () => {
    if (stopping) process.exit(1); // asked twice
    stopping = true;
    console.log(`serve: finishing the requests under way, at most ${DRAIN_MS / 1000} s; signal again to cut them`);
    // Not an exit once the servers close: a payment can still be settling for a buyer who hung up.
    setTimeout(() => process.exit(1), DRAIN_MS).unref();
    void stack.close(DRAIN_MS);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  console.log(`gateway ${stack.gatewayUrl} (books: ${stack.gatewayUrl}/books)`);
  console.log(`buyers pay ${config.foundry.id}: ${hashscanAccount(config.foundry.id)}`);
  console.log(`underwriter ${underwriterId}, vault ${warranty!.vaultId}: ${hashscanAccount(warranty!.vaultId)}`);
  console.log(`meter ${stack.meterUrl}, local only`);
  const { mode } = economy(stack.ledger.books(), DEFAULT_ECONOMY_CONFIG);
  console.log(`economy mode: ${mode}${mode === 'shutdown' ? ' (every new request is declined: balance_low)' : ''}`);
} catch (error) {
  console.error(`serve: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
