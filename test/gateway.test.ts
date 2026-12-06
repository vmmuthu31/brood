import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { type Server, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decodePaymentRequiredHeader, encodePaymentResponseHeader, encodePaymentSignatureHeader,
} from '@x402/core/http';
import { type FacilitatorClient, x402ResourceServer } from '@x402/core/server';
import { ExactHederaScheme } from '@x402/hedera/exact/server';
import { PrivateKey } from '@hiero-ledger/sdk';
import type { Express, RequestHandler } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Case, Exam } from '../src/foundry/examiner.ts';
import type { Tier } from '../src/foundry/builder.ts';
import { type PipelineDeps, serviceOfJob } from '../src/foundry/pipeline.ts';
import { signerFor, verifyVerdict } from '../src/foundry/verdict.ts';
import { gatewayApp, x402Paywall } from '../src/gateway/server.ts';
import type { Economy } from '../src/kernel/economy.ts';
import { EventStore, hashOf } from '../src/kernel/events.ts';
import { NeedsReview } from '../src/kernel/outbox.ts';
import { Ledger } from '../src/ledger/ledger.ts';
import { FACILITATOR_URL } from '../src/payments/x402-server.ts';
import { type Fetcher, SourceError } from '../src/sources/fetcher.ts';

// Offline: the model, the source and the facilitator are fakes, and servers listen on loopback only.
const FOUNDRY = '0.0.100';
const OWN = '0.0.200';
const OUTSIDER = '0.0.300';
const METER_PRICE = 100_000n;
const VISIBLE = '0.0.1001';
const HIDDEN_A = '0.0.7777001';
const HIDDEN_B = '0.0.7777002';
const HIDDEN_BALANCE = 987654321;
const SALT = 'salt-9f3c2a71d4e08b56';
const BALANCES: Record<string, number> = { [VISIBLE]: 500, [HIDDEN_A]: HIDDEN_BALANCE, [HIDDEN_B]: 42 };

const GOOD = JSON.stringify({ source: 'mirror.account', fields: { balance: '/balance/balance' } });
// Maps a field to something that is not there, so every case fails.
const WRONG = JSON.stringify({ source: 'mirror.account', fields: { balance: '/nope' } });

const hidden = {
  cases: [
    { params: { account: HIDDEN_A }, expect: { balance: HIDDEN_BALANCE } },
    { params: { account: HIDDEN_B }, expect: { balance: 42 } },
  ] as Case[],
  salt: SALT,
};
const examOf = (secret: unknown = hidden): Exam => ({
  outputSchema: { balance: 'number' },
  rules: [{ field: 'balance', op: 'min', value: 0 }],
  maxLatencyMs: 5000,
  visible: [{ params: { account: VISIBLE }, expect: { balance: 500 } }],
  hiddenHash: hashOf(secret),
});
const requestBody = (extra: Record<string, unknown> = {}) => ({
  need: 'the HBAR balance of an account',
  exam: examOf(),
  pricePerCall: '50000',
  activationFee: '1000000',
  ...extra,
});

let dir: string;
let store: EventStore;
let ledger: Ledger;
let servers: Server[];
let txCount: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brood-gw-'));
  store = new EventStore(join(dir, 'events.db'));
  ledger = new Ledger(join(dir, 'ledger.db'), [FOUNDRY, OWN]);
  servers = [];
  txCount = 0;
});

afterEach(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function serve(app: Express): Promise<string> {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const nextTx = () => `0.0.9@1.${String(++txCount).padStart(9, '0')}`;

/** What the fake paywall reports once a response below 400 is about to be sent. */
type Receipt = (txId: string) => Record<string, unknown>;
const paidBy = (payer: string): Receipt => (transaction) => ({
  success: true, transaction, network: 'hedera:testnet', payer,
});

function fakePaywall(receipt: Receipt = paidBy(OUTSIDER)) {
  const asked: bigint[] = [];
  const paywall = (amount: bigint): RequestHandler => (req, res, next) => {
    asked.push(amount);
    if (req.get('x-pay') === undefined) {
      res.status(402).json({ price: amount.toString() });
      return;
    }
    const end = res.end;
    res.end = function (this: typeof res, ...args: unknown[]) {
      if (res.statusCode < 400) {
        res.setHeader('PAYMENT-RESPONSE', encodePaymentResponseHeader(receipt(nextTx()) as never));
      }
      return (end as (...a: unknown[]) => typeof res).apply(this, args);
    } as typeof res.end;
    next();
  };
  return { paywall, asked };
}

const accountBody = (account: string) => ({ account, balance: { balance: BALANCES[account] ?? 7 } });
const goodSource: Fetcher = async (_source, params) => accountBody(params.account!);

interface World {
  answers?: (string | Error)[];
  fetcher?: Fetcher;
  paywall?: (amount: bigint) => RequestHandler;
  ledger?: Ledger;
  maxAsksPerHour?: number;
  maxConcurrentExams?: number;
  /** Awaited by every ask before it answers. */
  gate?: Promise<void>;
  /** Answers for the Red Team's one ask and for repairs, by job id; the defaults propose nothing and repeat GOOD. */
  redteam?: (string | Error)[];
  repairs?: (string | Error)[];
  economy?: PipelineDeps['economy'];
  examinerKey?: PrivateKey;
}

const EXAMINER = PrivateKey.generateECDSA();
/** The books allow no repair, so a spec the Red Team breaks goes to the exam as it is. */
const noRepair = (): Economy => ({ mode: 'careful', marginBps: 2000, allowRepair: false, accept: true });
const NO_INPUTS = '{"inputs":[]}';

async function gateway(world: World = {}) {
  const answers = world.answers ?? [];
  const ask = vi.fn(async (jobId: string, _prompt: string, _tier: Tier) => {
    await world.gate;
    const queue = jobId.includes(':redteam:') ? world.redteam : jobId.includes(':repair:') ? world.repairs : answers;
    const answer = queue?.shift() ?? (jobId.includes(':redteam:') ? NO_INPUTS : GOOD);
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const fetcher = vi.fn<Fetcher>(world.fetcher ?? goodSource);
  const fake = fakePaywall();
  const paywall = world.paywall ?? fake.paywall;
  const url = await serve(
    gatewayApp({
      store, ledger: world.ledger ?? ledger, fetcher, ask, paywall, foundryId: FOUNDRY, meterPrice: METER_PRICE,
      signer: signerFor(world.examinerKey ?? EXAMINER), economy: world.economy,
      maxAsksPerHour: world.maxAsksPerHour, maxConcurrentExams: world.maxConcurrentExams,
    }),
  );
  const send = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(url + path, {
      method,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text, headers: res.headers };
  };
  const open = async (extra: Record<string, unknown> = {}) => (await send('POST', '/requests', requestBody(extra))).json.id as string;
  const exam = (id: string, cases: unknown = hidden) => send('POST', `/requests/${id}/exam`, cases);
  const activate = (id: string) => send('POST', `/requests/${id}/activate`, undefined, { 'x-pay': '1' });
  const call = (id: string, query = `account=${VISIBLE}`) =>
    send('GET', `/services/${id}?${query}`, undefined, { 'x-pay': '1' });
  const bonded = async () => {
    const id = await open();
    await exam(id);
    return id;
  };
  const alive = async () => {
    const id = await bonded();
    await activate(id);
    return id;
  };
  return { url, ask, fetcher, asked: fake.asked, send, open, exam, activate, call, bonded, alive };
}

const stateOf = (id: string) =>
  store.all(id).filter((e) => e.type === 'transition').map((e) => e.to);
const verdicts = (id: string) =>
  store.all(id).filter((e) => e.type === 'note' && (e.data as any).verdict !== undefined).map((e) => e.data as any);
const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});

describe('POST /requests', () => {
  it('quotes a request and stores the numbers', async () => {
    const g = await gateway();
    const res = await g.send('POST', '/requests', requestBody());
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ state: 'quoted', quote: { accept: true, income: '2000000', cost: '600000' } });
    expect(res.json.id).not.toContain(':');
    const quoted = store.all(res.json.id).find((e) => e.to === 'quoted')!;
    expect(quoted.data).toMatchObject({
      income: '2000000', cost: '600000', buildCost: '400000', runningCost: '0', priceFloor: '10000',
    });
    expect(g.ask).not.toHaveBeenCalled();
  });

  it('promises no warranty cover where no warranty is sold', async () => {
    const g = await gateway();
    const res = await g.send('POST', '/requests', requestBody());
    expect(res.json).not.toHaveProperty('coverTinybars');
    expect(res.json).not.toHaveProperty('coverageCapTinybars');
    const read = await g.send('GET', `/requests/${res.json.id}`);
    expect(read.json).not.toHaveProperty('coverTinybars');
  });

  it('declined quote never calls the model', async () => {
    const g = await gateway();
    const res = await g.send('POST', '/requests', requestBody({ pricePerCall: '9999' }));
    expect(res.json.state).toBe('declined');
    expect(res.json.quote.accept).toBe(false);
    expect(stateOf(res.json.id)).toEqual(['requested', 'declined']);
    expect((await g.exam(res.json.id)).status).toBe(409);
    expect(g.ask).not.toHaveBeenCalled();
  });

  it('negative or fractional price is 400', async () => {
    const g = await gateway();
    for (const bad of ['-1', '1.5', '0', '010', '1e3', ' 5', '', '100000001', 50000, null]) {
      for (const field of ['pricePerCall', 'activationFee']) {
        const res = await g.send('POST', '/requests', requestBody({ [field]: bad }));
        expect(res.status, `${field}=${String(bad)}`).toBe(400);
      }
    }
    expect(store.all()).toEqual([]);
    expect((await g.send('POST', '/requests', requestBody({ activationFee: '100000000' }))).status).toBe(201);
  });

  it.each([
    ['an unknown key', requestBody({ extra: 1 })],
    ['an empty need', requestBody({ need: '' })],
    ['a blank need', requestBody({ need: '   ' })],
    ['a long need', requestBody({ need: 'x'.repeat(2001) })],
    ['an exam with an unknown key', requestBody({ exam: { ...examOf(), extra: 1 } })],
    ['a missing exam', requestBody({ exam: undefined })],
    ['broken JSON', '{"need": "secret-value'],
    ['an array', []],
  ])('refuses %s with 400 and no detail', async (_name, body) => {
    const g = await gateway();
    const res = await g.send('POST', '/requests', body);
    expect(res.status).toBe(400);
    expect(res.json).toEqual({ error: expect.any(String) });
    expect(res.text).not.toMatch(/secret-value|node_modules| at /);
    expect(store.all()).toEqual([]);
  });

  it('limits the body to 16 kB without leaking a stack', async () => {
    const g = await gateway();
    const res = await g.send('POST', '/requests', requestBody({ need: 'x'.repeat(17_000) }));
    expect(res.status).toBe(413);
    expect(res.text).not.toMatch(/node_modules| at /);
    const exam = await g.exam(await g.open(), { ...hidden, salt: 'x'.repeat(17_000) });
    expect(exam.status).toBe(413);
  });

  it('answers unknown paths and services with JSON 404', async () => {
    const g = await gateway();
    for (const [method, path] of [
      ['GET', '/nothing'], ['GET', '/requests/none'], ['GET', '/services/none'],
      ['POST', '/requests/none/activate'],
    ] as const) {
      const res = await g.send(method, path);
      expect(res.status, path).toBe(404);
      expect(res.json).toEqual({ error: expect.any(String) });
    }
    expect((await g.exam('none')).status).toBe(404);
    expect(g.asked).toEqual([]);
  });

  it('answers a malformed path without a stack', async () => {
    quiet();
    const g = await gateway();
    const res = await g.send('GET', '/requests/%E0%A4%A');
    expect(res.status).toBe(400);
    expect(res.text).not.toMatch(/node_modules| at /);
  });

  it('has no unpaid default', () => {
    const deps = { store, ledger, fetcher: goodSource, ask: async () => GOOD, foundryId: FOUNDRY, meterPrice: 1n };
    expect(() => gatewayApp(deps as never)).toThrow('paywall');
  });
});

