// Puts the parts together: the meter, and a gateway whose model calls are bought from it over x402.
// One process per data directory, enforced by a lock on it.
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { PrivateKey } from '@hiero-ledger/sdk';
import type { x402ResourceServer } from '@x402/core/server';
import type { Express } from 'express';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Tier } from '../foundry/builder.ts';
import { signerFor } from '../foundry/verdict.ts';
import { serviceOfJob } from '../foundry/pipeline.ts';
import { gatewayApp, x402Paywall } from '../gateway/server.ts';
import { economy, type EconomyConfig } from '../kernel/economy.ts';
import { EventStore } from '../kernel/events.ts';
import { Outbox } from '../kernel/outbox.ts';
import { bookCapital } from '../ledger/hcs.ts';
import { Ledger } from '../ledger/ledger.ts';
import { lockDataDir } from './lock.ts';
import { infer, meterFetch } from '../meter/client.ts';
import { meterApp } from '../meter/server.ts';
import { resourceServer } from '../payments/x402-server.ts';
import { DEFAULT_PARENT_NAME, type EnsProjection, LOCAL_PROJECTION, localEnsProjection } from '../registry/ens.ts';
import type { Fetcher } from '../sources/fetcher.ts';
import { type Underwriter, underwriter } from '../underwriter/agent.ts';
import { DEFAULT_GUARDRAILS, defense, type Guardrails, mirrorReserve } from '../underwriter/decisions.ts';
import { breachSigner } from '../vault/breach.ts';
import type { Vault } from '../vault/client.ts';
import { WAIT_REPORT_EVERY_MS, warrantyTick, type WarrantyDeps } from '../warranty/worker.ts';

/** What the Foundry pays our meter for one completion, in tinybars. */
export const METER_PRICE = 100_000n;
/** What it pays for one completion on the strong model. */
export const METER_PRICE_STRONG = 2n * METER_PRICE;
/** How often the warranty worker runs: it defends the vault, issues pending covers, retests, settles and expires. */
export const WARRANTY_TICK_MS = 60_000;

/** The Underwriter and its vault, run beside the Foundry in the same process. */
/**
 * What a live service costs the Foundry in network fees, from the live runs of 2026-12-06: the Foundry's fees grew
 * by 3,474,737 tinybars over one full warranted lifecycle (about 5 to 7 HCS messages). Rounded up. A guess for a
 * quote, not a measurement per message; override with PUBLICATION_COST_TINYBARS.
 */
export const LIVE_PUBLICATION_COST = 3_500_000n;

/** The publication cost a live run quotes with: PUBLICATION_COST_TINYBARS, or LIVE_PUBLICATION_COST. */
export function publicationCostFrom(env: NodeJS.ProcessEnv): bigint {
  const raw = env.PUBLICATION_COST_TINYBARS;
  if (raw === undefined || raw === '') return LIVE_PUBLICATION_COST;
  if (!/^\d+$/.test(raw)) throw new Error('PUBLICATION_COST_TINYBARS must be a whole number of tinybars');
  return BigInt(raw);
}

export interface StackWarranty {
  underwriterId: string;
  /** The vault, written to as the Underwriter (hederaVault on testnet). */
  vault: Vault;
  /** Sends a premium from the Foundry to the Underwriter (hederaTransfer of the Foundry on testnet). */
  payPremium: (txId: string, to: string, amount: bigint) => Promise<void>;
  /**
   * Sends a refund of an abandoned cover's activation fee from the Foundry to the buyer. Default: payPremium,
   * which is already a transfer from the Foundry under the Submit rules, so no second key or sender is wired.
   */
  refundActivation?: (txId: string, to: string, amount: bigint) => Promise<void>;
  /** For the fresh accounts of retests and the Underwriter's reserve. Default: fetch. */
  mirrorFetch?: typeof fetch;
  /** The vault defense's guardrails (from the config). Default: DEFAULT_GUARDRAILS. */
  guardrails?: Guardrails;
  /** The worker's period. 0: no timer, only the run at the start and explicit ticks. */
  tickMs?: number;
  report?: (message: string) => void;
}

