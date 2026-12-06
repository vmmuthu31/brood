// Small ENS registry: one subname per service under a parent name, with role-restricted text
// records for endpoint, health, coverage, and payee, plus automatic revocation when a service retires.
// Hedera is authoritative; ENS is a projection of kernel state, and syncRegistry repairs drift.
// What runs: localEnsProjection, an in-memory projection rebuilt from the kernel after each warranty tick and
// served by the gateway at GET /ens/:name. It is a local projection, not on-chain. sepoliaEnsBackend below is
// UNVERIFIED and NOT WIRED: see the comment on it.
import { Contract, JsonRpcProvider, namehash, Wallet } from 'ethers';
import { loadService } from '../foundry/pipeline.ts';
import type { EventStore } from '../kernel/events.ts';
import { MAX_COVER_TINYBARS } from '../underwriter/policy.ts';
import type { Cover } from '../underwriter/agent.ts';

export const SEPOLIA_RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
/** The ENSv2 ETHRegistry on Sepolia (a PermissionedRegistry), as listed in the ENS docs' deployments page. */
export const SEPOLIA_ENSV2_REGISTRY = '0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4';
/** How the projection that runs is described wherever its records are shown. */
export const LOCAL_PROJECTION = 'local projection, not on-chain';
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
  /** Whether the name was revoked: it then resolves to nothing. */
  isRevoked(name: string): Promise<boolean>;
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

    async isRevoked(name) {
      return revoked.has(name);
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
 * UNVERIFIED, NOT WIRED, NEVER RUN. Do not use it as it stands: checked against the public ENS docs on
 * 2026-12-06, its calls do not match the contracts it points at.
 * - SEPOLIA_ENSV2_REGISTRY is the ENSv2 ETHRegistry, a PermissionedRegistry. The docs give it
 *   register(label string, owner, registry, resolver, roleBitmap, expiry), unregister(anyId) and
 *   setResolver(anyId, resolver), keyed by labelhash; they list no setSubnodeOwner. setSubnodeOwner(bytes32 node,
 *   bytes32 label, address owner) is the ENSv1 registry's call, whose Sepolia contracts the docs mark as no longer
 *   in use.
 * - Even on ENSv1 the label argument is keccak256(label), not namehash(label) as passed below.
 * - The ENSv2 public resolver's setText is shown in the official tutorial as setText(bytes name, string, string),
 *   not setText(bytes32 node, string, string); which one the deployed PublicResolverV2 takes was not confirmed.
 * - Nothing here owns brood.eth on Sepolia, and every role signs with one key, so the role limits would be held
 *   only by the local cache, not on chain.
 * - Its cache starts empty after a restart, so a revocation of a name it never saw would be sent again.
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
    isRevoked: (name) => cache.isRevoked(name),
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

    // Revoked whether or not this backend saw it registered: a rebuilt projection must not resolve it either.
    if (svc.state === 'retired' || svc.state === 'refunded') {
      if (!(await opts.backend.isRevoked(fqdn))) {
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
            status: 'covered',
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

export interface BuyerRecords {
  endpoint?: string;
  health?: string;
  /** The brood.cover record: its JSON text or the parsed object. */
  cover?: unknown;
  payee?: string;
}

/**
 * What a buyer must see before paying a name: complete records, health alive, and a cover that is issued and not
 * expired at nowMs. Throws naming what is wrong.
 */
export function checkForBuyer(name: string, r: BuyerRecords, nowMs: number = Date.now()): {
  endpoint: string; health: string; payee: string; cover: { status: 'covered'; expiry: number } & Record<string, unknown>;
} {
  const { endpoint, health, payee } = r;
  if (!endpoint || !health || !payee) throw new Error(`ENS name ${name} has incomplete records`);
  if (health !== 'alive') throw new Error(`service ${name} is not healthy (health=${health})`);
  let cover: unknown = r.cover;
  if (typeof cover === 'string') {
    try {
      cover = JSON.parse(cover);
    } catch {
      cover = undefined;
    }
  }
  const c = cover as { status?: unknown; expiry?: unknown } | undefined;
  if (typeof c !== 'object' || c === null || c.status !== 'covered' || typeof c.expiry !== 'number') {
    throw new Error(`service ${name} is not covered by a warranty`);
  }
  if (c.expiry * 1000 <= nowMs) throw new Error(`the warranty of ${name} has expired`);
  return { endpoint, health, payee, cover: c as { status: 'covered'; expiry: number } & Record<string, unknown> };
}

/** Resolves an ENS name and checks health and coverage before a buyer pays. */
export async function resolveForBuyer(
  backend: EnsBackend,
  name: string,
  nowMs: number = Date.now(),
): Promise<{ endpoint: string; health: string; cover: string; payee: string }> {
  if (!(await backend.exists(name))) throw new Error(`ENS name ${name} does not exist or was revoked`);
  const [endpoint, health, cover, payee] = await Promise.all([
    backend.getText(name, 'brood.endpoint'),
    backend.getText(name, 'brood.health'),
    backend.getText(name, 'brood.cover'),
    backend.getText(name, 'brood.payee'),
  ]);
  const checked = checkForBuyer(name, { endpoint, health, cover, payee }, nowMs);
  return { endpoint: checked.endpoint, health: checked.health, cover: cover!, payee: checked.payee };
}

export interface EnsProjection {
  /** Where the records come from, said wherever they are shown. */
  source: string;
  /** The last projection that synced whole. Empty until the first sync. */
  backend(): EnsBackend;
  /** Rebuilds the projection from kernel state. Never throws: a failure is reported and the last good one kept. */
  sync(): Promise<void>;
}

/**
 * The registry that runs: an in-memory ENS projection of kernel state, rebuilt from scratch on every sync (so a
 * restart loses nothing) and swapped in only once whole. A local projection, not on-chain. Its failures are
 * reported at once, then at most once per reportEveryMs while they last, and stop nothing else.
 */
export function localEnsProjection(opts: {
  store: EventStore;
  gatewayUrl: string;
  payee: string;
  coverOf?: (serviceId: string) => Cover | undefined;
  parentName?: string;
  report?: (message: string) => void;
  now?: () => number;
  reportEveryMs?: number;
}): EnsProjection {
  const parent = opts.parentName ?? DEFAULT_PARENT_NAME;
  const report = opts.report ?? ((m: string) => console.error(`registry: ${m}`));
  const clock = opts.now ?? Date.now;
  const every = opts.reportEveryMs ?? 3_600_000;
  let current = localEnsBackend(parent);
  let started = 0;
  let swapped = 0;
  let warned: { message: string; at: number } | undefined;
  return {
    source: LOCAL_PROJECTION,
    backend: () => current,
    async sync() {
      const generation = ++started;
      const fresh = localEnsBackend(parent);
      try {
        await syncRegistry({
          backend: fresh, store: opts.store, gatewayUrl: opts.gatewayUrl, payee: opts.payee, parentName: parent,
          ...(opts.coverOf && { coverOf: opts.coverOf }),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const now = clock();
        if (warned === undefined || warned.message !== message || now - warned.at >= every) {
          report(`ENS projection sync failed; the last good projection is kept, and sales, retests and payouts go on: ${message}`);
          warned = { message, at: now };
        }
        return;
      }
      warned = undefined;
      // A slower, older sync never replaces a newer one.
      if (generation > swapped) {
        swapped = generation;
        current = fresh;
      }
    },
  };
}
