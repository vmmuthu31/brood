import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NewEvent, State } from '../src/domain/types.ts';
import { EventStore, hashOf } from '../src/kernel/events.ts';
import { replay, transition } from '../src/kernel/machine.ts';

let dir: string;
let path: string;
let store: EventStore;
let n: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brood-'));
  path = join(dir, 'events.db');
  store = new EventStore(path);
  n = 0;
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const meta = (id = `e${++n}`) => ({ id, actor: 'kernel', inputHash: 'in', outputHash: 'out', cost: 0n, data: {} });
const to = (state: State, serviceId = 's1') => transition(store, serviceId, state, meta());
const walk = (...states: State[]) => states.forEach((s) => to(s));
const walkToAlive = () => walk('requested', 'quoted', 'building', 'red_team', 'exam', 'bonded', 'alive');
const note = (over: Partial<NewEvent> = {}): NewEvent => ({ ...meta(), serviceId: 's1', type: 'note', ...over });
const stateOf = (serviceId = 's1') => replay(store.all()).get(serviceId);

// The allowed moves, and one legal path from nothing to each state.
const ALLOWED: Record<State, State[]> = {
  requested: ['quoted', 'declined'],
  declined: [],
  quoted: ['building'],
  building: ['red_team', 'failed'],
  red_team: ['exam', 'building'],
  exam: ['bonded', 'building', 'failed'],
  bonded: ['alive', 'refunded'],
  alive: ['quarantined', 'retired'],
  quarantined: ['alive', 'settled', 'retired'],
  settled: ['retired'],
  retired: [],
  failed: ['refunded'],
  refunded: [],
};
const BUILT: State[] = ['requested', 'quoted', 'building'];
const ALIVE: State[] = [...BUILT, 'red_team', 'exam', 'bonded', 'alive'];
const PATHS: Record<State, State[]> = {
  requested: ['requested'],
  declined: ['requested', 'declined'],
  quoted: ['requested', 'quoted'],
  building: BUILT,
  red_team: [...BUILT, 'red_team'],
  exam: [...BUILT, 'red_team', 'exam'],
  bonded: [...BUILT, 'red_team', 'exam', 'bonded'],
  alive: ALIVE,
  quarantined: [...ALIVE, 'quarantined'],
  settled: [...ALIVE, 'quarantined', 'settled'],
  retired: [...ALIVE, 'retired'],
  failed: [...BUILT, 'failed'],
  refunded: [...BUILT, 'failed', 'refunded'],
};
const STATES = Object.keys(ALLOWED) as State[];

class Custom {
  a = 1;
}
const UNSERIALISABLE: [string, unknown][] = [
  ['a Map', new Map([['a', 1]])],
  ['a Set', new Set([1])],
  ['a Date', new Date(0)],
  ['a class instance', new Custom()],
  ['a typed array', new Uint8Array([1])],
  ['NaN', Number.NaN],
  ['Infinity', Number.POSITIVE_INFINITY],
  ['-Infinity', Number.NEGATIVE_INFINITY],
  ['undefined', undefined],
  ['a hole in an array', new Array(1)],
  ['a function', () => 1],
  ['a function property', { f: () => 1 }],
  ['a symbol', Symbol('s')],
  ['a symbol key', { [Symbol('k')]: 1 }],
];

describe('transition', () => {
  it('rejects an illegal move', () => {
    to('requested');
    expect(() => to('alive')).toThrow(/illegal/i);
    expect(store.all()).toHaveLength(1);
    expect(stateOf()).toBe('requested');
  });

  it.each(STATES.filter((s) => s !== 'requested'))('rejects %s for a service with no events', (state) => {
    expect(() => to(state)).toThrow(/illegal/i);
    expect(store.all()).toHaveLength(0);
  });

  it.each(STATES)('allows exactly the listed moves from %s', (from) => {
    for (const next of STATES) {
      const serviceId = `${from}-${next}`;
      for (const step of PATHS[from]) to(step, serviceId);
      if (ALLOWED[from].includes(next)) {
        to(next, serviceId);
        expect(stateOf(serviceId)).toBe(next);
      } else {
        expect(() => to(next, serviceId)).toThrow(/illegal/i);
        expect(stateOf(serviceId)).toBe(from);
      }
    }
  }, 30_000);

  it('records the transition with its metadata', () => {
    transition(store, 's1', 'requested', { ...meta('t1'), cost: 5n, data: { need: 'balance' } });
    expect(store.all()).toEqual([
      { ...meta('t1'), cost: 5n, data: { need: 'balance' }, serviceId: 's1', type: 'transition', to: 'requested' },
    ]);
  });

  it('keeps services independent', () => {
    walk('requested', 'quoted');
    to('requested', 's2');
    expect(replay(store.all())).toEqual(new Map([['s1', 'quoted'], ['s2', 'requested']]));
  });

  it('is not moved by notes', () => {
    to('requested');
    store.append(note({ to: 'alive' }));
    expect(stateOf()).toBe('requested');
    to('quoted');
    expect(stateOf()).toBe('quoted');
  });

  it('throws instead of silently dropping a move whose event id is taken', () => {
    transition(store, 's1', 'requested', meta('same'));
    expect(() => transition(store, 's1', 'quoted', meta('same'))).toThrow(/duplicate/i);
    expect(stateOf()).toBe('requested');
  });
});

