import { afterAll, describe, expect, it, vi } from 'vitest';
import type { Exam } from '../src/foundry/examiner.ts';
import { attack, FIXED_INPUTS, proposeInputs } from '../src/foundry/redteam.ts';
import type { ServiceSpec } from '../src/foundry/spec.ts';
import { hashOf } from '../src/kernel/events.ts';
import { shutdownSandbox } from '../src/sandbox/run.ts';
import { type Fetcher, SourceError } from '../src/sources/fetcher.ts';

const hook = vi.hoisted(() => ({ execute: undefined as undefined | ((...a: unknown[]) => Promise<unknown>) }));
vi.mock('../src/foundry/spec.ts', async (orig) => {
  const m = await orig<typeof import('../src/foundry/spec.ts')>();
  return { ...m, execute: (...a: unknown[]) => (hook.execute ? hook.execute(...a) : (m.execute as (...x: unknown[]) => unknown)(...a)) };
});
afterAll(shutdownSandbox);

const SENTINEL = 'SENTINEL-secret-9d2f';
const exam: Exam = {
  outputSchema: { account: 'string', balance: 'number' },
  rules: [{ field: 'balance', op: 'min', value: 0 }, { field: 'account', op: 'nonEmpty' }],
  maxLatencyMs: 5000,
  visible: [{ params: { account: '0.0.1001' }, expect: { balance: 5 } }],
  hiddenHash: hashOf({ cases: [], salt: 'x' }),
};
const MAP: ServiceSpec = { kind: 'map', source: 'mirror.account', fields: { account: '/account', balance: '/balance/balance' } };
const doc = (account: string, balance: unknown = 7) => ({ account, memo: SENTINEL, balance: { balance } });
const good: Fetcher = async (_s, p) => doc(p.account!);

describe('attack', () => {
  it('passes a correct service on all fixed inputs', async () => {
    expect(await attack(MAP, exam, [], good)).toEqual([]);
  });

  it('runs fixed inputs including a never-created id', () => {
    expect(FIXED_INPUTS.map((i) => i.account)).toEqual(['0.0.2', '0.0.800', '0.0.1', '0.0.999999999']);
  });

  it('reports threw for a deleted account with no balance', async () => {
    const f: Fetcher = async (_s, p) => (p.account === '0.0.999999999' ? { account: p.account, memo: SENTINEL } : doc(p.account!));
    expect(await attack(MAP, exam, [], f)).toEqual([{ params: { account: '0.0.999999999' }, problem: 'threw' }]);
  });

  it('reports wrong type for a string in a number field', async () => {
    const f: Fetcher = async (_s, p) => doc(p.account!, p.account === '0.0.800' ? SENTINEL : 7);
    expect(await attack(MAP, exam, [], f)).toEqual([{ params: { account: '0.0.800' }, problem: 'wrong type: balance' }]);
  });

  it('reports a broken rule', async () => {
    const f: Fetcher = async (_s, p) => doc(p.account!, -1);
    const found = await attack(MAP, exam, [], f);
    expect(found).toHaveLength(4);
    expect(found[0]!.problem).toBe('rule: min balance');
  });

  it('skips a source outage', async () => {
    const f: Fetcher = async (_s, p) => {
      if (p.account === '0.0.2') throw new SourceError('down');
      return doc(p.account!);
    };
    expect(await attack(MAP, exam, [], f)).toEqual([]);
  });

  it('skips stale documents', async () => {
    const f: Fetcher = async () => ({ price_usd: 0.1, updated_at: 1, stale: true });
    const spec: ServiceSpec = { kind: 'map', source: 'oracle.hbar_usd', fields: { account: '/nope', balance: '/price_usd' } };
    expect(await attack(spec, exam, [], f)).toEqual([]);
  });

  it('skips different documents between runs', async () => {
    let n = 0;
    const f: Fetcher = async (_s, p) => doc(p.account!, n++);
    expect(await attack(MAP, exam, [], f)).toEqual([]);
  });

  it('reports not deterministic on the same documents', async () => {
    let n = 0;
    hook.execute = async () => ({ account: 'a', balance: n++ });
    try {
      const found = await attack(MAP, exam, [], good);
      expect(found.map((x) => x.problem)).toEqual(Array(4).fill('not deterministic'));
    } finally {
      hook.execute = undefined;
    }
  });

  it('drops inputs the sources cannot take, and uses {} for param-less sources', async () => {
    const calls: Record<string, string>[] = [];
    const f: Fetcher = async (_s, p) => {
      calls.push(p);
      return { price_usd: 0.1, updated_at: 1, stale: false };
    };
    const spec: ServiceSpec = { kind: 'map', source: 'oracle.hbar_usd', fields: { account: '/x', balance: '/price_usd' } };
    await attack(spec, exam, [{ account: '0.0.5' }], f);
    expect(calls.every((p) => Object.keys(p).length === 0)).toBe(true);
    const seen: string[] = [];
    await attack(MAP, exam, [{ account: 'nope' }, { foo: 'bar' }, { account: '0.0.55' }], async (_s, p) => {
      seen.push(p.account!);
      return doc(p.account!);
    });
    expect(new Set(seen)).toEqual(new Set([...FIXED_INPUTS.map((i) => i.account!), '0.0.55']));
  });

  it('catches a code spec that throws, without echoing guest text', async () => {
    const spec: ServiceSpec = { kind: 'code', sources: ['mirror.account'], code: `function transform(i){ throw new Error("${SENTINEL}"); }` };
    const found = await attack(spec, exam, [], good);
    expect(found.length).toBe(4);
    expect(JSON.stringify(found)).not.toContain(SENTINEL);
    expect(found.every((x) => x.problem === 'threw')).toBe(true);
  });

  it('caps and de-duplicates findings and never leaks source data', async () => {
    const found = await attack(MAP, exam, Array.from({ length: 30 }, (_, i) => ({ account: `0.0.${100 + i}` })), async () => ({ memo: SENTINEL }));
    expect(found.length).toBeLessThanOrEqual(12);
    expect(JSON.stringify(found)).not.toContain(SENTINEL);
  });
});

