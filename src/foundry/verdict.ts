import { PrivateKey, PublicKey } from '@hiero-ledger/sdk';
import { hashOf } from '../kernel/events.ts';
import type { Verdict } from './examiner.ts';

/** Domain separation: a signature over a verdict can never be read as a signature over anything else. */
export const VERDICT_TYPE = 'brood.verdict.v1';

export interface SignedVerdict {
  payload: {
    type: typeof VERDICT_TYPE;
    serviceId: string;
    verdict: Verdict['verdict'];
    reason?: string;
    inputHash: string;
    outputHash: string;
    /** The commitment to the hidden cases, so the verdict is bound to the exam it judged. */
    hiddenHash: string;
    caseHashes: string[];
  };
  /** Hex of the 64-byte ECDSA (secp256k1) signature over the UTF-8 bytes of hashOf(payload). */
  signature: string;
  /** The examiner's public key as DER hex (PublicKey.toStringDer()). Verification also accepts raw hex for the expected key. */
  examinerPublicKey: string;
}

const SIGNATURE = /^[0-9a-f]{128}$/;
const LOWER_HEX = /^[0-9a-f]+$/;
const KEYS = ['type', 'serviceId', 'verdict', 'reason', 'inputHash', 'outputHash', 'hiddenHash', 'caseHashes'];
const toBytes = (hash: string): Uint8Array => new TextEncoder().encode(hash);

export function signVerdict(key: PrivateKey, unsigned: Omit<SignedVerdict['payload'], 'type'>): SignedVerdict {
  const payload: SignedVerdict['payload'] = { type: VERDICT_TYPE, ...unsigned };
  const signature = Buffer.from(key.sign(toBytes(hashOf(payload)))).toString('hex');
  return { payload, signature, examinerPublicKey: key.publicKey.toStringDer() };
}

function ecdsaKey(text: unknown): PublicKey | undefined {
  if (typeof text !== 'string' || !LOWER_HEX.test(text)) return undefined;
  try {
    return PublicKey.fromStringECDSA(text);
  } catch {
    return undefined;
  }
}

function wellFormed(p: unknown): p is SignedVerdict['payload'] {
  if (typeof p !== 'object' || p === null || Array.isArray(p)) return false;
  const o = p as Record<string, unknown>;
  if (Object.keys(o).some((k) => !KEYS.includes(k))) return false;
  const text = (k: string) => typeof o[k] === 'string';
  return o.type === VERDICT_TYPE && text('serviceId') && ['pass', 'fail', 'inconclusive'].includes(o.verdict as string) &&
    (o.reason === undefined || o.reason === 'defective_exam' || o.reason === 'source_unavailable') &&
    text('inputHash') && text('outputHash') && text('hiddenHash') &&
    Array.isArray(o.caseHashes) && o.caseHashes.every((h) => typeof h === 'string');
}

/** True only for a payload signed by the expected key. Never throws: anything malformed is false. */
export function verifyVerdict(v: SignedVerdict, expectedPublicKey: string): boolean {
  try {
    const expected = ecdsaKey(expectedPublicKey);
    const claimed = ecdsaKey(v?.examinerPublicKey);
    if (expected === undefined || claimed === undefined) return false;
    if (expected.toStringRaw() !== claimed.toStringRaw()) return false;
    if (typeof v.signature !== 'string' || !SIGNATURE.test(v.signature)) return false;
    if (!wellFormed(v.payload)) return false;
    return expected.verify(toBytes(hashOf(v.payload)), Buffer.from(v.signature, 'hex'));
  } catch {
    return false;
  }
}

/** What the pipeline and the gateway get: the means to sign and the public key, never the key itself. */
export interface Signer {
  publicKey: string; // DER hex
  sign: (unsigned: Omit<SignedVerdict['payload'], 'type'>) => SignedVerdict;
}

/** The key stays in this closure. */
export function signerFor(key: PrivateKey): Signer {
  const publicKey = key.publicKey.toStringDer();
  return { publicKey, sign: (unsigned) => signVerdict(key, unsigned) };
}

/** The examiner's signing key from EXAMINER_KEY. An error names the variable only, never its value. */
export function examinerKeyFrom(env: Record<string, string | undefined>): PrivateKey {
  const raw = env.EXAMINER_KEY;
  if (raw === undefined || raw === '') throw new Error('EXAMINER_KEY is not set');
  // Raw 32-byte hex, or the secp256k1 DER form (PKCS8 prefix, then the 32 bytes). No other DER, no 0x.
  if (!/^(?:[0-9a-fA-F]{64}|3030020100300706052b8104000a04220420[0-9a-fA-F]{64})$/.test(raw)) throw new Error('EXAMINER_KEY is not a valid ECDSA private key');
  let key: PrivateKey;
  try {
    key = PrivateKey.fromStringECDSA(raw);
  } catch {
    // No cause is attached: its message could quote the value.
    throw new Error('EXAMINER_KEY is not a valid ECDSA private key');
  }
  const publicKey = key.publicKey.toStringRaw();
  for (const name of ['FOUNDRY_KEY', 'BUYER_KEY', 'UNDERWRITER_KEY']) {
    if (publicKeyOf(env[name]) === publicKey) {
      throw new Error(`EXAMINER_KEY must differ from ${name}: the examiner signs with a key of its own`);
    }
  }
  return key;
}

/** The public key of a private key text, or undefined if it holds none: whoever uses it reports that. */
function publicKeyOf(text: string | undefined): string | undefined {
  if (!text) return undefined;
  try {
    return PrivateKey.fromStringECDSA(text).publicKey.toStringRaw();
  } catch {
    return undefined;
  }
}