describe('POST /requests/:id/exam', () => {
  it('builds, examines and bonds, recording the verdict', async () => {
    const g = await gateway();
    const id = await g.open();
    const res = await g.exam(id);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ state: 'bonded', failures: [] });
    expect(stateOf(id)).toEqual(['requested', 'quoted', 'building', 'red_team', 'exam', 'bonded']);
    expect(g.ask.mock.calls.map((c) => c[0])).toEqual([`${id}:build:1:1`, `${id}:redteam:1:1`]);
    expect(g.ask.mock.calls.map((c) => c[2])).toEqual(['fast', 'fast']);
    expect(serviceOfJob(g.ask.mock.calls[0]![0])).toBe(id);
    const [verdict] = verdicts(id);
    expect(Object.keys(verdict).sort()).toEqual(['failures', 'inputHash', 'outputHash', 'signed', 'verdict']);
    expect(verdict.verdict).toBe('pass');
    expect(verdict.inputHash).toMatch(/^[0-9a-f]{64}$/);
    const skipped = store.all(id).filter((e) => e.type === 'note' && (e.data as any).skipped !== undefined);
    expect(skipped.map((e) => (e.data as any).skipped)).toEqual(['bond']);
    const outcome = store.all(id).filter((e) => e.type === 'note' && (e.data as any).redTeam !== undefined);
    expect(outcome.map((e) => (e.data as any).redTeam)).toEqual([{ findings: 0, repaired: 0, remaining: 0 }]);
  });

  it('stores nothing of the hidden cases', async () => {
    const g = await gateway();
    const id = await g.bonded();
    const everything = JSON.stringify(store.all(id), (_k, v) => (typeof v === 'bigint' ? String(v) : v));
    for (const secret of [HIDDEN_A, HIDDEN_B, String(HIDDEN_BALANCE), SALT]) {
      expect(everything).not.toContain(secret);
    }
  });

  it('refuses cases that do not match the commitment, spending nothing', async () => {
    const g = await gateway();
    const id = await g.open();
    const res = await g.exam(id, { ...hidden, salt: 'another-salt-0123456789' });
    expect(res.status).toBe(400);
    expect(g.ask).not.toHaveBeenCalled();
    expect(stateOf(id)).toEqual(['requested', 'quoted']);
  });

  it.each([
    ['an unknown key', { ...hidden, extra: 1 }],
    ['no cases', { cases: [], salt: SALT }],
    ['a short salt', { ...hidden, salt: 'short' }],
  ])('refuses hidden cases with %s', async (_name, body) => {
    const g = await gateway();
    const res = await g.exam(await g.open(), body);
    expect(res.status).toBe(400);
    expect(g.ask).not.toHaveBeenCalled();
  });

  it('is 409 once decided', async () => {
    const g = await gateway();
    const id = await g.bonded();
    expect((await g.exam(id)).status).toBe(409);
    await g.activate(id);
    expect((await g.exam(id)).status).toBe(409);
    expect(g.ask).toHaveBeenCalledTimes(2);
  });

  it('rebuilds once after a failed exam without showing the builder why', async () => {
    const g = await gateway({ answers: [WRONG, GOOD], economy: noRepair });
    const id = await g.open();
    const res = await g.exam(id);
    expect(res.json).toEqual({ state: 'bonded', failures: [] });
    expect(stateOf(id)).toEqual([
      'requested', 'quoted', 'building', 'red_team', 'exam', 'building', 'red_team', 'exam', 'bonded',
    ]);
    // The books allow no repair, so the Red Team asks nothing.
    expect(g.ask.mock.calls.map((c) => c[0])).toEqual([`${id}:build:1:1`, `${id}:build:2:1`]);
    const [first, second] = g.ask.mock.calls.map((c) => c[1]);
    expect(second).toBe(first);
    expect(second).not.toContain('hidden case');
    expect(verdicts(id).map((v) => v.verdict)).toEqual(['fail', 'pass']);
  });

  it('refunds after a second failed exam', async () => {
    const g = await gateway({ answers: [WRONG, WRONG], economy: noRepair });
    const id = await g.open();
    const res = await g.exam(id);
    expect(res.json.state).toBe('refunded');
    expect(res.json.failures.length).toBeGreaterThan(0);
    expect(stateOf(id).slice(-3)).toEqual(['exam', 'failed', 'refunded']);
    expect(g.ask).toHaveBeenCalledTimes(2);
    expect((await g.exam(id)).status).toBe(409);
  });

  it('gives the build two attempts, then refunds', async () => {
    const g = await gateway({ answers: ['no', 'still no'] });
    const id = await g.open();
    const res = await g.exam(id);
    expect(res.json).toMatchObject({ state: 'refunded', reason: 'build_failed' });
    expect(g.ask.mock.calls.map((c) => c[0])).toEqual([`${id}:build:1:1`, `${id}:build:1:2`]);
    expect(stateOf(id)).toEqual(['requested', 'quoted', 'building', 'failed', 'refunded']);
    expect(g.fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ['a failed ask', new Error('meter down: secret-detail')],
    ['an ask that needs review', new NeedsReview('inference:x')],
  ])('stays retryable after %s, with new job ids even after a restart', async (_name, error) => {
    const log = quiet();
    const first = await gateway({ answers: ['no', error] });
    const id = await first.open();
    const res = await first.exam(id);
    expect(res.status).toBe(502);
    expect(res.json.state).toBe('building');
    expect(res.text).not.toContain('secret-detail');
    expect(log).toHaveBeenCalled();

    store = new EventStore(join(dir, 'events.db'));
    const second = await gateway();
    expect((await second.exam(id)).json.state).toBe('bonded');
    expect(first.ask.mock.calls.map((c) => c[0])).toEqual([`${id}:build:1:1`, `${id}:build:1:2`]);
    expect(second.ask.mock.calls.map((c) => c[0])).toEqual([`${id}:build:2:1`, `${id}:redteam:2:1`]);
  });

  it('keeps the one rebuild used up when the rebuild is interrupted', async () => {
    quiet();
    const g = await gateway({ answers: [WRONG, new Error('down'), WRONG], economy: noRepair });
    const id = await g.open();
    expect((await g.exam(id)).json.state).toBe('building');
    expect((await g.exam(id)).json.state).toBe('refunded');
    expect(g.ask.mock.calls.map((c) => c[0])).toEqual([
      `${id}:build:1:1`, `${id}:build:2:1`, `${id}:build:3:1`,
    ]);
  });

  it('refunds a defective exam at once and says why', async () => {
    // No hidden case expects anything, so the exam cannot tell a right service from a wrong one.
    const empty = { cases: [{ params: { account: HIDDEN_A } }], salt: SALT };
    const g = await gateway();
    const id = await g.open({ exam: examOf(empty) });
    const res = await g.exam(id, empty);
    expect(res.json).toMatchObject({ state: 'refunded', reason: 'defective_exam' });
    expect(res.json.failures).toContain('no hidden case expects any value');
    expect(g.ask).toHaveBeenCalledTimes(2);
    expect(stateOf(id).slice(-3)).toEqual(['exam', 'failed', 'refunded']);
  });

  it('re-examines the same spec after an outage and gives up on the third', async () => {
    const g = await gateway({
      fetcher: async () => {
        throw new SourceError('down');
      },
    });
    const id = await g.open();
    for (let i = 0; i < 2; i++) {
      const res = await g.exam(id);
      expect(res.json).toMatchObject({ state: 'exam', reason: 'source_unavailable' });
    }
    expect((await g.exam(id)).json).toMatchObject({ state: 'refunded', reason: 'source_unavailable' });
    expect(g.ask).toHaveBeenCalledTimes(2);
    expect(verdicts(id)).toHaveLength(3);
    expect(stateOf(id).slice(-3)).toEqual(['exam', 'failed', 'refunded']);
  });

  it('bonds the same spec once the source is back, after a restart', async () => {
    const down = await gateway({
      fetcher: async () => {
        throw new SourceError('down');
      },
    });
    const id = await down.open();
    await down.exam(id);
    store = new EventStore(join(dir, 'events.db'));
    const up = await gateway();
    expect((await up.exam(id)).json.state).toBe('bonded');
    expect(up.ask).not.toHaveBeenCalled();
    await up.activate(id);
    expect((await up.call(id)).json).toEqual({ balance: 500 });
    expect(up.asked).toEqual([1_000_000n, 50_000n]);
  });

  it.each([
    ['pass', ['bonded']],
    ['fail', ['building', 'red_team', 'exam', 'bonded']],
  ])('acts on a stored %s verdict that was never acted on', async (stored, then) => {
    const g = await gateway({
      fetcher: async () => {
        throw new SourceError('down');
      },
    });
    const id = await g.open();
    await g.exam(id);
    // As left by a crash between storing a verdict and the transition it calls for.
    store.append({
      id: 'crash', serviceId: id, type: 'note', actor: 'examiner', inputHash: 'i', outputHash: 'o', cost: 0n,
      data: { verdict: stored, failures: [], inputHash: 'i', outputHash: 'o' },
    });
    const up = await gateway();
    expect((await up.exam(id)).json.state).toBe('bonded');
    expect(stateOf(id).slice(5)).toEqual(then);
  });

  it('does not build twice for concurrent requests', async () => {
    const g = await gateway();
    const id = await g.open();
    const both = await Promise.all([g.exam(id), g.exam(id)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(g.ask).toHaveBeenCalledTimes(2); // the build, and the Red Team's one ask
    expect(stateOf(id)).toHaveLength(6);
  });
});

describe('activation', () => {
  it('activation before a passing exam is 409', async () => {
    const g = await gateway();
    const id = await g.open();
    expect((await g.activate(id)).status).toBe(409);
    expect(g.asked).toEqual([]);
  });

  it('activation moves to alive and books activation', async () => {
    const g = await gateway();
    const id = await g.bonded();
    const unpaid = await g.send('POST', `/requests/${id}/activate`);
    expect(unpaid.status).toBe(402);
    expect(stateOf(id).at(-1)).toBe('bonded');
    expect(ledger.entries()).toEqual([]);

    const res = await g.activate(id);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ id, confirm: `GET /requests/${id}` });
    expect(g.asked).toEqual([1_000_000n, 1_000_000n]);
    expect(stateOf(id).at(-1)).toBe('alive');
    expect(ledger.entries()).toEqual([{
      txId: '0.0.9@1.000000001', serviceId: id, direction: 'in', kind: 'activation',
      counterparty: OUTSIDER, amount: 1_000_000n, internal: false,
    }]);
    expect((await g.activate(id)).status).toBe(409);
    expect(g.asked).toHaveLength(2);
  });

  it('does not ask for the fee again when it was booked but the service was not activated', async () => {
    quiet();
    const g = await gateway();
    const id = await g.bonded();
    const append = store.append.bind(store);
    const broken = vi.spyOn(store, 'append').mockImplementation((event) => {
      if (event.to === 'alive') throw new Error('disk full');
      return append(event);
    });
    await g.activate(id);
    broken.mockRestore();
    expect(stateOf(id).at(-1)).toBe('bonded');
    expect(ledger.entries()).toMatchObject([{ serviceId: id, kind: 'activation' }]);

    const again = await g.activate(id);
    expect(again.status).toBe(409);
    expect(again.json).toEqual({ error: expect.stringContaining('already paid'), state: 'bonded' });
    expect((await g.send('POST', `/requests/${id}/activate`)).status).toBe(409);
    expect(g.asked).toHaveLength(1);
    expect(ledger.entries()).toHaveLength(1);
    // Another service on the same books is unaffected.
    const other = await g.bonded();
    expect((await g.activate(other)).status).toBe(200);
  }, 30_000);

  it('lets only one of two concurrent buyers reach the paywall', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let arrived!: () => void;
    const first = new Promise<void>((resolve) => (arrived = resolve));
    const fake = fakePaywall();
    const slow = (amount: bigint): RequestHandler => async (req, res, next) => {
      arrived();
      await held;
      fake.paywall(amount)(req, res, next);
    };
    const g = await gateway({ paywall: slow });
    const id = await g.bonded();
    const one = g.activate(id);
    await first;
    const two = await g.activate(id);
    expect(two.status).toBe(409);
    release();
    expect((await one).status).toBe(200);
    expect(fake.asked).toHaveLength(1);
    expect(ledger.entries()).toHaveLength(1);
  });

  it('stays bonded and open to payment when the settlement header reports failure', async () => {
    const log = quiet();
    const failed = fakePaywall((transaction) => ({
      success: false, errorReason: 'insufficient_funds', transaction, network: 'hedera:testnet',
    }));
    const g = await gateway({ paywall: failed.paywall });
    const id = await g.bonded();
    await g.activate(id);
    await g.activate(id);
    expect(failed.asked).toHaveLength(2);
    expect(stateOf(id).at(-1)).toBe('bonded');
    expect(ledger.entries()).toEqual([]);
    expect(log.mock.calls.join('\n')).toContain('0.0.9@1.000000001');
  });

  it.each([
    ['names no payer', (transaction: string) => ({ success: true, transaction, network: 'hedera:testnet' })],
    ['names a payer the ledger refuses', paidBy('0xabc')],
  ])('goes alive and reports loudly when the settlement %s', async (_name, receipt) => {
    const log = quiet();
    const g = await gateway({ paywall: fakePaywall(receipt).paywall });
    const id = await g.bonded();
    expect((await g.activate(id)).status).toBe(200);
    expect(stateOf(id).at(-1)).toBe('alive');
    expect(ledger.entries()).toEqual([]);
    expect(log.mock.calls.join('\n')).toContain('0.0.9@1.000000001');
    expect((await g.send('GET', '/books')).status).toBe(200);
  });

  it('survives a ledger that cannot write', async () => {
    const log = quiet();
    vi.spyOn(ledger, 'record').mockImplementation(() => {
      throw new Error('disk full');
    });
    const g = await gateway();
    const id = await g.bonded();
    expect((await g.activate(id)).status).toBe(200);
    expect((await g.call(id)).json).toEqual({ balance: 500 });
    expect(stateOf(id).at(-1)).toBe('alive');
    expect(log.mock.calls.join('\n')).toMatch(/0\.0\.9@1\.000000001.*disk full/);
  });

  const settledFor = (amount: string): Receipt => (txId) => ({ ...paidBy(OUTSIDER)(txId), amount });

  it('books the amount the settlement reports when it is not the price, and says so', async () => {
    const log = quiet();
    const g = await gateway({ paywall: fakePaywall(settledFor('900')).paywall });
    const id = await g.alive();
    await g.call(id);
    expect(ledger.entries().map((e) => e.amount)).toEqual([900n, 900n]);
    expect(log.mock.calls.join('\n')).toMatch(/0\.0\.9@1\.000000001.*900.*1000000/);
  });

  it('is silent when the reported amount is the price', async () => {
    const log = quiet();
    const g = await gateway({ paywall: fakePaywall(settledFor('1000000')).paywall });
    const id = await g.alive();
    expect(ledger.entries()).toMatchObject([{ serviceId: id, amount: 1_000_000n }]);
    expect(log).not.toHaveBeenCalled();
  });

  it.each(['0', '1.5', '-3', 'lots'])('books nothing and reports a settled amount of %s', async (amount) => {
    const log = quiet();
    const g = await gateway({ paywall: fakePaywall(settledFor(amount)).paywall });
    const id = await g.alive();
    expect(stateOf(id).at(-1)).toBe('alive');
    expect(ledger.entries()).toEqual([]);
    expect(log.mock.calls.join('\n')).toMatch(/0\.0\.9@1\.000000001 settled but not recorded/);
  });

  it('does not activate on a payment that was already booked', async () => {
    const log = quiet();
    const g = await gateway({ paywall: fakePaywall(() => paidBy(OUTSIDER)('0.0.9@5.000000005')).paywall });
    const one = await g.bonded();
    const two = await g.bonded();
    await g.activate(one);
    await g.activate(two);
    expect(stateOf(one).at(-1)).toBe('alive');
    expect(stateOf(two).at(-1)).toBe('bonded');
    expect(ledger.entries()).toHaveLength(1);
    expect(log.mock.calls.join('\n')).toContain('already recorded');
  });
});