export interface StackOptions {
  dataDir: string;
  foundry: { id: string; key: string };
  meterId: string;
  ownAccounts: string[]; // besides the Foundry and the meter
  complete: (prompt: string, tier: Tier) => Promise<string>; // the model behind the meter
  /** Signs every verdict (EXAMINER_KEY, read with examinerKeyFrom). Held by the pipeline only. */
  examinerKey: PrivateKey;
  fetcher: Fetcher;
  x402?: () => x402ResourceServer; // the default asks the live facilitator
  host?: string; // of the gateway; the meter is only ever reached from this machine
  gatewayPort?: number; // 0 or none: any free port
  meterPort?: number;
  /** The economy policy, read from the books for each request. Without it none applies. */
  economy?: EconomyConfig;
  /** The Foundry's network fees per service, counted in every quote (see PipelineDeps.publicationCost). Default 0. */
  publicationCost?: bigint;
  /**
   * Runs before anything listens, so no request is taken before it ends. A throw stops the start. With a
   * warranty it is also given the Underwriter's and the vault's ledgers.
   */
  beforeListen?: (ledger: Ledger, warranty?: { ledger: Ledger; vaultLedger: Ledger }) => Promise<void>;
  /** Warrants every activation. Without it (stage 2) a paid activation goes alive at once. */
  warranty?: StackWarranty;
  /** The clock in milliseconds, shared by the gateway, the Underwriter and the warranty worker. */
  now?: () => number;
  /**
   * The parent of the services' ENS subnames (ENS_PARENT). With the warranty, a local ENS projection (not
   * on-chain) is rebuilt from kernel state at the start and after each warranty tick, and served at GET /ens/:name.
   */
  ensParent?: string;
}

export interface Stack {
  gatewayUrl: string;
  meterUrl: string;
  store: EventStore;
  ledger: Ledger;
  outbox: Outbox;
  warranty?: {
    underwriter: Underwriter;
    /** The Underwriter's own store and ledger, and the vault's ledger. */
    store: EventStore;
    ledger: Ledger;
    vaultLedger: Ledger;
    /**
     * One pass of the warranty worker, then a sync of the ENS projection; shares a pass already running.
     * Problems are reported, not thrown, and an ENS failure stops nothing.
     */
    tick: () => Promise<void>;
    /** The ENS projection: a local projection, not on-chain. */
    ens: EnsProjection;
  };
  /**
   * Stops listening, waits up to drainMs for the requests under way, then cuts what is left. The
   * meter stays open while the gateway drains, because an exam under way buys from it. Then releases
   * the data directory.
   */
  close: (drainMs?: number) => Promise<void>;
}

async function listen(app: Express, port: number, host: string): Promise<{ server: Server; url: string }> {
  const server = app.listen(port, host);
  await once(server, 'listening');
  const { port: bound } = server.address() as AddressInfo;
  // An address that means "every interface" is not one to connect to.
  const name = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host;
  return { server, url: `http://${name}:${bound}` };
}

/** Takes no new connections, and cuts the open ones at the deadline. */
function close(server: Server, deadline = 0): Promise<void> {
  return new Promise((resolve) => {
    // A connection kept alive after its last answer would otherwise hold the server open.
    const idle = setInterval(() => server.closeIdleConnections(), 50);
    const cut = setTimeout(() => server.closeAllConnections(), Math.max(0, deadline - Date.now()));
    server.close(() => {
      clearInterval(idle);
      clearTimeout(cut);
      resolve();
    });
  });
}

/** The records kept in a data directory. The caller holds its lock. */
export function openData(dataDir: string, ownAccounts: string[]) {
  return {
    store: new EventStore(join(dataDir, 'events.db')),
    ledger: new Ledger(join(dataDir, 'ledger.db'), ownAccounts),
    outbox: new Outbox(join(dataDir, 'outbox.db')),
  };
}

/**
 * The Underwriter's own store and ledger, and the vault's ledger, in the same data directory (and under its
 * lock). The outbox is shared: every key in it names its owner.
 */
export function openWarrantyData(dataDir: string, ownAccounts: string[]) {
  return {
    store: new EventStore(join(dataDir, 'underwriter-events.db')),
    ledger: new Ledger(join(dataDir, 'underwriter-ledger.db'), ownAccounts),
    vaultLedger: new Ledger(join(dataDir, 'vault-ledger.db'), ownAccounts),
  };
}

