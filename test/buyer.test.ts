import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { loadRequest, runBuyer } from '../src/buyer/cli.ts';
import { Exam, examine, examSchema, HiddenCases } from '../src/foundry/examiner.ts';
import { PRICE_FLOOR } from '../src/foundry/pipeline.ts';
import { hashOf } from '../src/kernel/events.ts';
import { PIPELINE_DEFAULTS, quote } from '../src/kernel/quote.ts';
import { METER_PRICE } from '../src/app/stack.ts';
import { hashscanTx } from '../src/payments/hashscan.ts';
import { MAX_TINYBARS_PER_PAYMENT, type PaymentLimit } from '../src/payments/x402-client.ts';

// Offline: the gateway and the paying client are fakes.
const FOUNDRY = '0.0.100';
const BASE = 'http://gateway.test';
const file = () => JSON.parse(readFileSync(new URL('../examples/balance-request.json', import.meta.url), 'utf8'));

describe('examples/balance-request.json', () => {
  const request = loadRequest(file());

  it('is accepted by the quoting rule', () => {
    const result = quote({
      ...PIPELINE_DEFAULTS,
      activationFee: request.activationFee,
      pricePerCall: request.pricePerCall,
      buildCost: METER_PRICE * 2n,
      runningCost: 0n,
      priceFloor: PRICE_FLOOR,
    });
    expect(result.accept).toBe(true);
    expect(request.activationFee).toBeLessThanOrEqual(MAX_TINYBARS_PER_PAYMENT);
  });

  it('can be passed by a correct service, and not by one that ignores the account', async () => {
    const hidden = HiddenCases.parse({ cases: request.hiddenCases, salt: 'a'.repeat(32) });
    const exam = Exam.parse({ ...request.exam, hiddenHash: hashOf(hidden) });
    const spec = { kind: 'map' as const, source: 'mirror.account' as const, fields: { account: '/account', balance: '/balance/balance' } };
    const live = async (_s: string, p: Record<string, string>) => ({ account: p.account, balance: { balance: 5 } });
    await expect(examine(spec, exam, hidden, live)).resolves.toMatchObject({ verdict: 'pass', failures: [] });
    const stuck = async () => ({ account: request.exam.visible[0]!.params.account, balance: { balance: 5 } });
    await expect(examine(spec, exam, hidden, stuck)).resolves.toMatchObject({ verdict: 'fail' });
  });

  it.each([
    ['no hidden case that expects a value', (f: any) => f.hiddenCases.forEach((c: any) => delete c.expect), /expect/],
    ['an unknown key', (f: any) => (f.salt = 'x'.repeat(32)), /salt|unrecognized/i],
    ['a price above the cap', (f: any) => (f.activationFee = '100000001'), /activationFee/],
    ['a price of zero', (f: any) => (f.pricePerCall = '0'), /pricePerCall/],
    ['a short latency limit', (f: any) => (f.exam.maxLatencyMs = 100), /maxLatencyMs/],
  ])('loadRequest refuses %s', (_name, change, why) => {
    const changed = file();
    change(changed);
    expect(() => loadRequest(changed)).toThrow(why);
  });
});

