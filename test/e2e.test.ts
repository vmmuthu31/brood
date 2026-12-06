// The whole stage 1 run, offline: real gateway, meter, ledger, event store, outbox, buyer flow, x402
// paywall and paying client, and HCS publication. Only the facilitator, the mirror node, the model,
// the data source and the sending of topic messages are fakes.
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { PrivateKey, Transaction, TransferTransaction } from '@hiero-ledger/sdk';
import { type FacilitatorClient, x402ResourceServer } from '@x402/core/server';
import { ExactHederaScheme } from '@x402/hedera/exact/server';
import { AbiCoder } from 'ethers';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { breakable, type EndToEnd, runEndToEnd } from '../src/app/e2e.ts';
import { configFrom, WARRANTY_ENV } from '../src/app/config.ts';
import { DEFAULT_GUARDRAILS } from '../src/underwriter/decisions.ts';
import { type PublishBooks, publishBooks } from '../src/app/publish.ts';
import { bookCapitalFirst, METER_PRICE, METER_PRICE_STRONG, openWarrantyData, startStack } from '../src/app/stack.ts';
import { depositToVault } from '../src/app/vault.ts';
import { examinerKeyFrom } from '../src/foundry/verdict.ts';
import { MAX_PRICE_AGE_S } from '../src/underwriter/agent.ts';
import { coverIdOf, type Hex } from '../src/vault/breach.ts';
import type { CoverState, TxStatus, Vault } from '../src/vault/client.ts';
import { constructorArgs, settingsProblems, unitsVerdict, VAULT_MIN_RATIO_BPS, VAULT_UNITS_PER_HBAR } from '../src/vault/deploy.ts';
import { ORACLE_CONTRACT } from '../src/sources/fetcher.ts';
import { loadRequest, runBuyer } from '../src/buyer/cli.ts';
import { loadService } from '../src/foundry/pipeline.ts';
import { EventStore } from '../src/kernel/events.ts';
import { Outbox } from '../src/kernel/outbox.ts';
import { bookCapital, publishPending, reconcile } from '../src/ledger/hcs.ts';
import { canonicalTxId, Ledger } from '../src/ledger/ledger.ts';
import { DEFAULT_ECONOMY_CONFIG } from '../src/kernel/economy.ts';
import { payingFetch } from '../src/payments/x402-client.ts';
import { shutdownSandbox } from '../src/sandbox/run.ts';

// The code spec test asserts what the stack does with code, not how fast this machine is. The stack takes no
// limits, so the sandbox's default deadline is raised here, for this file only.
vi.mock('../src/sandbox/run.ts', async (orig) => {
  const m = await orig<typeof import('../src/sandbox/run.ts')>();
  return { ...m, DEFAULT_LIMITS: { ...m.DEFAULT_LIMITS, deadlineMs: 5000 } };
});

const FOUNDRY = '0.0.100';
const METER = '0.0.200';
const BUYER = '0.0.300';
const FEE_PAYER = '0.0.7';
const TOPIC = '0.0.5005';
const EXAMPLE = new URL('../examples/balance-request.json', import.meta.url).pathname;
const CLI = new URL('../src/buyer/cli.ts', import.meta.url).pathname;
const PROBE = new URL('../scripts/probe.ts', import.meta.url).pathname;
const PUBLISH = new URL('../scripts/publish.ts', import.meta.url).pathname;
const SERVE = new URL('../scripts/serve.ts', import.meta.url).pathname;
// Preloaded into a script under test: nothing but this machine can be asked anything, by fetch or by any socket
// (the SDK reaches consensus nodes over gRPC, which is http2 on top of net and tls).
const OFFLINE_CODE = `
import http2 from 'node:http2'; import net from 'node:net'; import tls from 'node:tls';
import { syncBuiltinESMExports } from 'node:module';
const real = globalThis.fetch;
globalThis.fetch = (input, init) =>
  new URL(input.url ?? input).hostname === '127.0.0.1' ? real(input, init) : Promise.reject(new Error('offline'));
const local = (host) => host === undefined || host === null || ['127.0.0.1', 'localhost', '::1'].includes(host);
const hostOf = (args) => (typeof args[0] === 'object' && args[0] !== null ? (args[0].path ? '127.0.0.1' : args[0].host) : args[1]);
const guard = (mod, name) => {
  const original = mod[name];
  mod[name] = (...args) => {
    if (!local(hostOf(args))) throw new Error('offline: no connection leaves this machine in a test');
    return original.apply(mod, args);
  };
};
guard(net, 'connect'); guard(net, 'createConnection'); guard(tls, 'connect');
http2.connect = () => { throw new Error('offline: no connection leaves this machine in a test'); };
syncBuiltinESMExports();
`;
const OFFLINE = `data:text/javascript,${encodeURIComponent(OFFLINE_CODE)}`;
const request = loadRequest(JSON.parse(readFileSync(EXAMPLE, 'utf8')));
// Declarative, so that only the code spec test below depends on the sandbox and its wall-clock deadline.
const SPEC = JSON.stringify({
  kind: 'map', source: 'mirror.account', fields: { account: '/account', balance: '/balance/balance' },
});
// A code spec, so the whole stack runs model-written code in the real sandbox.
const CODE_SPEC = JSON.stringify({
  kind: 'code',
  sources: ['mirror.account'],
  code: "function transform(i) { const a = i['mirror.account']; return { account: a.account, balance: a.balance.balance }; }",
});

let dir: string;

afterAll(shutdownSandbox);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brood-e2e-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A chain that remembers what was settled and sent, and a mirror node that reads it. */
function fakeChain(funding = 1_000_000_000) {
  const history: { transaction_id: string; transfers: { account: string; amount: number }[] }[] = [];
  const add = (txId: string, lines: Record<string, number>, fee = 0) => {
    history.push({
      transaction_id: canonicalTxId(txId).replace('@', '-').replace(/\.(\d{9})$/, '-$1'),
      ...{ result: 'SUCCESS', nonce: 0, scheduled: false, charged_tx_fee: fee },
      transfers: Object.entries(lines).map(([account, amount]) => ({ account, amount })),
    });
  };
  add('0.0.2@1.000000001', { '0.0.2': -funding, [FOUNDRY]: funding });
  let lag = 1; // the first history answer after a publication is stale
  let published = false;
  const mirrorFetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    // An account's balance: what its transfers add up to.
    const balanceOf = /^\/api\/v1\/accounts\/([\d.]+)$/.exec(url.pathname)?.[1];
    if (balanceOf !== undefined) {
      const balance = history.flatMap((t) => t.transfers).filter((l) => l.account === balanceOf).reduce((sum, l) => sum + l.amount, 0);
      return Response.json({ account: balanceOf, balance: { balance, timestamp: '1' } });
    }
    const account = url.searchParams.get('account.id')!;
    const behind = published && lag-- > 0;
    const known = behind ? history.slice(0, 1) : history;
    const transactions = known.filter((t) => t.transfers.some((line) => line.account === account));
    return Response.json({ transactions, links: { next: null } });
  };
  const transfersOf = (encoded: string) => {
    const tx = Transaction.fromBytes(Buffer.from(encoded, 'base64')) as TransferTransaction;
    const lines = Object.fromEntries(
      [...tx.hbarTransfers].map(([id, hbar]) => [id.toString(), Number(hbar.toTinybars().toString())]),
    );
    return { txId: tx.transactionId!.toString(), lines };
  };
  const facilitator = {
    getSupported: async () => ({
      kinds: [{ x402Version: 2, scheme: 'exact', network: 'hedera:testnet', extra: { feePayer: FEE_PAYER } }],
      extensions: [],
      signers: {},
    }),
    verify: async () => ({ isValid: true }),
    settle: async (payment: { payload: { transaction: string } }) => {
      const { txId, lines } = transfersOf(payment.payload.transaction);
      add(txId, lines);
      const payer = Object.entries(lines).find(([, amount]) => amount < 0)![0];
      return { success: true, transaction: txId, network: 'hedera:testnet', payer };
    },
  };
  const x402 = () =>
    new x402ResourceServer(facilitator as unknown as FacilitatorClient).register('hedera:testnet', new ExactHederaScheme());
  const messages: string[] = [];
  const feeOnly = (txId: string) => add(txId, { [FOUNDRY]: -5, '0.0.3': 5 }, 5);
  return {
    add,
    mirrorFetch,
    x402,
    messages,
    createTopic: vi.fn(async () => {
      feeOnly(`${FOUNDRY}@2.000000001`);
      return TOPIC;
    }),
    submit: async (_topic: string, message: string, txId: string) => {
      published = true;
      messages.push(message);
      feeOnly(txId);
    },
  };
}

