// Small ENS registry: one subname per service under a parent name, with role-restricted text
// records for endpoint, health, coverage, and payee, plus automatic revocation when a service retires.
// Hedera is authoritative; ENS is a projection of kernel state, and syncRegistry repairs drift.
import { Contract, JsonRpcProvider, namehash, Wallet } from 'ethers';
import { loadService } from '../foundry/pipeline.ts';
import type { EventStore } from '../kernel/events.ts';
import { MAX_COVER_TINYBARS } from '../underwriter/policy.ts';
import type { Cover } from '../underwriter/agent.ts';

export const SEPOLIA_RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
export const SEPOLIA_ENSV2_REGISTRY = '0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4';
export const DEFAULT_PARENT_NAME = 'brood.eth';

export const RECORD_KEYS = ['brood.endpoint', 'brood.health', 'brood.cover', 'brood.payee'] as const;
export type RecordKey = (typeof RECORD_KEYS)[number];
export type EnsRole = 'service' | 'examiner' | 'underwriter' | 'parent';

const ROLE_WRITES: Record<EnsRole, readonly RecordKey[]> = {
  service: ['brood.endpoint'],
  examiner: ['brood.health'],
  underwriter: ['brood.cover'],
  parent: ['brood.endpoint', 'brood.health', 'brood.cover', 'brood.payee'],
};

export class EnsPermissionError extends Error {
  override name = 'EnsPermissionError';
}

export interface ServiceRecord {
  name: string;
  serviceId: string;
  endpoint: string;
  health: string;
  cover: string;
  payee: string;
  revoked: boolean;
}

export interface EnsBackend {
  registerSubname(parent: string, label: string, ownerRole: EnsRole): Promise<void>;
  setText(name: string, key: RecordKey, value: string, role: EnsRole): Promise<void>;
  getText(name: string, key: RecordKey): Promise<string | undefined>;
  revokeSubname(name: string, role: EnsRole): Promise<void>;
  exists(name: string): Promise<boolean>;
  list(): Promise<ServiceRecord[]>;
}

/** Deterministic, valid ENS subname for a service id. */
export function serviceSubname(serviceId: string, parent = DEFAULT_PARENT_NAME): string {
  const clean = serviceId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12);
  if (clean.length === 0) throw new TypeError('invalid serviceId for ENS label');
  return `svc-${clean}.${parent}`;
}

export function assertEnsPermission(role: EnsRole, key: RecordKey): void {
  if (!ROLE_WRITES[role].includes(key)) {
    throw new EnsPermissionError(`role ${role} is not allowed to write ${key}`);
  }
}