describe('EventStore', () => {
  it('ignores a duplicate event id', () => {
    const e = note();
    expect(store.append(e)).toBe(true);
    expect(store.append(e)).toBe(false);
    expect(store.all()).toHaveLength(1);
  });

  it('never overwrites the first event with the same id', () => {
    store.append(note({ id: 'x', cost: 1n }));
    store.append(note({ id: 'x', cost: 2n }));
    expect(store.all()[0].cost).toBe(1n);
  });

  it('replays to the same state after reopening', () => {
    walkToAlive();
    expect(replay(new EventStore(path).all()).get('s1')).toBe('alive');
  });

  it.each([0n, 2n ** 53n + 1n, 2n ** 63n - 1n, 2n ** 63n, 2n ** 200n + 7n])('round-trips cost %s exactly', (cost) => {
    store.append(note({ cost }));
    expect(new EventStore(path).all()[0].cost).toBe(cost);
  });

  it('round-trips a verdict note unchanged', () => {
    const e = note({ data: { verdict: 'fail', failures: ['x'], inputHash: 'a', outputHash: 'b' } });
    store.append(e);
    expect(new EventStore(path).all()).toStrictEqual([e]);
  });

  it('stores bigint inside data as a decimal string without changing its hash', () => {
    const data = { fee: 2n ** 64n };
    store.append(note({ data }));
    const [read] = store.all();
    expect(read.data).toEqual({ fee: '18446744073709551616' });
    expect(hashOf(read.data)).toBe(hashOf(data));
  });

  it.each(UNSERIALISABLE)('refuses %s in data and writes nothing', (_name, value) => {
    expect(() => store.append(note({ data: value }))).toThrow(/cannot serialise/i);
    expect(() => store.append(note({ data: { nested: [value] } }))).toThrow(/cannot serialise/i);
    expect(store.all()).toHaveLength(0);
  });

  it('drops undefined object properties in data', () => {
    store.append(note({ data: { a: 1, b: undefined } }));
    expect(store.all()[0].data).toStrictEqual({ a: 1 });
  });

  it.each([1, 1.5, '1', null, undefined])('refuses non-bigint cost %j and writes nothing', (cost) => {
    expect(() => store.append(note({ cost: cost as unknown as bigint }))).toThrow(/cost must be a bigint/i);
    expect(store.all()).toEqual([]);
  });

  it('filters by service and keeps append order', () => {
    store.append(note({ id: 'z', serviceId: 's1' }));
    store.append(note({ id: 'b', serviceId: 's2' }));
    store.append(note({ id: 'a', serviceId: 's1' }));
    expect(store.all().map((e) => e.id)).toEqual(['z', 'b', 'a']);
    expect(store.all('s1').map((e) => e.id)).toEqual(['z', 'a']);
  });
});

describe('hashOf', () => {
  it('hashes independently of key order', () => {
    expect(hashOf({ a: 1, b: 2n })).toBe(hashOf({ b: 2n, a: 1 }));
  });

  it('sorts keys at every depth', () => {
    expect(hashOf([{ x: { a: 1, b: 2 } }])).toBe(hashOf([{ x: { b: 2, a: 1 } }]));
  });

  it('is the sha256 of the key-sorted JSON with bigint as string', () => {
    // printf '%s' '{"a":1,"b":"2"}' | shasum -a 256
    expect(hashOf({ b: 2n, a: 1 })).toBe('f5906d3905fc68a011de64a969e5dc13e3e32a74bfee234fcf8ecd897a5caaca');
  });

  it.each(UNSERIALISABLE)('throws on %s, at top level and nested', (_name, value) => {
    expect(() => hashOf(value)).toThrow(/cannot serialise/i);
    expect(() => hashOf([value])).toThrow(/cannot serialise/i);
    expect(() => hashOf({ a: [{ b: [value] }] })).toThrow(/cannot serialise/i);
  });

  it('ignores undefined object properties', () => {
    expect(hashOf({ a: 1, b: undefined })).toBe(hashOf({ a: 1 }));
  });

  it('accepts null, booleans, strings, finite numbers and prototype-less objects', () => {
    const bare = Object.assign(Object.create(null) as object, { a: [null, true, 's', -1.5] });
    expect(hashOf(bare)).toBe(hashOf({ a: [null, true, 's', -1.5] }));
  });

  it('distinguishes values and array order', () => {
    expect(hashOf({ a: 1 })).not.toBe(hashOf({ a: 2 }));
    expect(hashOf([1, 2])).not.toBe(hashOf([2, 1]));
  });
});