function setup(extra: Partial<EndToEnd> = {}) {
  const chain = fakeChain();
  const complete = vi.fn(async (_prompt: string) => SPEC);
  const lines: string[] = [];
  const options: EndToEnd = {
    stack: {
      dataDir: dir,
      foundry: { id: FOUNDRY, key: PrivateKey.generateECDSA().toStringRaw() },
      meterId: METER,
      ownAccounts: [BUYER],
      complete,
      examinerKey: PrivateKey.generateECDSA(),
      fetcher: async (_source, params) => ({ account: params.account, balance: { balance: 123 } }),
      x402: chain.x402,
    },
    buyer: { id: BUYER, key: PrivateKey.generateECDSA().toStringRaw() },
    request,
    createTopic: chain.createTopic,
    submit: chain.submit,
    mirrorFetch: chain.mirrorFetch,
    retry: { attempts: 3, delayMs: 0 },
    log: (line) => lines.push(line),
    ...extra,
  };
  return { chain, complete, options, lines };
}

describe('end to end, offline', () => {
  it('ends alive with two inference costs (the build and the Red Team), internal sales, no outside revenue and a clean reconciliation', async () => {
    const { chain, complete, options, lines } = setup();
    const result = await runEndToEnd(options);

    expect(result.problems).toEqual([]);
    expect(result.state).toBe('alive');
    expect(result.entries).toMatchObject([
      { direction: 'out', kind: 'inference', counterparty: METER, amount: METER_PRICE, internal: true },
      { direction: 'out', kind: 'inference', counterparty: METER, amount: METER_PRICE, internal: true },
      { direction: 'in', kind: 'activation', counterparty: BUYER, amount: request.activationFee, internal: true },
      { direction: 'in', kind: 'call', counterparty: BUYER, amount: request.pricePerCall, internal: true },
    ]);
    expect(result.books).toMatchObject({
      externalRevenue: 0n,
      externalCosts: 0n,
      internalCosts: 2n * METER_PRICE,
      internalIn: request.activationFee + request.pricePerCall,
    });
    expect(result.reconciliation).toEqual({ missing: [], unmatched: [] });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(chain.createTopic).toHaveBeenCalledTimes(1);
    // Capital, four entries of the service and one verdict.
    expect(result.published).toBe(6);
    const sent = chain.messages.map((m) => JSON.parse(m));
    expect(sent.filter((m) => m.type === 'verdict')).toMatchObject([{ verdict: 'pass' }]);
    expect(sent.filter((m) => m.type === 'entry').map((m) => m.kind).sort()).toEqual([
      'activation', 'call', 'capital', 'inference', 'inference',
    ]);
    // The verdict message carries a hash of the signature, never the signature.
    const [verdictMessage] = chain.messages.filter((m) => JSON.parse(m).type === 'verdict');
    expect(JSON.parse(verdictMessage!).signatureHash).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.byteLength(verdictMessage!)).toBeLessThan(1024);
    const output = lines.join('\n');
    expect(output).toContain(`state=alive`);
    expect(output).toContain('externalRevenue=0');
    expect(output).toContain('missing=[] unmatched=[]');
    expect(output).toContain(`TOPIC_ID=${TOPIC}`);
    expect(output).not.toContain(options.buyer.key);
    expect(output).not.toContain(options.stack.foundry.key);
  }, 30_000);

  it('resumes on the same data: an existing topic is used and nothing is booked or published twice', async () => {
    const first = setup();
    await runEndToEnd(first.options);
    const second = setup({ topicId: TOPIC });
    // The same chain, so the earlier history is still there.
    const { createTopic, submit, mirrorFetch } = first.chain;
    second.options.stack.x402 = first.chain.x402;
    const result = await runEndToEnd({ ...second.options, createTopic, submit, mirrorFetch });
    expect(result.problems).toEqual([]);
    expect(createTopic).toHaveBeenCalledTimes(1);
    expect(result.published).toBe(5);
  }, 30_000);

  it('accepts a run in which the model had to be asked again', async () => {
    const { options, complete } = setup();
    complete.mockResolvedValueOnce('not json');
    const result = await runEndToEnd(options);
    // The refused answer is asked again on the strong tier, which costs twice as much; the Red Team asks fast.
    expect(result.entries.filter((e) => e.kind === 'inference').map((e) => e.amount)).toEqual([
      METER_PRICE, METER_PRICE_STRONG, METER_PRICE,
    ]);
    expect(result.problems).toEqual([]);
  }, 30_000);

  it('reports a run that does not have the expected shape', async () => {
    const { options } = setup();
    options.stack.ownAccounts = []; // so our own buyer is taken for an outsider
    const result = await runEndToEnd(options);
    expect(result.state).toBe('alive');
    expect(result.problems.join()).toContain('a call entry is not marked internal');
    expect(result.problems.join()).toContain('externalRevenue');
  }, 30_000);

  it('runs the buyer kit as a command', async () => {
    const { options } = setup();
    const stack = await startStack(options.stack);
    try {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [CLI, EXAMPLE, '--url', stack.gatewayUrl, '--payee', FOUNDRY],
        { env: { BUYER_ID: BUYER, BUYER_KEY: options.buyer.key } },
      );
      expect(stdout).toContain('state=alive');
      expect(stdout).toContain('https://hashscan.io/testnet/transaction/0.0.7-');
      expect(stdout).not.toContain(options.buyer.key);
      expect(stack.ledger.entries().map((e) => e.kind)).toEqual(['inference', 'inference', 'activation', 'call']);
    } finally {
      await stack.close();
    }
  }, 30_000);

  it('refuses to pay a gateway whose payee is not the agreed one', async () => {
    const { options, chain } = setup();
    const stack = await startStack(options.stack);
    try {
      const run = runBuyer({
        url: stack.gatewayUrl,
        payee: '0.0.999',
        request,
        payWith: (limit) => payingFetch(BUYER, options.buyer.key, limit),
        log: () => {},
      });
      await expect(run).rejects.toThrow(/filtered out by policies/);
      expect(stack.ledger.entries().map((e) => e.kind)).toEqual(['inference', 'inference']);
      expect(chain.messages).toEqual([]);
    } finally {
      await stack.close();
    }
  }, 30_000);
});

/** Books capital into the data directory before any stack opens it. */
function seedCapital(amount: bigint) {
  new Ledger(join(dir, 'ledger.db'), []).record({
    txId: '0.0.2@1.000000001', serviceId: null, direction: 'in', kind: 'capital', counterparty: '0.0.2', amount,
  });
}

