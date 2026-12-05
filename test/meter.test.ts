import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrivateKey } from '@hiero-ledger/sdk';
import { decodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import type { Express, RequestHandler } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NeedsReview, Outbox } from '../src/kernel/outbox.ts';
import { Ledger } from '../src/ledger/ledger.ts';
import { infer, METER_TIMEOUT_MS, meterFetch } from '../src/meter/client.ts';
import { LLM_TIMEOUT_MS, llmComplete, meterApp } from '../src/meter/server.ts';
import { FACILITATOR_URL } from '../src/payments/x402-server.ts';

// Offline: the facilitator and the model are stubbed, and servers listen on loopback only.
const METER = '0.0.42';
const PRICE = 100_000n;
const URL_ = 'http://meter.test/complete';
const TX = '0.0.7@1.000000002';

let dir: string;
let ledger: Ledger;
let outbox: Outbox;
let servers: Server[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brood-'));
  ledger = new Ledger(join(dir, 'ledger.db'), [METER]);
  outbox = new Outbox(join(dir, 'outbox.db'));
  servers = [];
});

afterEach(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function serve(app: Express): Promise<string> {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const post = (url: string, body: string, headers: Record<string, string> = {}) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });

const settlement = (txId = TX) =>
  encodePaymentResponseHeader({ success: true, transaction: txId, network: 'hedera:testnet', payer: '0.0.5' });

function fakeFetch(status: number, body: unknown, header?: string) {
  return vi.fn<typeof fetch>(async () =>
    Response.json(body, { status, headers: header === undefined ? {} : { 'PAYMENT-RESPONSE': header } }),
  );
}

const deps = (fetch: typeof globalThis.fetch) => ({ fetch, url: URL_, ledger, outbox, meterId: METER, price: PRICE });

const booked = {
  txId: '0.0.7@1.000000002',
  serviceId: null,
  direction: 'out',
  kind: 'inference',
  counterparty: METER,
  amount: PRICE,
  internal: true,
};

