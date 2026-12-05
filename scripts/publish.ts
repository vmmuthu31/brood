// Publishes what is pending in the data directory to HCS and reconciles, buying nothing: the Foundry's record to
// its topic and, when the Underwriter is configured, the Underwriter's and the vault's to the Underwriter's topic.
// Writes to testnet. Stop `pnpm serve` first: one process per data directory.
//   pnpm publish-books
import { configFrom } from '../src/app/config.ts';
import { publishBooks } from '../src/app/publish.ts';
import { createTopic, hederaSubmit } from '../src/ledger/hcs.ts';

try {
  const { warranty, ...config } = configFrom(process.env);
  const { id, key } = config.foundry;
  const { problems } = await publishBooks({
    ...config,
    foundryId: id,
    createTopic: () => createTopic(id, key),
    submit: hederaSubmit(id, key),
    mirrorFetch: fetch,
    ...(warranty && {
      warranty: {
        underwriterId: warranty.underwriter.id,
        vaultId: warranty.vaultId,
        topicId: warranty.topicId,
        createTopic: () => createTopic(warranty.underwriter.id, warranty.underwriter.key),
        submit: hederaSubmit(warranty.underwriter.id, warranty.underwriter.key),
      },
    }),
  });
  if (problems.length > 0) {
    console.error(`publish-books: not complete:\n  ${problems.join('\n  ')}`);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`publish-books: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}
