import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrivateKey } from '@hiero-ledger/sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { signerFor } from '../src/foundry/verdict.ts';
import { gatewayApp } from '../src/gateway/server.ts';
import { EventStore } from '../src/kernel/events.ts';
import { Ledger } from '../src/ledger/ledger.ts';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brood-dash-'));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('stage 6: dashboard and replay endpoints', () => {
  it('serves GET /dashboard, GET /dashboard/data, and GET /replay', async () => {
    const store = new EventStore(join(dir, 'events.db'));
    const ledger = new Ledger(join(dir, 'ledger.db'), ['0.0.100']);
    const app = gatewayApp({
      store,
      ledger,
      fetcher: async () => ({}),
      ask: async () => '',
      paywall: () => (_req, _res, next) => next(),
      foundryId: '0.0.100',
      meterPrice: 100_000n,
      signer: signerFor(PrivateKey.generateECDSA()),
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const htmlRes = await fetch(`${url}/dashboard`);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain('Autonomous Data-Service Foundry');
      expect(html).toContain('Simulated');

      const dataRes = await fetch(`${url}/dashboard/data`);
      expect(dataRes.status).toBe(200);
      const data = (await dataRes.json()) as { coverageCapTinybars?: string; replay: { scenario: string; summary: string } };
      // No warranty is sold here, so no cover cap is shown.
      expect(data.coverageCapTinybars).toBeUndefined();
      expect(data.replay.scenario).toContain('price shock');
      expect(data.replay.summary).toContain('Simulated');

      const replayRes = await fetch(`${url}/replay`);
      expect(replayRes.status).toBe(200);
      const replay = (await replayRes.json()) as { agent: { breaches: number }; baseline: { breaches: number } };
      expect(typeof replay.agent.breaches).toBe('number');
      expect(typeof replay.baseline.breaches).toBe('number');
    } finally {
      server.close();
    }
  });
});
