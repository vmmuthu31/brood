import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openRequest } from '../src/foundry/pipeline.ts';
import { EventStore, hashOf } from '../src/kernel/events.ts';
import { transition } from '../src/kernel/machine.ts';
import {
  EnsPermissionError, localEnsBackend, resolveForBuyer, serviceSubname, syncRegistry,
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
