import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { PrivateKey } from '@hiero-ledger/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buyByName } from '../src/buyer/cli.ts';
import { openRequest } from '../src/foundry/pipeline.ts';
import { signerFor } from '../src/foundry/verdict.ts';
import { gatewayApp } from '../src/gateway/server.ts';
import { Ledger } from '../src/ledger/ledger.ts';
import { EventStore, hashOf } from '../src/kernel/events.ts';
import { transition } from '../src/kernel/machine.ts';
import {
  type EnsRole, EnsPermissionError, localEnsBackend, localEnsProjection, type RecordKey, resolveForBuyer, serviceSubname,
  syncRegistry,
} from '../src/registry/ens.ts';

let dir: string;
const FOUNDRY = '0.0.100';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brood-ens-'));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function makeService(store: EventStore, finalState: 'alive' | 'quarantined' | 'retired'): string {
  const { id } = openRequest(
    { store, foundryId: FOUNDRY, meterPrice: 100_000n, askLimit: {} as never, fetcher: {} as never, signer: {} as never, ask: async () => '' },
    {
      need: 'balance check',
      exam: {
        outputSchema: { account: 'string', balance: 'number' },
        rules: [],
        maxLatencyMs: 5000,
        visible: [{ params: { account: '0.0.3' }, expect: { account: '0.0.3' } }],
        hiddenHash: 'a'.repeat(64),
      },
      pricePerCall: 50_000n,
      activationFee: 1_000_000n,
    },
  );
  const meta = (data: unknown) => ({ id: `${id}:${Math.random()}`, actor: FOUNDRY, inputHash: hashOf(data), outputHash: hashOf(data), cost: 0n, data });
  transition(store, id, 'building', meta({}));
  transition(store, id, 'red_team', meta({ spec: { kind: 'map', source: 'mirror.account', fields: { account: '/account', balance: '/balance/balance' } } }));
  transition(store, id, 'exam', meta({}));
  transition(store, id, 'bonded', meta({}));
  transition(store, id, 'alive', meta({}));
  if (finalState === 'quarantined') transition(store, id, 'quarantined', meta({}));
  if (finalState === 'retired') transition(store, id, 'retired', meta({}));
  return id;
}

describe('stage 5: ENS registry', () => {
  it('enforces role-based write permissions on ENS records', async () => {
    const ens = localEnsBackend();
    await ens.registerSubname('brood.eth', 'svc-abc', 'parent');
    await expect(ens.setText('svc-abc.brood.eth', 'brood.health', 'alive', 'service')).rejects.toThrow(EnsPermissionError);
    await expect(ens.setText('svc-abc.brood.eth', 'brood.cover', '{}', 'examiner')).rejects.toThrow(EnsPermissionError);
    await expect(ens.setText('svc-abc.brood.eth', 'brood.endpoint', 'http://x', 'underwriter')).rejects.toThrow(EnsPermissionError);
    await expect(ens.revokeSubname('svc-abc.brood.eth', 'service')).rejects.toThrow(EnsPermissionError);

    await ens.setText('svc-abc.brood.eth', 'brood.endpoint', 'http://localhost:4020/services/1', 'service');
    await ens.setText('svc-abc.brood.eth', 'brood.health', 'alive', 'examiner');
    await ens.setText('svc-abc.brood.eth', 'brood.cover', '{"cap":"100000000"}', 'underwriter');
    expect(await ens.getText('svc-abc.brood.eth', 'brood.health')).toBe('alive');
  });

  it('syncs alive services, resolves them for buyers, and revokes retired services', async () => {
    const store = new EventStore(join(dir, 'events.db'));
    const ens = localEnsBackend();
    const id = makeService(store, 'alive');
    const name = serviceSubname(id);

    const r1 = await syncRegistry({
      backend: ens,
      store,
      gatewayUrl: 'http://127.0.0.1:4020',
      payee: FOUNDRY,
      coverOf: () => ({
        coverId: `0x${'1'.repeat(64)}`,
        beneficiary: `0x${'2'.repeat(40)}`,
        coverageUsdE8: 5_000_000n,
        expiry: 2_000_000_000,
        txId: '0.0.200@1700000000.000000001',
        issuedAt: Date.now(),
      }),
    });
    expect(r1.synced).toEqual([name]);
    expect(r1.revoked).toEqual([]);

    const resolved = await resolveForBuyer(ens, name);
    expect(resolved.endpoint).toBe(`http://127.0.0.1:4020/services/${id}`);
    expect(resolved.health).toBe('alive');
    expect(resolved.payee).toBe(FOUNDRY);
    expect(resolved.cover).toContain('coverageUsdE8');

    // Retire the service and sync again: subname is revoked and buyer resolution fails.
    transition(store, id, 'retired', { id: `${id}:ret`, actor: FOUNDRY, inputHash: 'a', outputHash: 'b', cost: 0n, data: {} });
    const r2 = await syncRegistry({ backend: ens, store, gatewayUrl: 'http://127.0.0.1:4020', payee: FOUNDRY });
    expect(r2.revoked).toEqual([name]);
    expect(await ens.exists(name)).toBe(false);
    await expect(resolveForBuyer(ens, name)).rejects.toThrow(/revoked/);
  });
});

