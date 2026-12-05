// The Examiner's signature on a breach: what WarrantyVault.payout checks before it pays a cover.
import { createHash } from 'node:crypto';
import type { PrivateKey } from '@hiero-ledger/sdk';
import { AbiCoder, keccak256, toUtf8Bytes } from 'ethers';

export type Hex = `0x${string}`;

export interface BreachClaim {
  chainId: 296;
  vault: Hex;
  coverId: Hex;
  evidence: Hex;
  /** Unix seconds; the vault takes it only between the cover's issue time and its expiry. */
  breachedAt: number;
}

export interface SignedBreach {
  claim: BreachClaim;
  v: 27 | 28;
  r: Hex;
  s: Hex;
}

export const HEDERA_TESTNET_CHAIN_ID = 296;
const BREACH_TAG = keccak256(toUtf8Bytes('brood.breach.v1'));
// secp256k1 order / 2: the vault refuses a larger s.
const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const MAX_UINT64 = 2n ** 64n - 1n;

export const isBytes32 = (value: unknown): value is Hex => typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);
export const isAddress = (value: unknown): value is Hex => typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);

/** The vault's id for a service's cover: '0x' + sha256 of the service id. */
export const coverIdOf = (serviceId: string): Hex => `0x${createHash('sha256').update(serviceId, 'utf8').digest('hex')}`;

/** Throws unless the claim is one the vault on Hedera testnet could accept. */
export function checkClaim(claim: BreachClaim): void {
  if (claim.chainId !== HEDERA_TESTNET_CHAIN_ID) throw new RangeError('a breach claim must be for chain 296 (Hedera testnet)');
  if (!isAddress(claim.vault)) throw new TypeError('breach claim vault is not a 20-byte hex address');
  if (!isBytes32(claim.coverId)) throw new TypeError('breach claim coverId is not 32 bytes of hex');
  if (!isBytes32(claim.evidence)) throw new TypeError('breach claim evidence is not 32 bytes of hex');
  if (!Number.isSafeInteger(claim.breachedAt) || claim.breachedAt < 0 || BigInt(claim.breachedAt) > MAX_UINT64) {
    throw new RangeError('breach claim breachedAt is not a uint64 of seconds');
  }
}

/** The bytes whose keccak256 the vault recovers the signer from. */
function encodeClaim(claim: BreachClaim): Uint8Array {
  const encoded = AbiCoder.defaultAbiCoder().encode(
    ['bytes32', 'uint256', 'address', 'bytes32', 'bytes32', 'uint64'],
    [BREACH_TAG, claim.chainId, claim.vault, claim.coverId, claim.evidence, claim.breachedAt],
  );
  return Buffer.from(encoded.slice(2), 'hex');
}

const hex = (bytes: Uint8Array): Hex => `0x${Buffer.from(bytes).toString('hex')}`;

/** Signs breach claims with an ECDSA (secp256k1) key; evmAddress is what the vault must name as its examiner. */
export function breachSigner(key: PrivateKey): { evmAddress: Hex; sign(claim: BreachClaim): SignedBreach } {
  if (key.type !== 'secp256k1') throw new TypeError('a breach signer needs an ECDSA (secp256k1) key');
  const evmAddress = `0x${key.publicKey.toEvmAddress().toLowerCase()}` as Hex;
  return {
    evmAddress,
    sign(claim) {
      checkClaim(claim);
      const message = encodeClaim(claim);
      // The SDK hashes the message with keccak256 and signs the digest as it is, with no Ethereum prefix.
      const signature = key.sign(message);
      const r = signature.subarray(0, 32);
      const s = signature.subarray(32, 64);
      if (BigInt(hex(s)) > HALF_N) throw new Error('the key produced a high-s signature, which the vault refuses');
      const recovery = key.getRecoveryId(r, s, message);
      if (recovery !== 0 && recovery !== 1) throw new Error('could not find the recovery id of a breach signature');
      return { claim: { ...claim }, v: recovery === 0 ? 27 : 28, r: hex(r), s: hex(s) };
    },
  };
}
