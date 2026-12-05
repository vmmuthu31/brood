import { execFile } from 'node:child_process';
import {
  chmodSync, fsyncSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { PrivateKey } from '@hiero-ledger/sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { examinerKeyFrom } from '../src/foundry/verdict.ts';
import { type FileOps, KeyExists, writeExaminerKey } from '../scripts/examiner-key.ts';

// Only temporary directories: the real .env is never read or written.
const SCRIPT = new URL('../scripts/examiner-key.ts', import.meta.url).pathname;
const EXAMPLE = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'examiner-key-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const keyIn = (text: string): string => /^EXAMINER_KEY=(.*)$/m.exec(text)![1]!;

describe('the examiner key is not a paying key', () => {
  const key = PrivateKey.generateECDSA();
  const raw = key.toStringRaw();

  it.each([
    ['FOUNDRY_KEY', raw],
    ['FOUNDRY_KEY', `0x${raw.toUpperCase()}`],
    ['BUYER_KEY', key.toStringDer()],
  ])('is refused when %s is the same key, naming the variables only', (name, value) => {
    let message = '';
    try {
      examinerKeyFrom({ EXAMINER_KEY: raw, [name]: value });
    } catch (error) {
      message = `${(error as Error).message}\n${(error as Error).stack}`;
      expect((error as Error).cause).toBeUndefined();
    }
    expect(message).toContain(`EXAMINER_KEY must differ from ${name}`);
    expect(message.toLowerCase()).not.toContain(raw.toLowerCase());
  });

  it('is accepted next to other keys, or ones that are not keys', () => {
    const other = PrivateKey.generateECDSA().toStringRaw();
    const env = { EXAMINER_KEY: raw, FOUNDRY_KEY: other, BUYER_KEY: 'not-a-key' };
    expect(examinerKeyFrom(env).toStringRaw()).toBe(raw);
  });
});

describe('writeExaminerKey', () => {
  it('creates .env from .env.example with mode 600, filling the empty EXAMINER_KEY line in place', () => {
    writeFileSync(join(dir, '.env.example'), EXAMPLE);
    const result = writeExaminerKey(dir);
    const text = readFileSync(join(dir, '.env'), 'utf8');
    expect(result.created).toBe(true);
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o600);
    // the same file with that one line filled in
    expect(text.replace(/^EXAMINER_KEY=.*$/m, 'EXAMINER_KEY=')).toBe(EXAMPLE);
    expect(text.match(/^EXAMINER_KEY=/gm)).toHaveLength(1);
  });

  it('writes the form the server accepts, and the public key it returns is that key\'s', () => {
    const { publicKey } = writeExaminerKey(dir);
    const written = keyIn(readFileSync(join(dir, '.env'), 'utf8'));
    expect(written).toMatch(/^[0-9a-f]{64}$/);
    expect(examinerKeyFrom({ EXAMINER_KEY: written }).publicKey.toStringDer()).toBe(publicKey);
    expect(PrivateKey.fromStringECDSA(written).publicKey.toStringDer()).toBe(publicKey);
  });

  it('creates the file with just the key when there is no .env.example either', () => {
    writeExaminerKey(dir);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toMatch(/^EXAMINER_KEY=[0-9a-f]{64}\n$/);
  });

  it('leaves every other line of an existing .env as it was, appends, and does not change its mode', () => {
    const before = '# mine\nFOUNDRY_ID=0.0.1\nFOUNDRY_KEY=abc # not a real key\n\nTOPIC_ID=0.0.9'; // no final newline
    writeFileSync(join(dir, '.env'), before);
    chmodSync(join(dir, '.env'), 0o640);
    const { created } = writeExaminerKey(dir);
    const after = readFileSync(join(dir, '.env'), 'utf8');
    expect(created).toBe(false);
    expect(after.startsWith(`${before}\nEXAMINER_KEY=`)).toBe(true);
    expect(after.split('\n').slice(0, 5)).toEqual(before.split('\n'));
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o640);
  });

  it('fills an empty EXAMINER_KEY line of an existing .env in place and keeps CRLF line endings', () => {
    writeFileSync(join(dir, '.env'), 'A=1\r\nEXAMINER_KEY=\r\nB=2\r\n');
    writeExaminerKey(dir);
    const lines = readFileSync(join(dir, '.env'), 'utf8').split('\r\n');
    expect(lines[0]).toBe('A=1');
    expect(lines[1]).toMatch(/^EXAMINER_KEY=[0-9a-f]{64}$/);
    expect(lines.slice(2)).toEqual(['B=2', '']);
  });

  it('keeps each line\'s own ending when they are mixed', () => {
    writeFileSync(join(dir, '.env'), 'A=1\r\nEXAMINER_KEY=\nB=2\r\nC=3\n');
    writeExaminerKey(dir);
    const text = readFileSync(join(dir, '.env'), 'utf8');
    expect(text.replace(/EXAMINER_KEY=[0-9a-f]{64}/, 'EXAMINER_KEY=')).toBe('A=1\r\nEXAMINER_KEY=\nB=2\r\nC=3\n');
  });

  it('appends with the ending of the last line', () => {
    writeFileSync(join(dir, '.env'), 'A=1\r\nB=2\r\n');
    writeExaminerKey(dir);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toMatch(/^A=1\r\nB=2\r\nEXAMINER_KEY=[0-9a-f]{64}\r\n$/);
  });

  describe.each<[string, FileOps]>([
    ['fsync fails (disk full)', { fsync: () => { throw new Error('ENOSPC'); }, rename: renameSync }],
    ['rename fails', { fsync: fsyncSync, rename: () => { throw new Error('EXDEV'); } }],
  ])('when %s', (_name, ops) => {
    it('leaves the original .env byte for byte, and no temporary file with a key in it', () => {
      const before = 'FOUNDRY_ID=0.0.1\nFOUNDRY_KEY=secret-one\nBUYER_KEY=secret-two\nEXAMINER_KEY=\n';
      writeFileSync(join(dir, '.env'), before);
      expect(() => writeExaminerKey(dir, ops)).toThrow();
      expect(readFileSync(join(dir, '.env'), 'utf8')).toBe(before);
      expect(readdirSync(dir)).toEqual(['.env']);
    });

    it('leaves nothing behind when the file is being created', () => {
      expect(() => writeExaminerKey(dir, ops)).toThrow();
      expect(readdirSync(dir)).toEqual([]);
    });
  });

  it('the result keeps the old mode (the temporary file only takes it just before the rename)', () => {
    writeFileSync(join(dir, '.env'), 'A=1\n');
    chmodSync(join(dir, '.env'), 0o644);
    let tempMode = 0;
    writeExaminerKey(dir, {
      fsync: fsyncSync,
      rename: (from, to) => {
        tempMode = statSync(from).mode & 0o777;
        renameSync(from, to);
      },
    });
    // the mode is applied to the temporary file just before the rename: the old one (644), never wider
    expect(tempMode).toBe(0o644);
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o644);
  });

  it('reports a group or world readable existing file, and keeps its mode', () => {
    writeFileSync(join(dir, '.env'), 'A=1\n');
    chmodSync(join(dir, '.env'), 0o644);
    expect(writeExaminerKey(dir).looseMode).toBe(0o644);
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o644);
  });

  it.each([0o600, 0o400])('does not report a file of mode %o', (mode) => {
    writeFileSync(join(dir, '.env'), 'A=1\n');
    chmodSync(join(dir, '.env'), mode);
    expect(writeExaminerKey(dir).looseMode).toBeUndefined();
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(mode);
  });

  it.each([
    ['plain', 'EXAMINER_KEY=abc'],
    ['quoted', 'EXAMINER_KEY="abc"'],
    ['exported, with spaces', 'export EXAMINER_KEY = abc'],
    ['after an empty one', 'EXAMINER_KEY=\nEXAMINER_KEY=abc'],
  ])('refuses to replace an existing value (%s), changes nothing and does not print it', (_name, line) => {
    const before = `A=1\n${line}\nB=2\n`;
    writeFileSync(join(dir, '.env'), before);
    const error = (() => {
      try {
        writeExaminerKey(dir);
      } catch (e) {
        return e;
      }
    })();
    expect(error).toBeInstanceOf(KeyExists);
    expect((error as Error).message).not.toContain('abc');
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe(before);
  });

  it('treats a commented or empty-quoted EXAMINER_KEY as not set', () => {
    writeFileSync(join(dir, '.env'), '# EXAMINER_KEY=abc\nEXAMINER_KEY=""\n');
    writeExaminerKey(dir);
    const text = readFileSync(join(dir, '.env'), 'utf8');
    expect(text.startsWith('# EXAMINER_KEY=abc\nEXAMINER_KEY=')).toBe(true);
    expect(keyIn(text)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('makes a different key every time', () => {
    const other = mkdtempSync(join(tmpdir(), 'examiner-key-'));
    try {
      expect(writeExaminerKey(dir).publicKey).not.toBe(writeExaminerKey(other).publicKey);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});

describe('pnpm examiner-key as a command', () => {
  const run = (...args: string[]) =>
    promisify(execFile)(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH } }).then(
      (r) => ({ code: 0, ...r }),
      (e: { code: number; stdout: string; stderr: string }) => e,
    );

  it('prints the public key and where the key went, and no part of the private key', async () => {
    mkdirSync(join(dir, 'x'));
    const out = await run('--dir', join(dir, 'x'));
    const key = keyIn(readFileSync(join(dir, 'x', '.env'), 'utf8'));
    const shown = `${out.stdout}${out.stderr}`;
    expect(out.code).toBe(0);
    expect(shown).toContain(PrivateKey.fromStringECDSA(key).publicKey.toStringDer());
    expect(shown).toContain(join(dir, 'x', '.env'));
    // no part: not the key, not any 16-hex-digit window of it, not its DER form
    for (let i = 0; i + 16 <= key.length; i++) expect(shown).not.toContain(key.slice(i, i + 16));
    expect(shown).not.toContain(PrivateKey.fromStringECDSA(key).toStringDer().slice(-40));
    expect(statSync(join(dir, 'x', '.env')).mode & 0o777).toBe(0o600);
  }, 30_000);

  it('warns on stderr, with the path and the chmod command and no value, about a loose existing .env', async () => {
    writeFileSync(join(dir, '.env'), 'FOUNDRY_KEY=secret-one\n');
    chmodSync(join(dir, '.env'), 0o644);
    const out = await run('--dir', dir);
    const key = keyIn(readFileSync(join(dir, '.env'), 'utf8'));
    expect(out.code).toBe(0);
    expect(out.stderr).toContain(`chmod 600 ${join(dir, '.env')}`);
    expect(out.stderr).toContain('644');
    expect(`${out.stdout}${out.stderr}`).not.toContain('secret-one');
    expect(`${out.stdout}${out.stderr}`).not.toContain(key.slice(0, 16));
    expect(out.stdout).not.toContain('warning');
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o644);
  }, 30_000);

  it('does not warn about a file it created', async () => {
    const out = await run('--dir', dir);
    expect(out.stderr).toBe('');
  }, 30_000);

  it('refuses a second time with exit 1, saying so without the key, and changes nothing', async () => {
    await run('--dir', dir);
    const before = readFileSync(join(dir, '.env'), 'utf8');
    const key = keyIn(before);
    const out = await run('--dir', dir);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain('already sets EXAMINER_KEY');
    expect(`${out.stdout}${out.stderr}`).not.toContain(key.slice(0, 16));
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe(before);
  }, 60_000);
});