/**
 * Books the capital, trying again while the mirror node fails. The economy policy reads the capital from the
 * books, so serving with none would decline every request: after the last attempt this throws, unless capital
 * is already recorded, in which case it warns and returns so that a restart survives a mirror node outage.
 */
export async function bookCapitalFirst(
  ledger: Ledger,
  accountId: string,
  mirrorFetch: typeof fetch,
  { attempts = 5, delayMs = 3000, log = console.log, throughout = false }:
    { attempts?: number; delayMs?: number; log?: (line: string) => void; throughout?: boolean } = {},
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      log(`capital entries booked now: ${await bookCapital(ledger, accountId, mirrorFetch, { throughout })}`);
      return;
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      if (attempt >= attempts) {
        if (ledger.books().capital > 0n) {
          log(`WARNING: capital could not be refreshed after ${attempts} attempts; starting with the capital already recorded, which may be out of date: ${why}`);
          return;
        }
        throw new Error(`capital could not be booked after ${attempts} attempts, so nothing is served: ${why}`);
      }
      log(`capital not booked yet (attempt ${attempt} of ${attempts}): ${why}`);
      await sleep(delayMs);
    }
  }
}

/** Throws, before touching anything, if another process holds the data directory. */
export async function startStack(o: StackOptions): Promise<Stack> {
  const release = lockDataDir(o.dataDir);
  try {
    return await start(o, release);
  } catch (error) {
    release();
    throw error;
  }
}