/** Local/in-memory ENS backend for offline tests, local demos, and gateway projection. */
export function localEnsBackend(parent = DEFAULT_PARENT_NAME): EnsBackend {
  const records = new Map<string, Map<RecordKey, string>>();
  const revoked = new Set<string>();

  return {
    async registerSubname(p, label, role) {
      if (role !== 'parent') throw new EnsPermissionError(`role ${role} cannot register subnames`);
      if (p !== parent) throw new Error(`unknown parent ${p}`);
      const fqdn = `${label}.${p}`;
      if (!records.has(fqdn)) records.set(fqdn, new Map());
      revoked.delete(fqdn);
    },

    async setText(name, key, value, role) {
      assertEnsPermission(role, key);
      if (revoked.has(name)) throw new Error(`${name} has been revoked`);
      let map = records.get(name);
      if (map === undefined) {
        map = new Map();
        records.set(name, map);
      }
      map.set(key, value);
    },

    async getText(name, key) {
      if (revoked.has(name)) return undefined;
      return records.get(name)?.get(key);
    },

    async revokeSubname(name, role) {
      if (role !== 'parent') throw new EnsPermissionError(`role ${role} cannot revoke subnames`);
      records.delete(name);
      revoked.add(name);
    },

    async exists(name) {
      return records.has(name) && !revoked.has(name);
    },

    async list() {
      const out: ServiceRecord[] = [];
      for (const [name, map] of records) {
        const endpoint = map.get('brood.endpoint') ?? '';
        const match = /\/services\/([^/?#]+)$/.exec(endpoint);
        out.push({
          name,
          serviceId: match?.[1] ?? name,
          endpoint,
          health: map.get('brood.health') ?? 'unknown',
          cover: map.get('brood.cover') ?? '',
          payee: map.get('brood.payee') ?? '',
          revoked: false,
        });
      }
      return out;
    },
  };
}

const ENS_RESOLVER_ABI = [
  'function setText(bytes32 node, string key, string value) external',
  'function text(bytes32 node, string key) external view returns (string)',
  'function setSubnodeOwner(bytes32 node, bytes32 label, address owner) external returns (bytes32)',
];

/**
 * Sepolia ENS/ENSv2 backend using ethers. Keeps a local index alongside on-chain writes so
 * list() works without subgraph indexing.
 */
export function sepoliaEnsBackend(opts: {
  rpcUrl?: string;
  registryAddress?: string;
  resolverAddress: string;
  privateKey: string;
  parentName?: string;
}): EnsBackend {
  const parent = opts.parentName ?? DEFAULT_PARENT_NAME;
  const provider = new JsonRpcProvider(opts.rpcUrl ?? SEPOLIA_RPC);
  const wallet = new Wallet(opts.privateKey, provider);
  const registry = new Contract(opts.registryAddress ?? SEPOLIA_ENSV2_REGISTRY, ENS_RESOLVER_ABI, wallet);
  const resolver = new Contract(opts.resolverAddress, ENS_RESOLVER_ABI, wallet);
  const cache = localEnsBackend(parent);

  return {
    async registerSubname(p, label, role) {
      await cache.registerSubname(p, label, role);
      const tx = await registry.getFunction('setSubnodeOwner')(namehash(p), namehash(label), wallet.address);
      await tx.wait();
    },
    async setText(name, key, value, role) {
      await cache.setText(name, key, value, role);
      const tx = await resolver.getFunction('setText')(namehash(name), key, value);
      await tx.wait();
    },
    async getText(name, key) {
      const val = (await resolver.getFunction('text')(namehash(name), key)) as string;
      return val === '' ? undefined : val;
    },
    async revokeSubname(name, role) {
      await cache.revokeSubname(name, role);
      const label = name.split('.')[0]!;
      const tx = await registry.getFunction('setSubnodeOwner')(
        namehash(parent),
        namehash(label),
        '0x0000000000000000000000000000000000000000',
      );
      await tx.wait();
    },
    exists: (name) => cache.exists(name),
    list: () => cache.list(),
  };
}

/** Projects Hedera kernel state to ENS: registers/updates active services and revokes retired/refunded ones. */
export async function syncRegistry(opts: {
  backend: EnsBackend;
  store: EventStore;
  gatewayUrl: string;
  payee: string;
  coverOf?: (serviceId: string) => Cover | undefined;
  parentName?: string;
}): Promise<{ synced: string[]; revoked: string[] }> {
  const parent = opts.parentName ?? DEFAULT_PARENT_NAME;
  const base = opts.gatewayUrl.replace(/\/+$/, '');
  const ids = [...new Set(opts.store.all().map((e) => e.serviceId))];
  const synced: string[] = [];
  const revoked: string[] = [];

  for (const id of ids) {
    const svc = loadService(opts.store, id);
    if (svc === undefined) continue;
    const fqdn = serviceSubname(id, parent);
    const label = fqdn.split('.')[0]!;

    if (svc.state === 'retired' || svc.state === 'refunded') {
      if (await opts.backend.exists(fqdn)) {
        await opts.backend.revokeSubname(fqdn, 'parent');
        revoked.push(fqdn);
      }
      continue;
    }

    if (svc.state === 'bonded' || svc.state === 'alive' || svc.state === 'quarantined' || svc.state === 'settled') {
      if (!(await opts.backend.exists(fqdn))) {
        await opts.backend.registerSubname(parent, label, 'parent');
        await opts.backend.setText(fqdn, 'brood.payee', opts.payee, 'parent');
      }
      await opts.backend.setText(fqdn, 'brood.endpoint', `${base}/services/${id}`, 'service');
      await opts.backend.setText(fqdn, 'brood.health', svc.state, 'examiner');
      const cover = opts.coverOf?.(id);
      const coverText = cover
        ? JSON.stringify({
            coverId: cover.coverId,
            coverageUsdE8: cover.coverageUsdE8.toString(),
            expiry: cover.expiry,
            capTinybars: MAX_COVER_TINYBARS.toString(),
          })
        : JSON.stringify({ status: 'uncovered', capTinybars: MAX_COVER_TINYBARS.toString() });
      await opts.backend.setText(fqdn, 'brood.cover', coverText, 'underwriter');
      synced.push(fqdn);
    }
  }

  return { synced, revoked };
}

/** Resolves an ENS name and checks health and coverage before a buyer pays. */
export async function resolveForBuyer(
  backend: EnsBackend,
  name: string,
): Promise<{ endpoint: string; health: string; cover: string; payee: string }> {
  if (!(await backend.exists(name))) throw new Error(`ENS name ${name} does not exist or was revoked`);
  const [endpoint, health, cover, payee] = await Promise.all([
    backend.getText(name, 'brood.endpoint'),
    backend.getText(name, 'brood.health'),
    backend.getText(name, 'brood.cover'),
    backend.getText(name, 'brood.payee'),
  ]);
  if (!endpoint || !health || !payee) throw new Error(`ENS name ${name} has incomplete records`);
  if (health !== 'alive') throw new Error(`service ${name} is not healthy (health=${health})`);
  return { endpoint, health, cover: cover ?? '', payee };
}
