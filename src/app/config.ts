// What serve and the end-to-end run read from the environment. Values are never echoed.
import { PrivateKey } from '@hiero-ledger/sdk';
import { DEFAULT_GUARDRAILS, type Guardrails } from '../underwriter/decisions.ts';

/** The Underwriter's account, the vault it operates and the Underwriter's own HCS topic. */
export interface WarrantyConfig {
  underwriter: { id: string; key: string };
  vaultId: string;
  /** Set only if the vault's EVM address is not the long-zero form of its id (pnpm vault:deploy says which). */
  vaultEvmAddress?: `0x${string}`;
  topicId: string | undefined;
  /** The vault defense's guardrails: DEFAULT_GUARDRAILS, each overridable by its DEFENSE_* variable. */
  guardrails: Guardrails;
}

/** What serve and e2e need for the warranty. UNDERWRITER_TOPIC_ID is optional: a topic is created without it. */
export const WARRANTY_ENV = ['UNDERWRITER_ID', 'UNDERWRITER_KEY', 'VAULT_ID'] as const;

export interface Config {
  foundry: { id: string; key: string };
  meterId: string;
  /** Our other accounts. Whatever they pay is internal, never outside revenue. */
  ownAccounts: string[];
  dataDir: string;
  topicId: string | undefined;
  /** Present when the Underwriter is configured: then its account and the vault are among ownAccounts. */
  warranty?: WarrantyConfig;
  /** The parent of the services' ENS subnames in the local projection (ENS_PARENT, default brood.eth). */
  ensParent: string;
}

/**
 * A parent name the projection can put subnames under: two to four lower-case labels, so that a service's
 * subname (one label more) is at most the five labels GET /ens/:name accepts.
 */
const ENS_PARENT = /^[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63}){1,3}$/;

/**
 * ENS_PARENT, checked, and ENS_BACKEND, which may only be local: the Sepolia backend is unverified and not wired.
 */
export function ensFrom(env: Env): string {
  if (env.ENS_BACKEND && env.ENS_BACKEND !== 'local') {
    throw new Error('ENS_BACKEND can only be local: the Sepolia ENS backend is unverified and not wired (see the README)');
  }
  const parent = env.ENS_PARENT || 'brood.eth';
  if (!ENS_PARENT.test(parent)) throw new Error('ENS_PARENT is not a lower-case ENS name such as brood.eth');
  return parent;
}

type Env = Record<string, string | undefined>;

const ENTITY_ID = /^\d+\.\d+\.\d+$/;
// The ledger also takes an account id with its checksum.
const ACCOUNT_ID = /^\d+\.\d+\.\d+(-[a-z]{5})?$/;

/** A key pasted where an id belongs must not be printed, so only the variable is named. */
export function checkId(name: string, value: string, pattern = ENTITY_ID): void {
  if (!pattern.test(value)) throw new Error(`${name} is not a Hedera id of the form 0.0.1234`);
}

/** Throws naming every variable that is missing, those in alsoRequired included. */
export function configFrom(env: Env, alsoRequired: string[] = []): Config {
  const missing = ['FOUNDRY_ID', 'FOUNDRY_KEY', 'METER_ID', ...alsoRequired].filter((name) => !env[name]);
  if (missing.length > 0) {
    throw new Error(`missing env vars: ${missing.join(', ')}. Copy .env.example to .env and fill them in.`);
  }
  const { FOUNDRY_ID: id, FOUNDRY_KEY: key, METER_ID: meterId, BUYER_ID: buyer } = env as Record<string, string>;
  checkId('FOUNDRY_ID', id);
  checkId('METER_ID', meterId);
  if (buyer) checkId('BUYER_ID', buyer);
  if (env.TOPIC_ID) checkId('TOPIC_ID', env.TOPIC_ID);
  // A payment to oneself moves nothing and cannot be booked as the sale or cost it stands for.
  if (meterId === id || buyer === id) throw new Error('METER_ID and BUYER_ID must differ from FOUNDRY_ID');
  const own = (env.OWN_ACCOUNTS ?? '').split(',').map((a) => a.trim()).filter(Boolean);
  for (const account of own) checkId('OWN_ACCOUNTS', account, ACCOUNT_ID);
  const warranty = warrantyFrom(env, { FOUNDRY_ID: id, METER_ID: meterId, ...(buyer && { BUYER_ID: buyer }) });
  // The test buyer is ours whether or not it is also listed.
  const ours = buyer ? [...own, buyer] : own;
  return {
    foundry: { id, key },
    meterId,
    ownAccounts: warranty ? [...ours, warranty.underwriter.id, warranty.vaultId] : ours,
    dataDir: env.DATA_DIR || 'data',
    topicId: env.TOPIC_ID || undefined,
    ...(warranty && { warranty }),
    ensParent: ensFrom(env),
  };
}