describe('limits on unpaid inference', () => {
  const gate = () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    return { held, release };
  };
  const restart = () => {
    store = new EventStore(join(dir, 'events.db'));
  };

  it('answers 429 past the hourly ask cap, leaving the service as it was, even after a restart', async () => {
    const g = await gateway({ maxAsksPerHour: 5 });
    const [one, two, three] = [await g.open(), await g.open(), await g.open()];
    await g.exam(one);
    await g.exam(two);
    // A round may take two asks and only one is left.
    const events = store.all(three).length;
    const res = await g.exam(three);
    expect(res.status).toBe(429);
    expect(res.json).toEqual({ error: expect.any(String), state: 'quoted' });
    expect(store.all(three)).toHaveLength(events);
    expect(g.ask).toHaveBeenCalledTimes(4);

    restart();
    const again = await gateway({ maxAsksPerHour: 5 });
    expect((await again.exam(three)).status).toBe(429);
    expect(again.ask).not.toHaveBeenCalled();

    const later = Date.now() + 3_600_001;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    expect((await again.exam(three)).json.state).toBe('bonded');
  }, 30_000);

  it('allows 60 asks an hour by default, counting failed ones', async () => {
    quiet();
    const g = await gateway({ answers: Array.from({ length: 100 }, () => new Error('down')) });
    let admitted = 0;
    for (; admitted < 100; admitted++) {
      if ((await g.exam(await g.open())).status === 429) break;
    }
    expect(admitted).toBe(59);
    expect(g.ask).toHaveBeenCalledTimes(59);
  }, 60_000); // hundreds of rows, each synced to the drive

  it('holds room for the asks a running build may still make', async () => {
    const { held, release } = gate();
    const g = await gateway({ maxAsksPerHour: 2, gate: held });
    const [one, two] = [await g.open(), await g.open()];
    const first = g.exam(one);
    await vi.waitFor(() => expect(g.ask).toHaveBeenCalledTimes(1));
    expect((await g.exam(two)).status).toBe(429);
    release();
    // The room the build did not use is given back, so the Red Team of the same service finds it.
    expect((await first).json.state).toBe('bonded');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_001);
    expect((await g.exam(two)).json.state).toBe('bonded');
  }, 30_000);

  it('stops a rebuild that has no room, and resumes it later', async () => {
    const g = await gateway({ maxAsksPerHour: 2, answers: [WRONG, GOOD], economy: noRepair });
    const id = await g.open();
    const res = await g.exam(id);
    expect(res.status).toBe(429);
    expect(res.json.state).toBe('building');
    expect(g.ask).toHaveBeenCalledTimes(1);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_001);
    expect((await g.exam(id)).json.state).toBe('bonded');
  });

  it('re-examines a built spec when no asks are left', async () => {
    let down = true;
    const g = await gateway({
      maxAsksPerHour: 2,
      fetcher: async (source, params) => {
        if (down) throw new SourceError('down');
        return goodSource(source, params);
      },
    });
    const id = await g.open();
    await g.exam(id);
    await g.exam(await g.open());
    down = false;
    expect((await g.exam(id)).json.state).toBe('bonded');
  });

  it('runs two exams at once by default and answers 429 to a third', async () => {
    const { held, release } = gate();
    const g = await gateway({ gate: held });
    const [one, two, three] = [await g.open(), await g.open(), await g.open()];
    const running = [g.exam(one), g.exam(two)];
    await vi.waitFor(() => expect(g.ask).toHaveBeenCalledTimes(2));
    const res = await g.exam(three);
    expect(res.status).toBe(429);
    expect(res.json.state).toBe('quoted');
    expect(stateOf(three)).toEqual(['requested', 'quoted']);
    expect(g.ask).toHaveBeenCalledTimes(2);
    release();
    await Promise.all(running);
    expect((await g.exam(three)).json.state).toBe('bonded');
  }, 30_000);

  it('takes the concurrency cap from its dependencies, and frees a slot after an error', async () => {
    quiet();
    const { held, release } = gate();
    const g = await gateway({ gate: held, maxConcurrentExams: 1, answers: [new Error('down')] });
    const [one, two] = [await g.open(), await g.open()];
    const first = g.exam(one);
    await vi.waitFor(() => expect(g.ask).toHaveBeenCalledTimes(1));
    expect((await g.exam(two)).status).toBe(429);
    release();
    expect((await first).status).toBe(502);
    expect((await g.exam(two)).status).toBe(200);
  });

  it.each([
    ['maxAsksPerHour', 0], ['maxAsksPerHour', Number.NaN], ['maxConcurrentExams', 1.5], ['maxConcurrentExams', -1],
  ])('refuses %s of %s', async (name, value) => {
    await expect(gateway({ [name]: value })).rejects.toThrow(name);
  });

  it('refunds after four build rounds, counted across restarts', async () => {
    quiet();
    const answers = () => Array.from({ length: 10 }, () => new Error('down'));
    const first = await gateway({ answers: answers() });
    const id = await first.open();
    for (let i = 0; i < 3; i++) expect((await first.exam(id)).status).toBe(502);
    restart();
    // No asks are left either, which must not keep a spent service waiting.
    const second = await gateway({ answers: answers(), maxAsksPerHour: 5 });
    expect((await second.exam(id)).status).toBe(502);
    const res = await second.exam(id);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ state: 'refunded', reason: 'build_unavailable' });
    expect(first.ask.mock.calls.length + second.ask.mock.calls.length).toBe(4);
    expect(stateOf(id).slice(-3)).toEqual(['building', 'failed', 'refunded']);
  });

  it('counts rebuilds toward the four rounds', async () => {
    quiet();
    const down = new Error('down');
    const g = await gateway({ answers: [down, down, down, WRONG], economy: noRepair });
    const id = await g.open();
    for (let i = 0; i < 3; i++) await g.exam(id);
    expect((await g.exam(id)).json).toMatchObject({ state: 'refunded', reason: 'build_unavailable' });
    expect(g.ask).toHaveBeenCalledTimes(4);
  });

  it('records the cost of answered asks when a build cannot finish', async () => {
    quiet();
    const g = await gateway({ answers: ['no', new Error('down'), new Error('down')] });
    const id = await g.open();
    const spent = () => store.all(id).filter((e) => e.cost > 0n);
    await g.exam(id);
    expect(spent()).toMatchObject([{ type: 'note', cost: METER_PRICE, data: { abandonedRound: 1, answered: 1 } }]);
    await g.exam(id);
    expect(spent()).toHaveLength(1);
  });
});