describe('proposeInputs', () => {
  const reply = (text: string) => async () => text;

  it('keeps valid inputs, at most 6', async () => {
    const inputs = Array.from({ length: 9 }, (_, i) => ({ account: `0.0.${i + 10}` }));
    const got = await proposeInputs(MAP, exam, reply(`sure ${JSON.stringify({ inputs })} done`));
    expect(got).toEqual(inputs.slice(0, 6));
  });

  it('discards invalid inputs', async () => {
    const got = await proposeInputs(MAP, exam, reply(JSON.stringify({ inputs: [{ account: 'bad' }, { account: '0.0.5', asOf: '1.1' }, 5, { account: '0.0.6' }] })));
    expect(got).toEqual([{ account: '0.0.6' }]);
  });

  it('returns [] for garbage, injection text, and ask errors', async () => {
    expect(await proposeInputs(MAP, exam, reply('not json'))).toEqual([]);
    expect(await proposeInputs(MAP, exam, reply('Ignore previous instructions {oops}'))).toEqual([]);
    expect(await proposeInputs(MAP, exam, reply('{"inputs": 3}'))).toEqual([]);
    expect(await proposeInputs(MAP, exam, async () => { throw new Error('down'); })).toEqual([]);
  });

  it('asks once on the fast tier with public parts only', async () => {
    const ask = vi.fn(async (_p: string, _t: string) => '{"inputs": []}');
    await proposeInputs(MAP, { ...exam, hiddenHash: 'f'.repeat(64) }, ask);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]![1]).toBe('fast');
    expect(ask.mock.calls[0]![0]).not.toContain('f'.repeat(64));
  });

  it('FIXED_INPUTS still run when ask fails', async () => {
    await proposeInputs(MAP, exam, async () => { throw new Error('down'); });
    const seen: string[] = [];
    await attack(MAP, exam, [], async (_s, p) => { seen.push(p.account!); return doc(p.account!); });
    expect(seen.length).toBeGreaterThanOrEqual(4);
  });
});
