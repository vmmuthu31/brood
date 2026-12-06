// The HTTP service: takes untrusted requests, runs the pipeline and sells activations and calls over
// x402. One process per event store: the per-service locks live in memory.
import type { x402ResourceServer } from '@x402/core/server';
import { paymentMiddleware } from '@x402/express';
import express from 'express';
import type { ErrorRequestHandler, Express, Request, RequestHandler, Response } from 'express';
import { z } from 'zod';
import { buildDashboardSnapshot, renderDashboardHtml } from '../dashboard/view.ts';
import { execute, type ServiceSpec } from '../foundry/builder.ts';
import { requestsFor } from '../foundry/spec.ts';
import { Case, Exam, HiddenCases } from '../foundry/examiner.ts';
import {
  activate, AskLimit, AskLimitReached, BuildUnavailable, canSitExam, loadService, openRequest, type PipelineDeps,
  runExam, type Service, signedVerdictOf,
} from '../foundry/pipeline.ts';
import { type EventStore, hashOf } from '../kernel/events.ts';
import type { Books, Entry, Ledger } from '../ledger/ledger.ts';
import { MAX_TINYBARS_PER_PAYMENT, readReceipt } from '../payments/x402-client.ts';
import { paidRoute, resourceServer } from '../payments/x402-server.ts';
import type { EnsBackend } from '../registry/ens.ts';
import { MappingError, ParamError, SourceError } from '../sources/fetcher.ts';
import { MAX_COVER_TINYBARS } from '../underwriter/policy.ts';
import { activationPaidOf, recordActivationPaid, type Underwriter } from '../underwriter/agent.ts';
import type { Vault } from '../vault/client.ts';

const BODY_LIMIT = '16kb';
const MAX_NEED = 2000;
/** Whether the spec could be run with these call params: the same check execute makes before any fetch. */
function specTakes(spec: ServiceSpec, params: Record<string, string>): boolean {
  try {
    requestsFor(spec.kind === 'map' ? [spec.source] : spec.sources, params);
    return true;
  } catch (error) {
    if (error instanceof ParamError) return false;
    throw error;
  }
}

export const MAX_ASKS_PER_HOUR = 60;
const NO_COLLATERAL = 'no warranty collateral is free for this service now, try again later';
export const MAX_CONCURRENT_EXAMS = 2;

export interface GatewayDeps extends Omit<PipelineDeps, 'askLimit'> {
  ledger: Ledger;
  /** Middleware that lets a request through only against a payment of amount tinybars. */
  paywall: (amount: bigint) => RequestHandler;
  // Exams are not paid for, so what they can cost is capped here, for all services together.
  maxAsksPerHour?: number;
  maxConcurrentExams?: number;
  /**
   * Warrants every activation: collateral is reserved once the payment is verified and before it settles,
   * and the service goes alive only once its cover is on chain. Without it (stage 2) a paid activation goes
   * alive at once.
   */
  underwriter?: Underwriter;
  /** The clock, in milliseconds, that a cover's expiry is judged by. */
  now?: () => number;
  /** Where GET /services/:id/warranty reads retests (the Underwriter's store) and the vault's state. */
  warranty?: { store: EventStore; vault: Vault };
  /** The books GET /books serves, by owner. Default: the Foundry's ledger alone. */
  books?: () => Record<string, Books>;
  /**
   * The ENS projection GET /ens/:name reads, and how it is described (the local one: "local projection, not
   * on-chain"). Without it GET /ens/:name says none is projected.
   */
  ens?: { source: string; backend: () => EnsBackend | undefined };
}

/**
 * An ENS name as the registry writes them: two to five lower-case labels of letters, digits and hyphens (a
 * service label under a parent of at most four, the most ENS_PARENT allows).
 */
const ENS_NAME = /^[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63}){1,4}$/;

/**
 * The real x402 paywall: exactly amount tinybars of HBAR to payTo, settled only after a response
 * below 400. It covers whatever request it is given, so no spelling of a path slips past it. The
 * facilitator client of resourceServer() gives up on each call after 90 s, so a payment cannot hang
 * for ever; a server passed in must have a limit of its own.
 */
