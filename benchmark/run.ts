// The benchmark command line.
//   node benchmark/run.ts register [--local]
//   node benchmark/run.ts run [--live] [--unregistered]
// Add `--dir <folder>` to use another folder than this one for manifest.json, registered.json and report.json.
// Secrets are read from the environment and never printed.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkId } from '../src/app/config.ts';
import { lockDataDir } from '../src/app/lock.ts';
import { blindSpotsHashOf } from './mutants.ts';
import { Outbox } from '../src/kernel/outbox.ts';
import { shutdownSandbox } from '../src/sandbox/run.ts';
import {
  anchorOnHcs, AnchorStuck, checkRegistration, codeHashOf, exitCodeFor, type Hashes, formatReport, gitCommit, isAnchored, loadManifest,
  readRegistered, RegistrationError, requireLive, runLive, runOffline, STATUS, verifiedRegistration, writeRegistered,
} from './lib.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export interface Io {
  log: (line: string) => void;
  error: (line: string) => void;
}

/** Publishes the hash with the Foundry account, through the outbox, to the topic of TOPIC_ID (or a new one). */
async function registerOnHcs(hashes: Hashes, env: Record<string, string | undefined>, log: Io['log']) {
  const missing = ['FOUNDRY_ID', 'FOUNDRY_KEY'].filter((n) => !env[n]);
  if (missing.length > 0) {
    throw new Error(`register needs these environment variables, which are not set: ${missing.join(', ')}. Use --local to record the hash without an HCS anchor.`);
  }
  const { FOUNDRY_ID: id, FOUNDRY_KEY: key } = env as Record<string, string>;
  checkId('FOUNDRY_ID', id);
  if (env.TOPIC_ID) checkId('TOPIC_ID', env.TOPIC_ID);
  const { createTopic, hederaSubmit } = await import('../src/ledger/hcs.ts');
  const { topicFor } = await import('../src/app/publish.ts');
  const { hashscanTx } = await import('../src/payments/hashscan.ts');
  const dataDir = env.DATA_DIR || 'data';
  const release = lockDataDir(dataDir);
  try {
    const topicId = await topicFor(env.TOPIC_ID || undefined, () => createTopic(id, key), log);
    const anchored = await anchorOnHcs({
      ...hashes, topicId, payer: id, submit: hederaSubmit(id, key), outbox: new Outbox(join(dataDir, 'outbox.db')),
    });
    log(`anchored on HCS: ${hashscanTx(anchored.txId)}`);
    return anchored;
  } finally {
    release();
  }
}

/** Runs a command and returns the exit status. */
export async function main(
  argv: string[],
  env: Record<string, string | undefined>,
  io: Io = { log: console.log, error: console.error },
  deps: { mirrorFetch?: typeof fetch } = {},
): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        local: { type: 'boolean', default: false },
        live: { type: 'boolean', default: false },
        unregistered: { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        'verify-anchor': { type: 'boolean', default: false },
        dir: { type: 'string', default: HERE },
      },
    });
    const [command, ...extra] = positionals;
    if (extra.length > 0 || (command !== 'register' && command !== 'run')) {
      io.error('usage: run.ts register [--local] [--force] | run [--live] [--unregistered] [--verify-anchor] [--dir <folder>]');
      return 2;
    }
    const dir = values.dir!;
    const { manifest, hash } = loadManifest(join(dir, 'manifest.json'));
    const codeHash = codeHashOf();
    const hashes: Hashes = { hash, codeHash, blindSpotsHash: blindSpotsHashOf() };
    if (command === 'register') {
      io.log(`manifest hash: ${hash}`);
      io.log(`code hash: ${codeHash}`);
      io.log(`blind spots hash: ${hashes.blindSpotsHash}`);
      const before = readRegistered(dir);
      if (before !== undefined && before !== 'invalid' && isAnchored(before) && !values.force) {
        io.error(`benchmark: this benchmark is already registered on HCS (transaction ${before.txId}). Registering again replaces that record: pass --force if that is what you want.`);
        return 1;
      }
      const anchor = values.local ? undefined : await registerOnHcs(hashes, env, io.log);
      const written = writeRegistered(dir, hashes, Date.now(), anchor, gitCommit());
      io.log(anchor ? STATUS.attested(anchor.txId) : STATUS.local);
      io.log(`wrote registered.json (${written.registeredAt})`);
      return 0;
    }
    // Refuses before anything runs, and before a live run could spend anything.
    let registration = checkRegistration(dir, hashes, values.unregistered);
    if (values['verify-anchor']) registration = await verifiedRegistration(dir, registration, deps.mirrorFetch ?? fetch);
    if (values.live) requireLive(env);
    let report = await runOffline({ manifest, manifestHash: hash, codeHash, blindSpotsHash: hashes.blindSpotsHash, registration });
    if (values.live) report = await liveRun(report, manifest, env, io);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    io.log(formatReport(report));
    return exitCodeFor(report);
  } catch (error) {
    io.error(`benchmark: ${messageOf(error)}`);
    return error instanceof RegistrationError ? 3 : error instanceof AnchorStuck ? 4 : 1;
  } finally {
    await shutdownSandbox();
  }
}

/** The live part: a stack on its own data directory, the real model, the real mirror node. */
async function liveRun(report: Awaited<ReturnType<typeof runOffline>>, manifest: Parameters<typeof runOffline>[0]['manifest'], env: Record<string, string | undefined>, io: Io) {
  const { configFrom } = await import('../src/app/config.ts');
  const { startStack } = await import('../src/app/stack.ts');
  const { examinerKeyFrom } = await import('../src/foundry/verdict.ts');
  const { loadService } = await import('../src/foundry/pipeline.ts');
  const { llmComplete } = await import('../src/meter/server.ts');
  const { mirrorFetcher } = await import('../src/sources/fetcher.ts');
  // No warranty here: a benchmark run buys nothing, so it never needs cover.
  const { warranty: _warranty, ...config } = configFrom(env, env.NVIDIA_API_KEY ? [] : ['LLM_BASE_URL']);
  // Its own directory, so the books of a benchmark run do not mix with the served ones.
  const stack = await startStack({
    ...config,
    dataDir: join(config.dataDir, 'benchmark'),
    complete: llmComplete(env),
    examinerKey: examinerKeyFrom(env),
    fetcher: mirrorFetcher(),
  });
  try {
    io.log('live: running every request through the real pipeline (this spends testnet HBAR on inference)');
    return await runLive(report, manifest, {
      gatewayUrl: stack.gatewayUrl,
      inferenceSpent: (id) =>
        stack.ledger.entries().filter((e) => e.serviceId === id && e.kind === 'inference' && e.direction === 'out')
          .reduce((sum, e) => sum + e.amount, 0n),
      specOf: (id) => {
        const spec = loadService(stack.store, id)?.spec;
        return spec === undefined ? undefined : spec.kind === 'code' ? spec.code : JSON.stringify(spec);
      },
      waitMs: 5000,
    });
  } finally {
    await stack.close(120_000);
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