describe('infer', () => {
  it('books one inference cost per successful job', async () => {
    const fetch = fakeFetch(200, { text: 'hello' }, settlement());
    await expect(infer(deps(fetch), 'job-1', 'say hello')).resolves.toBe('hello');
    expect(ledger.entries()).toEqual([booked]);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(URL_);
    expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
    expect(JSON.parse(init?.body as string)).toEqual({ prompt: 'say hello' });
  });

  it('books the cost when the response carries a settlement but status is 500, then throws', async () => {
    const fetch = fakeFetch(500, { error: 'boom' }, settlement());
    await expect(infer(deps(fetch), 'job-1', 'p')).rejects.toThrow('HTTP 500');
    expect(ledger.entries()).toEqual([booked]);
  });

  it('books the cost when a paid response has no text, then throws', async () => {
    const fetch = fakeFetch(200, { nope: true }, settlement());
    await expect(infer(deps(fetch), 'job-1', 'p')).rejects.toThrow('no text');
    expect(ledger.entries()).toEqual([booked]);
  });

  it('books nothing without a settlement header', async () => {
    await expect(infer(deps(fakeFetch(503, { error: 'x' })), 'job-1', 'p')).rejects.toThrow('HTTP 503');
    await expect(infer(deps(fakeFetch(200, { text: 'free' })), 'job-2', 'p')).resolves.toBe('free');
    expect(ledger.entries()).toEqual([]);
  });

  it('books nothing when the header reports a failed settlement', async () => {
    const header = encodePaymentResponseHeader({
      success: false,
      errorReason: 'insufficient_funds',
      transaction: '',
      network: 'hedera:testnet',
    });
    await expect(infer(deps(fakeFetch(402, {}, header)), 'job-1', 'p')).rejects.toThrow('insufficient_funds');
    expect(ledger.entries()).toEqual([]);
  });

  it('same jobId twice pays once', async () => {
    const fetch = fakeFetch(200, { text: 'hello' }, settlement());
    await expect(infer(deps(fetch), 'job-1', 'p')).resolves.toBe('hello');
    await expect(infer(deps(fetch), 'job-1', 'p')).resolves.toBe('hello');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(ledger.entries()).toHaveLength(1);
  });

  it('never pays again for a job that failed', async () => {
    const fetch = fakeFetch(500, {}, settlement());
    await expect(infer(deps(fetch), 'job-1', 'p')).rejects.toThrow('HTTP 500');
    await expect(infer(deps(fetch), 'job-1', 'p')).rejects.toThrow(NeedsReview);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('books under the given service', async () => {
    const fetch = fakeFetch(200, { text: 'hello' }, settlement());
    await infer(deps(fetch), 'job-1', 'p', 'svc-1');
    expect(ledger.entries()).toEqual([{ ...booked, serviceId: 'svc-1' }]);
    expect(ledger.books('svc-1')).toMatchObject({ internalCosts: PRICE, netMargin: -PRICE });
    expect(ledger.books('svc-2')).toMatchObject({ internalCosts: 0n });
  });

  const receipt = (fields: Record<string, unknown>) =>
    Buffer.from(JSON.stringify({ success: true, transaction: TX, ...fields })).toString('base64');

  const messageOf = (work: Promise<unknown>) =>
    work.then(
      () => {
        throw new Error('did not reject');
      },
      (error: Error) => error.message,
    );

  it('books a settled payment that names no payer', async () => {
    await expect(infer(deps(fakeFetch(200, { text: 'hello' }, receipt({}))), 'job-1', 'p')).resolves.toBe('hello');
    expect(ledger.entries()).toEqual([booked]);
  });

  it.each([
    ['an error status', fakeFetch(500, {}, settlement()), 'HTTP 500'],
    ['an answer without text', fakeFetch(200, {}, settlement()), 'no text'],
    ['an unreadable answer', vi.fn(async () => new Response('<html>', { headers: { 'PAYMENT-RESPONSE': settlement() } })), 'could not read'],
    ['a reported failed settlement', fakeFetch(402, {}, receipt({ success: false, errorReason: 'pending' })), 'pending'],
    ['a different settled amount', fakeFetch(200, { text: 't' }, receipt({ amount: '200000' })), '200000'],
  ])('names the transaction when it throws on %s', async (_name, fetch, why) => {
    const message = await messageOf(infer(deps(fetch), 'job-1', 'p'));
    expect(message).toContain(why);
    expect(message).toContain(TX);
  });

  it('books the agreed price before reporting a different settled amount', async () => {
    const fetch = fakeFetch(200, { text: 't' }, receipt({ amount: '200000' }));
    await expect(infer(deps(fetch), 'job-1', 'p')).rejects.toThrow(/job-1.*200000.*100000/);
    expect(ledger.entries()).toEqual([booked]);
  });

  it('accepts a settled amount equal to the price', async () => {
    const fetch = fakeFetch(200, { text: 't' }, receipt({ amount: '100000' }));
    await expect(infer(deps(fetch), 'job-1', 'p')).resolves.toBe('t');
  });

  it('throws when the settlement was already recorded', async () => {
    await infer(deps(fakeFetch(200, { text: 'a' }, settlement())), 'job-1', 'p');
    const message = await messageOf(infer(deps(fakeFetch(200, { text: 'b' }, settlement())), 'job-2', 'p'));
    expect(message).toContain('job-2');
    expect(message).toContain(TX);
    expect(message).toContain('already recorded');
    expect(ledger.entries()).toHaveLength(1);
  });

  it('waits well past the model limit before giving up', async () => {
    expect(METER_TIMEOUT_MS).toBeGreaterThanOrEqual(LLM_TIMEOUT_MS + 60_000);
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const fetch = fakeFetch(200, { text: 't' }, settlement());
    await infer(deps(fetch), 'job-1', 'p');
    expect(timeout).toHaveBeenCalledWith(METER_TIMEOUT_MS);
    expect(fetch.mock.calls[0]![1]?.signal).toBe(timeout.mock.results[0]!.value);
  });

  it('gives up on a meter that never answers', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))),
    );
    await expect(infer({ ...deps(fetch), timeoutMs: 10 }, 'job-1', 'p')).rejects.toThrow(/timeout/i);
    await expect(infer(deps(fetch), 'job-1', 'p')).rejects.toThrow(NeedsReview);
  });

  it('surfaces a record failure after a settled payment, with the transaction id', async () => {
    vi.spyOn(ledger, 'record').mockImplementation(() => {
      throw new Error('disk full');
    });
    const fetch = fakeFetch(200, { text: 'hello' }, settlement());
    const error = await infer(deps(fetch), 'job-1', 'p').catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('0.0.7@1.000000002');
    expect((error as Error).message).toContain('not recorded');
    expect(((error as Error).cause as Error).message).toBe('disk full');
    await expect(infer(deps(fetch), 'job-1', 'p')).rejects.toThrow(NeedsReview);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

const pass: RequestHandler = (_req, _res, next) => next();

describe('meterApp', () => {
  const app = (complete: (prompt: string) => Promise<string>, paywall: RequestHandler = pass) =>
    meterApp({ payTo: METER, price: PRICE, complete, paywall });

  it('answers a completion', async () => {
    const complete = vi.fn(async (prompt: string) => `re: ${prompt}`);
    const res = await post(`${await serve(app(complete))}/complete`, JSON.stringify({ prompt: 'hi' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: 're: hi' });
  });

  it('quota error from the model returns 503', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const complete = async () => Promise.reject(new Error('LLM request failed: HTTP 429'));
    const res = await post(`${await serve(app(complete))}/complete`, JSON.stringify({ prompt: 'hi' }));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'completion unavailable' });
    expect(log).toHaveBeenCalledWith('meter: completion failed: LLM request failed: HTTP 429');
  });

  it.each(['{}', '{"prompt":7}', '{"prompt":null}', '{"prompt":["a"]}', '[]', 'not json', ''])(
    'refuses body %j with 400 before the paywall',
    async (body) => {
      const complete = vi.fn(async () => 'x');
      const paywall = vi.fn(pass);
      const res = await post(`${await serve(app(complete, paywall))}/complete`, body);
      expect(res.status).toBe(400);
      expect(Object.keys((await res.json()) as object)).toEqual(['error']);
      expect(paywall).not.toHaveBeenCalled();
      expect(complete).not.toHaveBeenCalled();
    },
  );

  it('refuses a body that is not declared as JSON', async () => {
    const complete = vi.fn(async () => 'x');
    const res = await post(`${await serve(app(complete))}/complete`, '{"prompt":"a"}', { 'content-type': 'text/plain' });
    expect(res.status).toBe(400);
    expect(complete).not.toHaveBeenCalled();
  });

  it('refuses an oversized body with 413', async () => {
    const complete = vi.fn(async () => 'x');
    const body = JSON.stringify({ prompt: 'a'.repeat(70_000) });
    const res = await post(`${await serve(app(complete))}/complete`, body);
    expect(res.status).toBe(413);
    expect(complete).not.toHaveBeenCalled();
  });

  it('rejects a non-positive price when it builds the real paywall', () => {
    expect(() => meterApp({ payTo: METER, price: 0n, complete: async () => 'x' })).toThrow(RangeError);
  });
});