describe('GET /services/:id', () => {
  it('paid call books one call entry', async () => {
    const g = await gateway();
    const id = await g.alive();
    const res = await g.call(id);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ balance: 500 });
    expect(ledger.entries().filter((e) => e.kind === 'call')).toEqual([{
      txId: '0.0.9@1.000000002', serviceId: id, direction: 'in', kind: 'call',
      counterparty: OUTSIDER, amount: 50_000n, internal: false,
    }]);
  });

  it('asks for the price before giving data', async () => {
    const g = await gateway();
    const id = await g.alive();
    g.fetcher.mockClear();
    const res = await g.send('GET', `/services/${id}?account=${VISIBLE}`);
    expect(res.status).toBe(402);
    expect(res.json).toEqual({ price: '50000' });
    expect(g.fetcher).not.toHaveBeenCalled();
  });

  it('dead service returns 409 without a 402', async () => {
    const g = await gateway();
    const id = await g.bonded();
    const res = await g.send('GET', `/services/${id}?account=${VISIBLE}`);
    expect(res.status).toBe(409);
    expect(g.asked).toEqual([]);
  });

  it.each([
    ['no params', ''],
    ['an unknown param', `account=${VISIBLE}&x=1`],
    ['a bad account', 'account=0.0.1%2F..'],
    ['a repeated param', `account=${VISIBLE}&account=${VISIBLE}`],
    ['a prototype key', `account=${VISIBLE}&__proto__=1`],
    ['a long value', `account=${'1'.repeat(65)}`],
  ])('answers %s with 400 before asking for payment', async (_name, query) => {
    const g = await gateway();
    const id = await g.alive();
    g.asked.length = 0;
    expect((await g.call(id, query)).status).toBe(400);
    expect(g.asked).toEqual([]);
    expect(ledger.entries()).toHaveLength(1);
  });

  it('answers a param that no source of a code service takes with 400, and serves the plain call', async () => {
    const ORACLE_CODE = JSON.stringify({
      kind: 'code', sources: ['oracle.hbar_usd'],
      code: "function transform(inputs) { return { price: inputs['oracle.hbar_usd'].price_usd }; }",
    });
    const cases = { cases: [{ params: {}, expect: { price: 0.25 } }] as Case[], salt: SALT };
    const exam: Exam = {
      outputSchema: { price: 'number' }, rules: [], maxLatencyMs: 5000, visible: [{ params: {}, expect: { price: 0.25 } }],
      hiddenHash: hashOf(cases),
    };
    const g = await gateway({
      answers: [ORACLE_CODE],
      fetcher: async () => ({ price_usd: 0.25, updated_at: 1, stale: false }),
    });
    const id = (await g.send('POST', '/requests', requestBody({ exam }))).json.id as string;
    await g.exam(id, cases);
    await g.activate(id);
    g.asked.length = 0;
    g.fetcher.mockClear();
    for (const query of ['account=0.0.5', 'junk=x', `account=${VISIBLE}&junk=x`]) {
      expect((await g.call(id, query)).status, query).toBe(400);
    }
    expect(g.asked).toEqual([]);
    expect(g.fetcher).not.toHaveBeenCalled();
    const ok = await g.call(id, '');
    expect(ok.status).toBe(200);
    expect(ok.json).toEqual({ price: 0.25 });
  }, 30_000);

  it('source missing a field returns 502 and books nothing', async () => {
    quiet();
    const g = await gateway({
      fetcher: async (source, params) => (params.account === '0.0.5' ? {} : goodSource(source, params)),
    });
    const id = await g.alive();
    const res = await g.call(id, 'account=0.0.5');
    expect(res.status).toBe(502);
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
    expect(ledger.entries().map((e) => e.kind)).toEqual(['activation']);
  });

  it('answers a source outage with 502 and no detail', async () => {
    quiet();
    const g = await gateway({
      fetcher: async (source, params) => {
        if (params.account === '0.0.5') throw new SourceError('secret-detail');
        return goodSource(source, params);
      },
    });
    const id = await g.alive();
    const res = await g.call(id, 'account=0.0.5');
    expect(res.status).toBe(502);
    expect(res.text).not.toContain('secret-detail');
    expect(ledger.entries()).toHaveLength(1);
  });

  it('refuses HEAD, which would charge for no data', async () => {
    const g = await gateway();
    const id = await g.alive();
    g.asked.length = 0;
    const res = await g.send('HEAD', `/services/${id}?account=${VISIBLE}`, undefined, { 'x-pay': '1' });
    expect(res.status).toBe(405);
    expect(g.asked).toEqual([]);
  });

  it('own-wallet payer is booked internal', async () => {
    const g = await gateway({ paywall: fakePaywall(paidBy(OWN)).paywall });
    const id = await g.alive();
    await g.call(id);
    expect(ledger.entries().map((e) => [e.kind, e.internal])).toEqual([['activation', true], ['call', true]]);
    const books = await g.send('GET', '/books');
    expect(books.json).toMatchObject({ externalRevenue: '0', internalIn: '1050000' });
  });

  it('shows state and totals', async () => {
    const g = await gateway();
    const id = await g.alive();
    await g.call(id);
    const res = await g.send('GET', `/requests/${id}`);
    expect(res.json).toMatchObject({
      id, state: 'alive', pricePerCall: '50000', activationFee: '1000000',
      totals: { externalRevenue: '1050000', netMargin: '1050000' },
    });
    expect(res.text).not.toContain('HBAR balance');
    expect((await g.send('GET', '/books')).json.externalRevenue).toBe('1050000');
  });
});

