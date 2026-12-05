import { PrivateKey } from '@hiero-ledger/sdk';
import { describe, expect, it } from 'vitest';
import { hashOf } from '../src/kernel/events.ts';
import { examinerKeyFrom, signVerdict, type SignedVerdict, verifyVerdict } from '../src/foundry/verdict.ts';

const payload = () => ({
  serviceId: 'svc-1',
  verdict: 'pass' as const,
  inputHash: 'a'.repeat(64),
  outputHash: 'b'.repeat(64),
  hiddenHash: 'f'.repeat(64),
  caseHashes: ['c'.repeat(64), 'd'.repeat(64)],
});
const key = PrivateKey.generateECDSA();
const pub = key.publicKey.toStringDer();

describe('signVerdict and verifyVerdict', () => {
  it('round trips, with the DER or the raw public key expected', () => {
    const v = signVerdict(key, payload());
    expect(v.examinerPublicKey).toBe(pub);
    expect(v.signature).toMatch(/^[0-9a-f]{128}$/);
    expect(verifyVerdict(v, pub)).toBe(true);
    expect(verifyVerdict(v, key.publicKey.toStringRaw())).toBe(true);
  });

  it('signs a reason too', () => {
    const v = signVerdict(key, { ...payload(), verdict: 'inconclusive', reason: 'source_unavailable' });
    expect(verifyVerdict(v, pub)).toBe(true);
  });

  it('is false for any altered field', () => {
    const v = signVerdict(key, payload());
    const altered: SignedVerdict[] = [
      { ...v, payload: { ...v.payload, verdict: 'fail' } },
      { ...v, payload: { ...v.payload, serviceId: 'svc-2' } },
      { ...v, payload: { ...v.payload, inputHash: 'e'.repeat(64) } },
      { ...v, payload: { ...v.payload, outputHash: 'e'.repeat(64) } },
      { ...v, payload: { ...v.payload, reason: 'defective_exam' } },
      { ...v, payload: { ...v.payload, caseHashes: ['c'.repeat(64)] } },
      { ...v, payload: { ...v.payload, caseHashes: ['c'.repeat(64), 'e'.repeat(64)] } },
      { ...v, payload: { ...v.payload, caseHashes: [...v.payload.caseHashes].reverse() } },
      { ...v, payload: { ...v.payload, extra: 1 } as SignedVerdict['payload'] },
      { ...v, payload: { ...v.payload, hiddenHash: 'e'.repeat(64) } },
      { ...v, payload: { ...v.payload, type: 'other' } as unknown as SignedVerdict['payload'] },
      { ...v, signature: (v.signature[0] === '0' ? '1' : '0') + v.signature.slice(1) },
    ];
    for (const a of altered) expect(verifyVerdict(a, pub)).toBe(false);
  });

  it('is false for a signature from another key, even with its key claimed', () => {
    const other = PrivateKey.generateECDSA();
    const v = signVerdict(other, payload());
    expect(verifyVerdict(v, pub)).toBe(false);
    expect(verifyVerdict({ ...v, examinerPublicKey: pub }, pub)).toBe(false);
    expect(verifyVerdict({ ...signVerdict(key, payload()), examinerPublicKey: other.publicKey.toStringDer() }, pub)).toBe(false);
  });

  it('is false, never a throw, for missing or malformed pieces', () => {
    const v = signVerdict(key, payload());
    const bad: [SignedVerdict, string][] = [
      [{ ...v, signature: '' }, pub],
      [{ ...v, signature: 'zz' }, pub],
      [{ ...v, signature: v.signature.slice(2) }, pub],
      [{ ...v, signature: undefined as unknown as string }, pub],
      [{ ...v, examinerPublicKey: 'nope' }, pub],
      [{ ...v, examinerPublicKey: undefined as unknown as string }, pub],
      [{ ...v, payload: undefined as unknown as SignedVerdict['payload'] }, pub],
      [v, 'garbage'],
      [v, ''],
      [null as unknown as SignedVerdict, pub],
      [{ ...v, payload: { ...v.payload, inputHash: 1n as unknown as string } }, pub],
    ];
    for (const [verdict, expected] of bad) expect(verifyVerdict(verdict, expected)).toBe(false);
  });
});