const COVER = {
  coverId: `0x${'1'.repeat(64)}` as `0x${string}`,
  beneficiary: `0x${'2'.repeat(40)}` as `0x${string}`,
  coverageUsdE8: 5_000_000n,
  expiry: 2_000_000_000,
  txId: '0.0.200@1700000000.000000001',
  issuedAt: 0,
};

describe('stage 5: the registry as a projection of kernel state', () => {
  it('revokes a service retired before a restart in a fresh backend, and does so once', async () => {
    const store = new EventStore(join(dir, 'events.db'));
    const id = makeService(store, 'retired');
    const name = serviceSubname(id);
    // A restart: the in-memory backend starts empty and is rebuilt from the kernel's state.
    const ens = localEnsBackend();
    const first = await syncRegistry({ backend: ens, store, gatewayUrl: 'http://127.0.0.1:4020', payee: FOUNDRY });
    expect(first).toEqual({ synced: [], revoked: [name] });
    expect(await ens.exists(name)).toBe(false);
    expect(await ens.isRevoked(name)).toBe(true);
    await expect(resolveForBuyer(ens, name)).rejects.toThrow(/revoked/);
    const again = await syncRegistry({ backend: ens, store, gatewayUrl: 'http://127.0.0.1:4020', payee: FOUNDRY });
    expect(again).toEqual({ synced: [], revoked: [] });
  });

  it('revokes a refunded service', async () => {
    const store = new EventStore(join(dir, 'events.db'));
    const id = makeService(store, 'alive');
    const ens = localEnsBackend();
    await syncRegistry({ backend: ens, store, gatewayUrl: 'http://g', payee: FOUNDRY, coverOf: () => COVER });
    expect(await ens.exists(serviceSubname(id))).toBe(true);
    // Another service, bonded and then refunded, never alive.
    const { id: refundedId } = openRequest(
      { store, foundryId: FOUNDRY, meterPrice: 100_000n, askLimit: {} as never, fetcher: {} as never, signer: {} as never, ask: async () => '' },
      { need: 'x', exam: { outputSchema: { a: 'string' }, rules: [], maxLatencyMs: 5000, visible: [{ params: { account: '0.0.3' }, expect: { a: 'x' } }], hiddenHash: 'b'.repeat(64) }, pricePerCall: 50_000n, activationFee: 1_000_000n },
    );
    const meta = (k: string) => ({ id: `${refundedId}:${k}`, actor: FOUNDRY, inputHash: 'a', outputHash: 'b', cost: 0n, data: {} });
    for (const s of ['building', 'red_team', 'exam', 'bonded'] as const) transition(store, refundedId, s, meta(s));
    await syncRegistry({ backend: ens, store, gatewayUrl: 'http://g', payee: FOUNDRY });
    expect(await ens.exists(serviceSubname(refundedId))).toBe(true);
    transition(store, refundedId, 'refunded', meta('refunded'));
    const r = await syncRegistry({ backend: ens, store, gatewayUrl: 'http://g', payee: FOUNDRY });
    expect(r.revoked).toEqual([serviceSubname(refundedId)]);
    await expect(resolveForBuyer(ens, serviceSubname(refundedId))).rejects.toThrow(/revoked/);
  });

  it('refuses a buyer a name that is not alive, uncovered, or whose cover has expired', async () => {
    const store = new EventStore(join(dir, 'events.db'));
    const quarantined = makeService(store, 'quarantined');
    const uncovered = makeService(store, 'alive');
    const expired = makeService(store, 'alive');
    const ens = localEnsBackend();
    await syncRegistry({
      backend: ens, store, gatewayUrl: 'http://g', payee: FOUNDRY,
      coverOf: (id) => (id === uncovered ? undefined : id === expired ? { ...COVER, expiry: 1_000 } : COVER),
    });
    await expect(resolveForBuyer(ens, serviceSubname(quarantined))).rejects.toThrow(/not healthy/);
    await expect(resolveForBuyer(ens, serviceSubname(uncovered))).rejects.toThrow(/not covered/);
    await expect(resolveForBuyer(ens, serviceSubname(expired), 2_000_000)).rejects.toThrow(/expired/);
  });

  it('keeps the role limits when the sync writes', async () => {
    const store = new EventStore(join(dir, 'events.db'));
    makeService(store, 'alive');
    const calls: [string, string][] = [];
    const inner = localEnsBackend();
    const spy = { ...inner, setText: async (n: string, k: RecordKey, v: string, role: EnsRole) => {
      calls.push([k, role]);
      return inner.setText(n, k, v, role);
    } };
    await syncRegistry({ backend: spy, store, gatewayUrl: 'http://g', payee: FOUNDRY, coverOf: () => COVER });
    expect(calls).toEqual([
      ['brood.payee', 'parent'], ['brood.endpoint', 'service'], ['brood.health', 'examiner'], ['brood.cover', 'underwriter'],
    ]);
  });
});