describe('with the real x402 middleware', () => {
  const PAYER = OUTSIDER;
  type Settle = () => Promise<Record<string, unknown>>;

  function facilitator(settle: Settle = async () => ({ success: true, transaction: nextTx(), payer: PAYER })) {
    const stub = {
      getSupported: vi.fn(async () => ({
        kinds: [{ x402Version: 2, scheme: 'exact', network: 'hedera:testnet', extra: { feePayer: '0.0.500' } }],
        extensions: [],
        signers: {},
      })),
      verify: vi.fn(async () => ({ isValid: true, payer: PAYER })),
      settle: vi.fn(async () => ({ network: 'hedera:testnet', ...(await settle()) })),
    };
    const server = new x402ResourceServer(stub as unknown as FacilitatorClient).register(
      'hedera:testnet',
      new ExactHederaScheme(),
    );
    return { ...stub, paywall: x402Paywall(FOUNDRY, server) };
  }

  /** A signature header for whatever the 402 asked for. The stub facilitator accepts any transaction. */
  async function signature(url: string, method: string) {
    const res = await fetch(url, { method });
    expect(res.status).toBe(402);
    const required = decodePaymentRequiredHeader(res.headers.get('PAYMENT-REQUIRED')!);
    const accepted = required.accepts[0]!;
    return {
      accepted,
      headers: {
        'PAYMENT-SIGNATURE': encodePaymentSignatureHeader({
          x402Version: 2, accepted, payload: { transaction: 'stub' },
        } as never),
      },
    };
  }

  async function setup(settle?: Settle, world: World = {}) {
    const stub = facilitator(settle);
    const g = await gateway({ ...world, paywall: stub.paywall });
    const id = await g.bonded();
    return { ...g, stub, id, activation: `${g.url}/requests/${id}/activate` };
  }

  it('activates and books only on a successful settlement, then sells calls', async () => {
    const s = await setup();
    const pay = await signature(s.activation, 'POST');
    expect(pay.accepted).toMatchObject({ asset: '0.0.0', amount: '1000000', payTo: FOUNDRY });
    expect(ledger.entries()).toEqual([]);
    const res = await fetch(s.activation, { method: 'POST', headers: pay.headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: s.id, confirm: `GET /requests/${s.id}` });
    expect(stateOf(s.id).at(-1)).toBe('alive');
    expect(ledger.entries()).toMatchObject([{ kind: 'activation', counterparty: PAYER, amount: 1_000_000n }]);

    const callUrl = `${s.url}/services/${s.id}?account=${VISIBLE}`;
    const callPay = await signature(callUrl, 'GET');
    expect(callPay.accepted.amount).toBe('50000');
    const call = await fetch(callUrl, { headers: callPay.headers });
    expect(await call.json()).toEqual({ balance: 500 });
    expect(ledger.entries().map((e) => e.kind)).toEqual(['activation', 'call']);
  });

  it.each([
    ['is refused', async () => ({ success: false, errorReason: 'insufficient_funds', transaction: '' })],
    ['throws', async () => {
      throw new Error('facilitator down');
    }],
  ])('stays bonded and books nothing when settlement %s', async (_name, settle) => {
    quiet();
    const s = await setup(settle as Settle);
    const pay = await signature(s.activation, 'POST');
    const res = await fetch(s.activation, { method: 'POST', headers: pay.headers });
    expect(res.status).toBe(402);
    expect(await res.text()).not.toContain('confirm');
    expect(s.stub.settle).toHaveBeenCalledTimes(1);
    expect(stateOf(s.id).at(-1)).toBe('bonded');
    expect(ledger.entries()).toEqual([]);
    // The lock is released: the buyer is asked to pay again rather than refused.
    expect((await fetch(s.activation, { method: 'POST' })).status).toBe(402);
  });

  it('sends no data when a call cannot be settled', async () => {
    quiet();
    let ok = true;
    const s = await setup(async () =>
      ok ? { success: true, transaction: nextTx(), payer: PAYER } : { success: false, errorReason: 'no', transaction: '' });
    await fetch(s.activation, { method: 'POST', headers: (await signature(s.activation, 'POST')).headers });
    ok = false;
    const url = `${s.url}/services/${s.id}?account=${VISIBLE}`;
    const res = await fetch(url, { headers: (await signature(url, 'GET')).headers });
    expect(res.status).toBe(402);
    expect(await res.text()).not.toContain('500');
    expect(ledger.entries()).toHaveLength(1);
  });

  it('does not settle a call whose source fails', async () => {
    quiet();
    const s = await setup(undefined, {
      fetcher: async (source, params) => (params.account === '0.0.5' ? {} : goodSource(source, params)),
    });
    await fetch(s.activation, { method: 'POST', headers: (await signature(s.activation, 'POST')).headers });
    const url = `${s.url}/services/${s.id}?account=0.0.5`;
    const res = await fetch(url, { headers: (await signature(url, 'GET')).headers });
    expect(res.status).toBe(502);
    expect(s.stub.settle).toHaveBeenCalledTimes(1);
    expect(ledger.entries()).toHaveLength(1);
  });

  it('asks for payment on every spelling of a paid path', async () => {
    const s = await setup();
    for (const path of [`/requests/${s.id}/activate/`, `/REQUESTS/${s.id}/ACTIVATE`, `//requests/${s.id}/activate`]) {
      const res = await fetch(s.url + path, { method: 'POST' });
      expect([402, 404], path).toContain(res.status);
    }
    expect(stateOf(s.id).at(-1)).toBe('bonded');
  });

  it('frees the activation when the real facilitator client times out', async () => {
    quiet();
    const live = globalThis.fetch;
    // The default facilitator client, with its network replaced: settlement never answers.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith(FACILITATOR_URL)) return live(input, init);
      if (url.endsWith('/supported')) {
        const kind = { x402Version: 2, scheme: 'exact', network: 'hedera:testnet', extra: { feePayer: '0.0.500' } };
        return Response.json({ kinds: [kind], extensions: [], signers: {} });
      }
      if (url.endsWith('/verify')) return Response.json({ isValid: true, payer: PAYER });
      return new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
      });
    });
    const after = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => after(ms === 90_000 ? 100 : ms));

    const g = await gateway({ paywall: x402Paywall(FOUNDRY) });
    const id = await g.bonded();
    const url = `${g.url}/requests/${id}/activate`;
    const res = await fetch(url, { method: 'POST', headers: (await signature(url, 'POST')).headers });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(timeout).toHaveBeenCalledWith(90_000);
    expect(stateOf(id).at(-1)).toBe('bonded');
    expect((await fetch(url, { method: 'POST' })).status).toBe(402);
  });

  it('books and activates when the buyer hangs up during settlement', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let settling!: () => void;
    const started = new Promise<void>((resolve) => (settling = resolve));
    const s = await setup(async () => {
      settling();
      await held;
      return { success: true, transaction: nextTx(), payer: PAYER };
    });
    const pay = await signature(s.activation, 'POST');
    const req = httpRequest(s.activation, { method: 'POST', headers: pay.headers });
    req.on('error', () => {});
    req.end();
    await started;
    // Not events.once: it would reject on the hang-up error this makes.
    const closed = new Promise((resolve) => req.on('close', resolve));
    req.destroy();
    await closed;
    // While the payment is in flight nobody else may pay for this activation.
    expect((await fetch(s.activation, { method: 'POST' })).status).toBe(409);
    release();
    await vi.waitFor(() => expect(stateOf(s.id).at(-1)).toBe('alive'));
    expect(ledger.entries()).toMatchObject([{ kind: 'activation' }]);
  });
});