async function start(o: StackOptions, release: () => void): Promise<Stack> {
  const { foundry, meterId, x402 = resourceServer, now = Date.now } = o;
  const own = [foundry.id, meterId, ...o.ownAccounts];
  const { store, ledger, outbox } = openData(o.dataDir, own);
  const policy = o.economy;
  // A bad config stops the start, not the first request.
  if (policy !== undefined) economy(ledger.books(), policy);
  // Built first, so a bad account or key stops the start before anything listens.
  const payMeter = meterFetch(foundry.id, foundry.key, { meterId, price: METER_PRICE });
  const payStrong = meterFetch(foundry.id, foundry.key, { meterId, price: METER_PRICE_STRONG });

  const w = o.warranty;
  // Built once the gateway's address is known. Hedera is authoritative; this only projects it.
  const registry: { ens?: EnsProjection } = {};
  let warranty: (Omit<NonNullable<Stack['warranty']>, 'ens'> & { deps: WarrantyDeps }) | undefined;
  if (w !== undefined) {
    const data = openWarrantyData(o.dataDir, [...own, w.underwriterId, w.vault.vaultId]);
    const report = w.report ?? ((m: string) => console.error(`warranty: ${m}`));
    const refundActivation = w.refundActivation ?? w.payPremium;
    const mirrorFetch = w.mirrorFetch ?? fetch;
    // A model picks among the candidate actions the guardrails already allow (it never moves funds itself); if it
    // fails or answers off-list, the deterministic fallback chooses. No swap adapter is wired (see the README).
    const defended = defense({
      store: data.store, ledger: data.ledger, vaultLedger: data.vaultLedger, outbox, vault: w.vault,
      underwriterId: w.underwriterId, guardrails: w.guardrails ?? DEFAULT_GUARDRAILS, now,
      availableReserve: () => mirrorReserve(w.underwriterId, mirrorFetch),
      askModel: (prompt) => o.complete(prompt, 'fast'),
    });
    const uw = underwriter({
      ...data, outbox, vault: w.vault, payPremium: w.payPremium, refundActivation,
      foundryStore: store, foundryLedger: ledger, foundryId: foundry.id, underwriterId: w.underwriterId, now, report,
      defense: defended,
    });
    const deps: WarrantyDeps = {
      foundryStore: store, foundryId: foundry.id, store: data.store, underwriterId: w.underwriterId, underwriter: uw,
      vault: w.vault, vaultLedger: data.vaultLedger, outbox, fetcher: o.fetcher, mirrorFetch,
      // Built here from the examiner key; the worker only ever sees the signer.
      breachSigner: breachSigner(o.examinerKey), now, report, defend: () => defended.run(),
    };
    const why = (error: unknown) => (error instanceof Error ? error.message : String(error));
    warranty = {
      ...data, underwriter: uw, deps,
      // The projection syncs after the pass, whatever became of it, and its failure is reported, never thrown.
      tick: () => warrantyTick(deps)
        .catch((error: unknown) => report(`tick failed: ${why(error)}`))
        .then(() => registry.ens?.sync())
        .catch((error: unknown) => report(`ENS projection sync failed: ${why(error)}`)),
    };
  }

  await o.beforeListen?.(ledger, warranty && { ledger: warranty.ledger, vaultLedger: warranty.vaultLedger });

  const meter = await listen(
    meterApp({ payTo: meterId, price: METER_PRICE, strongPrice: METER_PRICE_STRONG, complete: o.complete, server: x402() }),
    o.meterPort ?? 0,
    '127.0.0.1',
  );
  const buying = {
    fetch: payMeter,
    url: `${meter.url}/complete`,
    ledger,
    outbox,
    meterId,
    price: METER_PRICE,
    strong: { fetch: payStrong, url: `${meter.url}/complete-strong`, price: METER_PRICE_STRONG },
  };
  let gateway: Awaited<ReturnType<typeof listen>>;
  try {
    gateway = await listen(
      gatewayApp({
        store,
        ledger,
        fetcher: o.fetcher,
        ask: (jobId, prompt, tier) => infer(buying, jobId, prompt, serviceOfJob(jobId), tier),
        paywall: x402Paywall(foundry.id, x402()),
        foundryId: foundry.id,
        meterPrice: METER_PRICE,
        meterPriceStrong: METER_PRICE_STRONG,
        ...(o.publicationCost !== undefined && { publicationCost: o.publicationCost }),
        signer: signerFor(o.examinerKey),
        ...(policy !== undefined && { economy: () => economy(ledger.books(), policy) }),
        now,
        ...(warranty && {
          underwriter: warranty.underwriter,
          warranty: { store: warranty.store, vault: warranty.deps.vault },
          ens: { source: LOCAL_PROJECTION, backend: () => registry.ens?.backend() },
          books: () => ({ foundry: ledger.books(), underwriter: warranty.ledger.books(), vault: warranty.vaultLedger.books() }),
        }),
      }),
      o.gatewayPort ?? 0,
      o.host ?? '127.0.0.1',
    );
  } catch (error) {
    await close(meter.server);
    throw error;
  }
  // Once at the start, so covers left pending by a crash are issued, and then on a timer.
  let timer: ReturnType<typeof setInterval> | undefined;
  let last: Promise<void> = Promise.resolve();
  if (warranty !== undefined) {
    const uw = warranty.underwriter;
    registry.ens = localEnsProjection({
      store, gatewayUrl: gateway.url, payee: foundry.id, coverOf: (id) => uw.coverOf(id),
      parentName: o.ensParent ?? DEFAULT_PARENT_NAME, report: warranty.deps.report, now, reportEveryMs: WAIT_REPORT_EVERY_MS,
    });
    // Rebuilt at once after a start, so a restart serves the names before the first pass ends. It never throws.
    await registry.ens.sync();
    const { tick } = warranty;
    const run = () => (last = tick());
    run();
    const every = o.warranty!.tickMs ?? WARRANTY_TICK_MS;
    if (every > 0) timer = setInterval(run, every);
  }
  return {
    gatewayUrl: gateway.url,
    meterUrl: meter.url,
    store,
    ledger,
    outbox,
    ...(warranty && {
      warranty: {
        underwriter: warranty.underwriter, store: warranty.store, ledger: warranty.ledger, vaultLedger: warranty.vaultLedger,
        tick: () => (last = warranty.tick()),
        ens: registry.ens!,
      },
    }),
    close: async (drainMs = 0) => {
      const deadline = Date.now() + drainMs;
      clearInterval(timer);
      await close(gateway.server, deadline);
      await close(meter.server, deadline);
      // A pass under way may be sending to the vault: it finishes before the data directory is let go.
      await last;
      release();
    },
  };
}
