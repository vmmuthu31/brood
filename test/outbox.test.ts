import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NeedsReview, Outbox, ResultNotStored } from '../src/kernel/outbox.ts';

let dir: string;
let path: string;
let outbox: Outbox;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brood-'));
  path = join(dir, 'outbox.db');
  outbox = new Outbox(path);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const rows = () =>
  new DatabaseSync(path)
    .prepare('SELECT key, status, result FROM outbox ORDER BY key')
    .all()
    .map((r) => ({ ...r }));

const notFound = async () => null;
const unused = () => vi.fn(async (): Promise<string | null> => null);

/** Leaves a pending row behind, as a process that died during act would. */
const crash = (key: string) =>
  expect(outbox.run(key, () => Promise.reject(new Error('boom')), notFound)).rejects.toThrow('boom');

describe('Outbox', () => {
  it('opens its connection with power-loss durable settings before creating the table', () => {
    const exec = vi.spyOn(DatabaseSync.prototype, 'exec');
    const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
    try {
      const fresh = new Outbox(join(dir, 'fresh.db'));
      const sql = exec.mock.calls.map(([text]) => text).join(';\n');
      expect(sql.indexOf('PRAGMA synchronous')).toBeGreaterThanOrEqual(0);
      expect(sql.indexOf('PRAGMA fullfsync')).toBeGreaterThanOrEqual(0);
      expect(sql.indexOf('PRAGMA synchronous')).toBeLessThan(sql.indexOf('CREATE TABLE'));
      expect(sql.indexOf('PRAGMA fullfsync')).toBeLessThan(sql.indexOf('CREATE TABLE'));

      // Pragmas are per connection, so ask the one the outbox itself uses.
      void fresh.run('k', async () => 'x', notFound);
      const db = prepare.mock.contexts[0] as DatabaseSync;
      prepare.mockRestore();
      const pragma = (name: string) => ({ ...db.prepare(`PRAGMA ${name}`).get() });
      expect(pragma('synchronous')).toEqual({ synchronous: 3 });
      expect(pragma('fullfsync')).toEqual({ fullfsync: 1 });
      expect(pragma('journal_mode')).toEqual({ journal_mode: 'delete' });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('runs act once for two calls', async () => {
    const act = vi.fn(async () => ({ txId: 'tx1', parts: [1, 'a', true, null] }));
    const recover = vi.fn(notFound);
    const first = await outbox.run('k', act, recover);
    const second = await outbox.run('k', act, recover);
    expect(first).toEqual({ txId: 'tx1', parts: [1, 'a', true, null] });
    expect(second).toEqual(first);
    expect(act).toHaveBeenCalledTimes(1);
    expect(recover).not.toHaveBeenCalled();
  });

  it('returns the stored result to a new instance', async () => {
    await outbox.run('k', async () => 'tx1', notFound);
    const act = vi.fn(async () => 'tx2');
    const recover = unused();
    expect(await new Outbox(path).run('k', act, recover)).toBe('tx1');
    expect(act).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
  });

  it('stores a null result as done', async () => {
    const act = vi.fn(async () => null);
    expect(await outbox.run('k', act, notFound)).toBeNull();
    expect(await outbox.run('k', act, notFound)).toBeNull();
    expect(act).toHaveBeenCalledTimes(1);
  });

  it('keeps keys independent', async () => {
    expect(await outbox.run('a', async () => 'A', notFound)).toBe('A');
    expect(await outbox.run('b', async () => 'B', notFound)).toBe('B');
  });

  it('has the pending row on disk before act runs', async () => {
    let seen: unknown;
    await outbox.run('k', async () => (seen = rows()), notFound).catch(() => {});
    expect(seen).toEqual([{ key: 'k', status: 'pending', result: null }]);
  });

  it('leaves the row pending when act throws', async () => {
    await crash('k');
    expect(rows()).toEqual([{ key: 'k', status: 'pending', result: null }]);
  });

  it('after a crash calls recover, not act', async () => {
    await crash('k');
    const act = vi.fn(async () => 'again');
    const recover = vi.fn(async () => 'found');
    const restarted = new Outbox(path);
    expect(await restarted.run('k', act, recover)).toBe('found');
    expect(await restarted.run('k', act, recover)).toBe('found');
    expect(act).not.toHaveBeenCalled();
    expect(recover).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual([{ key: 'k', status: 'done', result: '"found"' }]);
  });

  it('unrecoverable pending throws NeedsReview and act count stays 1', async () => {
    const act = vi.fn((): Promise<string> => Promise.reject(new Error('boom')));
    await expect(outbox.run('k', act, notFound)).rejects.toThrow('boom');
    await expect(outbox.run('k', act, notFound)).rejects.toThrow(NeedsReview);
    await expect(new Outbox(path).run('k', act, notFound)).rejects.toMatchObject({ name: 'NeedsReview', key: 'k' });
    expect(act).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual([{ key: 'k', status: 'pending', result: null }]);
  });

  it('leaves the row pending when recover throws, and can recover later', async () => {
    await crash('k');
    const act = vi.fn(async () => 'again');
    await expect(outbox.run('k', act, () => Promise.reject(new Error('mirror down')))).rejects.toThrow('mirror down');
    expect(await outbox.run('k', act, async () => 'found')).toBe('found');
    expect(act).not.toHaveBeenCalled();
  });

  it('concurrent calls with one key invoke act once', async () => {
    const act = vi.fn(async () => 'tx1');
    const recover = unused();
    const results = await Promise.all([1, 2, 3].map(() => outbox.run('k', act, recover)));
    expect(results).toEqual(['tx1', 'tx1', 'tx1']);
    expect(act).toHaveBeenCalledTimes(1);
    expect(recover).not.toHaveBeenCalled();
  });

  it('concurrent calls share one failure and one act', async () => {
    const act = vi.fn((): Promise<string> => Promise.reject(new Error('boom')));
    const results = await Promise.allSettled([outbox.run('k', act, notFound), outbox.run('k', act, notFound)]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(act).toHaveBeenCalledTimes(1);
  });

  it('two instances racing on a new key call act at most once', async () => {
    const other = new Outbox(path);
    const done = Promise.withResolvers<string>();
    const act = vi.fn(() => done.promise);
    const first = outbox.run('k', act, notFound);
    const second = other.run('k', act, notFound);
    await expect(second).rejects.toThrow(NeedsReview);
    done.resolve('tx1');
    expect(await first).toBe('tx1');
    expect(act).toHaveBeenCalledTimes(1);
    expect(await other.run('k', act, notFound)).toBe('tx1');
  });

  it('keeps the first stored result when another instance completes the row during act', async () => {
    const done = Promise.withResolvers<string>();
    const first = outbox.run('k', () => done.promise, notFound);
    expect(await new Outbox(path).run('k', async () => 'again', async () => 'recovered')).toBe('recovered');
    done.resolve('late');
    expect(await first).toBe('recovered');
    expect(rows()).toEqual([{ key: 'k', status: 'done', result: '"recovered"' }]);
  });

  it('does not throw NeedsReview if the row completes while recover is looking', async () => {
    const done = Promise.withResolvers<string>();
    const looking = Promise.withResolvers<null>();
    const first = outbox.run('k', () => done.promise, notFound);
    const second = new Outbox(path).run('k', async () => 'again', () => looking.promise);
    done.resolve('tx1');
    await first;
    looking.resolve(null);
    expect(await second).toBe('tx1');
  });

  it('carries the key and result when the result cannot be serialised', async () => {
    const result = { txId: 'tx1', amount: 5n };
    const error: unknown = await outbox.run('k', async () => result, notFound).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ResultNotStored);
    expect(error).toMatchObject({ key: 'k', cause: expect.any(Error) });
    expect((error as ResultNotStored).result).toBe(result);
  });

  it('carries the key and result when the final update fails', async () => {
    new DatabaseSync(path).exec(
      "CREATE TRIGGER full BEFORE UPDATE ON outbox BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    const result = { txId: 'tx1' };
    const act = vi.fn(async () => result);
    const error: unknown = await outbox.run('k', act, notFound).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ResultNotStored);
    expect(error).toMatchObject({ key: 'k', cause: { message: 'disk full' } });
    expect((error as ResultNotStored).result).toBe(result);
    expect(rows()).toEqual([{ key: 'k', status: 'pending', result: null }]);
    await expect(outbox.run('k', act, notFound)).rejects.toThrow(NeedsReview);
    expect(act).toHaveBeenCalledTimes(1);
  });

  it('gives a late owner the stored result even if its own cannot be serialised', async () => {
    const done = Promise.withResolvers<unknown>();
    const first = outbox.run('k', () => done.promise, notFound);
    await new Outbox(path).run('k', async () => 'again', async () => 'recovered');
    done.resolve(1n);
    expect(await first).toBe('recovered');
  });

  it('treats an undefined recovery like null', async () => {
    await crash('k');
    const act = vi.fn(async (): Promise<unknown> => 'again');
    await expect(outbox.run('k', act, async () => undefined)).rejects.toThrow(NeedsReview);
    expect(act).not.toHaveBeenCalled();
    expect(rows()).toEqual([{ key: 'k', status: 'pending', result: null }]);
  });

  it('says the owner may still be running', async () => {
    await crash('k');
    await expect(outbox.run('k', async () => 'again', notFound)).rejects.toThrow(/owner may still be running/);
  });

  const circular: Record<string, unknown> = {};
  circular.self = circular;

  it.each<[string, unknown]>([
    ['bigint', 1n],
    ['nested bigint', { amount: 1n }],
    ['undefined', undefined],
    ['undefined property', { a: undefined }],
    ['NaN', NaN],
    ['negative zero', -0],
    ['Date', new Date(0)],
    ['Map', new Map([['a', 1]])],
    ['sparse array', new Array(1)],
    ['function', () => 1],
    ['toJSON object', { toJSON: () => 'x' }],
    ['cycle', circular],
  ])('refuses a %s result and never runs act again', async (_name, result) => {
    const act = vi.fn(async () => result);
    await expect(outbox.run('k', act, notFound)).rejects.toThrow(/outbox k: result not stored, row left pending/);
    expect(rows()).toEqual([{ key: 'k', status: 'pending', result: null }]);
    await expect(outbox.run('k', act, notFound)).rejects.toThrow(NeedsReview);
    expect(act).toHaveBeenCalledTimes(1);
  });

  it('refuses an unserialisable recovered result and accepts a good one later', async () => {
    await crash('k');
    const act = vi.fn(async (): Promise<unknown> => 'again');
    await expect(outbox.run('k', act, async () => 1n)).rejects.toMatchObject({
      name: 'ResultNotStored',
      key: 'k',
      result: 1n,
    });
    expect(await outbox.run('k', act, async () => '1')).toBe('1');
    expect(act).not.toHaveBeenCalled();
  });
});
