// The whole run: book the capital, serve, buy one service as our own test buyer, publish the record to HCS
// and compare the ledgers with the chain. With the warranty (stage 3) the activation is covered by the
// Underwriter, the service is retested, and with breakSource its source is broken on purpose after a healthy
// retest, so the retests quarantine it, confirm the breach and the vault pays the buyer.
import { type BuyerRequest, runBuyer } from '../buyer/cli.ts';
import { bookFees, feeTotal } from '../ledger/fees.ts';
import { loadService } from '../foundry/pipeline.ts';
import { DEFAULT_ECONOMY_CONFIG } from '../kernel/economy.ts';
import { bookCapital, publishPending, reconcileSettled, type Submit } from '../ledger/hcs.ts';
import type { Books, Entry } from '../ledger/ledger.ts';
import { payingFetch } from '../payments/x402-client.ts';
import type { Fetcher } from '../sources/fetcher.ts';
import { DEFAULT_PARENT_NAME, serviceSubname } from '../registry/ens.ts';
import type { Cover } from '../underwriter/agent.ts';
import { CONFIRM_DELAY_MS, RETEST_INTERVAL_MS } from '../warranty/worker.ts';
import { differences, topicFor } from './publish.ts';
import { type StackOptions, startStack } from './stack.ts';

/** Ticks after the confirm delay, SETTLE_DELAY_MS apart, given to the payout to show on the mirror node. */
export const SETTLE_TICKS = 12;
export const SETTLE_DELAY_MS = 5_000;

export interface EndToEnd {
  stack: StackOptions;
  buyer: { id: string; key: string };
  request: BuyerRequest;
  topicId?: string; // without one, a topic is created
  createTopic: () => Promise<string>;
  submit: Submit;
  mirrorFetch: typeof fetch;
  retry?: { attempts?: number; delayMs?: number };
  log?: (line: string) => void;
  /** Required when stack.warranty is set: the Underwriter's own topic, written with its own account. */
  warranty?: {
    topicId?: string; // without one, a topic is created
    createTopic: () => Promise<string>;
    submit: Submit;
    /**
     * Breaks the source after the first healthy retest, so that what it says as of the exam's asOf changes. The
     * run then waits a retest interval and a confirm delay (over 16 minutes with the real clock) and expects
     * the service paid out and retired.
     */
    breakSource?: () => void;
    /** Waits ms. Default: a real timer. */
    sleep?: (ms: number) => Promise<void>;
  };
}

type Booked = (Entry & { internal: boolean })[];
type Reconciliation = { missing: string[]; unmatched: string[] };

export interface Report {
  serviceId: string;
  state: string;
  entries: Booked; // of this service, in the Foundry's ledger
  books: Books; // of this service
  published: number;
  fees: bigint; // network fees booked so far, on every service
  reconciliation: Reconciliation; // the Foundry's
  /** Each ledger against its own account. */
  reconciliations: { foundry: Reconciliation; underwriter?: Reconciliation; vault?: Reconciliation };
  warranty?: {
    cover: Cover | undefined;
    underwriter: { entries: Booked; books: Books }; // the whole ledger
    vault: { entries: Booked; books: Books };
    /** What GET /ens/:name answered for the service's name at the end (a local projection, not on-chain). */
    ens: { name: string; status: number; body: Record<string, unknown> };
  };
  /** Every way the run differs from what is expected. Empty if it does not. */
  problems: string[];
}

/**
 * A fetcher that, once broken, corrupts every answer: strings and numbers are changed wherever they are,
 * as of any time. A source whose past changes is what a pinned retest can prove broken.
 */
export function breakable(fetcher: Fetcher): { fetcher: Fetcher; break: () => void } {
  let broken = false;
  const corrupt = (value: unknown): unknown => {
    if (typeof value === 'string') return `broken:${value}`;
    if (typeof value === 'number') return -1 - value;
    if (Array.isArray(value)) return value.map(corrupt);
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, corrupt(v)]));
    }
    return value;
  };
  return {
    fetcher: async (source, params) => {
      const answer = await fetcher(source, params);
      return broken ? corrupt(answer) : answer;
    },
    break: () => {
      broken = true;
    },
  };
}