describe('asOfOffsetSeconds in a request file', () => {
  const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
  const withOffset = (offset: unknown) => {
    const f = file();
    f.exam.asOfOffsetSeconds = offset;
    return f;
  };

  it('the example uses it, passes the examiner pinned that far back, and sends no offset', () => {
    const request = loadRequest(file(), NOW);
    expect(request.exam.asOf).toBe(`${NOW / 1000 - 3600}.000000000`);
    expect(request.exam).not.toHaveProperty('asOfOffsetSeconds');
    expect(examSchema(() => NOW).safeParse({ ...request.exam, hiddenHash: '0'.repeat(64) }).success).toBe(true);
  });

  it('becomes seconds.nanos that many seconds before now, whole seconds', () => {
    expect(loadRequest(withOffset(1600), NOW + 999).exam.asOf).toBe(`${NOW / 1000 - 1600}.000000000`);
  });

  it.each([
    ['the smallest offset, 25 minutes', 1500],
    ['the largest offset, 29 days', 29 * 86_400],
  ])('accepts %s, and what it makes is neither in the future nor over 30 days old', (_name, offset) => {
    const { asOf } = loadRequest(withOffset(offset), NOW).exam;
    expect(asOf).toMatch(/^\d{1,10}\.\d{9}$/);
    const ms = Number(asOf!.split('.')[0]) * 1000;
    expect(ms).toBeLessThan(NOW);
    expect(ms).toBeGreaterThan(NOW - 30 * 86_400_000);
    // and the examiner's own schema, at the same clock, takes it
    expect(() => loadRequest(withOffset(offset), NOW)).not.toThrow();
  });

  it.each([
    ['zero', 0], ['1499 seconds', 1499], ['two minutes', 120], ['negative', -3600], ['more than 29 days', 29 * 86_400 + 1], ['a fraction', 60.5],
    ['text', '3600'], ['an object', { secret: 'shh' }],
  ])('refuses %s, naming the field and not the value', (_name, offset) => {
    let message = '';
    try {
      loadRequest(withOffset(offset), NOW);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/asOfOffsetSeconds/);
    for (const shown of [String(offset), JSON.stringify(offset)]) {
      if (shown.length > 2) expect(message).not.toContain(shown);
    }
  });

  it('refuses both an asOf and an offset', () => {
    const f = withOffset(3600);
    f.exam.asOf = '1700000000.000000000';
    expect(() => loadRequest(f, NOW)).toThrow('not both');
  });

  it('does not echo the file: a secret in an unknown key or value is not in the error', () => {
    const f = file();
    f.exam.asOfOffsetSeconds = 'hunter2-not-a-number';
    f.need = 'x'.repeat(5000);
    f.extra = 'shh-secret-value';
    let message = '';
    try {
      loadRequest(f, NOW);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).not.toContain('hunter2');
    expect(message).not.toContain('shh-secret-value');
  });

  it('a file with no offset is sent unchanged: no asOf appears', () => {
    const f = file();
    delete f.exam.asOfOffsetSeconds;
    delete f.exam.crossChecks;
    expect(loadRequest(f, NOW).exam).not.toHaveProperty('asOf');
  });

  it('what is sent to the gateway carries the converted asOf and no offset', async () => {
    const request = loadRequest(file(), Date.now());
    const sent: any[] = [];
    const free = vi.fn(async (_url: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body ?? 'null')));
      return new Response(JSON.stringify({ state: 'rejected', quote: { accept: false, reason: 'stop here' } }), { status: 200 });
    });
    await expect(
      runBuyer({ url: BASE, payee: FOUNDRY, request, payWith: () => fetch, fetch: free as never, log: () => {} }),
    ).rejects.toThrow('not accepted');
    expect(sent[0].exam.asOf).toBe(request.exam.asOf);
    expect(sent[0].exam).not.toHaveProperty('asOfOffsetSeconds');
    expect(sent[0].exam.crossChecks).toEqual(request.exam.crossChecks);
  });
});

interface Script {
  quoted?: object;
  exams?: [number, object][];
  service?: object;
  /** Reads after the activation that still find the service bonded, while its cover is issued. */
  coverReads?: number;
}