export function x402Paywall(
  payTo: string,
  server: x402ResourceServer = resourceServer(),
): (amount: bigint) => RequestHandler {
  // One middleware per price: each asks the facilitator what it supports before its first payment.
  const byAmount = new Map<bigint, RequestHandler>();
  return (amount) => {
    let handler = byAmount.get(amount);
    if (handler === undefined) {
      handler = paymentMiddleware(paidRoute(payTo, amount, 'Brood service'), server);
      byAmount.set(amount, handler);
    }
    return handler;
  };
}

/** A price: a positive whole number of tinybars that a buyer's client will agree to pay. */
const Amount = z
  .string()
  .regex(/^[1-9]\d{0,17}$/)
  .transform((s) => BigInt(s))
  .refine((n) => n <= MAX_TINYBARS_PER_PAYMENT, `at most ${MAX_TINYBARS_PER_PAYMENT} tinybars`);

const RequestBody = z.strictObject({
  need: z.string().max(MAX_NEED).refine((s) => s.trim() !== '', 'must not be empty'),
  exam: Exam,
  pricePerCall: Amount,
  activationFee: Amount,
});

/** Names what is wrong by path only, so no part of the body is echoed. */
function invalid(res: Response, error: z.ZodError): void {
  const fields = [...new Set(error.issues.map((i) => String(i.path[0] ?? 'body')))];
  res.status(400).json({ error: `invalid request: check ${fields.join(', ')}` });
}

/** bigint amounts as decimal strings, which JSON can carry. */
const decimals = <T extends object>(value: T) =>
  Object.fromEntries(Object.entries(value).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]));

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const report = (message: string): void => console.error(`gateway: ${message}`);

/**
 * Runs once, just before the response goes out, which is after the paywall has settled or refused.
 * Not the 'finish' event: that never fires if the buyer hangs up while the payment is settling.
 * Register it before the paywall runs.
 */
function beforeSend(res: Response, run: () => void): void {
  const end = res.end as (...args: unknown[]) => Response;
  let done = false;
  res.end = function (this: Response, ...args: unknown[]) {
    if (!done) {
      done = true;
      try {
        run();
      } catch (error) {
        report(`after payment: ${messageOf(error)}`);
      }
    }
    return end.apply(this, args);
  } as Response['end'];
}

interface Sale {
  serviceId: string;
  kind: Extract<Entry['kind'], 'activation' | 'call'>;
  amount: bigint;
}

type Payment = { txId: string; payer?: string; amount: bigint };

/**
 * Books the payment the response reports, if any, at the amount it says was settled, or at the price
 * if it names none. Returns it if it is a new settlement, even one the ledger could not take. Never
 * throws for a bad settlement: the money has moved, so it is reported.
 */
function bookSale(ledger: Ledger, res: Response, { serviceId, kind, amount: price }: Sale): Payment | undefined {
  const what = `${kind} of service ${serviceId}`;
  const header = res.getHeader('PAYMENT-RESPONSE');
  if (header === undefined) {
    if (res.statusCode < 400) report(`${what}: served without a settlement`);
    return undefined;
  }
  let receipt: ReturnType<typeof readReceipt>;
  try {
    receipt = readReceipt(String(header));
  } catch (error) {
    report(`${what}: nothing booked: ${messageOf(error)}`);
    return undefined;
  }
  const { txId, payer } = receipt;
  const stated = receipt.amount ?? price.toString();
  const whole = /^\d+$/.test(stated);
  const amount = whole ? BigInt(stated) : price;
  if (stated !== price.toString()) {
    report(`${what}: payment ${txId} reports ${JSON.stringify(stated)} tinybars settled, the price is ${price}`);
  }
  const payment: Payment = { txId, ...(payer === undefined ? {} : { payer }), amount };
  try {
    if (!whole) throw new Error('the settled amount is not a whole number of tinybars');
    if (payer === undefined) throw new Error('the settlement names no payer');
    if (!ledger.record({ txId, serviceId, direction: 'in', kind, counterparty: payer, amount })) {
      report(`${what}: payment ${txId} was already recorded, so it pays for nothing new`);
      return undefined;
    }
  } catch (error) {
    report(`${what}: payment ${txId} settled but not recorded: ${messageOf(error)}`);
  }
  return payment;
}