export async function runEndToEnd(o: EndToEnd): Promise<Report> {
  const { log = console.log, mirrorFetch } = o;
  const { foundry } = o.stack;
  const w = o.stack.warranty;
  if (w !== undefined && o.warranty === undefined) throw new Error('a run with the warranty needs the Underwriter topic options');
  const sleep = o.warranty?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // The economy policy applies. The capital it reads is booked below, before the first request.
  const stack = await startStack({ economy: DEFAULT_ECONOMY_CONFIG, ...o.stack });
  try {
    const { ledger, store, outbox } = stack;
    log(`capital entries booked now: ${await bookCapital(ledger, foundry.id, mirrorFetch)}`);
    const topicId = await topicFor(o.topicId, o.createTopic, log);
    log(`network fee entries booked now: ${(await bookFees(ledger, foundry.id, mirrorFetch)).booked}`);
    let uwTopic: string | undefined;
    if (w !== undefined) {
      const uw = stack.warranty!;
      log(`underwriter capital entries booked now: ${await bookCapital(uw.ledger, w.underwriterId, mirrorFetch, { throughout: true })}`);
      uwTopic = await topicFor(o.warranty!.topicId, o.warranty!.createTopic, log, 'UNDERWRITER_TOPIC_ID');
    }

    const delayMs = o.retry?.delayMs;
    const { serviceId } = await runBuyer({
      url: stack.gatewayUrl,
      payee: foundry.id,
      request: o.request,
      payWith: (limit) => payingFetch(o.buyer.id, o.buyer.key, limit),
      log,
      retryDelayMs: delayMs,
      ...(delayMs !== undefined && { alivePollMs: Math.max(10, delayMs) }),
    });

    const stateOf = () => loadService(store, serviceId)!.state;
    const breakSource = o.warranty?.breakSource;
    if (w !== undefined) {
      const { tick } = stack.warranty!;
      // The first retest, healthy: the baseline a later pinned failure is measured against.
      await tick();
      log(`after the first retest: state=${stateOf()}`);
      if (breakSource !== undefined) {
        breakSource();
        log(`source broken; waiting ${RETEST_INTERVAL_MS / 1000} s for the next retest`);
        await sleep(RETEST_INTERVAL_MS);
        await tick();
        log(`after the second retest: state=${stateOf()}`);
        log(`waiting ${CONFIRM_DELAY_MS / 1000} s to confirm`);
        await sleep(CONFIRM_DELAY_MS);
        await tick();
        // The payout result can lag on the mirror node; later ticks book it.
        for (let n = 0; n < SETTLE_TICKS && stateOf() !== 'retired'; n++) {
          await sleep(SETTLE_DELAY_MS);
          await tick();
        }
        log(`after the confirmation: state=${stateOf()}`);
      }
      log(`underwriter network fee entries booked now: ${(await bookFees(stack.warranty!.ledger, w.underwriterId, mirrorFetch)).booked}`);
    }

    let published = await publishPending({
      ledger, store, outbox, topicId, mirrorFetch, submit: o.submit, payer: foundry.id,
    });
    log(`published ${published} messages to topic ${topicId}`);
    if (w !== undefined) {
      const uw = stack.warranty!;
      const common = { store: uw.store, outbox, topicId: uwTopic!, mirrorFetch, submit: o.warranty!.submit, payer: w.underwriterId };
      // The vault's ledger goes to the Underwriter's topic: the Underwriter operates the vault.
      const count = (await publishPending({ ...common, ledger: uw.ledger })) + (await publishPending({ ...common, ledger: uw.vaultLedger }));
      log(`published ${count} messages to topic ${uwTopic}`);
      published += count;
    }

    const reconciliation = await reconcileSettled(ledger, foundry.id, mirrorFetch, o.retry);
    const reconciliations: Report['reconciliations'] = { foundry: reconciliation };
    if (w !== undefined) {
      reconciliations.underwriter = await reconcileSettled(stack.warranty!.ledger, w.underwriterId, mirrorFetch, o.retry);
      reconciliations.vault = await reconcileSettled(stack.warranty!.vaultLedger, w.vault.vaultId, mirrorFetch, o.retry);
    }

    const state = stateOf();
    const entries = ledger.entries().filter((e) => e.serviceId === serviceId);
    const books = ledger.books(serviceId);
    const problems: string[] = [];
    const expected = w !== undefined && breakSource !== undefined ? 'retired' : 'alive';
    if (state !== expected) problems.push(`state is ${state}, expected ${expected}`);
    for (const kind of ['inference', 'activation', 'call'] as const) {
      const found = entries.filter((e) => e.kind === kind);
      // A model whose first answer is refused is asked again, and each ask is paid for.
      const enough = kind === 'inference' ? found.length >= 1 : found.length === 1;
      const want = kind === 'inference' ? 'at least 1' : '1';
      if (!enough) problems.push(`${found.length} ${kind} entries, expected ${want}`);
      if (found.some((e) => !e.internal)) problems.push(`a ${kind} entry is not marked internal`);
    }
    // Of this service only: outside buyers of other services on the same data are no problem.
    const { externalRevenue } = books;
    if (externalRevenue !== 0n) problems.push(`externalRevenue is ${externalRevenue}, expected 0 for a run of our own`);
    for (const [owner, r] of Object.entries(reconciliations)) {
      if (r.missing.length + r.unmatched.length > 0) {
        problems.push(owner === 'foundry' ? 'the ledger and the chain differ' : `the ${owner} ledger and the chain differ`);
      }
    }

    let warranty: Report['warranty'];
    if (w !== undefined) {
      const uw = stack.warranty!;
      const cover = uw.underwriter.coverOf(serviceId);
      const name = serviceSubname(serviceId, o.stack.ensParent ?? DEFAULT_PARENT_NAME);
      const answer = await fetch(`${stack.gatewayUrl}/ens/${name}`).catch(() => undefined);
      const ens = { name, status: answer?.status ?? 0, body: ((await answer?.json().catch(() => null)) ?? {}) as Record<string, unknown> };
      log(`ENS ${name}: HTTP ${ens.status} ${JSON.stringify(ens.body)}`);
      // Alive and covered: the name resolves. Retired: it is revoked.
      if (expected === 'alive' && (ens.status !== 200 || ens.body.health !== 'alive')) problems.push(`ENS name ${name} does not resolve to an alive service (HTTP ${ens.status})`);
      if (expected === 'retired' && ens.status !== 410) problems.push(`ENS name ${name} was not revoked (HTTP ${ens.status})`);
      warranty = {
        ens,
        cover,
        underwriter: { entries: uw.ledger.entries(), books: uw.ledger.books() },
        vault: { entries: uw.vaultLedger.entries(), books: uw.vaultLedger.books() },
      };
      if (cover === undefined) problems.push('no warranty cover was issued');
      // The premium is an internal transfer, booked on both sides.
      const paidOut = entries.filter((e) => e.kind === 'premium' && e.direction === 'out');
      const paidIn = warranty.underwriter.entries.filter((e) => e.serviceId === serviceId && e.kind === 'premium' && e.direction === 'in');
      if (paidOut.length !== 1 || paidIn.length !== 1) problems.push(`${paidOut.length} premium entries in the Foundry ledger and ${paidIn.length} in the Underwriter's, expected 1 each`);
      if ([...paidOut, ...paidIn].some((e) => !e.internal)) problems.push('a premium entry is not marked internal');
      const payouts = warranty.vault.entries.filter((e) => e.serviceId === serviceId && e.kind === 'payout');
      const wanted = breakSource !== undefined ? 1 : 0;
      if (payouts.length !== wanted) problems.push(`${payouts.length} payout entries in the vault ledger, expected ${wanted}`);
      for (const e of [...paidOut, ...paidIn, ...payouts]) {
        log(`  ${e.direction} ${e.kind} ${e.amount} tinybars ${e.internal ? 'internal' : 'external'} ${e.txId}`);
      }
    }

    for (const e of entries) {
      log(`  ${e.direction} ${e.kind} ${e.amount} tinybars ${e.internal ? 'internal' : 'external'} ${e.txId}`);
    }
    log(`state=${state}`);
    const fees = feeTotal(ledger);
    log(`externalRevenue=${externalRevenue}`);
    log(`network fees total=${fees} tinybars`);
    for (const [owner, r] of Object.entries(reconciliations)) log(`${owner}: ${differences(r)}`);
    return { serviceId, state, entries, books, published, fees, reconciliation, reconciliations, ...(warranty && { warranty }), problems };
  } finally {
    await stack.close();
  }
}
