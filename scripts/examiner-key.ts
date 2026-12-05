// Creates the examiner's signing key and writes it to .env, so it never has to be copied by hand or pasted
// anywhere. Only the PUBLIC key and the place the key was written are printed: the private key never reaches
// stdout, stderr, a log or a command line.
//
//   pnpm examiner-key [--dir <folder holding .env>]
//
// It refuses to replace an existing EXAMINER_KEY value (replacing it would orphan every verdict signed so far),
// creates .env from .env.example (mode 600) when there is none, touches no other line, replaces the file atomically,
// and warns (without changing it) when an existing .env can be read by other users.
import { randomBytes } from 'node:crypto';
import {
  closeSync, existsSync, fchmodSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { PrivateKey } from '@hiero-ledger/sdk';
import { examinerKeyFrom } from '../src/foundry/verdict.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
/** A line that sets EXAMINER_KEY: optional `export`, then the name, then `=` and the rest. */
const SETS_KEY = /^\s*(?:export\s+)?EXAMINER_KEY\s*=(.*)$/;

export class KeyExists extends Error {
  override name = 'KeyExists';
}

export interface KeyWritten {
  /** The examiner's public key, DER hex: what verdicts are checked against. Safe to print. */
  publicKey: string;
  /** The file the private key was written to. */
  path: string;
  /** Whether the file did not exist before and was created from .env.example. */
  created: boolean;
  /** The mode of an existing file that group or others can read (it is kept, not changed), else undefined. */
  looseMode?: number;
}

/** What touches the disk, replaceable so a test can make a step fail. */
export interface FileOps {
  fsync: (fd: number) => void;
  rename: (from: string, to: string) => void;
}
const REAL: FileOps = { fsync: fsyncSync, rename: renameSync };

/** What a value on the right of `=` holds once quotes and a trailing comment are gone. */
function valueOf(rest: string): string {
  const trimmed = rest.trim();
  const quoted = /^(["'])(.*?)\1/.exec(trimmed);
  if (quoted) return quoted[2]!.trim();
  return trimmed.replace(/\s+#.*$/, '').replace(/^#.*$/, '').trim();
}

/**
 * Replaces the file at path with text without ever leaving it half written: the text goes to a temporary file in
 * the same directory (created mode 600, so the key is never readable by others, even briefly), is synced, given
 * the mode the old file had, and renamed over it. On any failure the temporary file is removed and the old file
 * is untouched.
 */
function replaceFile(path: string, text: string, mode: number, ops: FileOps): void {
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temp, 'wx', 0o600);
    writeFileSync(fd, text);
    ops.fsync(fd);
    fchmodSync(fd, mode);
    closeSync(fd);
    fd = undefined;
    ops.rename(temp, path);
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * Generates a key and puts `EXAMINER_KEY=<64 hex>` into <dir>/.env. An existing empty EXAMINER_KEY line is filled
 * in place; otherwise the line is appended. Every other line stays byte for byte as it was, each with its own
 * line ending. The file is replaced atomically (see replaceFile), so a crash or a full disk cannot lose the keys
 * already in it. An existing file keeps its mode; a loose one is reported in looseMode. Throws KeyExists,
 * writing nothing, if a non-empty value is already set. The private key is never returned.
 */
export function writeExaminerKey(dir: string, ops: FileOps = REAL): KeyWritten {
  const path = join(dir, '.env');
  const existed = existsSync(path);
  const example = join(dir, '.env.example');
  const original = existed ? readFileSync(path, 'utf8') : existsSync(example) ? readFileSync(example, 'utf8') : '';
  // Even indexes are line contents, odd ones the terminator after the line before.
  const parts = original.split(/(\r?\n)/);
  const contents = parts.flatMap((p, i) => (i % 2 === 0 ? [i] : []));
  const setters = contents.filter((i) => SETS_KEY.test(parts[i]!));
  if (setters.some((i) => valueOf(SETS_KEY.exec(parts[i]!)![1]!) !== '')) {
    throw new KeyExists(`${path} already sets EXAMINER_KEY. Nothing was changed: a new key would make every verdict signed so far unverifiable. To rotate on purpose, empty that line yourself first.`);
  }

  const key = PrivateKey.generateECDSA();
  const value = key.toStringRaw();
  examinerKeyFrom({ EXAMINER_KEY: value }); // the form it writes is the form the server accepts
  const line = `EXAMINER_KEY=${value}`;
  if (setters.length > 0) {
    parts[setters.at(-1)!] = line;
  } else {
    // A new line ends like the last line of the file does; the last line gets a terminator first if it has none.
    const eol = [...original.matchAll(/\r?\n/g)].at(-1)?.[0] ?? '\n';
    if (original !== '' && !/\n$/.test(original)) parts.push(eol, '');
    parts[parts.length - 1] = line;
    parts.push(eol, '');
  }
  const text = parts.join('');
  const mode = existed ? statSync(path).mode & 0o777 : 0o600;
  replaceFile(path, text, mode, ops);
  const loose = existed && (mode & 0o077) !== 0;
  return { publicKey: key.publicKey.toStringDer(), path, created: !existed, ...(loose && { looseMode: mode }) };
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { dir: { type: 'string', default: ROOT } } });
    const { publicKey, path, created, looseMode } = writeExaminerKey(values.dir!);
    console.log(`examiner key ${created ? `written to a new ${path} (mode 600, from .env.example)` : `written to ${path}`}`);
    if (looseMode !== undefined) {
      console.error(`warning: ${path} is readable by other users (mode ${looseMode.toString(8)}) and now holds a private key. Its mode was left as it was. Run: chmod 600 ${path}`);
    }
    console.log(`public key (DER hex, safe to share): ${publicKey}`);
    console.log('The private key is only in that file. Keep it out of commands, chats and issues; losing it means a new key and a new public key.');
  } catch (error) {
    console.error(`examiner-key: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