describe('red team and repair', () => {
  const notes = (id: string, key: string) =>
    store.all(id).filter((e) => e.type === 'note' && (e.data as any)?.[key] !== undefined).map((e) => e.data as any);
  const jobs = (g: { ask: { mock: { calls: unknown[][] } } }) => g.ask.mock.calls.map((c) => c[0] as string);
  const restart = () => {
    store = new EventStore(join(dir, 'events.db'));
  };
  /** Makes the next append that matches throw, as if the process died just before writing it. */
  const crashBefore = (matches: (e: any) => boolean) => {
    const append = store.append.bind(store);
    vi.spyOn(store, 'append').mockImplementation((e) => {
      if (matches(e)) {
        vi.mocked(store.append).mockRestore();
        throw new Error('crash');
      }
      return append(e);
    });
  };

  it('repairs a spec the Red Team breaks, on the strong tier, and then it passes the exam', async () => {
    const g = await gateway({ answers: [WRONG], repairs: [GOOD] });
    const id = await g.open();
    const res = await g.exam(id);
    expect(res.json).toEqual({ state: 'bonded', failures: [] });
    expect(jobs(g)).toEqual([`${id}:build:1:1`, `${id}:redteam:1:1`, `${id}:repair:1:1`]);
    expect(g.ask.mock.calls.map((c) => c[2])).toEqual(['fast', 'fast', 'strong']);
    expect(stateOf(id)).toEqual(['requested', 'quoted', 'building', 'red_team', 'exam', 'bonded']);
    expect(notes(id, 'redTeam')).toEqual([{ redTeam: { findings: 4, repaired: 1, remaining: 0 } }]);
    expect(verdicts(id).map((v) => v.verdict)).toEqual(['pass']);
    // The repaired spec is the one served.
    await g.activate(id);
    expect((await g.call(id)).json).toEqual({ balance: 500 });
    // The repair prompt carries the public findings and nothing else.
    const prompt = g.ask.mock.calls[2]![1];
    expect(prompt).toContain('threw (account 0.0.2)');
  });

  it('sends a broken spec to the exam unrepaired when the books allow no repair', async () => {
    const g = await gateway({ answers: [WRONG, GOOD], economy: noRepair });
    const id = await g.open();
    await g.exam(id);
    // With repair off the model is not asked for inputs either: only the fixed inputs are tried.
    expect(jobs(g)).toEqual([`${id}:build:1:1`, `${id}:build:2:1`]);
    expect(notes(id, 'proposed')).toEqual([]);
    expect(notes(id, 'redTeam')[0]).toEqual({ redTeam: { findings: 4, repaired: 0, remaining: 4 } });
    expect(verdicts(id).map((v) => v.verdict)).toEqual(['fail', 'pass']);
  });

  it('repairs at most twice and never reuses a job id', async () => {
    const g = await gateway({ answers: [WRONG, GOOD], repairs: [WRONG, WRONG, WRONG, WRONG] });
    const id = await g.open();
    const res = await g.exam(id);
    expect(res.json.state).toBe('bonded');
    const repairs = jobs(g).filter((j) => j.includes(':repair:'));
    expect(repairs).toEqual([`${id}:repair:1:1`, `${id}:repair:1:2`]);
    expect(new Set(jobs(g)).size).toBe(jobs(g).length);
    expect(notes(id, 'redTeam')[0]).toEqual({ redTeam: { findings: 4, repaired: 2, remaining: 4 } });
    expect(verdicts(id).map((v) => v.verdict)).toEqual(['fail', 'pass']); // the exam failed the unrepaired WRONG
  }, 30_000);

  it('still ends in a refund after two failed exams, whatever the repairs did', async () => {
    const g = await gateway({ answers: [WRONG, WRONG], repairs: [WRONG, WRONG, WRONG, WRONG] });
    const id = await g.open();
    expect((await g.exam(id)).json.state).toBe('refunded');
    expect(jobs(g).filter((j) => j.includes(':repair:')).length).toBe(4);
    expect(new Set(jobs(g)).size).toBe(jobs(g).length);
  }, 30_000);

  it.each([
    ['a failed ask', new Error('meter down: secret-detail')],
    ['an ask that needs review', new NeedsReview('inference:x')],
  ])('keeps the repair after %s: 502 in red_team, then resumes with a new job id and no new Red Team ask', async (_n, error) => {
    quiet();
    const first = await gateway({ answers: [WRONG], repairs: [error] });
    const id = await first.open();
    const res = await first.exam(id);
    expect(res.status).toBe(502);
    expect(res.json.state).toBe('red_team');
    expect(JSON.stringify(res.json)).not.toContain('secret-detail');
    expect(notes(id, 'repairInterrupted')).toHaveLength(1);
    expect(notes(id, 'abandonedRepair')).toHaveLength(0);

    restart();
    const second = await gateway({ repairs: [GOOD] });
    expect((await second.exam(id)).json.state).toBe('bonded');
    expect(jobs(second)).toEqual([`${id}:repair:1:2`]);
    expect(notes(id, 'redTeam')).toEqual([{ redTeam: { findings: 4, repaired: 1, remaining: 0 } }]);
  });

  it('gives up the repair after two interruptions and goes to the exam, asking no more', async () => {
    quiet();
    const down = new Error('meter down');
    const g = await gateway({ answers: [WRONG, GOOD], repairs: [down, down, down, down] });
    const id = await g.open();
    expect((await g.exam(id)).status).toBe(502);
    const res = await g.exam(id);
    expect(res.status).toBe(200);
    expect(res.json.state).toBe('bonded');
    expect(jobs(g).filter((j) => j.includes(':repair:'))).toEqual([`${id}:repair:1:1`, `${id}:repair:1:2`]);
    expect(notes(id, 'repairInterrupted')).toHaveLength(2);
    expect(notes(id, 'abandonedRepair')).toEqual([{ abandonedRepair: 1, reason: 'unavailable' }]);
    expect(notes(id, 'redTeam')[0]).toEqual({ redTeam: { findings: 4, repaired: 0, remaining: 4 } });
  }, 30_000);

  it('books what an interrupted repair cost, and a model that refuses twice ends repair without a 502', async () => {
    const g = await gateway({ answers: [WRONG, GOOD], repairs: ['no', 'still no'] });
    const id = await g.open();
    expect((await g.exam(id)).status).toBe(200);
    expect(notes(id, 'abandonedRepair')).toEqual([{ abandonedRepair: 1, reason: 'refused' }]);
    const spent = store.all(id).find((e) => (e.data as any)?.abandonedRepair !== undefined)!.cost;
    expect(spent).toBe(2n * METER_PRICE * 2n); // two strong answers, at twice the fast price
    expect(notes(id, 'redTeam')[0]).toEqual({ redTeam: { findings: 4, repaired: 0, remaining: 4 } });
  });

  it('does not pay again for a refused repair after a crash before the red_team note', async () => {
    quiet();
    const first = await gateway({ answers: [WRONG], repairs: ['no', 'still no'] });
    const id = await first.open();
    crashBefore((e) => (e.data as any)?.redTeam !== undefined);
    expect((await first.exam(id)).status).toBe(500);
    restart();
    const second = await gateway({ answers: [GOOD], repairs: [GOOD] });
    await second.exam(id);
    // Round 1 asks nothing more; the one rebuild after the failed exam is a new round.
    expect(jobs(second).filter((j) => /:(repair|redteam):1:/.test(j))).toEqual([]);
    expect(notes(id, 'redTeam')).toHaveLength(2); // one per round: round 1's was written without a new ask
  }, 30_000);

  it('never puts a hidden case, its answer or the salt in any prompt, nor the failures of an exam', async () => {
    // The exam fails on the first spec (so the rebuild happens), and a repair is made on both.
    const g = await gateway({ answers: [WRONG, WRONG, GOOD], repairs: [WRONG, WRONG, WRONG] });
    const id = await g.open();
    await g.exam(id);
    const prompts = g.ask.mock.calls.map((c) => c[1]);
    expect(prompts.length).toBeGreaterThanOrEqual(5);
    for (const prompt of prompts) {
      for (const secret of [HIDDEN_A, HIDDEN_B, String(HIDDEN_BALANCE), SALT, 'hidden case']) {
        expect(prompt).not.toContain(secret);
      }
    }
    expect(g.ask.mock.calls.some((c) => (c[0] as string).includes(':redteam:'))).toBe(true);
    expect(g.ask.mock.calls.some((c) => (c[0] as string).includes(':repair:'))).toBe(true);
  }, 30_000);

  it('stops for lack of asks before a repair, and resumes it later without asking the Red Team again', async () => {
    const g = await gateway({ maxAsksPerHour: 3, answers: [WRONG], repairs: [GOOD] });
    const id = await g.open();
    const res = await g.exam(id);
    expect(res.status).toBe(429);
    expect(res.json.state).toBe('red_team');
    expect(jobs(g)).toEqual([`${id}:build:1:1`, `${id}:redteam:1:1`]);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_001);
    expect((await g.exam(id)).json.state).toBe('bonded');
    expect(jobs(g)).toEqual([`${id}:build:1:1`, `${id}:redteam:1:1`, `${id}:repair:1:1`]);
  });

  it('after a crash following the red_team note, does not run the Red Team or pay for repair again', async () => {
    quiet();
    const first = await gateway({ answers: [WRONG], repairs: [GOOD] });
    const id = await first.open();
    crashBefore((e) => e.to === 'exam');
    expect((await first.exam(id)).status).toBe(500);
    expect(stateOf(id).at(-1)).toBe('red_team');
    expect(notes(id, 'redTeam')).toHaveLength(1);

    restart();
    const second = await gateway();
    expect((await second.exam(id)).json.state).toBe('bonded');
    expect(second.ask).not.toHaveBeenCalled();
    expect(notes(id, 'redTeam')).toHaveLength(1);
    expect(jobs(first)).toEqual([`${id}:build:1:1`, `${id}:redteam:1:1`, `${id}:repair:1:1`]);
  });

  it('after a crash during repair, resumes with new job ids and does not ask the Red Team again', async () => {
    quiet();
    const first = await gateway({ answers: [WRONG], repairs: [WRONG] });
    const id = await first.open();
    crashBefore((e) => (e.data as any)?.repairedSpec !== undefined);
    expect((await first.exam(id)).status).toBe(500);
    expect(jobs(first)).toEqual([`${id}:build:1:1`, `${id}:redteam:1:1`, `${id}:repair:1:1`]);

    restart();
    const second = await gateway({ repairs: [GOOD] });
    expect((await second.exam(id)).json.state).toBe('bonded');
    expect(jobs(second)).toEqual([`${id}:repair:1:2`]);
    expect(notes(id, 'redTeam')).toEqual([{ redTeam: { findings: 4, repaired: 1, remaining: 0 } }]);
  });

  it('a failed exam still allows one rebuild, which goes through the Red Team again', async () => {
    const g = await gateway({ answers: [GOOD, GOOD], economy: noRepair });
    const wrong = { cases: [{ params: { account: HIDDEN_A }, expect: { balance: 1 } }], salt: SALT };
    const id = await g.open({ exam: examOf(wrong) });
    expect((await g.exam(id, wrong)).json.state).toBe('refunded');
    expect(jobs(g)).toEqual([`${id}:build:1:1`, `${id}:build:2:1`]);
    expect(notes(id, 'redTeam')).toHaveLength(2);
  });

  it('with repair on, repairs never count toward the build rounds and a failed exam still allows one rebuild', async () => {
    const g = await gateway({ answers: [WRONG, GOOD], repairs: [WRONG, WRONG] });
    const id = await g.open();
    expect((await g.exam(id)).json.state).toBe('bonded');
    expect(stateOf(id)).toEqual([
      'requested', 'quoted', 'building', 'red_team', 'exam', 'building', 'red_team', 'exam', 'bonded',
    ]);
    expect(jobs(g)).toEqual([
      `${id}:build:1:1`, `${id}:redteam:1:1`, `${id}:repair:1:1`, `${id}:repair:1:2`,
      `${id}:build:2:1`, `${id}:redteam:2:1`,
    ]);
    // Two rounds of the build phase, though three repairs-worth of asks were made.
    expect(store.all(id).filter((e) => e.type === 'note' && (e.data as any).round !== undefined)).toHaveLength(2);
    expect(notes(id, 'redTeam')).toEqual([
      { redTeam: { findings: 4, repaired: 2, remaining: 4 } },
      { redTeam: { findings: 0, repaired: 0, remaining: 0 } },
    ]);
  }, 30_000);
});

