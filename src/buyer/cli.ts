// The buyer kit: commits to hidden cases, requests a service, reveals the cases to the examiner, pays
// the activation fee, makes one paid call and checks the result. It signs only the agreed amounts to
// the agreed payee, whatever the gateway asks for.
//
//   node --env-file=.env src/buyer/cli.ts <request.json> --url <gateway> --payee <foundry account>
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { Case, Exam, examSchema, HiddenCases } from '../foundry/examiner.ts';
import { hashOf } from '../kernel/events.ts';
import { hashscanAccount, hashscanTx } from '../payments/hashscan.ts';
import { MAX_TINYBARS_PER_PAYMENT, type PaymentLimit, payingFetch, readReceipt } from '../payments/x402-client.ts';

const EXAM_ATTEMPTS = 6;
const RETRY_DELAY_MS = 10_000;
/** How often to wait for an exam still running at the gateway, which can take several model calls. */
const RUNNING_WAITS = 90;
/** The id goes into a URL path, so nothing that could change the path is accepted. */
const SERVICE_ID = /^[A-Za-z0-9-]{1,64}$/;
/** How long a paid activation may wait for its warranty cover to be issued before the service is alive. */
export const ALIVE_WAIT_MS = 90_000;
const ALIVE_POLL_MS = 3_000;

const Amount = z
  .string()
  .regex(/^[1-9]\d{0,17}$/)
  .transform((s) => BigInt(s))
  .refine((n) => n <= MAX_TINYBARS_PER_PAYMENT, `at most ${MAX_TINYBARS_PER_PAYMENT} tinybars`);

/**
 * A request file cannot hold a date that stays valid, so it may say how long ago the data should be pinned
 * instead: asOfOffsetSeconds. At least 25 minutes: the examiner wants asOf at least 20 minutes old (the mirror
 * node's answer at a recent time is not final), and five more allow for a gateway clock that is behind ours.
 * At most 29 days, a day inside the examiner's 30 day limit for a run that takes a while.
 */
export const MIN_AS_OF_OFFSET_SECONDS = 1500;
export const MAX_AS_OF_OFFSET_SECONDS = 29 * 86_400;

const RequestFile = z.strictObject({
  need: z.string().min(1).max(2000),
  exam: z.strictObject(Exam.shape).omit({ hiddenHash: true }).extend({
    asOfOffsetSeconds: z.int().min(MIN_AS_OF_OFFSET_SECONDS).max(MAX_AS_OF_OFFSET_SECONDS).optional(),
  }),
  /** Kept on this side until the exam call. */
  hiddenCases: HiddenCases.shape.cases,
  pricePerCall: Amount,
  activationFee: Amount,
  /** The params of the one paid call. */
  call: Case.shape.params,
});
/** The request as it is sent: the offset has become a real asOf and is gone. */
export type BuyerRequest = Omit<z.infer<typeof RequestFile>, 'exam'> & {
  exam: Omit<z.infer<typeof RequestFile>['exam'], 'asOfOffsetSeconds'>;
};

/**
 * The request in a parsed JSON file. Throws if the gateway or the examiner could not use it. An
 * asOfOffsetSeconds becomes asOf (seconds.nanos, that many seconds before nowMs) and is removed. The errors
 * name fields, never the values the file holds.
 */
export function loadRequest(json: unknown, nowMs: number = Date.now()): BuyerRequest {
  const parsed = RequestFile.parse(json);
  const { asOfOffsetSeconds, ...exam } = parsed.exam;
  if (asOfOffsetSeconds !== undefined && exam.asOf !== undefined) {
    throw new Error('exam: give asOf or asOfOffsetSeconds, not both');
  }
  const pinned = asOfOffsetSeconds === undefined
    ? exam
    : { ...exam, asOf: `${Math.floor(nowMs / 1000) - asOfOffsetSeconds}.000000000` };
  const request: BuyerRequest = { ...parsed, exam: pinned };
  examSchema(() => nowMs).parse({ ...request.exam, hiddenHash: '0'.repeat(64) });
  if (request.hiddenCases.every((c) => Object.keys(c.expect ?? {}).length === 0)) {
    throw new Error('at least one hidden case must expect a value, or the exam cannot judge any service');
  }
  return request;
}

export interface BuyerRun {
  url: string; // of the gateway
  payee: string; // the account the buyer agreed to pay
  request: BuyerRequest;
  /** A fetch that signs at most the one payment the limit describes. */
  payWith: (limit: PaymentLimit) => typeof fetch;
  fetch?: typeof fetch; // for everything that costs nothing
  log?: (line: string) => void;
  retryDelayMs?: number;
  /** Between reads while the activation waits for its cover. */
  alivePollMs?: number;
  aliveWaitMs?: number;
}

