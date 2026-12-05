// One writer per data directory, and databases that survive a crash and wait for a busy file.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lockDataDir } from '../src/app/lock.ts';
import { EventStore } from '../src/kernel/events.ts';
import { Ledger } from '../src/ledger/ledger.ts';

const LOCK = new URL('../src/app/lock.ts', import.meta.url).href;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brood-lock-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('lockDataDir', () => {
  it('refuses a second holder, naming the directory, until the first releases', () => {
    const release = lockDataDir(dir);
    expect(() => lockDataDir(dir)).toThrow(`data directory ${dir} is in use`);
    // A refused attempt must not free the lock for the next one.
    expect(() => lockDataDir(dir)).toThrow('in use');
    release();
    const again = lockDataDir(dir);
    release(); // twice is harmless, and does not touch the new holder
    expect(() => lockDataDir(dir)).toThrow('in use');
    again();
  });

  it('creates the directory, and locks each one separately', () => {
    const one = lockDataDir(join(dir, 'a', 'b'));
    const two = lockDataDir(join(dir, 'c'));
    one();
    two();
  });

  it('keeps out another process, and is free again once that process dies without releasing', async () => {
    const code = `const { lockDataDir } = await import(${JSON.stringify(LOCK)});
      lockDataDir(${JSON.stringify(dir)});
      console.log('locked');
      setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await once(child.stdout, 'data');
      expect(() => lockDataDir(dir)).toThrow('in use');
      const gone = once(child, 'exit');
      child.kill('SIGKILL');
      await gone;
      lockDataDir(dir)();
    } finally {
      child.kill('SIGKILL');
    }
  }, 30_000);
});

describe.each([
  ['the event store', (path: string) => new EventStore(path)],
  ['the ledger', (path: string) => new Ledger(path, [])],
])('%s database', (_name, open) => {
  it('is durable and waits for a busy file', () => {
    const exec = vi.spyOn(DatabaseSync.prototype, 'exec');
    open(join(dir, 'x.db'));
    const db = exec.mock.contexts[0] as DatabaseSync;
    const pragma = (name: string) => Object.values(db.prepare(`PRAGMA ${name}`).get()!)[0];
    expect(pragma('busy_timeout')).toBe(5000);
    expect(pragma('synchronous')).toBe(3); // EXTRA
    expect(pragma('fullfsync')).toBe(1);
  });
});