function fakeGateway(script: Script = {}) {
  const request = loadRequest(file());
  const sent: { method: string; url: string; body: string }[] = [];
  const paid: { limit: PaymentLimit; url: string }[] = [];
  let state = 'bonded';
  let coverReads = script.coverReads ?? 0;
  const exams = script.exams ?? [[200, { state: 'bonded', failures: [] }]];
  const receipt = (id: string) =>
    Buffer.from(JSON.stringify({ success: true, transaction: id, payer: '0.0.5' })).toString('base64');
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    sent.push({ method: init?.method ?? 'GET', url, body: String(init?.body ?? '') });
    if (url === `${BASE}/requests`) {
      return Response.json(script.quoted ?? { id: 's-1', state: 'quoted', quote: { accept: true, reason: 'ok' } }, { status: 201 });
    }
    if (url === `${BASE}/requests/s-1/exam`) {
      const [status, body] = exams.length > 1 ? exams.shift()! : exams[0]!;
      return Response.json(body, { status });
    }
    if (state === 'covering') {
      if (coverReads-- <= 0) state = 'alive';
    }
    return Response.json({
      id: 's-1', state: state === 'covering' ? 'bonded' : state, activationFee: String(request.activationFee), pricePerCall: String(request.pricePerCall),
      totals: {}, ...script.service,
    });
  };
  const payWith = vi.fn((limit: PaymentLimit): typeof globalThis.fetch => async (input) => {
    const url = String(input);
    paid.push({ limit, url });
    const activation = url.endsWith('/activate');
    if (activation) state = script.coverReads === undefined ? 'alive' : 'covering';
    return Response.json(activation ? { id: 's-1' } : { account: '0.0.3', balance: 5 }, {
      headers: { 'PAYMENT-RESPONSE': receipt(activation ? '0.0.7@1.000000001' : '0.0.7@1.000000002') },
    });
  });
  const lines: string[] = [];
  const run = (aliveWaitMs?: number) =>
    runBuyer({
      url: `${BASE}/`, payee: FOUNDRY, request, fetch, payWith, log: (l) => lines.push(l), retryDelayMs: 0,
      alivePollMs: 1, ...(aliveWaitMs !== undefined && { aliveWaitMs }),
    });
  return { run, request, sent, paid, payWith, lines };
}