const postRequest = async (url: string) => {
  const { hiddenCases: _hidden, call: _call, exam, ...rest } = request as unknown as Record<string, any>;
  const { asOfOffsetSeconds: _offset, ...publicExam } = exam;
  const res = await fetch(`${url}/requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(
      { ...rest, exam: { ...publicExam, hiddenHash: 'a'.repeat(64) } },
      (_key, value) => (typeof value === 'bigint' ? value.toString() : value),
    ),
  });
  return (await res.json()) as { state: string; quote: { reason: string } };
};

describe('the whole stack with a code spec', () => {
  it('takes it through the Red Team, the exam, activation and a paid call, in the real sandbox', async () => {
    const { options, complete } = setup();
    complete.mockResolvedValue(CODE_SPEC);
    const stack = await startStack(options.stack);
    try {
      const { serviceId } = await runBuyer({
        url: stack.gatewayUrl, payee: FOUNDRY, request, log: () => {},
        payWith: (limit) => payingFetch(BUYER, options.buyer.key, limit),
      });
      const service = loadService(stack.store, serviceId)!;
      expect(service.state).toBe('alive');
      expect(service.spec).toMatchObject({ kind: 'code', sources: ['mirror.account'] });
      const events = stack.store.all(serviceId);
      expect(events.map((e) => e.to).filter(Boolean)).toEqual([
        'requested', 'quoted', 'building', 'red_team', 'exam', 'bonded', 'alive',
      ]);
      // Nothing found: the code ran on every Red Team input and gave outputs of the right types.
      expect(events.find((e) => (e.data as any)?.redTeam)!.data).toEqual({
        redTeam: { findings: 0, repaired: 0, remaining: 0 },
      });
      expect(events.find((e) => (e.data as any)?.verdict)!.data).toMatchObject({ verdict: 'pass', failures: [] });
      const res = await payingFetch(BUYER, options.buyer.key, { amount: request.pricePerCall, payTo: FOUNDRY })(
        `${stack.gatewayUrl}/services/${serviceId}?account=0.0.3`,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ account: '0.0.3', balance: 123 });
      expect(stack.ledger.entries().filter((e) => e.kind === 'call')).toHaveLength(2);
      expect(complete).toHaveBeenCalledTimes(2);
    } finally {
      await stack.close();
    }
  }, 30_000);
});

describe('the economy policy in a running stack', () => {
  it('declines with balance_low when the runway is low, asking no model', async () => {
    seedCapital(999_999n);
    const { options, complete } = setup();
    const stack = await startStack({ ...options.stack, economy: DEFAULT_ECONOMY_CONFIG });
    try {
      const answer = await postRequest(stack.gatewayUrl);
      expect(answer.state).toBe('declined');
      expect(answer.quote.reason).toContain('balance_low');
      expect(complete).not.toHaveBeenCalled();
    } finally {
      await stack.close();
    }
  });

  it.each([
    ['careful', 2_000_000n, 0],
    ['normal', 1_000_000_000n, 2],
  ])('in %s mode makes the expected repair asks', async (_mode, capital, repairs) => {
    seedCapital(capital);
    const { options, complete } = setup();
    // The Red Team's fixed account 0.0.800 gets a balance of the wrong type, which the exam never sees.
    options.stack.fetcher = async (_source, params) => ({
      account: params.account, balance: { balance: params.account === '0.0.800' ? 'x' : 123 },
    });
    const stack = await startStack({ ...options.stack, economy: DEFAULT_ECONOMY_CONFIG });
    try {
      await runBuyer({
        url: stack.gatewayUrl, payee: FOUNDRY, request, log: () => {},
        payWith: (limit) => payingFetch(BUYER, options.buyer.key, limit),
      });
      const prompts = complete.mock.calls.map((c) => c[0]);
      expect(prompts.filter((p) => p.includes('A review found problems'))).toHaveLength(repairs);
    } finally {
      await stack.close();
    }
  }, 30_000);

  it('is applied by the end-to-end run, which books capital before its first request', async () => {
    const chain = fakeChain(999_999);
    const { options, complete, lines } = setup();
    await expect(runEndToEnd({
      ...options,
      stack: { ...options.stack, x402: chain.x402 },
      createTopic: chain.createTopic, submit: chain.submit, mirrorFetch: chain.mirrorFetch,
    })).rejects.toThrow(/balance_low/);
    expect(lines.join('\n')).toContain('capital entries booked now: 1');
    expect(complete).not.toHaveBeenCalled();
  }, 30_000);
});

describe('capital before serving', () => {
  const unreachable = async () => new Response('', { status: 503 });

  it('is tried again until the mirror node answers, before anything listens', async () => {
    const { options, chain } = setup();
    const lines: string[] = [];
    let calls = 0;
    const flaky: typeof fetch = async (input, init) => (++calls < 3 ? unreachable() : chain.mirrorFetch(input, init));
    const stack = await startStack({
      ...options.stack,
      economy: DEFAULT_ECONOMY_CONFIG,
      beforeListen: (ledger) => bookCapitalFirst(ledger, FOUNDRY, flaky, { delayMs: 0, log: (l) => lines.push(l) }),
    });
    try {
      expect(calls).toBe(3);
      expect(stack.ledger.books().capital).toBe(1_000_000_000n);
      expect((await postRequest(stack.gatewayUrl)).state).toBe('quoted');
    } finally {
      await stack.close();
    }
  });

  it('refuses the start after the last attempt, and releases the data directory', async () => {
    const { options } = setup();
    const mirrorFetch = vi.fn(unreachable);
    await expect(startStack({
      ...options.stack,
      beforeListen: (ledger) => bookCapitalFirst(ledger, FOUNDRY, mirrorFetch, { delayMs: 0, log: () => {} }),
    })).rejects.toThrow(/capital could not be booked after 5 attempts.*HTTP 503/);
    expect(mirrorFetch).toHaveBeenCalledTimes(5);
    await (await startStack(options.stack)).close();
  });

  it('starts, with a warning, when the mirror node is down but capital is already recorded', async () => {
    seedCapital(1_000_000_000n);
    const { options } = setup();
    const lines: string[] = [];
    const mirrorFetch = vi.fn(unreachable);
    const stack = await startStack({
      ...options.stack,
      economy: DEFAULT_ECONOMY_CONFIG,
      beforeListen: (ledger) => bookCapitalFirst(ledger, FOUNDRY, mirrorFetch, { delayMs: 0, log: (l) => lines.push(l) }),
    });
    try {
      expect(mirrorFetch).toHaveBeenCalledTimes(5);
      expect(lines.at(-1)).toMatch(/^WARNING: capital could not be refreshed after 5 attempts.*recorded.*HTTP 503/);
      expect(lines.join('\n')).not.toContain(options.stack.foundry.key);
      expect((await postRequest(stack.gatewayUrl)).state).toBe('quoted');
    } finally {
      await stack.close();
    }
  });

  it('makes serve exit, saying why, without taking requests', async () => {
    const { options } = setup();
    const env = {
      FOUNDRY_ID: FOUNDRY, FOUNDRY_KEY: options.stack.foundry.key, METER_ID: METER, DATA_DIR: dir,
      EXAMINER_KEY: PrivateKey.generateECDSA().toStringRaw(), LLM_BASE_URL: 'http://127.0.0.1:1', LLM_MODEL: 'm',
      GATEWAY_PORT: '0', METER_PORT: '0',
      UNDERWRITER_ID: '0.0.400', UNDERWRITER_KEY: PrivateKey.generateECDSA().toStringRaw(), VAULT_ID: '0.0.500',
    };
    const failed = await promisify(execFile)(process.execPath, ['--import', OFFLINE, SERVE], { env, timeout: 25_000 })
      .catch((error: { code: number; stdout: string; stderr: string }) => error);
    expect(failed).toMatchObject({ code: 1 });
    expect(failed.stderr).toContain('capital could not be booked');
    expect(failed.stdout).not.toContain('gateway http');
  }, 30_000);
});

describe('one writer per data directory', () => {
  it('refuses a second stack and an end-to-end run until the first closes', async () => {
    const { options, chain } = setup();
    const first = await startStack(options.stack);
    try {
      await expect(startStack(options.stack)).rejects.toThrow(`data directory ${dir} is in use`);
      await expect(runEndToEnd(options)).rejects.toThrow('in use');
      expect(chain.createTopic).not.toHaveBeenCalled();
    } finally {
      await first.close();
    }
    await (await startStack(options.stack)).close();
  });

  it.each([
    ['a bad key', (o: EndToEnd['stack']) => ({ ...o, foundry: { id: FOUNDRY, key: 'not-a-key' } })],
    ['a gateway port that is taken', (o: EndToEnd['stack'], port: number) => ({ ...o, gatewayPort: port })],
    ['a meter port that is taken', (o: EndToEnd['stack'], port: number) => ({ ...o, meterPort: port })],
  ])('is released when the start fails on %s', async (_name, broken) => {
    const { options } = setup();
    const taken = createServer().listen(0, '127.0.0.1');
    await once(taken, 'listening');
    try {
      const { port } = taken.address() as AddressInfo;
      await expect(startStack(broken(options.stack, port))).rejects.toThrow(/key|EADDRINUSE/);
      await (await startStack(options.stack)).close();
    } finally {
      taken.close();
    }
  });
});

describe('publishing without buying', () => {
  /** A data directory with one service bought from it and nothing published, as serve leaves it. */
  async function sold() {
    const { options, chain, complete, lines } = setup();
    const stack = await startStack(options.stack);
    try {
      await runBuyer({
        url: stack.gatewayUrl, payee: FOUNDRY, request, log: () => {},
        payWith: (limit) => payingFetch(BUYER, options.buyer.key, limit),
      });
    } finally {
      await stack.close();
    }
    const publish: PublishBooks = {
      dataDir: dir, foundryId: FOUNDRY, meterId: METER, ownAccounts: [BUYER], topicId: TOPIC,
      createTopic: chain.createTopic, submit: chain.submit, mirrorFetch: chain.mirrorFetch,
      retry: { attempts: 3, delayMs: 0 }, log: (line) => lines.push(line),
    };
    return { options, chain, complete, lines, publish };
  }

  it('books capital, publishes what is pending and reconciles, buying nothing', async () => {
    const { chain, complete, lines, publish } = await sold();
    const result = await publishBooks(publish);
    expect(result).toEqual({
      published: 6, stuck: [], reconciliation: { missing: [], unmatched: [] }, problems: [],
    });
    expect(chain.messages.map((m) => JSON.parse(m).kind).filter(Boolean).sort()).toEqual([
      'activation', 'call', 'capital', 'inference', 'inference',
    ]);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(chain.createTopic).not.toHaveBeenCalled();
    expect(lines.join('\n')).toContain('published 6 messages');
    expect(lines.join('\n')).toContain('missing=[] unmatched=[]');
    await expect(publishBooks(publish)).resolves.toMatchObject({ published: 0, problems: [] });
  }, 30_000);

  it('books network fees before publishing, prints their total, and keeps reconciliation clean', async () => {
    const { chain, lines, publish } = await sold();
    // A topic creation the Foundry paid for, in the history before the first publication.
    chain.add(`${FOUNDRY}@2.000000009`, { [FOUNDRY]: -5, '0.0.3': 5 }, 5);
    const first = await publishBooks(publish);
    expect(first.problems).toEqual([]);
    expect(lines.join('\n')).toContain('network fee entries booked now: 1');
    expect(lines.join('\n')).toContain('network fees total=5 tinybars');
    // No fee entry was published: 6 messages, none of them a fee.
    expect(chain.messages.map((m) => JSON.parse(m).kind)).not.toContain('fee');
    // The submits of the first run are booked by the second, which publishes nothing and still reconciles.
    lines.length = 0;
    const second = await publishBooks(publish);
    expect(second).toMatchObject({ published: 0, reconciliation: { missing: [], unmatched: [] }, problems: [] });
    expect(lines.join('\n')).toContain('network fee entries booked now: 6');
    expect(chain.messages).toHaveLength(6);
  }, 30_000);

  it('creates a topic when there is none, as the end-to-end run does', async () => {
    const { chain, lines, publish } = await sold();
    await expect(publishBooks({ ...publish, topicId: undefined })).resolves.toMatchObject({ problems: [] });
    expect(chain.createTopic).toHaveBeenCalledTimes(1);
    expect(lines.join('\n')).toContain(`TOPIC_ID=${TOPIC}`);
  }, 30_000);

  it('reports stuck items, and still reconciles', async () => {
    const { lines, publish } = await sold();
    const submit = async () => {
      throw new Error('network down');
    };
    const result = await publishBooks({ ...publish, submit });
    expect(result.published).toBe(0);
    expect(result.stuck).toHaveLength(1);
    expect(result.reconciliation).toEqual({ missing: [], unmatched: [] });
    expect(result.problems.join()).toContain('network down');
    expect(lines.join('\n')).toContain('missing=[] unmatched=[]');
  }, 30_000);

  it('reports a difference between the ledger and the chain', async () => {
    const { chain, lines, publish } = await sold();
    chain.add('0.0.4@3.000000001', { '0.0.4': -9, [FOUNDRY]: 9 });
    const result = await publishBooks(publish);
    expect(result.reconciliation.missing).toEqual(['0.0.4@3.000000001']);
    expect(result.problems.join()).toContain('differ');
    expect(lines.join('\n')).toContain('missing=[0.0.4@3.000000001]');
  }, 30_000);

  it('is refused while the directory is served, and releases it afterwards, failed or not', async () => {
    const { options, chain, publish } = await sold();
    const stack = await startStack(options.stack);
    try {
      await expect(publishBooks(publish)).rejects.toThrow('in use');
      expect(chain.messages).toEqual([]);
    } finally {
      await stack.close();
    }
    const mirrorFetch = async () => new Response('', { status: 503 });
    await expect(publishBooks({ ...publish, mirrorFetch })).rejects.toThrow('HTTP 503');
    await (await startStack(options.stack)).close();
  }, 30_000);

  it('as a command exits non-zero, saying why, when the directory is in use', async () => {
    const { options } = setup();
    const stack = await startStack(options.stack);
    try {
      const env = { FOUNDRY_ID: FOUNDRY, FOUNDRY_KEY: options.stack.foundry.key, METER_ID: METER, DATA_DIR: dir };
      const failed = await promisify(execFile)(process.execPath, ['--import', OFFLINE, PUBLISH], { env })
        .catch((error: { code: number; stderr: string }) => error);
      expect(failed).toMatchObject({ code: 1 });
      expect(failed.stderr).toContain('is in use');
    } finally {
      await stack.close();
    }
  }, 30_000);
});

describe('closing the stack', () => {
  /** A stack whose model answers only when released, with an exam waiting for it. */
  async function examUnderWay() {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { options, complete } = setup();
    complete.mockImplementation(async () => {
      await held;
      return SPEC;
    });
    const stack = await startStack(options.stack);
    const run = runBuyer({
      url: stack.gatewayUrl, payee: FOUNDRY, request, log: () => {}, retryDelayMs: 0,
      payWith: () => async () => {
        throw new Error('not reached in this test');
      },
    }).catch((error: Error) => error.message);
    await vi.waitFor(() => expect(complete).toHaveBeenCalled());
    return { stack, release, run };
  }

  it('lets a request under way finish, the meter included', async () => {
    const { stack, release, run } = await examUnderWay();
    let closed = false;
    const closing = stack.close(10_000).then(() => (closed = true));
    await expect(fetch(`${stack.gatewayUrl}/books`)).rejects.toThrow();
    expect(closed).toBe(false);
    release();
    await closing;
    // The exam finished and the service is bonded; only the next call found the gateway gone.
    const id = stack.store.all()[0]!.serviceId;
    expect(loadService(stack.store, id)!.state).toBe('bonded');
    expect(stack.ledger.entries().map((e) => e.kind)).toEqual(['inference', 'inference']);
    await run;
  }, 30_000);

  it('cuts a request that outlasts the limit', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { stack, release, run } = await examUnderWay();
    await stack.close(50);
    release();
    await expect(run).resolves.toContain('did not pass its exam');
  }, 30_000);
});

describe('a private key where an account id belongs', () => {
  const key = PrivateKey.generateECDSA().toStringRaw();
  const env = { FOUNDRY_ID: FOUNDRY, FOUNDRY_KEY: 'k', METER_ID: METER, BUYER_ID: BUYER, BUYER_KEY: 'b' };
  const chain = (error: unknown): string =>
    error instanceof Error ? `${error.message}\n${error.stack}\n${chain(error.cause)}` : String(error);
  const thrownBy = (act: () => unknown): unknown => {
    try {
      act();
    } catch (error) {
      return error;
    }
    throw new Error('did not throw');
  };

  it.each([
    ['FOUNDRY_ID', key], ['METER_ID', key], ['BUYER_ID', `0x${key}`], ['OWN_ACCOUNTS', `0.0.11,${key}`],
    ['TOPIC_ID', key],
  ])('is refused in %s, naming the variable only', (name, value) => {
    const error = thrownBy(() => configFrom({ ...env, [name]: value }));
    expect((error as Error).message).toContain(name);
    expect(chain(error)).not.toContain(key);
  });

  it('is not echoed by the ledger', () => {
    const path = join(dir, 'ledger.db');
    expect(chain(thrownBy(() => new Ledger(path, [key])))).not.toContain(key);
    const ledger = new Ledger(path, []);
    const entry = { txId: 't', serviceId: null, direction: 'in', kind: 'call', amount: 1n } as const;
    expect(chain(thrownBy(() => ledger.record({ ...entry, counterparty: key })))).not.toContain(key);
  });

  it('is not echoed by reconciliation, capital booking or publication', async () => {
    const ledger = new Ledger(join(dir, 'ledger.db'), []);
    const never = vi.fn<typeof fetch>();
    const store = new EventStore(join(dir, 'events.db'));
    const outbox = new Outbox(join(dir, 'outbox.db'));
    const publish = { ledger, store, outbox, submit: vi.fn(), mirrorFetch: never };
    for (const work of [
      reconcile(ledger, key, never),
      bookCapital(ledger, key, never),
      publishPending({ ...publish, topicId: key, payer: FOUNDRY }),
      publishPending({ ...publish, topicId: TOPIC, payer: key }),
    ]) {
      const error = await work.catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TypeError);
      expect(chain(error)).not.toContain(key);
    }
    expect(never).not.toHaveBeenCalled();
  });

  it.each([
    ['METER_ID', { METER_ID: key }],
    ['BUYER_ID', { BUYER_ID: `0x${key}` }],
  ])('given to the probe as %s is not printed, and stops it', async (name, change) => {
    const env = {
      METER_ID: METER, BUYER_ID: BUYER, BUYER_KEY: PrivateKey.generateECDSA().toStringRaw(), ...change,
    };
    const failed = await promisify(execFile)(process.execPath, ['--import', OFFLINE, PROBE], { env, timeout: 20_000 })
      .catch((error: { code: number; stdout: string; stderr: string }) => error);
    expect(failed).toMatchObject({ code: 1 });
    expect(`${failed.stdout}${failed.stderr}`).not.toContain(key);
    expect(failed.stderr).toContain(`probe: ${name} is not a Hedera id`);
    expect(failed.stdout).toBe('');
  }, 30_000);

  it.each([
    ['--payee', ['--payee', key], {}],
    ['the FOUNDRY_ID fallback', [], { FOUNDRY_ID: key }],
    ['BUYER_ID', ['--payee', FOUNDRY], { BUYER_ID: key, BUYER_KEY: BUYER }],
  ])('given to the buyer command as %s sends nothing and is not printed', async (_name, args, extra) => {
    const asked: string[] = [];
    const server = createServer((req, res) => {
      asked.push(req.url!);
      res.end('{}');
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const failed = await promisify(execFile)(
        process.execPath,
        [CLI, EXAMPLE, '--url', url, ...args],
        { env: { BUYER_ID: BUYER, BUYER_KEY: PrivateKey.generateECDSA().toStringRaw(), ...extra } },
      ).catch((error: { code: number; stdout: string; stderr: string }) => error);
      expect(failed).toMatchObject({ code: 1 });
      expect(`${failed.stdout}${failed.stderr}`).not.toContain(key);
      expect(asked).toEqual([]);
    } finally {
      server.close();
    }
  }, 30_000);
});

describe('configFrom', () => {
  const env = { FOUNDRY_ID: FOUNDRY, FOUNDRY_KEY: 'k', METER_ID: METER, BUYER_ID: BUYER, BUYER_KEY: 'b' };

  it('counts our own accounts, the test buyer among them', () => {
    const config = configFrom({ ...env, OWN_ACCOUNTS: ' 0.0.11, 0.0.12 ,' });
    expect(config.ownAccounts).toEqual(['0.0.11', '0.0.12', BUYER]);
    expect(config).toMatchObject({ foundry: { id: FOUNDRY, key: 'k' }, meterId: METER, dataDir: 'data' });
    expect(config.topicId).toBeUndefined();
  });

  it('names every missing variable', () => {
    expect(() => configFrom({ FOUNDRY_ID: FOUNDRY }, ['BUYER_KEY'])).toThrow(/FOUNDRY_KEY, METER_ID, BUYER_KEY/);
  });

  it.each([
    ['the meter', { METER_ID: FOUNDRY }],
    ['the buyer', { BUYER_ID: FOUNDRY }],
  ])('refuses the foundry account as %s', (_name, change) => {
    expect(() => configFrom({ ...env, ...change })).toThrow(/differ/);
  });
});

// Stage 3: the warranty wired into the stack, the end-to-end run and publication. The vault is a fake that
// moves HBAR in the fake chain's history, so all three ledgers can be reconciled against it.
const UW = '0.0.400';
const VAULT = '0.0.500';
const UW_TOPIC = '0.0.5006';
const BUYER_EVM = `0x${'ab'.repeat(20)}` as Hex;
const VAULT_EVM = `0x${'00'.repeat(18)}01f4` as Hex;
const PRICE = 10_000_000n; // 0.10 USD per HBAR
const E8 = 100_000_000n;
const UW_FUNDING = 5_000_000_000;

/** A vault that behaves like WarrantyVault for one full payout, on the given clock, booking moves in chain. */
function fakeVault(chain: ReturnType<typeof fakeChain>, now: () => number, vaultId = VAULT) {
  const txs = new Map<string, TxStatus>();
  const covers = new Map<Hex, CoverState>();
  const results = new Map<string, { paid: bigint; credited: bigint }>();
  const issueTimes = new Map<string, number>();
  const nowS = () => Math.floor(now() / 1000);
  const v = { balance: 0n, required: 0n, deposits: [] as string[], payouts: [] as string[], crashAfterDeposit: false };
  const vault: Vault = {
    vaultId,
    evmAddress: VAULT_EVM,
    async deposit(txId, amount) {
      if (txs.has(txId)) throw new Error(`transaction id ${txId} sent twice`);
      chain.add(txId, { [UW]: -Number(amount), [vaultId]: Number(amount) });
      v.balance += amount;
      v.deposits.push(txId);
      txs.set(txId, 'success');
      if (v.crashAfterDeposit) {
        v.crashAfterDeposit = false;
        throw new Error('connection reset');
      }
      return { txId };
    },
    async issue(txId, a) {
      covers.set(a.coverId, { beneficiary: a.beneficiary, coverageUsdE8: a.coverageUsdE8, expiry: a.expiry, status: 1 });
      v.required += (a.coverageUsdE8 * E8 * 15_000n) / (PRICE * 10_000n);
      issueTimes.set(txId, nowS());
      txs.set(txId, 'success');
      return { txId };
    },
    async payout(txId, b) {
      if (txs.has(txId)) throw new Error(`transaction id ${txId} sent twice`);
      const c = covers.get(b.claim.coverId);
      if (c === undefined || c.status !== 1 || b.claim.vault !== VAULT_EVM) throw new Error('payout of a cover that is not live');
      const amount = (c.coverageUsdE8 * E8) / PRICE;
      chain.add(txId, { [VAULT]: -Number(amount), [BUYER]: Number(amount) });
      v.balance -= amount;
      v.required -= (c.coverageUsdE8 * E8 * 15_000n) / (PRICE * 10_000n);
      c.status = 2;
      c.coverageUsdE8 = 0n;
      results.set(txId, { paid: amount, credited: 0n });
      txs.set(txId, 'success');
      v.payouts.push(txId);
      return { txId };
    },
    async expire() {
      throw new Error('not expected in this run');
    },
    async cover(id) {
      return covers.get(id) ?? { beneficiary: `0x${'00'.repeat(20)}` as Hex, coverageUsdE8: 0n, expiry: 0, status: 0 };
    },
    async state() {
      return { balance: v.balance, required: v.required, priceE8: PRICE, updatedAt: nowS() };
    },
    async evmAddressOf(accountId) {
      if (accountId !== BUYER) throw new Error('unknown account');
      return BUYER_EVM;
    },
    txStatus: async (txId) => txs.get(txId) ?? 'unknown',
    payoutOf: async (txId) => results.get(txId),
    revertOf: async () => undefined,
    consensusTimeOf: async (txId) => issueTimes.get(txId),
  };
  const payPremium = async (txId: string, to: string, amount: bigint) => {
    chain.add(txId, { [FOUNDRY]: -Number(amount), [to]: Number(amount) });
    txs.set(txId, 'success');
  };
  return { vault, payPremium, v, covers };
}

/** setup() with the Underwriter, the vault and a clock that a fake sleep moves on. */
function warrantySetup() {
  const base = setup();
  const { chain } = base;
  chain.add('0.0.2@1.000000002', { '0.0.2': -UW_FUNDING, [UW]: UW_FUNDING });
  const clock = { now: Date.now() };
  const now = () => clock.now;
  const fake = fakeVault(chain, now);
  const uwMessages: string[] = [];
  const uwCreateTopic = vi.fn(async () => {
    chain.add(`${UW}@2.000000001`, { [UW]: -5, '0.0.3': 5 }, 5);
    return UW_TOPIC;
  });
  const uwSubmit = async (topic: string, message: string, txId: string) => {
    expect(topic).toBe(UW_TOPIC);
    uwMessages.push(message);
    chain.add(txId, { [UW]: -5, '0.0.3': 5 }, 5);
  };
  // The source can be broken: then what it says as of the exam's asOf changes too.
  const source = breakable(base.options.stack.fetcher);
  const options: EndToEnd = {
    ...base.options,
    stack: {
      ...base.options.stack,
      ownAccounts: [BUYER, UW, VAULT],
      fetcher: source.fetcher,
      now,
      warranty: { underwriterId: UW, vault: fake.vault, payPremium: fake.payPremium, mirrorFetch: chain.mirrorFetch, tickMs: 0 },
    },
    warranty: {
      createTopic: uwCreateTopic,
      submit: uwSubmit,
      sleep: async (ms) => {
        clock.now += ms;
      },
    },
  };
  /** Collateral in the vault before anything is sold, as `pnpm vault:deposit` puts it there. */
  const deposit = async (amount = 10n * E8, more: { alsoNew?: boolean } = {}) => {
    const own = [FOUNDRY, METER, BUYER, UW, VAULT];
    const data = openWarrantyData(dir, own);
    const outbox = new Outbox(join(dir, 'outbox.db'));
    return depositToVault({ ...data, outbox, vault: fake.vault, underwriterId: UW, amount, log: () => {}, ...more });
  };
  return { ...base, options, fake, clock, uwMessages, uwCreateTopic, source, deposit };
}

describe('the warranty, end to end, offline', () => {
  it('covers the sale; a broken source is quarantined, confirmed, paid out once and retired, and all three books reconcile', async () => {
    const w = warrantySetup();
    await w.deposit();
    const result = await runEndToEnd({ ...w.options, warranty: { ...w.options.warranty!, breakSource: w.source.break } });

    expect(result.problems).toEqual([]);
    expect(result.state).toBe('retired');
    // The ENS projection followed the kernel: the retired service's name is revoked.
    expect(result.warranty!.ens).toMatchObject({ status: 410, body: { revoked: true, source: 'local projection, not on-chain' } });
    const states = loadServiceHistory(result.serviceId);
    expect(states).toEqual(expect.arrayContaining(['alive', 'quarantined', 'settled', 'retired']));
    expect(states.indexOf('quarantined')).toBeLessThan(states.indexOf('settled'));
    // The premium moved Foundry to Underwriter, internal on both sides.
    const premium = result.entries.filter((e) => e.kind === 'premium');
    expect(premium).toMatchObject([{ direction: 'out', counterparty: UW, internal: true }]);
    const { underwriter, vault } = result.warranty!;
    expect(underwriter.entries.filter((e) => e.kind === 'premium')).toMatchObject([
      { direction: 'in', counterparty: FOUNDRY, internal: true, amount: premium[0]!.amount },
    ]);
    expect(underwriter.books.capital).toBe(BigInt(UW_FUNDING));
    // R4: collateral is counted as deposited whichever side books it.
    expect(underwriter.books.deposited).toBe(10n * E8);
    // Exactly one payout, in the vault's ledger, of the whole cover to the buyer.
    expect(vault.entries.filter((e) => e.kind === 'payout')).toMatchObject([
      { direction: 'out', counterparty: BUYER, amount: request.activationFee, serviceId: result.serviceId, internal: true },
    ]);
    expect(w.fake.v.payouts).toHaveLength(1);
    expect(vault.books.deposited).toBe(10n * E8);
    expect(result.reconciliations).toEqual({
      foundry: { missing: [], unmatched: [] },
      underwriter: { missing: [], unmatched: [] },
      vault: { missing: [], unmatched: [] },
    });
    // The Underwriter's record goes to its own topic: its entries, the vault's, and its notes.
    expect(w.uwCreateTopic).toHaveBeenCalledTimes(1);
    const sent = w.uwMessages.map((m) => JSON.parse(m));
    expect(sent.filter((m) => m.type === 'entry').map((m) => `${m.direction} ${m.kind}`).sort()).toEqual([
      'in capital', 'in deposit', 'in premium', 'out deposit', 'out payout',
    ]);
    expect(sent.filter((m) => m.type === 'underwriting').map((m) => m.action)).toEqual(
      expect.arrayContaining(['reserve', 'premium', 'issue', 'payout']),
    );
    expect(sent.filter((m) => m.type === 'retest').map((m) => m.outcome)).toEqual(['pass', 'fail', 'fail']);
    // Nothing of the warranty went to the Foundry's topic but its own premium entry.
    const foundrySent = w.chain.messages.map((m) => JSON.parse(m));
    expect(foundrySent.some((m) => m.type === 'retest' || m.type === 'underwriting')).toBe(false);
    expect(foundrySent.filter((m) => m.kind === 'premium')).toHaveLength(1);
    expect(w.lines.join('\n')).toContain(`UNDERWRITER_TOPIC_ID=${UW_TOPIC}`);
    // `pnpm demo` (scripts/demo.ts) shows this run: the same lines the live run printed, with simulated time.
    if (process.env.BROOD_DEMO) {
      console.log(`\n${w.lines.join('\n')}\n`);
      console.log(`RESULT: service ${result.state}; payouts from the vault: ${w.fake.v.payouts.length}; ENS after retirement: HTTP ${result.warranty!.ens.status} (revoked)`);
      console.log(`RESULT: books reconcile -> ${JSON.stringify(result.reconciliations)}`);
    }
  }, 60_000);

  it('without a broken source ends alive, with its cover issued and one healthy retest', async () => {
    const w = warrantySetup();
    await w.deposit();
    const result = await runEndToEnd(w.options);
    expect(result.problems).toEqual([]);
    expect(result.state).toBe('alive');
    expect(result.warranty!.cover).toMatchObject({ beneficiary: BUYER_EVM, coverageUsdE8: (request.activationFee * PRICE) / E8 });
    // The ENS projection, synced after the tick, resolves the name to the alive, covered service.
    expect(result.warranty!.ens).toMatchObject({
      status: 200,
      body: { revoked: false, health: 'alive', payee: FOUNDRY, source: 'local projection, not on-chain', cover: { status: 'covered', coverId: result.warranty!.cover!.coverId } },
    });
    expect(result.warranty!.vault.entries.filter((e) => e.kind === 'payout')).toEqual([]);
    expect(w.uwMessages.map((m) => JSON.parse(m)).filter((m) => m.type === 'retest').map((m) => m.outcome)).toEqual(['pass']);
  }, 60_000);

  it('tops the vault up from the Underwriter when a sale leaves it below its buffer, and all three books reconcile', async () => {
    const w = warrantySetup();
    // Just enough for the one cover: once issued, the vault holds less than 120% of what it requires.
    await w.deposit(1_550_000n);
    const result = await runEndToEnd(w.options);
    expect(result.problems).toEqual([]);
    expect(result.state).toBe('alive');
    const { underwriter, vault } = result.warranty!;
    const deposits = underwriter.entries.filter((e) => e.kind === 'deposit');
    expect(deposits.map((e) => e.amount)).toEqual([1_550_000n, 250_000n]);
    expect(deposits.every((e) => e.direction === 'out' && e.internal)).toBe(true);
    expect(vault.entries.filter((e) => e.kind === 'deposit').map((e) => e.txId)).toEqual(deposits.map((e) => e.txId));
    expect(w.fake.v.deposits).toEqual(deposits.map((e) => e.txId));
    expect(w.fake.v.balance * 10_000n).toBeGreaterThanOrEqual(w.fake.v.required * 12_000n);
    expect(result.reconciliations).toEqual({
      foundry: { missing: [], unmatched: [] },
      underwriter: { missing: [], unmatched: [] },
      vault: { missing: [], unmatched: [] },
    });
    const sent = w.uwMessages.map((m) => JSON.parse(m));
    expect(sent.filter((m) => m.type === 'underwriting' && m.action === 'top_up')).toHaveLength(1);
  }, 60_000);

  it('reports a run whose warranty did not end as expected', async () => {
    const w = warrantySetup();
    await w.deposit();
    // A break the retests cannot see: only the live answers change, never what the source said at asOf.
    const live = w.options.stack.fetcher;
    let broken = false;
    w.options.stack.fetcher = async (source, params) =>
      broken && params.asOf === undefined ? { account: 'someone else', balance: { balance: -1 } } : live(source, params);
    const result = await runEndToEnd({ ...w.options, warranty: { ...w.options.warranty!, breakSource: () => (broken = true) } });
    expect(result.state).toBe('alive');
    expect(result.problems.join('\n')).toContain('state is alive, expected retired');
    expect(result.problems.join('\n')).toContain('0 payout entries in the vault ledger, expected 1');
  }, 60_000);
});

/** Every state a service has been in, in order. */
function loadServiceHistory(serviceId: string): string[] {
  return new EventStore(join(dir, 'events.db')).all(serviceId).flatMap((e) => (e.to ? [e.to] : []));
}

describe('the warranty in a running stack', () => {
  it('serves the warranty of a service and the books of the Foundry, the Underwriter and the vault', async () => {
    const w = warrantySetup();
    await w.deposit();
    const stack = await startStack(w.options.stack);
    try {
      const { serviceId } = await runBuyer({
        url: stack.gatewayUrl, payee: FOUNDRY, request, log: () => {}, alivePollMs: 10,
        payWith: (limit) => payingFetch(BUYER, w.options.buyer.key, limit),
      });
      await stack.warranty!.tick();
      const warranty = await (await fetch(`${stack.gatewayUrl}/services/${serviceId}/warranty`)).json();
      expect(warranty).toMatchObject({
        id: serviceId,
        state: 'alive',
        coverId: coverIdOf(serviceId),
        beneficiary: BUYER_EVM,
        coverageUsdE8: ((request.activationFee * PRICE) / E8).toString(),
        status: 1,
        lastRetest: { outcome: 'pass', phase: 'watch' },
        vault: { balance: (10n * E8).toString(), priceE8: PRICE.toString() },
      });
      expect(typeof warranty.expiry).toBe('number');
      expect(warranty.txId).toMatch(new RegExp(`^${UW}@`));
      const books = await (await fetch(`${stack.gatewayUrl}/books`)).json();
      expect(Object.keys(books).sort()).toEqual(['foundry', 'underwriter', 'vault']);
      expect(books.vault.deposited).toBe((10n * E8).toString());
      expect(BigInt(books.underwriter.internalIn)).toBeGreaterThan(0n);
      // A service with no cover has no warranty to show; no service is a 404 either way.
      expect((await fetch(`${stack.gatewayUrl}/services/nothing/warranty`)).status).toBe(404);
    } finally {
      await stack.close();
    }
  }, 60_000);

  it('runs the warranty worker on its own: once at the start and then on a timer', async () => {
    const w = warrantySetup();
    await w.deposit();
    const stack = await startStack({ ...w.options.stack, warranty: { ...w.options.stack.warranty!, tickMs: 20 } });
    try {
      const { serviceId } = await runBuyer({
        url: stack.gatewayUrl, payee: FOUNDRY, request, log: () => {}, alivePollMs: 10,
        payWith: (limit) => payingFetch(BUYER, w.options.buyer.key, limit),
      });
      await vi.waitFor(() => {
        expect(stack.warranty!.store.all(serviceId).some((e) => (e.data as { retest?: unknown })?.retest !== undefined)).toBe(true);
      }, { timeout: 10_000 });
    } finally {
      await stack.close();
    }
  }, 30_000);
});

describe('vault deposits', () => {
  it('books the deposit in the Underwriter and vault ledgers, once, and recovers a send whose answer was lost', async () => {
    const w = warrantySetup();
    w.fake.v.crashAfterDeposit = true;
    await expect(w.deposit(3n * E8)).rejects.toThrow('connection reset');
    // The next run finds the earlier deposit landed: it books it, and stops there, sending nothing more.
    const done = await w.deposit(3n * E8);
    expect(done).toMatchObject({ resumed: [expect.objectContaining({ amount: 3n * E8 })], refused: [] });
    expect(done.deposited).toBeUndefined();
    expect(w.fake.v.deposits).toHaveLength(1);
    // With nothing left halfway, the next run deposits.
    const next = await w.deposit(3n * E8);
    expect(next).toMatchObject({ resumed: [], deposited: { amount: 3n * E8 } });
    expect(w.fake.v.deposits).toHaveLength(2);
    const data = openWarrantyData(dir, [FOUNDRY, METER, BUYER, UW, VAULT]);
    expect(data.ledger.entries().filter((e) => e.kind === 'deposit')).toMatchObject([
      { direction: 'out', counterparty: VAULT, amount: 3n * E8, internal: true },
      { direction: 'out', counterparty: VAULT, amount: 3n * E8, internal: true },
    ]);
    expect(data.vaultLedger.books().deposited).toBe(6n * E8);
  });

  it('adds a new deposit after finishing an earlier one only when asked to', async () => {
    const w = warrantySetup();
    w.fake.v.crashAfterDeposit = true;
    await expect(w.deposit(3n * E8)).rejects.toThrow('connection reset');
    const done = await w.deposit(2n * E8, { alsoNew: true });
    expect(done).toMatchObject({ resumed: [{ amount: 3n * E8 }], deposited: { amount: 2n * E8 } });
    expect(w.fake.v.deposits).toHaveLength(2);
  });

  it('refuses an amount past int64 before writing anything down', async () => {
    const w = warrantySetup();
    await expect(w.deposit(2n ** 63n)).rejects.toThrow(RangeError);
    expect(openWarrantyData(dir, []).store.all()).toEqual([]);
    expect(w.fake.v.deposits).toEqual([]);
  });
});

describe('spending by the vault probe and deployment', () => {
  it('is booked in the Underwriter ledger, so all three ledgers still reconcile, a later top-up included', async () => {
    const w = warrantySetup();
    // vault:deploy and vault:probe pay fees only for the deployment, the issue and the payout.
    for (const n of [1, 2, 3, 4]) w.chain.add(`${UW}@3.00000000${n}`, { [UW]: -7, '0.0.3': 7 }, 7);
    // The probe deposits 1 HBAR into a throwaway vault, booked in the Underwriter ledger alone.
    const throwaway = fakeVault(w.chain, () => w.clock.now, '0.0.600');
    const outbox = new Outbox(join(dir, 'outbox.db'));
    const { store, ledger } = openWarrantyData(dir, [FOUNDRY, METER, BUYER, UW, VAULT]);
    await depositToVault({ store, ledger, outbox, vault: throwaway.vault, underwriterId: UW, amount: E8, log: () => {} });
    // Then the Underwriter is topped up, after it first spent.
    const TOP_UP = 2_000_000_000;
    w.chain.add('0.0.2@4.000000001', { '0.0.2': -TOP_UP, [UW]: TOP_UP });
    await w.deposit();
    const result = await runEndToEnd(w.options);
    expect(result.problems).toEqual([]);
    expect(result.reconciliations).toEqual({
      foundry: { missing: [], unmatched: [] },
      underwriter: { missing: [], unmatched: [] },
      vault: { missing: [], unmatched: [] },
    });
    expect(result.warranty!.underwriter.books.capital).toBe(BigInt(UW_FUNDING + TOP_UP));
    // The throwaway vault is not ours and is not in the real vault's ledger.
    expect(result.warranty!.underwriter.entries.filter((e) => e.counterparty === '0.0.600')).toMatchObject([
      { direction: 'out', kind: 'deposit', amount: E8, internal: false },
    ]);
    expect(result.warranty!.vault.books.deposited).toBe(10n * E8);
  }, 60_000);

  it('never books a payment from one of our own accounts as Underwriter capital', async () => {
    const w = warrantySetup();
    await w.deposit();
    // Money from the Foundry that is not a premium (a hand transfer) is not capital: reconcile shows it.
    w.chain.add(`${FOUNDRY}@5.000000001`, { [FOUNDRY]: -1000, [UW]: 1000 });
    const result = await runEndToEnd(w.options);
    expect(result.reconciliations.underwriter!.missing).toEqual([`${FOUNDRY}@5.000000001`]);
    expect(result.warranty!.underwriter.books.capital).toBe(BigInt(UW_FUNDING));
  }, 60_000);
});

describe('the vault probe verdict on units', () => {
  it('holds when the buyer got exactly what the vault says it paid', () => {
    expect(unitsVerdict({ paid: 50_000_000n, credited: 0n, toBuyer: 50_000_000n }).verdict).toBe('holds');
  });
  it('fails when the buyer got something else, or nothing, from a pushed payout', () => {
    expect(unitsVerdict({ paid: 50_000_000n, credited: 0n, toBuyer: 0n }).verdict).toBe('fails');
    expect(unitsVerdict({ paid: 50_000_000n, credited: 0n, toBuyer: 5n }).verdict).toBe('fails');
  });
  it('is inconclusive when the push was credited, not that the units are wrong', () => {
    const v = unitsVerdict({ paid: 50_000_000n, credited: 50_000_000n, toBuyer: 0n });
    expect(v.verdict).toBe('inconclusive');
    expect(v.message).toContain('the push was credited');
    expect(v.message).not.toMatch(/does not hold/);
  });
  it('is inconclusive when nothing was paid', () => {
    expect(unitsVerdict({ paid: 0n, credited: 0n, toBuyer: 0n }).verdict).toBe('inconclusive');
  });
});

describe('vault deployment settings', () => {
  it('encodes the constructor so that the deployed vault refuses prices older than the client does', () => {
    const examiner = `0x${'11'.repeat(20)}` as Hex;
    const args = constructorArgs({ feed: ORACLE_CONTRACT as Hex, examiner });
    const decoded = AbiCoder.defaultAbiCoder().decode(['address', 'address', 'uint256', 'uint256', 'uint256'], args);
    expect(decoded[0].toLowerCase()).toBe(ORACLE_CONTRACT.toLowerCase());
    expect(decoded[1].toLowerCase()).toBe(examiner);
    expect(decoded[2]).toBe(VAULT_UNITS_PER_HBAR);
    expect(decoded[3]).toBe(BigInt(MAX_PRICE_AGE_S));
    expect(decoded[4]).toBe(BigInt(VAULT_MIN_RATIO_BPS));
  });

  it('names every setting of a deployed vault that differs from what the client assumes', () => {
    const examiner = `0x${'11'.repeat(20)}` as Hex;
    const good = { examiner, feed: ORACLE_CONTRACT.toLowerCase() as Hex, unitsPerHbar: VAULT_UNITS_PER_HBAR, maxPriceAge: BigInt(MAX_PRICE_AGE_S), minRatioBps: BigInt(VAULT_MIN_RATIO_BPS) };
    expect(settingsProblems(good, { examiner })).toEqual([]);
    const problems = settingsProblems({ ...good, maxPriceAge: 7200n, examiner: `0x${'22'.repeat(20)}` as Hex }, { examiner });
    expect(problems.join('\n')).toMatch(/maxPriceAge is 7200.*3600/);
    expect(problems.join('\n')).toContain('examiner');
  });
});

describe('configFrom with the warranty', () => {
  const uwKey = PrivateKey.generateECDSA().toStringRaw();
  const foundryKey = PrivateKey.generateECDSA().toStringRaw();
  const env = {
    FOUNDRY_ID: FOUNDRY, FOUNDRY_KEY: foundryKey, METER_ID: METER, BUYER_ID: BUYER, BUYER_KEY: 'b',
    UNDERWRITER_ID: UW, UNDERWRITER_KEY: uwKey, VAULT_ID: VAULT, UNDERWRITER_TOPIC_ID: UW_TOPIC,
  };

  it('reads the Underwriter, the vault and its topic, and counts both as our own accounts', () => {
    const config = configFrom(env, [...WARRANTY_ENV]);
    expect(config.warranty).toEqual({ underwriter: { id: UW, key: uwKey }, vaultId: VAULT, topicId: UW_TOPIC, guardrails: DEFAULT_GUARDRAILS });
    expect(config.ownAccounts).toEqual(expect.arrayContaining([UW, VAULT, BUYER]));
  });

  it('names what is missing when the warranty is required', () => {
    const { UNDERWRITER_KEY: _k, VAULT_ID: _v, ...partial } = env;
    expect(() => configFrom(partial, [...WARRANTY_ENV])).toThrow(/UNDERWRITER_KEY, VAULT_ID/);
  });

  it.each([
    ['the Foundry', { UNDERWRITER_ID: FOUNDRY }],
    ['the meter', { UNDERWRITER_ID: METER }],
    ['the buyer', { UNDERWRITER_ID: BUYER }],
  ])('refuses %s as the Underwriter', (_name, change) => {
    expect(() => configFrom({ ...env, ...change }, [...WARRANTY_ENV])).toThrow(/UNDERWRITER_ID must differ/);
  });

  it('refuses the Foundry key as the Underwriter key, without printing it', () => {
    const error = (() => {
      try {
        configFrom({ ...env, UNDERWRITER_KEY: foundryKey }, [...WARRANTY_ENV]);
      } catch (e) {
        return e as Error;
      }
    })();
    expect(error?.message).toMatch(/UNDERWRITER_KEY must differ from FOUNDRY_KEY/);
    expect(error?.message).not.toContain(foundryKey);
  });

  it('refuses a vault that is one of our other accounts, and the Foundry topic as the Underwriter topic', () => {
    expect(() => configFrom({ ...env, VAULT_ID: UW }, [...WARRANTY_ENV])).toThrow(/VAULT_ID must differ/);
    expect(() => configFrom({ ...env, TOPIC_ID: UW_TOPIC }, [...WARRANTY_ENV])).toThrow(/UNDERWRITER_TOPIC_ID must differ from TOPIC_ID/);
  });

  it('reads the defense guardrails, each defaulting to DEFAULT_GUARDRAILS', () => {
    const config = configFrom({ ...env, DEFENSE_TARGET_BUFFER_BPS: '13000', DEFENSE_DAILY_CAP_TINYBARS: '30000000' }, [...WARRANTY_ENV]);
    expect(config.warranty!.guardrails).toEqual({ ...DEFAULT_GUARDRAILS, targetBufferBps: 13_000, dailyCapTinybars: 30_000_000n });
  });

  it.each([
    ['DEFENSE_TARGET_BUFFER_BPS', '9999'],
    ['DEFENSE_TARGET_BUFFER_BPS', '12000.5'],
    ['DEFENSE_MAX_ACTION_TINYBARS', '0'],
    ['DEFENSE_DAILY_CAP_TINYBARS', '-5'],
    ['DEFENSE_MAX_SLIPPAGE_BPS', '10001'],
    ['DEFENSE_MIN_POOL_DEPTH_TINYBARS', 'lots'],
  ])('refuses %s=%s, naming the variable', (name, value) => {
    expect(() => configFrom({ ...env, [name]: value }, [...WARRANTY_ENV])).toThrow(name);
  });

  it('refuses a private key in UNDERWRITER_ID or VAULT_ID, naming the variable only', () => {
    for (const name of ['UNDERWRITER_ID', 'VAULT_ID', 'UNDERWRITER_TOPIC_ID']) {
      expect(() => configFrom({ ...env, [name]: uwKey }, [...WARRANTY_ENV])).toThrow(name);
      try {
        configFrom({ ...env, [name]: uwKey }, [...WARRANTY_ENV]);
      } catch (e) {
        expect((e as Error).message).not.toContain(uwKey);
      }
    }
  });

  it('refuses the Underwriter key as the examiner key', () => {
    expect(() => examinerKeyFrom({ EXAMINER_KEY: uwKey, UNDERWRITER_KEY: uwKey })).toThrow(/EXAMINER_KEY must differ from UNDERWRITER_KEY/);
  });
});

describe('publishing the warranty without buying', () => {
  it('publishes the Underwriter and the vault to the Underwriter topic and reconciles all three ledgers', async () => {
    const w = warrantySetup();
    await w.deposit();
    const stack = await startStack(w.options.stack);
    try {
      await runBuyer({
        url: stack.gatewayUrl, payee: FOUNDRY, request, log: () => {}, alivePollMs: 10,
        payWith: (limit) => payingFetch(BUYER, w.options.buyer.key, limit),
      });
      await stack.warranty!.tick();
    } finally {
      await stack.close();
    }
    const publish: PublishBooks = {
      dataDir: dir, foundryId: FOUNDRY, meterId: METER, ownAccounts: [BUYER, UW, VAULT], topicId: TOPIC,
      createTopic: w.chain.createTopic, submit: w.chain.submit, mirrorFetch: w.chain.mirrorFetch,
      retry: { attempts: 3, delayMs: 0 }, log: (line) => w.lines.push(line),
      warranty: { underwriterId: UW, vaultId: VAULT, createTopic: w.uwCreateTopic, submit: w.options.warranty!.submit },
    };
    const result = await publishBooks(publish);
    expect(result.problems).toEqual([]);
    expect(result.reconciliations).toEqual({ underwriter: { missing: [], unmatched: [] }, vault: { missing: [], unmatched: [] } });
    const sent = w.uwMessages.map((m) => JSON.parse(m));
    expect(sent.filter((m) => m.type === 'entry').map((m) => `${m.direction} ${m.kind}`).sort()).toEqual([
      'in capital', 'in deposit', 'in premium', 'out deposit',
    ]);
    expect(sent.filter((m) => m.type === 'retest')).toHaveLength(1);
    expect(w.lines.join('\n')).toContain(`UNDERWRITER_TOPIC_ID=${UW_TOPIC}`);
    // Nothing twice.
    const before = w.uwMessages.length;
    await expect(publishBooks({ ...publish, warranty: { ...publish.warranty!, topicId: UW_TOPIC } })).resolves.toMatchObject({ published: 0, problems: [] });
    expect(w.uwMessages).toHaveLength(before);
  }, 60_000);
});

describe('serve with the warranty', () => {
  it('refuses to start without the Underwriter and its vault, naming what is missing', async () => {
    const env = {
      FOUNDRY_ID: FOUNDRY, FOUNDRY_KEY: PrivateKey.generateECDSA().toStringRaw(), METER_ID: METER, DATA_DIR: dir,
      EXAMINER_KEY: PrivateKey.generateECDSA().toStringRaw(), LLM_BASE_URL: 'http://127.0.0.1:1', LLM_MODEL: 'm',
    };
    const failed = await promisify(execFile)(process.execPath, ['--import', OFFLINE, SERVE], { env, timeout: 25_000 })
      .catch((error: { code: number; stdout: string; stderr: string }) => error);
    expect(failed).toMatchObject({ code: 1 });
    expect(failed.stderr).toContain('missing env vars: UNDERWRITER_ID, UNDERWRITER_KEY, VAULT_ID');
  }, 30_000);
});

describe('the vault commands, offline', () => {
  const DEPOSIT = new URL('../scripts/vault-deposit.ts', import.meta.url).pathname;
  const DEPLOY = new URL('../scripts/vault-deploy.ts', import.meta.url).pathname;
  const PROBE_VAULT = new URL('../scripts/vault-probe.ts', import.meta.url).pathname;
  const run = (script: string, args: string[], env: Record<string, string>) =>
    promisify(execFile)(process.execPath, ['--import', OFFLINE, script, ...args], { env, timeout: 20_000 })
      .catch((error: { code: number; stdout: string; stderr: string }) => error);

  it('vault:deposit wants a whole number of tinybars and sends nothing otherwise', async () => {
    const failed = await run(DEPOSIT, ['1.5'], {});
    expect(failed).toMatchObject({ code: 1 });
    expect((failed as { stderr: string }).stderr).toContain('usage: pnpm vault:deposit <tinybars>');
  }, 30_000);

  it('vault:deposit does not print a key put in VAULT_ID', async () => {
    const key = PrivateKey.generateECDSA().toStringRaw();
    const env = {
      FOUNDRY_ID: FOUNDRY, FOUNDRY_KEY: PrivateKey.generateECDSA().toStringRaw(), METER_ID: METER, DATA_DIR: dir,
      UNDERWRITER_ID: UW, UNDERWRITER_KEY: PrivateKey.generateECDSA().toStringRaw(), VAULT_ID: key,
    };
    const failed = (await run(DEPOSIT, ['100'], env)) as { code: number; stdout: string; stderr: string };
    expect(failed).toMatchObject({ code: 1 });
    expect(failed.stderr).toContain('VAULT_ID is not a Hedera id');
    expect(`${failed.stdout}${failed.stderr}`).not.toContain(key);
  }, 30_000);

  it.each([
    ['vault:deploy', 'FOUNDRY_ID', { FOUNDRY_ID: UW }],
    ['vault:deploy', 'METER_ID', { METER_ID: UW }],
    ['vault:probe', 'BUYER_ID', { BUYER_ID: UW }],
    ['vault:probe', 'FOUNDRY_ID', { FOUNDRY_ID: UW }],
  ])('%s refuses an Underwriter that is also %s, before anything is sent', async (script, name, change) => {
    const env = {
      UNDERWRITER_ID: UW, UNDERWRITER_KEY: PrivateKey.generateECDSA().toStringRaw(),
      EXAMINER_KEY: PrivateKey.generateECDSA().toStringRaw(), BUYER_ID: BUYER, DATA_DIR: dir, ...change,
    };
    const path = script === 'vault:deploy' ? DEPLOY : PROBE_VAULT;
    const failed = (await run(path, [], env)) as { code: number; stderr: string; stdout: string };
    expect(failed).toMatchObject({ code: 1 });
    expect(failed.stderr).toContain(`UNDERWRITER_ID must differ from ${name}`);
  }, 30_000);

  it('vault:probe refuses the Foundry key as the Underwriter key', async () => {
    const key = PrivateKey.generateECDSA().toStringRaw();
    const env = { UNDERWRITER_ID: UW, UNDERWRITER_KEY: key, FOUNDRY_KEY: key, BUYER_ID: BUYER, DATA_DIR: dir };
    const failed = (await run(PROBE_VAULT, [], env)) as { code: number; stderr: string; stdout: string };
    expect(failed).toMatchObject({ code: 1 });
    expect(failed.stderr).toContain('UNDERWRITER_KEY must differ from FOUNDRY_KEY');
    expect(`${failed.stdout}${failed.stderr}`).not.toContain(key);
  }, 30_000);

  it('vault:deploy refuses to deploy a second vault over a configured one', async () => {
    const env = {
      UNDERWRITER_ID: UW, UNDERWRITER_KEY: PrivateKey.generateECDSA().toStringRaw(),
      EXAMINER_KEY: PrivateKey.generateECDSA().toStringRaw(), VAULT_ID: VAULT,
    };
    const failed = (await run(DEPLOY, [], env)) as { code: number; stderr: string };
    expect(failed).toMatchObject({ code: 1 });
    expect(failed.stderr).toContain('VAULT_ID is already set');
  }, 30_000);
});