describe('signed verdicts', () => {
  it('stores a verdict that verifies against the examiner key, and serves it with the public key', async () => {
    const g = await gateway();
    const id = await g.bonded();
    const res = await g.send('GET', `/requests/${id}`);
    expect(res.json.examinerPublicKey).toBe(EXAMINER.publicKey.toStringDer());
    const signed = res.json.verdict;
    expect(verifyVerdict(signed, res.json.examinerPublicKey)).toBe(true);
    expect(verifyVerdict(signed, EXAMINER.publicKey.toStringRaw())).toBe(true);
    expect(verifyVerdict(signed, PrivateKey.generateECDSA().publicKey.toStringDer())).toBe(false);
    const service = store.all(id).find((e) => e.to === 'red_team')!.data as { spec: unknown };
    expect(signed.payload).toMatchObject({
      type: 'brood.verdict.v1', serviceId: id, verdict: 'pass',
      inputHash: hashOf({ spec: service.spec, hiddenHash: examOf().hiddenHash }),
      hiddenHash: examOf().hiddenHash,
    });
    expect(signed.payload.caseHashes).toHaveLength(2);
    // What the event log (and so the HCS message) holds is what the signature covers.
    const event = store.all(id).find((e) => e.type === 'note' && (e.data as any)?.verdict !== undefined)!;
    expect(event.outputHash).toBe(signed.payload.outputHash);
    expect(event.inputHash).toBe(signed.payload.inputHash);
    expect((event.data as any).outputHash).toBe(signed.payload.outputHash);
    // The stored note carries the same thing next to the stage 1 fields.
    expect(verdicts(id)[0]).toMatchObject({ verdict: 'pass', failures: [], signed });
  });

  it('signs a failing and an inconclusive verdict too, binding the reason', async () => {
    const g = await gateway({
      answers: [WRONG, WRONG], economy: noRepair,
    });
    const id = await g.open();
    await g.exam(id);
    const all = verdicts(id);
    expect(all.map((v) => v.signed.payload.verdict)).toEqual(['fail', 'fail']);
    for (const v of all) expect(verifyVerdict(v.signed, EXAMINER.publicKey.toStringDer())).toBe(true);
    const down = await gateway({ fetcher: async () => { throw new SourceError('down'); } });
    const other = await down.open();
    await down.exam(other);
    const [inconclusive] = verdicts(other);
    expect(inconclusive.signed.payload).toMatchObject({ verdict: 'inconclusive', reason: 'source_unavailable' });
    expect(verifyVerdict(inconclusive.signed, EXAMINER.publicKey.toStringDer())).toBe(true);
  }, 30_000);

  it('serves no verdict before an exam, and never any private key anywhere', async () => {
    const g = await gateway();
    const id = await g.open();
    const before = await g.send('GET', `/requests/${id}`);
    expect(before.json.verdict).toBeUndefined();
    await g.exam(id);
    await g.activate(id);
    const seen = [
      before.text,
      (await g.send('GET', `/requests/${id}`)).text,
      (await g.send('GET', '/books')).text,
      (await g.call(id)).text,
      JSON.stringify(store.all(), (_k, v) => (typeof v === 'bigint' ? String(v) : v)),
      JSON.stringify(ledger.entries(), (_k, v) => (typeof v === 'bigint' ? String(v) : v)),
    ].join('\n');
    for (const secret of [EXAMINER.toStringRaw(), EXAMINER.toStringDer(), EXAMINER.toStringRaw().toUpperCase()]) {
      expect(seen).not.toContain(secret);
    }
    expect(seen).toContain(EXAMINER.publicKey.toStringDer());
  });
});