// The default handler would answer with a stack trace, and parse errors quote the body.
const refuse: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error);
  const status: number = error?.status >= 400 && error.status < 500 ? error.status : 500;
  if (status === 500) report(`request failed: ${messageOf(error)}`);
  res.status(status).json({ error: status === 500 ? 'internal error' : 'bad request' });
};

/** What a request's handlers pass along once its checks are done. */
interface Checked {
  service: Service;
  price: bigint;
  params: Record<string, string>;
}

export function gatewayApp(deps: GatewayDeps): Express {
  // There is no unpaid default.
  if (typeof deps.paywall !== 'function') throw new TypeError('gatewayApp needs a paywall');
  const { store, ledger, maxAsksPerHour = MAX_ASKS_PER_HOUR, maxConcurrentExams = MAX_CONCURRENT_EXAMS } = deps;
  for (const [name, value] of Object.entries({ maxAsksPerHour, maxConcurrentExams })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer`);
  }
  const { underwriter, now = Date.now } = deps;
  /** Marks an activation that was paid without a payer: it can have no cover, and must not be paid again. */
  const unpayableId = (id: string) => `${id}:activationWithoutPayer`;
  const paidWithoutPayer = (id: string) => store.all(id).some((e) => e.id === unpayableId(id));
  const pipeline: PipelineDeps = {
    ...deps,
    askLimit: new AskLimit(store, deps.foundryId, maxAsksPerHour),
    ...(underwriter && deps.premium === undefined && { premium: (fee: bigint) => underwriter.premiumFor(fee) }),
  };
  /** Services with an exam or an activation under way. */
  const busy = new Set<string>();
  let exams = 0;

  /** The service named in the path. Answers 404 if there is none. */
  const find = (req: Request, res: Response): Service | undefined => {
    const service = loadService(store, String(req.params.id));
    if (service === undefined) res.status(404).json({ error: 'no such service' });
    return service;
  };
  /**
   * What a cover would be worth, shown only where covers are sold: the USD value, when it is issued, of the
   * activation fee up to the cap. Without a warranty nothing is promised.
   */
  const coverOffer = (activationFee: bigint) => underwriter === undefined ? {} : {
    coverTinybars: (activationFee < MAX_COVER_TINYBARS ? activationFee : MAX_COVER_TINYBARS).toString(),
    coverageCapTinybars: MAX_COVER_TINYBARS.toString(),
    coverage: 'the USD value of coverTinybars at the HBAR price when the cover is issued, paid in HBAR at the price of the payout',
  };
  const conflict = (res: Response, { state }: Service, why = `not possible in state ${state}`) => {
    res.status(409).json({ error: why, state });
  };
  const paywall: RequestHandler = (req, res, next) =>
    deps.paywall((res.locals as Checked).price)(req, res, next);
  const tooMany = (res: Response, state: Service['state'], error: string) => {
    res.status(429).json({ error, state });
  };
  const body = express.json({ limit: BODY_LIMIT });

  const app = express();
  app.disable('x-powered-by');
  // A 304 would be below 400 and so be charged for, with no data in it.
  app.disable('etag');

  app.post('/requests', body, (req, res) => {
    const parsed = RequestBody.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { id, state, quote } = openRequest(pipeline, parsed.data);
    const { accept, income, cost, reason } = quote;
    res.status(201).json({
      id, state,
      quote: decimals({ accept, income, cost, reason }),
      ...coverOffer(parsed.data.activationFee),
    });
  });

  app.post('/requests/:id/exam', body, async (req, res) => {
    const service = find(req, res);
    if (service === undefined) return;
    if (!canSitExam(service.state)) return conflict(res, service);
    const hidden = HiddenCases.safeParse(req.body);
    if (!hidden.success) return invalid(res, hidden.error);
    // The wrong cases are the sender's mistake, not the service's failure, and cost no inference.
    if (hashOf(hidden.data) !== service.exam.hiddenHash) {
      res.status(400).json({ error: 'cases and salt do not match the committed hiddenHash' });
      return;
    }
    if (busy.has(service.id)) return conflict(res, service, 'an exam is already running');
    if (exams >= maxConcurrentExams) return tooMany(res, service.state, 'too many exams are running, try again');
    busy.add(service.id); // no await since the checks above
    exams++;
    try {
      res.json(await runExam(pipeline, service.id, hidden.data));
    } catch (error) {
      if (error instanceof AskLimitReached) {
        report(error.message);
        return tooMany(res, loadService(store, service.id)!.state, 'no builds left this hour, try again later');
      }
      if (!(error instanceof BuildUnavailable)) throw error;
      report(`${error.message}: ${messageOf(error.cause)}`);
      res.status(502).json({ error: 'build unavailable, send the cases again', state: loadService(store, service.id)!.state });
    } finally {
      busy.delete(service.id);
      exams--;
    }
  });

  /** After a settled activation: with an underwriter, record it and issue the cover; without, go alive. */
  const settled = (service: Service, payment: Payment): void => {
    if (underwriter === undefined) {
      try {
        activate(pipeline, service.id, payment);
      } catch (error) {
        report(`payment ${payment.txId} settled but ${service.id} was not activated: ${messageOf(error)}`);
      }
      return;
    }
    const { payer } = payment;
    if (payer === undefined) {
      underwriter.release(service.id);
      const data = { activationWithoutPayer: { txId: payment.txId, amount: payment.amount.toString() } };
      store.append({
        id: unpayableId(service.id), serviceId: service.id, type: 'note', actor: deps.foundryId,
        inputHash: hashOf(data), outputHash: hashOf(data), cost: 0n, data,
      });
      report(`payment ${payment.txId} settled but names no payer, so ${service.id} has no beneficiary for its cover`);
      return;
    }
    recordActivationPaid(store, deps.foundryId, service.id, { ...payment, payer });
    // After the response: the premium and the cover take network round trips. Resumed by the warranty worker.
    void underwriter.issue(service.id, { ...payment, payer }).catch((error: unknown) => {
      report(`cover of ${service.id} not issued yet: ${messageOf(error)}`);
    });
  };

  app.post(
    '/requests/:id/activate',
    async (req, res, next) => {
      const service = find(req, res);
      if (service === undefined) return;
      if (service.state !== 'bonded') return conflict(res, service);
      if (underwriter !== undefined && activationPaidOf(store, service.id) !== undefined) {
        const why = underwriter.status(service.id) !== 'abandoned'
          ? 'cover is being issued'
          : underwriter.refund !== undefined
            ? 'the activation is already paid and its cover could not be issued; the fee is being refunded'
            : 'the activation is already paid, ask the operator to activate the service';
        return conflict(res, service, why);
      }
      if (underwriter !== undefined && paidWithoutPayer(service.id)) {
        return conflict(res, service, 'the activation is already paid, ask the operator to activate the service');
      }
      // Booked but never activated: asking again would charge the fee twice. Repaired by hand.
      if (ledger.entries().some((e) => e.serviceId === service.id && e.kind === 'activation')) {
        return conflict(res, service, 'the activation is already paid, ask the operator to activate the service');
      }
      // Held until the answer is ready, so two buyers cannot pay for one activation.
      if (busy.has(service.id)) return conflict(res, service, 'an activation is already being paid');
      busy.add(service.id);
      if (underwriter !== undefined) {
        // Before the fee is asked for, so a buyer is not asked to pay for a service that cannot be covered.
        // It holds nothing and writes no note: whatever headers a request carries, answering it costs no
        // message.
        let free = false;
        try {
          free = await underwriter.canReserve(service);
        } catch (error) {
          report(`reservation check for ${service.id} failed: ${messageOf(error)}`);
        }
        if (!free) {
          busy.delete(service.id);
          return conflict(res, service, NO_COLLATERAL);
        }
      }
      const sale: Sale = { serviceId: service.id, kind: 'activation', amount: service.activationFee };
      beforeSend(res, () => {
        try {
          const payment = bookSale(ledger, res, sale);
          if (payment === undefined) {
            // Not settled: drop the hold, if the payment got as far as taking one.
            underwriter?.release(service.id);
            return;
          }
          settled(service, payment);
        } finally {
          busy.delete(service.id);
        }
      });
      Object.assign(res.locals, { service, price: service.activationFee });
      next();
    },
    paywall,
    // Reached only with a payment the paywall verified, and before it settles it. The paywall holds this
    // answer back and settles only an answer below 400, so the collateral is reserved here: a refusal is a
    // 409, which is never charged, and a settled payment always has its hold. The answer is written before
    // the state changes, so it claims no state and says where to read it.
    async (_req, res) => {
      const { service } = res.locals as Checked;
      if (underwriter !== undefined) {
        let reserved = false;
        try {
          reserved = await underwriter.reserve(service);
        } catch (error) {
          report(`reservation for ${service.id} failed: ${messageOf(error)}`);
        }
        if (!reserved) return conflict(res, service, NO_COLLATERAL);
      }
      res.json({ id: service.id, confirm: `GET /requests/${service.id}` });
    },
  );

  app.get(
    '/services/:id',
    (req, res, next) => {
      // Express would answer HEAD with this route, charging for an answer with no body.
      if (req.method === 'HEAD') return void res.status(405).end();
      const service = find(req, res);
      if (service === undefined) return;
      if (service.state !== 'alive') return conflict(res, service);
      // A warranted service is sold only while its cover runs; it is retired after the grace.
      const cover = underwriter?.coverOf(service.id);
      if (cover !== undefined && now() >= cover.expiry * 1000) {
        return conflict(res, service, 'the warranty of this service has expired, so it is no longer sold');
      }
      const params = Case.shape.params.safeParse(req.query);
      if (!params.success || !specTakes(service.spec!, params.data)) {
        res.status(400).json({ error: 'params do not fit this service' });
        return;
      }
      const sale: Sale = { serviceId: service.id, kind: 'call', amount: service.pricePerCall };
      beforeSend(res, () => void bookSale(ledger, res, sale));
      Object.assign(res.locals, { service, price: service.pricePerCall, params: params.data });
      next();
    },
    paywall,
    // The data is produced before settlement: an error status means nothing is charged.
    async (_req, res) => {
      const { service, params } = res.locals as Checked;
      try {
        res.json(await execute(service.spec!, params, service.exam.outputSchema, deps.fetcher));
      } catch (error) {
        if (!(error instanceof SourceError || error instanceof MappingError)) throw error;
        report(`call of service ${service.id} failed: ${error.message}`);
        if (error instanceof ParamError) res.status(400).json({ error: 'params do not fit this service' });
        else res.status(502).json({ error: 'the source did not give a usable answer' });
      }
    },
  );

  app.get('/requests/:id', (req, res) => {
    const service = find(req, res);
    if (service === undefined) return;
    const { id, state, quote, pricePerCall, activationFee } = service;
    res.json({
      ...decimals({ id, state, pricePerCall, activationFee }),
      ...coverOffer(activationFee),
      quote: quote && decimals(quote),
      // The examiner's signature on the latest verdict, and the public key that checks it.
      verdict: signedVerdictOf(store, id),
      examinerPublicKey: deps.signer.publicKey,
      totals: decimals(ledger.books(id)),
    });
  });

  // Free: what a buyer is promised, and whether the vault can keep the promise now.
  app.get('/services/:id/warranty', async (req, res) => {
    const service = find(req, res);
    if (service === undefined) return;
    const cover = underwriter?.coverOf(service.id);
    if (cover === undefined || deps.warranty === undefined) {
      res.status(404).json({ error: 'this service has no warranty cover', state: service.state });
      return;
    }
    const { store: notes, vault } = deps.warranty;
    const retest = notes
      .all(service.id)
      .map((e) => e.data as { retest?: { outcome: string; evidence: string }; k?: number; phase?: string; at?: number; scope?: string } | null)
      .findLast((d) => d?.retest !== undefined && typeof d.k === 'number');
    // Read from the chain, so a payout or an expiry shows even before the service moves.
    const [onChain, state] = await Promise.all([
      vault.cover(cover.coverId).catch(() => undefined),
      vault.state().catch(() => undefined),
    ]);
    res.json({
      id: service.id,
      state: service.state,
      coverId: cover.coverId,
      beneficiary: cover.beneficiary,
      coverageUsdE8: cover.coverageUsdE8.toString(),
      expiry: cover.expiry,
      txId: cover.txId,
      vaultId: vault.vaultId,
      // 0 none, 1 live, 2 paid, 3 expired; null if the chain could not be read.
      status: onChain?.status ?? null,
      lastRetest: retest
        ? { k: retest.k, phase: retest.phase, at: retest.at, outcome: retest.retest!.outcome, evidence: retest.retest!.evidence, ...(retest.scope && { scope: retest.scope }) }
        : null,
      // null while the price is stale or the mirror node cannot be read: then no cover is issued or paid.
      vault: state ? decimals(state) : null,
    });
  });

  app.get('/books', (_req, res) => {
    if (deps.books === undefined) return void res.json(decimals(ledger.books()));
    res.json(Object.fromEntries(Object.entries(deps.books()).map(([owner, books]) => [owner, decimals(books)])));
  });

  // Free: the records a buyer checks before paying a name. Read from the projection, which Hedera's state drives.
  app.get('/ens/:name', async (req, res) => {
    const backend = deps.ens?.backend();
    if (deps.ens === undefined || backend === undefined) {
      return void res.status(404).json({ error: 'no ENS registry is projected here (it runs with the warranty)' });
    }
    const { source } = deps.ens;
    const name = String(req.params.name);
    if (!ENS_NAME.test(name)) return void res.status(400).json({ error: 'not an ENS name' });
    try {
      if (await backend.isRevoked(name)) {
        return void res.status(410).json({ name, source, revoked: true, error: 'this name was revoked: its service is retired or refunded' });
      }
      if (!(await backend.exists(name))) return void res.status(404).json({ name, source, error: 'no such name' });
      const [endpoint, health, cover, payee] = await Promise.all(
        (['brood.endpoint', 'brood.health', 'brood.cover', 'brood.payee'] as const).map((k) => backend.getText(name, k)),
      );
      let parsed: unknown = cover ?? null;
      try {
        parsed = cover === undefined ? null : JSON.parse(cover);
      } catch {
        // Served as the text it is.
      }
      res.json({ name, source, revoked: false, endpoint: endpoint ?? null, health: health ?? null, cover: parsed, payee: payee ?? null });
    } catch (error) {
      report(`ENS read of ${name} failed: ${messageOf(error)}`);
      res.status(503).json({ name, source, error: 'the ENS projection could not be read' });
    }
  });

  app.get('/dashboard', (_req, res) => {
    res.type('html').send(renderDashboardHtml());
  });

  app.get('/dashboard/data', async (_req, res) => {
    res.json(await buildDashboardSnapshot({ store, ledger, foundryId: deps.foundryId, underwriter, ...(deps.ens && { ensSource: deps.ens.source }) }));
  });

  app.get('/replay', async (_req, res) => {
    const snap = await buildDashboardSnapshot({ store, ledger, foundryId: deps.foundryId, underwriter });
    res.json(snap.replay);
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'not found' });
  });
  app.use(refuse);
  return app;
}