describe('runBuyer', () => {
  it('commits, examines, pays exactly the agreed amounts and confirms the state', async () => {
    const g = fakeGateway();
    const result = await g.run();
    expect(result).toMatchObject({ serviceId: 's-1', state: 'alive', data: { account: '0.0.3', balance: 5 } });
    expect(g.paid).toEqual([
      { limit: { amount: g.request.activationFee, payTo: FOUNDRY }, url: `${BASE}/requests/s-1/activate` },
      { limit: { amount: g.request.pricePerCall, payTo: FOUNDRY }, url: `${BASE}/services/s-1?account=0.0.3` },
    ]);
    expect(g.sent.at(-1)).toMatchObject({ method: 'GET', url: `${BASE}/requests/s-1` });
    const output = g.lines.join('\n');
    for (const id of ['0.0.7@1.000000001', '0.0.7@1.000000002']) {
      expect(output).toContain(id);
      expect(output).toContain(hashscanTx(id));
    }
  });

  it('sends the hidden cases only with the exam call, under a fresh salt that matches the commitment', async () => {
    const g = fakeGateway();
    await g.run();
    const [first, second] = g.sent;
    const asked = JSON.parse(first!.body);
    const revealed = JSON.parse(second!.body);
    expect(second!.url).toBe(`${BASE}/requests/s-1/exam`);
    expect(revealed.cases).toEqual(g.request.hiddenCases);
    expect(revealed.salt.length).toBeGreaterThanOrEqual(16);
    expect(hashOf(revealed)).toBe(asked.exam.hiddenHash);
    expect(first!.body).not.toContain(revealed.salt);
    expect(first!.body).not.toContain(g.request.hiddenCases[0]!.params.account);
    expect(Object.keys(asked).sort()).toEqual(['activationFee', 'exam', 'need', 'pricePerCall']);

    const other = fakeGateway();
    await other.run();
    expect(JSON.parse(other.sent[1]!.body).salt).not.toBe(revealed.salt);
  });

  it.each([
    ['a declined quote', { quoted: { id: 's-1', state: 'declined', quote: { accept: false, reason: 'too cheap' } } }, /too cheap/],
    ['a failed exam', { exams: [[200, { state: 'refunded', failures: ['hidden case 1: wrong'] }]] }, /hidden case 1: wrong/],
    ['an exam that never concludes', { exams: [[502, { error: 'build unavailable', state: 'building' }]] }, /build unavailable/],
    ['another activation fee', { service: { activationFee: '1000001' } }, /activation fee/],
    ['another price per call', { service: { pricePerCall: '1' } }, /price per call/],
    ['a service that is not bonded', { service: { state: 'exam' } }, /exam/],
    ['an id that is not one', { quoted: { id: '../x', state: 'quoted', quote: { accept: true } } }, /id/],
  ] as [string, Script, RegExp][])('pays nothing on %s', async (_name, script, why) => {
    const g = fakeGateway(script);
    await expect(g.run()).rejects.toThrow(why);
    expect(g.payWith).not.toHaveBeenCalled();
  });

  it('waits while the warranty cover is issued, then calls the service', async () => {
    const g = fakeGateway({ coverReads: 3 });
    await expect(g.run()).resolves.toMatchObject({ state: 'alive' });
    expect(g.lines.filter((l) => l.includes('warranty cover'))).toHaveLength(3);
    expect(g.paid).toHaveLength(2);
  });

  it('stops waiting for the cover after the limit, without paying for a call', async () => {
    const g = fakeGateway({ coverReads: Number.POSITIVE_INFINITY });
    await expect(g.run(20)).rejects.toThrow(/activation payment 0\.0\.7@1\.000000001 was settled but .*bonded/);
    expect(g.paid).toHaveLength(1);
  });

  it('sends the cases again after an unfinished exam', async () => {
    const g = fakeGateway({
      exams: [
        [502, { error: 'build unavailable', state: 'building' }],
        [200, { state: 'exam', failures: ['hidden case 1: source unavailable'] }],
        [200, { state: 'bonded', failures: [] }],
      ],
    });
    await expect(g.run()).resolves.toMatchObject({ state: 'alive' });
    expect(g.sent.filter((s) => s.url.endsWith('/exam'))).toHaveLength(3);
  });

  it('waits for a running exam without using up its attempts', async () => {
    const running: [number, object] = [409, { error: 'an exam is already running', state: 'exam' }];
    const g = fakeGateway({ exams: [...Array(10).fill(running), [409, { error: 'x', state: 'bonded' }]] });
    await expect(g.run()).resolves.toMatchObject({ state: 'alive' });
  });

  it.each([
    ['a failed settlement', '{"success":false,"errorReason":"insufficient_funds","transaction":"0.0.7@9.000000009"}',
      /^activation:.*insufficient_funds.*0\.0\.7@9\.000000009.*check https:\/\/hashscan\.io\/testnet\/account\/0\.0\.100 before/],
    ['an unreadable settlement', 'not json',
      /^activation:.*invalid settlement header.*check https:\/\/hashscan\.io\/testnet\/account\/0\.0\.100 before/],
  ])('names the payment and says what to check after %s', async (_name, receipt, message) => {
    const g = fakeGateway();
    g.payWith.mockImplementation(() => async () =>
      Response.json({}, { status: 402, headers: { 'PAYMENT-RESPONSE': Buffer.from(receipt).toString('base64') } }));
    await expect(g.run()).rejects.toThrow(message);
    expect(g.payWith).toHaveBeenCalledTimes(1);
  });

  it('names the settlement when the payment is taken but the answer is an error, and does not pay again', async () => {
    const g = fakeGateway();
    g.payWith.mockImplementation(() => async () =>
      Response.json({}, {
        status: 500,
        headers: { 'PAYMENT-RESPONSE': Buffer.from('{"success":true,"transaction":"0.0.7@9.000000009"}').toString('base64') },
      }));
    await expect(g.run()).rejects.toThrow('0.0.7@9.000000009');
    expect(g.payWith).toHaveBeenCalledTimes(1);
  });
});

describe('hashscanTx', () => {
  it('writes a transaction id the way the mirror node does', () => {
    expect(hashscanTx('0.0.7@12.000000034')).toBe('https://hashscan.io/testnet/transaction/0.0.7-12-000000034');
  });

  it('encodes anything else', () => {
    expect(hashscanTx('a b/c')).toBe('https://hashscan.io/testnet/transaction/a%20b%2Fc');
  });
});