/** The public key of a private key text, or undefined if it holds none. */
function publicKeyOf(text: string | undefined): string | undefined {
  if (!text) return undefined;
  try {
    return PrivateKey.fromStringECDSA(text).publicKey.toStringRaw();
  } catch {
    return undefined;
  }
}

/**
 * The Underwriter's account and key, checked against whichever of the Foundry, meter and buyer the env names:
 * a different account (each keeps books of its own, so a payment between two of them must move money between
 * two accounts) and a different key. Used by configFrom and by the vault commands, which run before a vault exists.
 */
export function underwriterFrom(env: Env): { id: string; key: string } {
  const missing = ['UNDERWRITER_ID', 'UNDERWRITER_KEY'].filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`missing env vars: ${missing.join(', ')}. Copy .env.example to .env and fill them in.`);
  const { UNDERWRITER_ID: id, UNDERWRITER_KEY: key } = env as Record<string, string>;
  checkId('UNDERWRITER_ID', id);
  for (const name of ['FOUNDRY_ID', 'METER_ID', 'BUYER_ID']) {
    if (env[name] === id) throw new Error(`UNDERWRITER_ID must differ from ${name}`);
  }
  if (publicKeyOf(key) === undefined) throw new Error('UNDERWRITER_KEY is not a valid ECDSA private key');
  for (const name of ['FOUNDRY_KEY', 'BUYER_KEY']) {
    if (publicKeyOf(env[name]) === publicKeyOf(key)) throw new Error(`UNDERWRITER_KEY must differ from ${name}`);
  }
  return { id, key };
}

/** The warranty part of the config, if any of it is set; all of WARRANTY_ENV is then required. */
function warrantyFrom(env: Env, others: Record<string, string>): WarrantyConfig | undefined {
  if (!WARRANTY_ENV.some((name) => env[name])) return undefined;
  const missing = WARRANTY_ENV.filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`missing env vars: ${missing.join(', ')}. Copy .env.example to .env and fill them in.`);
  const { id, key } = underwriterFrom({ ...env, ...others });
  const vaultId = env.VAULT_ID!;
  checkId('VAULT_ID', vaultId);
  for (const [name, value] of Object.entries(others)) {
    if (value === vaultId) throw new Error(`VAULT_ID must differ from ${name}`);
  }
  if (vaultId === id) throw new Error('VAULT_ID must differ from UNDERWRITER_ID');
  const topicId = env.UNDERWRITER_TOPIC_ID || undefined;
  if (topicId !== undefined) {
    checkId('UNDERWRITER_TOPIC_ID', topicId);
    if (topicId === env.TOPIC_ID) throw new Error('UNDERWRITER_TOPIC_ID must differ from TOPIC_ID: each agent has a topic of its own');
  }
  const evm = env.VAULT_EVM_ADDRESS || undefined;
  if (evm !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(evm)) throw new Error('VAULT_EVM_ADDRESS is not a 20-byte hex address');
  return {
    underwriter: { id, key },
    vaultId,
    ...(evm && { vaultEvmAddress: evm.toLowerCase() as `0x${string}` }),
    topicId,
    guardrails: guardrailsFrom(env),
  };
}

const MAX_TINYBARS = 2n ** 63n - 1n;

/** The defense guardrails: each DEFENSE_* variable that is set replaces its DEFAULT_GUARDRAILS value. */
function guardrailsFrom(env: Env): Guardrails {
  const whole = (name: string): bigint | undefined => {
    const raw = env[name];
    if (!raw) return undefined;
    if (!/^\d{1,19}$/.test(raw)) throw new Error(`${name} must be a whole number`);
    return BigInt(raw);
  };
  const bps = (name: string, min: number, max: number, fallback: number): number => {
    const v = whole(name);
    if (v === undefined) return fallback;
    if (v < BigInt(min) || v > BigInt(max)) throw new Error(`${name} must be between ${min} and ${max}`);
    return Number(v);
  };
  const tinybars = (name: string, fallback: bigint): bigint => {
    const v = whole(name);
    if (v === undefined) return fallback;
    if (v <= 0n || v > MAX_TINYBARS) throw new Error(`${name} must be a positive number of tinybars up to 2^63 - 1`);
    return v;
  };
  const d = DEFAULT_GUARDRAILS;
  return {
    // Below 100% of required the vault itself refuses new covers: a buffer under it would mean nothing.
    targetBufferBps: bps('DEFENSE_TARGET_BUFFER_BPS', 10_000, 100_000, d.targetBufferBps),
    maxActionTinybars: tinybars('DEFENSE_MAX_ACTION_TINYBARS', d.maxActionTinybars),
    dailyCapTinybars: tinybars('DEFENSE_DAILY_CAP_TINYBARS', d.dailyCapTinybars),
    maxSlippageBps: bps('DEFENSE_MAX_SLIPPAGE_BPS', 0, 10_000, d.maxSlippageBps),
    minPoolDepthTinybars: tinybars('DEFENSE_MIN_POOL_DEPTH_TINYBARS', d.minPoolDepthTinybars),
  };
}