describe('verdict domain and shape', () => {
  it('signs a fixed type and the hidden commitment', () => {
    const v = signVerdict(key, payload());
    expect(v.payload.type).toBe('brood.verdict.v1');
    expect(v.payload.hiddenHash).toBe('f'.repeat(64));
  });

  it('accepts lowercase hex only, for the signature and for either key', () => {
    const v = signVerdict(key, payload());
    expect(verifyVerdict({ ...v, signature: v.signature.toUpperCase() }, pub)).toBe(false);
    expect(verifyVerdict(v, pub.toUpperCase())).toBe(false);
    expect(verifyVerdict({ ...v, examinerPublicKey: pub.toUpperCase() }, pub)).toBe(false);
    expect(verifyVerdict({ ...v, examinerPublicKey: `0x${pub}` }, pub)).toBe(false);
  });

  it('refuses a payload of the wrong shape before hashing, even if it was signed', () => {
    const sign = (p: unknown) => {
      const v = signVerdict(key, payload());
      return { ...v, payload: p as SignedVerdict['payload'], signature: Buffer.from(key.sign(new TextEncoder().encode(hashOf(p)))).toString('hex') };
    };
    const good = { type: 'brood.verdict.v1', ...payload() };
    expect(verifyVerdict(sign(good), pub)).toBe(true);
    for (const bad of [
      { ...good, verdict: 'maybe' }, { ...good, reason: 'because' }, { ...good, caseHashes: [1] },
      { ...good, caseHashes: 'x' }, { ...good, serviceId: 5 }, { ...good, hiddenHash: undefined }, [], 'text',
    ]) expect(verifyVerdict(sign(bad), pub)).toBe(false);
  });
});

describe('examinerKeyFrom', () => {
  it('reads a DER or raw ECDSA key', () => {
    expect(examinerKeyFrom({ EXAMINER_KEY: key.toStringDer() }).publicKey.toStringDer()).toBe(pub);
    expect(examinerKeyFrom({ EXAMINER_KEY: key.toStringRaw() }).publicKey.toStringDer()).toBe(pub);
  });

  it('refuses other DER encodings, ed25519 keys and a 0x prefix', () => {
    const ed = PrivateKey.generateED25519();
    for (const EXAMINER_KEY of [ed.toStringDer(), `0x${key.toStringRaw()}`, key.publicKey.toStringDer(), `${key.toStringDer()}00`]) {
      expect(() => examinerKeyFrom({ EXAMINER_KEY })).toThrow('EXAMINER_KEY is not a valid ECDSA private key');
    }
  });

  it('names only the variable, and never echoes any part of a bad key', () => {
    const garbage = ['hunter2-super-secret-key-material', 'zz'.repeat(40), `0x${'12'.repeat(31)}`, 'a1'.repeat(70), '  '];
    for (const EXAMINER_KEY of garbage) {
      let error: Error | undefined;
      try {
        examinerKeyFrom({ EXAMINER_KEY });
      } catch (e) {
        error = e as Error;
      }
      expect(error?.message).toContain('EXAMINER_KEY');
      expect(error?.cause).toBeUndefined();
      for (const part of [EXAMINER_KEY.trim(), EXAMINER_KEY.slice(0, 8), EXAMINER_KEY.slice(-8)]) {
        if (part.trim().length > 0) expect(`${error?.message}\n${error?.stack}`).not.toContain(part);
      }
    }
  });

  it('refuses a missing key, naming the variable', () => {
    expect(() => examinerKeyFrom({})).toThrow('EXAMINER_KEY');
    expect(() => examinerKeyFrom({ EXAMINER_KEY: '' })).toThrow('EXAMINER_KEY');
  });
});