// The real paywall and the real paying client, with only the facilitator replaced.
describe('meterApp with the real x402 paywall', () => {
  function stubFacilitator(answers: { verify?: object; settle?: object } = {}) {
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
      if (!url.startsWith(`${FACILITATOR_URL}/`)) throw new Error(`unexpected network call: ${url}`);
      const call = url.slice(FACILITATOR_URL.length + 1);
      calls.push(call);
      if (call === 'supported') {
        const kind = { x402Version: 2, scheme: 'exact', network: 'hedera:testnet', extra: { feePayer: '0.0.7' } };
        return Response.json({ kinds: [kind], extensions: [], signers: {} });
      }
      if (call === 'verify') return Response.json(answers.verify ?? { isValid: true, payer: '0.0.5' });
      return Response.json(
        answers.settle ?? { success: true, transaction: TX, network: 'hedera:testnet', payer: '0.0.5' },
      );
    });
    return calls;
  }

  const real = (complete: (prompt: string) => Promise<string>, asks: { payTo?: string; price?: bigint } = {}) =>
    meterApp({ payTo: METER, price: PRICE, complete, ...asks });
  const buyer = () =>
    meterFetch('0.0.5', PrivateKey.generateECDSA().toStringRaw(), { meterId: METER, price: PRICE });

  it.each(['/complete', '/Complete', '/complete/', '/COMPLETE?x=1'])('never serves %s unpaid', async (path) => {
    stubFacilitator();
    const complete = vi.fn(async () => 'x');
    const res = await post(`${await serve(real(complete))}${path}`, '{"prompt":"hi"}');
    expect(res.status).toBe(402);
    const required = decodePaymentRequiredHeader(res.headers.get('PAYMENT-REQUIRED')!);
    expect(required.accepts).toMatchObject([
      { scheme: 'exact', network: 'hedera:testnet', asset: '0.0.0', amount: '100000', payTo: METER },
    ]);
    expect(complete).not.toHaveBeenCalled();
  });

  it('settles a paid call and the client books it', async () => {
    const calls = stubFacilitator();
    const url = `${await serve(real(async () => 'paid text'))}/complete`;
    await expect(infer({ ...deps(buyer()), url }, 'job-1', 'p')).resolves.toBe('paid text');
    expect(calls).toEqual(['supported', 'verify', 'settle']);
    expect(ledger.entries()).toEqual([booked]);
  });

  it.each([
    ['a higher price', { price: PRICE + 1n }],
    ['a lower price', { price: PRICE - 1n }],
    ['another payee', { payTo: '0.0.43' }],
  ])('signs nothing when the meter asks %s', async (_name, asks) => {
    const calls = stubFacilitator();
    const complete = vi.fn(async () => 'x');
    const url = `${await serve(real(complete, asks))}/complete`;
    await expect(infer({ ...deps(buyer()), url }, 'job-1', 'p')).rejects.toThrow(/filtered out by policies/);
    expect(calls).toEqual(['supported']);
    expect(complete).not.toHaveBeenCalled();
    expect(ledger.entries()).toEqual([]);
  });

  /** Keeps every response the buyer receives, so the test can look at what was served. */
  async function paidResponse(url: string) {
    const res = await buyer()(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"prompt":"p"}',
    });
    return { status: res.status, body: await res.text(), header: res.headers.get('PAYMENT-RESPONSE') };
  }

  it('serves no completion when the payment does not verify', async () => {
    const calls = stubFacilitator({ verify: { isValid: false, invalidReason: 'bad_signature' } });
    const complete = vi.fn(async () => 'SECRET COMPLETION');
    const url = `${await serve(real(complete))}/complete`;
    const res = await paidResponse(url);
    expect(res.status).toBe(402);
    expect(res.body).not.toContain('SECRET COMPLETION');
    expect(res.header).toBeNull();
    await expect(infer({ ...deps(buyer()), url }, 'job-1', 'p')).rejects.toThrow('HTTP 402');
    expect(calls).toEqual(['supported', 'verify', 'verify']);
    expect(complete).not.toHaveBeenCalled();
    expect(ledger.entries()).toEqual([]);
  });

  it('serves no completion when settlement fails', async () => {
    const calls = stubFacilitator({
      settle: { success: false, errorReason: 'insufficient_funds', transaction: TX, network: 'hedera:testnet' },
    });
    const complete = vi.fn(async () => 'SECRET COMPLETION');
    const url = `${await serve(real(complete))}/complete`;
    const res = await paidResponse(url);
    expect(res.status).toBe(402);
    expect(res.body).not.toContain('SECRET COMPLETION');
    await expect(infer({ ...deps(buyer()), url }, 'job-1', 'p')).rejects.toThrow(
      new RegExp(`insufficient_funds.*${TX}`),
    );
    expect(complete).toHaveBeenCalledTimes(2);
    expect(calls).toEqual(['supported', 'verify', 'settle', 'verify', 'settle']);
    expect(ledger.entries()).toEqual([]);
  });

  it('does not settle when the model fails, and nothing is booked', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const calls = stubFacilitator();
    const url = `${await serve(real(async () => Promise.reject(new Error('quota'))))}/complete`;
    await expect(infer({ ...deps(buyer()), url }, 'job-1', 'p')).rejects.toThrow('HTTP 503');
    expect(calls).toEqual(['supported', 'verify']);
    expect(ledger.entries()).toEqual([]);
  });
});