describe('the local ENS projection', () => {
  it('is rebuilt from kernel state on each sync and labelled as local', async () => {
    const store = new EventStore(join(dir, 'events.db'));
    const id = makeService(store, 'alive');
    const p = localEnsProjection({ store, gatewayUrl: 'http://g', payee: FOUNDRY, coverOf: () => COVER, report: () => {} });
    expect(p.source).toBe('local projection, not on-chain');
    expect(await p.backend().exists(serviceSubname(id))).toBe(false);
    await p.sync();
    expect(await p.backend().exists(serviceSubname(id))).toBe(true);
    transition(store, id, 'retired', { id: `${id}:ret`, actor: FOUNDRY, inputHash: 'a', outputHash: 'b', cost: 0n, data: {} });
    await p.sync();
    expect(await p.backend().isRevoked(serviceSubname(id))).toBe(true);
  });

  it('reports a failing sync at once, then at most once an hour, keeps the last good projection and never throws', async () => {
    const store = new EventStore(join(dir, 'events.db'));
    const id = makeService(store, 'alive');
    let broken = false;
    let clock = 0;
    const reports: string[] = [];
    const p = localEnsProjection({
      store, gatewayUrl: 'http://g', payee: FOUNDRY, now: () => clock, report: (m) => reports.push(m),
      coverOf: () => {
        if (broken) throw new Error('cover read failed');
        return COVER;
      },
    });
    await p.sync();
    broken = true;
    await expect(p.sync()).resolves.toBeUndefined();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatch(/ENS.*cover read failed/);
    expect(await p.backend().exists(serviceSubname(id))).toBe(true);
    clock += 60_000;
    await p.sync();
    expect(reports).toHaveLength(1);
    clock += 3_600_000;
    await p.sync();
    expect(reports).toHaveLength(2);
    broken = false;
    await p.sync();
    broken = true;
    await p.sync();
    expect(reports).toHaveLength(3);
  });
});