describe('economy read before the request is recorded', () => {
  it('leaves no orphan request when the economy throws', async () => {
    quiet();
    const g = await gateway({
      economy: () => {
        throw new Error('books unreadable');
      },
    });
    const res = await g.send('POST', '/requests', requestBody());
    expect(res.status).toBe(500);
    expect(res.json).toEqual({ error: 'internal error' });
    expect(store.all()).toEqual([]);
  });
});

describe('the gateway holds no private key', () => {
  /** Every PrivateKey instance reachable through plain objects, arrays and maps from root. */
  function keysIn(root: unknown): number {
    const seen = new Set<unknown>();
    let found = 0;
    const walk = (v: unknown): void => {
      if (typeof v !== 'object' || v === null || seen.has(v)) return;
      seen.add(v);
      if (v instanceof PrivateKey) {
        found++;
        return;
      }
      for (const x of v instanceof Map ? [...v.keys(), ...v.values()] : Object.values(v)) walk(x);
    };
    walk(root);
    return found;
  }

  it('is given a signer and a public key only, in its deps and in the pipeline it builds', async () => {
    const signer = signerFor(EXAMINER);
    expect(keysIn(signer)).toBe(0);
    expect(keysIn({ signer, ledger, store })).toBe(0);
    expect(keysIn({ examinerKey: EXAMINER })).toBe(1); // the walk does find one
    const deps = {
      store, ledger, fetcher: goodSource, ask: async () => GOOD, paywall: fakePaywall().paywall, foundryId: FOUNDRY,
      meterPrice: METER_PRICE, signer,
    };
    const app = gatewayApp(deps);
    expect(keysIn(deps)).toBe(0);
    expect(keysIn(app)).toBe(0);
    expect(Object.keys(signer).sort()).toEqual(['publicKey', 'sign']);
  });
});