export interface Purchase {
  serviceId: string;
  state: string;
  data: unknown; // the answer of the paid call
  payments: { kind: 'activation' | 'call'; txId: string; amount: bigint }[];
}

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

async function readAnswer(res: Response): Promise<Answer> {
  const body: unknown = await res.json().catch(() => null);
  return { status: res.status, body: typeof body === 'object' && body !== null ? (body as Answer['body']) : {} };
}

const described = ({ status, body }: Answer): string => `HTTP ${status} ${JSON.stringify(body)}`;
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function runBuyer(run: BuyerRun): Promise<Purchase> {
  const { payee, request, payWith, fetch: free = fetch, log = console.log, retryDelayMs = RETRY_DELAY_MS } = run;
  const { alivePollMs = ALIVE_POLL_MS, aliveWaitMs = ALIVE_WAIT_MS } = run;
  const base = run.url.replace(/\/+$/, '');
  const send = async (path: string, body?: unknown): Promise<Answer> =>
    readAnswer(
      await free(base + path, {
        redirect: 'error',
        ...(body === undefined
          ? {}
          : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      }),
    );

  // The commitment is made before anything is sent, and only its hash goes out with the request.
  const hidden = HiddenCases.parse({ cases: request.hiddenCases, salt: randomBytes(32).toString('hex') });
  const { need, exam, pricePerCall, activationFee } = request;
  const opened = await send('/requests', {
    need,
    exam: { ...exam, hiddenHash: hashOf(hidden) },
    pricePerCall: pricePerCall.toString(),
    activationFee: activationFee.toString(),
  });
  const quote = opened.body.quote as { accept?: unknown; reason?: unknown } | undefined;
  if (opened.status !== 201 || opened.body.state !== 'quoted' || quote?.accept !== true) {
    throw new Error(`the request was not accepted: ${String(quote?.reason ?? described(opened))}. Nothing was paid.`);
  }
  const id = opened.body.id;
  if (typeof id !== 'string' || !SERVICE_ID.test(id)) throw new Error('the gateway gave an unusable service id');
  const covered = opened.body.coverTinybars;
  const cover = typeof covered === 'string'
    ? `warranty: the USD value of ${covered} tinybars when the cover is issued, capped at ${String(opened.body.coverageCapTinybars)} tinybars`
    : 'no warranty offered';
  log(`service ${id} quoted: ${String(quote.reason)} (${cover})`);

  await sitExam(id);

  /** Reveals the hidden cases until the examiner has decided. Returns only if the service passed. */
  async function sitExam(serviceId: string): Promise<void> {
    let last = '';
    let waits = 0;
    for (let attempt = 1; attempt <= EXAM_ATTEMPTS; attempt++) {
      if (attempt + waits > 1) await setTimeout(retryDelayMs);
      log(`exam: revealing the hidden cases (attempt ${attempt})`);
      let answer: Answer;
      try {
        answer = await send(`/requests/${serviceId}/exam`, hidden);
      } catch (error) {
        last = messageOf(error); // the exam may still be running
        continue;
      }
      const { status, body } = answer;
      // A 409 in state bonded: an earlier call finished the exam after we stopped waiting for it.
      if (body.state === 'bonded' && (status === 200 || status === 409)) return;
      last = described(answer);
      // Waiting for a running exam uses up no attempt.
      if (status === 409 && body.error === 'an exam is already running' && waits < RUNNING_WAITS) {
        waits++;
        attempt--;
        continue;
      }
      // Worth sending again: an inconclusive exam, a build that could not run, a limit.
      const again = (status === 200 && body.state === 'exam') || status === 429 || status >= 500;
      if (!again) break;
      log(`exam not finished: ${last}`);
    }
    throw new Error(`the service did not pass its exam: ${last}. Nothing was paid.`);
  }

  /** The service as the gateway describes it, with the agreed prices checked. */
  async function confirm(state: string): Promise<Answer['body']> {
    const answer = await send(`/requests/${id}`);
    const { body } = answer;
    if (answer.status !== 200) throw new Error(`could not read the service: ${described(answer)}`);
    if (body.activationFee !== activationFee.toString()) {
      throw new Error(`the gateway names another activation fee: ${String(body.activationFee)}, agreed ${activationFee}`);
    }
    if (body.pricePerCall !== pricePerCall.toString()) {
      throw new Error(`the gateway names another price per call: ${String(body.pricePerCall)}, agreed ${pricePerCall}`);
    }
    if (body.state !== state) throw new Error(`the service is in state ${String(body.state)}, expected ${state}`);
    return body;
  }

  const payments: Purchase['payments'] = [];
  /** Pays once. It never tries a payment again: only the buyer can tell whether it is safe to. */
  async function pay(kind: 'activation' | 'call', amount: bigint, path: string, method: string): Promise<unknown> {
    const check = `check ${hashscanAccount(payee)} before trying again`;
    let res: Response;
    try {
      res = await payWith({ amount, payTo: payee })(base + path, { method, redirect: 'error' });
    } catch (error) {
      throw new Error(`${kind} payment did not complete (${messageOf(error)}). If it was sent, ${check}.`, {
        cause: error,
      });
    }
    const header = res.headers.get('PAYMENT-RESPONSE');
    if (header === null) {
      throw new Error(`${kind}: HTTP ${res.status} without a settlement; ${check}`);
    }
    let receipt: ReturnType<typeof readReceipt>;
    try {
      receipt = readReceipt(header);
    } catch (error) {
      throw new Error(`${kind}: HTTP ${res.status}, ${messageOf(error)}; ${check}`, { cause: error });
    }
    const { txId, amount: stated } = receipt;
    log(`${kind} paid: ${amount} tinybars to ${payee}`);
    log(`  settlement ${txId}`);
    log(`  ${hashscanTx(txId)}`);
    if (stated !== undefined && stated !== amount.toString()) {
      log(`  warning: the gateway reports ${stated} tinybars settled, ${amount} was agreed`);
    }
    payments.push({ kind, txId, amount });
    if (!res.ok) throw new Error(`${kind}: payment ${txId} was settled but the gateway answered HTTP ${res.status}`);
    return res.json().catch((cause: unknown) => {
      throw new Error(`${kind}: payment ${txId} was settled but the answer could not be read`, { cause });
    });
  }

  await confirm('bonded');
  log('exam passed');
  await pay('activation', activationFee, `/requests/${id}/activate`, 'POST');
  // The service goes alive once its warranty cover is on chain, which takes a moment after the payment.
  const until = Date.now() + aliveWaitMs;
  for (;;) {
    const { status, body } = await send(`/requests/${id}`).catch((): Answer => ({ status: 0, body: {} }));
    if (status !== 200 || body.state !== 'bonded' || Date.now() >= until) break;
    log('waiting for the warranty cover to be issued');
    await setTimeout(alivePollMs);
  }
  await confirm('alive').catch((error: unknown) => {
    throw new Error(`activation payment ${payments[0]!.txId} was settled but ${messageOf(error)}`, { cause: error });
  });

  const query = new URLSearchParams(request.call).toString();
  const data = await pay('call', pricePerCall, `/services/${id}${query && `?${query}`}`, 'GET');
  log(`answer: ${JSON.stringify(data)}`);

  const final = await confirm('alive');
  log(`confirmed: GET ${base}/requests/${id} state=alive totals=${JSON.stringify(final.totals)}`);
  return { serviceId: id, state: 'alive', data, payments };
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: { url: { type: 'string' }, payee: { type: 'string' } },
    allowPositionals: true,
  });
  const [file] = positionals;
  const payee = values.payee ?? process.env.FOUNDRY_ID;
  const { BUYER_ID, BUYER_KEY } = process.env;
  if (!file || !values.url || !payee) {
    throw new Error('usage: cli.ts <request.json> --url <gateway> --payee <account the gateway is paid at>');
  }
  // Not echoed: it may be a private key put where the account id belongs.
  if (!/^\d+\.\d+\.\d+$/.test(payee)) {
    throw new Error(`${values.payee === undefined ? 'FOUNDRY_ID' : '--payee'} is not an account id of the form 0.0.1234`);
  }
  if (!BUYER_ID || !BUYER_KEY) throw new Error('set BUYER_ID and BUYER_KEY in .env');
  const request = loadRequest(JSON.parse(await readFile(file, 'utf8')));
  // Built once now, so a bad account or key is reported before anything is requested.
  payingFetch(BUYER_ID, BUYER_KEY);
  await runBuyer({
    url: values.url,
    payee,
    request,
    payWith: (limit) => payingFetch(BUYER_ID, BUYER_KEY, limit),
  });
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    console.error(`buyer: ${messageOf(error)}`);
    process.exitCode = 1;
  });
}