describe('GET /ens/:name', () => {
  async function serve(ens?: { source: string; backend: () => ReturnType<typeof localEnsBackend> | undefined }) {
    const store = new EventStore(join(dir, 'events.db'));
    const ledger = new Ledger(join(dir, 'ledger.db'), [FOUNDRY]);
    const app = gatewayApp({
      store, ledger, fetcher: async () => ({}), ask: async () => '', paywall: () => (_q, _s, next) => next(),
      foundryId: FOUNDRY, meterPrice: 100_000n, signer: signerFor(PrivateKey.generateECDSA()), ...(ens && { ens }),
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { store, server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  }

  it('serves the records of the projection, labelled, and 410 for a revoked name', async () => {
    let backend = localEnsBackend();
    const { store, server, url } = await serve({ source: 'local projection, not on-chain', backend: () => backend });
    try {
      const alive = makeService(store, 'alive');
      const retired = makeService(store, 'retired');
      await syncRegistry({ backend, store, gatewayUrl: url, payee: FOUNDRY, coverOf: () => COVER });
      const ok = await fetch(`${url}/ens/${serviceSubname(alive)}`);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({
        name: serviceSubname(alive), source: 'local projection, not on-chain', revoked: false,
        endpoint: `${url}/services/${alive}`, health: 'alive', payee: FOUNDRY,
        cover: { status: 'covered', coverId: COVER.coverId, expiry: COVER.expiry },
      });
      const gone = await fetch(`${url}/ens/${serviceSubname(retired)}`);
      expect(gone.status).toBe(410);
      expect(await gone.json()).toMatchObject({ revoked: true, source: 'local projection, not on-chain' });
      expect((await fetch(`${url}/ens/svc-nothing.brood.eth`)).status).toBe(404);
      expect((await fetch(`${url}/ens/${encodeURIComponent('Bad Name!')}`)).status).toBe(400);
      const dash = await (await fetch(`${url}/dashboard/data`)).json();
      expect(dash.ensSource).toBe('local projection, not on-chain');
      expect(await (await fetch(`${url}/dashboard`)).text()).toContain('local projection, not on-chain');
      backend = localEnsBackend();
      expect((await fetch(`${url}/ens/${serviceSubname(alive)}`)).status).toBe(404);
    } finally {
      server.close();
    }
  });

  it('says no registry is projected without one', async () => {
    const { server, url } = await serve();
    try {
      const res = await fetch(`${url}/ens/svc-a.brood.eth`);
      expect(res.status).toBe(404);
      expect((await res.json()).error).toMatch(/no ENS/);
    } finally {
      server.close();
    }
  });
});

describe('the buyer kit given a name', () => {
  const NAME = 'svc-abc.brood.eth';
  const BASE = 'http://gateway.test';
  const SID = 'abc-123';
  const receipt = Buffer.from(JSON.stringify({ success: true, transaction: '0.0.7@1.000000002' })).toString('base64');
  function gateway(ens: { status: number; body: Record<string, unknown> }, service: Record<string, unknown> = { state: 'alive', pricePerCall: '50000' }) {
    const paid: { url: string; limit: { amount: bigint; payTo: string } }[] = [];
    const free = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u === `${BASE}/ens/${NAME}`) return Response.json(ens.body, { status: ens.status });
      if (u === `${BASE}/requests/${SID}`) return Response.json(service);
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;
    const payWith = (limit: { amount: bigint; payTo: string }) =>
      (async (url: string | URL | Request) => {
        paid.push({ url: String(url), limit });
        return Response.json({ balance: 5 }, { headers: { 'PAYMENT-RESPONSE': receipt } });
      }) as unknown as typeof fetch;
    return { free, payWith, paid };
  }
  const records = (over: Record<string, unknown> = {}) => ({
    name: NAME, source: 'local projection, not on-chain', revoked: false, endpoint: `${BASE}/services/${SID}`,
    health: 'alive', payee: FOUNDRY, cover: { status: 'covered', coverId: COVER.coverId, expiry: COVER.expiry }, ...over,
  });
  const run = (g: ReturnType<typeof gateway>, more: Partial<Parameters<typeof buyByName>[0]> = {}) =>
    buyByName({ url: BASE, name: NAME, maxPricePerCall: 100_000n, call: { account: '0.0.3' }, payWith: g.payWith, fetch: g.free, log: () => {}, now: () => 1_000_000, ...more });

  it('checks health and cover, then pays the record payee for one call', async () => {
    const g = gateway({ status: 200, body: records() });
    const bought = await run(g);
    expect(bought).toMatchObject({ serviceId: SID, data: { balance: 5 }, payment: { txId: '0.0.7@1.000000002', amount: 50_000n } });
    expect(g.paid).toEqual([{ url: `${BASE}/services/${SID}?account=0.0.3`, limit: { amount: 50_000n, payTo: FOUNDRY } }]);
  });

  it.each([
    ['revoked', { status: 410, body: { revoked: true } }, /revoked/],
    ['not alive', { status: 200, body: records({ health: 'quarantined' }) }, /not healthy/],
    ['uncovered', { status: 200, body: records({ cover: { status: 'uncovered' } }) }, /not covered/],
    ['expired', { status: 200, body: records({ cover: { status: 'covered', expiry: 10 } }) }, /expired/],
    ['unknown', { status: 404, body: { error: 'not found' } }, /not found|does not exist/],
    ['elsewhere', { status: 200, body: records({ endpoint: `http://evil.test/services/${SID}` }) }, /another host/],
  ])('refuses a name that is %s and pays nothing', async (_n, ens, why) => {
    const g = gateway(ens);
    await expect(run(g)).rejects.toThrow(why);
    expect(g.paid).toEqual([]);
  });

  it('refuses a payee other than the agreed one, or a price above the limit', async () => {
    const g = gateway({ status: 200, body: records() });
    await expect(run(g, { payee: '0.0.999' })).rejects.toThrow(/payee/);
    await expect(run(g, { maxPricePerCall: 10n })).rejects.toThrow(/price/);
    expect(g.paid).toEqual([]);
  });
});

describe('ENS config', () => {
  it('defaults the parent, checks it, and refuses any backend but the local one', async () => {
    const { ensFrom } = await import('../src/app/config.ts');
    expect(ensFrom({})).toBe('brood.eth');
    expect(ensFrom({ ENS_PARENT: 'agents.brood.eth', ENS_BACKEND: 'local' })).toBe('agents.brood.eth');
    expect(() => ensFrom({ ENS_PARENT: 'Bad Name' })).toThrow(/ENS_PARENT/);
    expect(() => ensFrom({ ENS_BACKEND: 'sepolia' })).toThrow(/unverified/);
  });
});

describe('an ENS sync that fails', () => {
  it('never rejects, so a tick that awaits it after its pass goes on, and is reported once', async () => {
    const store = new EventStore(join(dir, 'events.db'));
    makeService(store, 'alive');
    const reports: string[] = [];
    const p = localEnsProjection({ store, gatewayUrl: 'http://g', payee: FOUNDRY, report: (m) => reports.push(m), coverOf: () => { throw new Error('boom'); } });
    let passes = 0;
    const tick = () => Promise.resolve().then(() => void passes++).then(() => p.sync());
    await tick();
    await tick();
    expect(passes).toBe(2);
    expect(reports).toHaveLength(1);
  });
});

describe('ENS names: the parent and the gateway agree', () => {
  it('a subname of the longest parent the config allows is served, not refused', async () => {
    const { ensFrom } = await import('../src/app/config.ts');
    const parent = ensFrom({ ENS_PARENT: 'a.b.brood.eth' });
    expect(() => ensFrom({ ENS_PARENT: 'a.b.c.brood.eth' })).toThrow(/ENS_PARENT/);
    const store = new EventStore(join(dir, 'events.db'));
    const ledger = new Ledger(join(dir, 'ledger.db'), [FOUNDRY]);
    const backend = localEnsBackend(parent);
    const app = gatewayApp({
      store, ledger, fetcher: async () => ({}), ask: async () => '', paywall: () => (_q, _s, next) => next(),
      foundryId: FOUNDRY, meterPrice: 100_000n, signer: signerFor(PrivateKey.generateECDSA()),
      ens: { source: 'local projection, not on-chain', backend: () => backend },
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const id = makeService(store, 'alive');
      await syncRegistry({ backend, store, gatewayUrl: url, payee: FOUNDRY, parentName: parent, coverOf: () => COVER });
      const res = await fetch(`${url}/ens/${serviceSubname(id, parent)}`);
      expect(res.status).toBe(200);
    } finally {
      server.close();
    }
  });
});
