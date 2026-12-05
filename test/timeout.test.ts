// A sandbox deadline is wall-clock time, so host load can end one of two identical runs. These tests drive
// the runs by hand: nothing here depends on real timing, except an endless loop that can only time out.
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { type Exam, examine } from '../src/foundry/examiner.ts';
import { attack } from '../src/foundry/redteam.ts';
import { execute, type ServiceSpec } from '../src/foundry/spec.ts';
import { hashOf } from '../src/kernel/events.ts';
import { shutdownSandbox } from '../src/sandbox/run.ts';
import { type Fetcher, MappingError, TimeoutError } from '../src/sources/fetcher.ts';

const hook = vi.hoisted(() => ({ execute: undefined as undefined | (() => Promise<unknown>) }));
vi.mock('../src/foundry/spec.ts', async (orig) => {
  const m = await orig<typeof import('../src/foundry/spec.ts')>();
  return { ...m, execute: (...a: unknown[]) => (hook.execute ? hook.execute() : (m.execute as (...x: unknown[]) => unknown)(...a)) };
});
afterEach(() => {
  hook.execute = undefined;
});
afterAll(shutdownSandbox);

const SCHEMA: Exam['outputSchema'] = { balance: 'number' };
const SPEC: ServiceSpec = { kind: 'map', source: 'mirror.account', fields: { balance: '/balance' } };
const hidden = { cases: [{ params: { account: '0.0.5' }, expect: { balance: 7 } }], salt: 'salt-0123456789abcdef' };
const exam: Exam = { outputSchema: SCHEMA, rules: [], maxLatencyMs: 5000, visible: [], hiddenHash: hashOf(hidden) };
const f: Fetcher = async () => ({ balance: 7 });

const OK = { balance: 7 };
const SLOW = new TimeoutError('the code ran out of time');
const BROKEN = new MappingError('the code failed');

/** Runs end in this order, over and over: a value is returned, an Error is thrown. */
function runs(...outcomes: unknown[]): void {
  let n = 0;
  hook.execute = async () => {
    const outcome = outcomes[n++ % outcomes.length];
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
}

describe('execute', () => {
  const code = (body: string): ServiceSpec => ({
    kind: 'code', sources: ['mirror.account'], code: `function transform() { ${body} }`,
  });
  const run = (body: string, deadlineMs: number) =>
    execute(code(body), { account: '0.0.5' }, SCHEMA, f, {
      limits: { deadlineMs, memoryBytes: 8 * 1024 * 1024, stackBytes: 256 * 1024, maxOutputBytes: 1024 },
    });

  it('throws TimeoutError, a MappingError, for a sandbox timeout only', async () => {
    const slow = await run('while (true) {}', 50).catch((e: unknown) => e);
    expect(slow).toBeInstanceOf(TimeoutError);
    expect(slow).toBeInstanceOf(MappingError);
    const broken = await run('throw new Error("no");', 10_000).catch((e: unknown) => e);
    expect(broken).toBeInstanceOf(MappingError);
    expect(broken).not.toBeInstanceOf(TimeoutError);
  });
});

describe('examiner and a sandbox timeout', () => {
  const judge = () => examine(SPEC, exam, hidden, f);

  it.each([
    ['the first run', [SLOW, OK]],
    ['the second run', [OK, SLOW]],
  ])('is inconclusive when only %s timed out', async (_name, outcomes) => {
    runs(...outcomes);
    const verdict = await judge();
    expect(verdict).toMatchObject({ verdict: 'inconclusive', reason: 'source_unavailable' });
    expect(verdict.failures).toEqual(['hidden case 1: the code ran out of time in one of two runs']);
  });

  it('never passes on a one-sided timeout, even when the other output is wrong', async () => {
    runs({ balance: 8 }, SLOW);
    expect((await judge()).verdict).toBe('inconclusive');
  });

  it('still fails on another case that is wrong', async () => {
    const two = { ...hidden, cases: [...hidden.cases, ...hidden.cases] };
    runs(OK, SLOW, { balance: 8 }, { balance: 8 });
    expect((await examine(SPEC, { ...exam, hiddenHash: hashOf(two) }, two, f)).verdict).toBe('fail');
  });

  it('fails when both runs time out', async () => {
    runs(SLOW, SLOW);
    expect(await judge()).toMatchObject({
      verdict: 'fail', failures: ['hidden case 1: could not map the request to the output schema'],
    });
  });

  it.each([
    ['one run failed otherwise', [OK, BROKEN]],
    ['the outputs differ', [OK, { balance: 8 }]],
  ])('still calls it not deterministic when %s', async (_name, outcomes) => {
    runs(...outcomes);
    expect(await judge()).toMatchObject({ verdict: 'fail', failures: ['hidden case 1: not deterministic'] });
  });
});

describe('Red Team and a sandbox timeout', () => {
  const found = async (...outcomes: unknown[]) => {
    runs(...outcomes);
    return (await attack(SPEC, exam, [], f)).map((x) => x.problem);
  };

  it('has no finding for a one-sided timeout, on either run', async () => {
    expect(await found(SLOW, OK)).toEqual([]);
    expect(await found(OK, SLOW)).toEqual([]);
  });

  it('reports threw when both runs time out', async () => {
    expect(await found(SLOW, SLOW)).toEqual(Array(4).fill('threw'));
  });

  it('still reports other one-sided differences as not deterministic', async () => {
    expect(await found(OK, BROKEN)).toEqual(Array(4).fill('not deterministic'));
    expect(await found(BROKEN, OK)).toEqual(Array(4).fill('not deterministic'));
  });
});