describe('the strong tier', () => {
  const STRONG = 2n * PRICE;
  const STRONG_URL = 'http://meter.test/complete-strong';
  const withStrong = (fast: typeof fetch, strong: typeof fetch) => ({
    ...deps(fast), strong: { fetch: strong, url: STRONG_URL, price: STRONG },
  });
  const strongSettlement = encodePaymentResponseHeader({
    success: true, transaction: TX, network: 'hedera:testnet', payer: '0.0.5', amount: STRONG.toString(),
  } as never);

  it('buys on the strong fetch and url, and books the strong price under the service', async () => {
    const fast = fakeFetch(200, { text: 'fast' }, settlement());
    const strong = fakeFetch(200, { text: 'strong' }, strongSettlement);
    await expect(infer(withStrong(fast, strong), 'job-1', 'p', 'svc-1', 'strong')).resolves.toBe('strong');
    expect(fast).not.toHaveBeenCalled();
    expect(strong.mock.calls[0]![0]).toBe(STRONG_URL);
    expect(ledger.entries()).toEqual([{ ...booked, serviceId: 'svc-1', amount: STRONG }]);
    expect(ledger.books('svc-1')).toMatchObject({ internalCosts: STRONG });
  });

  it('buys fast by default, and says so when no strong tier is set up, paying nothing', async () => {
    const fast = fakeFetch(200, { text: 'fast' }, settlement());
    await expect(infer(deps(fast), 'job-1', 'p', null, 'strong')).rejects.toThrow('no strong tier');
    expect(fast).not.toHaveBeenCalled();
    await expect(infer(withStrong(fast, fakeFetch(200, { text: 'x' })), 'job-2', 'p')).resolves.toBe('fast');
    expect(ledger.entries()).toEqual([{ ...booked }]);
  });

  it('refuses a settlement of another amount than the strong price, booking the price', async () => {
    const fastAmount = encodePaymentResponseHeader({
      success: true, transaction: TX, network: 'hedera:testnet', payer: '0.0.5', amount: PRICE.toString(),
    } as never);
    const strong = fakeFetch(200, { text: 'x' }, fastAmount);
    const error = await infer(withStrong(fakeFetch(200, {}), strong), 'job-1', 'p', 'svc-1', 'strong').catch((e: Error) => e);
    expect((error as Error).message).toMatch(/job-1.*100000.*200000/);
    expect(ledger.entries()).toMatchObject([{ amount: STRONG }]);
  });

  it('routes each completion to its tier through meterApp', async () => {
    const complete = vi.fn(async (prompt: string, tier: string) => `${tier}: ${prompt}`);
    const url = await serve(meterApp({ payTo: METER, price: PRICE, complete, paywall: pass }));
    expect(await (await post(`${url}/complete`, '{"prompt":"a"}')).json()).toEqual({ text: 'fast: a' });
    expect(await (await post(`${url}/complete-strong`, '{"prompt":"b"}')).json()).toEqual({ text: 'strong: b' });
  });

  // The real paywall and paying client, facilitator stubbed.
  function stub() {
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = input instanceof Request ? input.url : String(input);
      if (target.startsWith('http://127.0.0.1:')) return realFetch(input, init);
      if (!target.startsWith(`${FACILITATOR_URL}/`)) throw new Error(`unexpected network call: ${target}`);
      const call = target.slice(FACILITATOR_URL.length + 1);
      calls.push(call);
      if (call === 'supported') {
        const kind = { x402Version: 2, scheme: 'exact', network: 'hedera:testnet', extra: { feePayer: '0.0.7' } };
        return Response.json({ kinds: [kind], extensions: [], signers: {} });
      }
      if (call === 'verify') return Response.json({ isValid: true, payer: '0.0.5' });
      return Response.json({ success: true, transaction: TX, network: 'hedera:testnet', payer: '0.0.5' });
    });
    return calls;
  }
  const key = PrivateKey.generateECDSA().toStringRaw();
  const payer = (price: bigint) => meterFetch('0.0.5', key, { meterId: METER, price });

  it('asks the strong price on the strong route only, and never serves either unpaid', async () => {
    stub();
    const complete = vi.fn(async () => 'x');
    const base = await serve(meterApp({ payTo: METER, price: PRICE, complete }));
    for (const [path, amount] of [['/complete', '100000'], ['/complete-strong', '200000']]) {
      const res = await post(`${base}${path}`, '{"prompt":"hi"}');
      expect(res.status).toBe(402);
      const required = decodePaymentRequiredHeader(res.headers.get('PAYMENT-REQUIRED')!);
      expect(required.accepts).toMatchObject([{ amount, payTo: METER }]);
    }
    expect(complete).not.toHaveBeenCalled();
  });

  it('pays exactly the strong price for a strong completion and books it', async () => {
    const calls = stub();
    const base = await serve(meterApp({ payTo: METER, price: PRICE, complete: async () => 'deep' }));
    const all = { ...deps(payer(PRICE)), strong: { fetch: payer(STRONG), url: `${base}/complete-strong`, price: STRONG } };
    await expect(infer(all, 'job-1', 'p', 'svc-1', 'strong')).resolves.toBe('deep');
    expect(calls).toEqual(['supported', 'verify', 'settle']);
    expect(ledger.entries()).toMatchObject([{ amount: STRONG, serviceId: 'svc-1' }]);
  });

  it('signs nothing when the meter asks more than the client agreed for the tier', async () => {
    const calls = stub();
    const complete = vi.fn(async () => 'x');
    // A meter whose strong route costs three times the fast one, to a client that agreed to twice.
    const base = await serve(meterApp({ payTo: METER, price: PRICE, strongPrice: 3n * PRICE, complete }));
    const all = { ...deps(payer(PRICE)), strong: { fetch: payer(STRONG), url: `${base}/complete-strong`, price: STRONG } };
    await expect(infer(all, 'job-1', 'p', 'svc-1', 'strong')).rejects.toThrow(/filtered out by policies/);
    // And a fast client cannot be sent to the strong route's price either.
    const fastOnStrongRoute = { ...deps(payer(PRICE)), url: `${base}/complete-strong` };
    await expect(infer(fastOnStrongRoute, 'job-2', 'p')).rejects.toThrow(/filtered out by policies/);
    expect(calls).toEqual(['supported']);
    expect(complete).not.toHaveBeenCalled();
    expect(ledger.entries()).toEqual([]);
  });
});

describe('llmComplete', () => {
  const KEY = 'sk-test-not-a-real-key';
  const env = { LLM_BASE_URL: 'http://llm.test/v1', LLM_MODEL: 'tiny', LLM_API_KEY: KEY };

  const stub = (answer: (init: RequestInit) => Promise<Response>) => {
    const spy = vi.fn(async (_url: string, init: RequestInit) => answer(init));
    vi.stubGlobal('fetch', spy);
    return spy;
  };

  const reply = async () => Response.json({ choices: [{ message: { content: 'out' } }] });

  const chain = (error: unknown): string =>
    error instanceof Error ? `${error.message}\n${error.stack}\n${chain(error.cause)}` : String(error);

  it('calls chat completions with temperature 0, the model and the bearer key', async () => {
    const spy = stub(reply);
    await expect(llmComplete(env)('in')).resolves.toBe('out');
    const [url, init] = spy.mock.calls[0]!;
    expect(url).toBe('http://llm.test/v1/chat/completions');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${KEY}`);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(init.body as string)).toEqual({
      model: 'tiny',
      temperature: 0,
      messages: [{ role: 'user', content: 'in' }],
    });
  });

  it('uses the model of the tier, each falling back to LLM_MODEL', async () => {
    const spy = stub(reply);
    const both = { LLM_BASE_URL: 'http://llm.test/v1', LLM_MODEL: 'any', LLM_MODEL_FAST: 'quick', LLM_MODEL_STRONG: 'deep' };
    await llmComplete(both)('in', 'fast');
    await llmComplete(both)('in', 'strong');
    await llmComplete(both)('in');
    await llmComplete({ LLM_BASE_URL: 'http://llm.test/v1', LLM_MODEL: 'any' })('in', 'strong');
    expect(spy.mock.calls.map(([, init]) => JSON.parse(init.body as string).model)).toEqual(['quick', 'deep', 'quick', 'any']);
  });

  it('names the variable when a tier has no model, never a value', () => {
    const base = { LLM_BASE_URL: 'http://llm.test/v1', LLM_API_KEY: KEY };
    expect(() => llmComplete({ ...base, LLM_MODEL_STRONG: 'deep' })).toThrow('LLM_MODEL_FAST');
    expect(() => llmComplete({ ...base, LLM_MODEL_FAST: 'quick' })).toThrow('LLM_MODEL_STRONG');
    expect(() => llmComplete({ ...base, LLM_MODEL_FAST: 'quick' })).not.toThrow(KEY);
  });

  it('sends no authorization without a key and tolerates a trailing slash', async () => {
    const spy = stub(reply);
    await llmComplete({ LLM_BASE_URL: 'http://llm.test/v1/', LLM_MODEL: 'tiny', LLM_API_KEY: '' })('in');
    const [url, init] = spy.mock.calls[0]!;
    expect(url).toBe('http://llm.test/v1/chat/completions');
    expect(new Headers(init.headers).has('authorization')).toBe(false);
  });

  it.each(['LLM_BASE_URL', 'LLM_MODEL'])('requires %s', (name) => {
    expect(() => llmComplete({ ...env, [name]: '' })).toThrow(name);
  });

  it.each([
    ['an error status', async () => new Response(`bad key ${KEY}`, { status: 429 }), 'HTTP 429'],
    ['a transport error', async () => Promise.reject(new TypeError(`bad header Bearer ${KEY}`)), 'TypeError'],
    ['a non-JSON body', async () => new Response(KEY), 'SyntaxError'],
    ['no content', async () => Response.json({ choices: [], echo: KEY }), 'no text'],
  ])('reports %s without echoing the key', async (_name, answer, expected) => {
    stub(answer);
    const error = await llmComplete(env)('in').catch((e: unknown) => e);
    expect((error as Error).message).toContain(expected);
    expect(chain(error)).not.toContain(KEY);
  });

  it('times out', async () => {
    stub(
      (init) =>
        new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason))),
    );
    await expect(llmComplete(env, 10)('in')).rejects.toThrow('TimeoutError');
  });
});
