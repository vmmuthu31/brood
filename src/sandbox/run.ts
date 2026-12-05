import { Worker } from 'node:worker_threads';

// Runs model-written JavaScript in a QuickJS (WebAssembly) runtime inside a
// worker thread. The guest has no host functions at all: input goes in as JSON
// text and the result comes back as JSON text. Every outcome, including every
// guest failure mode, maps to a RunResult; runTransform never throws.
//
// Deadlines are enforced twice:
//  1. In-guest: a QuickJS interrupt handler (fast path). Its clock starts after
//     the QuickJS runtime has been created, inside the worker, and covers the
//     prelude, the model's code and the driver.
//  2. On the host: a wall-clock watchdog started when the job is posted to the
//     worker. QuickJS never polls the interrupt handler inside long native
//     built-ins (Array.prototype.indexOf on a huge array-like, BigInt toString,
//     ...), so on expiry the host terminates the worker thread and returns
//     kind 'timeout'. The main thread never runs guest code and never blocks.
//
// A worker is reused across sequential calls only after a clean result (every
// call still gets a fresh QuickJS runtime). A worker that timed out, crashed or
// ran out of memory is terminated and never reused. Concurrent calls each get
// their own worker (up to MAX_WORKERS, then they queue).

export interface Limits {
  deadlineMs: number;
  memoryBytes: number;
  stackBytes: number;
  maxOutputBytes: number;
}

export const DEFAULT_LIMITS: Limits = {
  deadlineMs: 250,
  memoryBytes: 8 * 1024 * 1024,
  stackBytes: 256 * 1024,
  maxOutputBytes: 64 * 1024,
};

// 'unavailable' is a host-side failure only (worker would not start, crashed or vanished): it says nothing
// about the code, unlike a guest 'timeout'.
export type RunResult =
  | { ok: true; output: unknown }
  | { ok: false; kind: 'timeout' | 'memory' | 'error' | 'badcode' | 'badoutput' | 'unavailable'; message: string };

type Failure = Extract<RunResult, { ok: false }>;
type GuestReply = { ok: true; text: string } | Failure;

const WATCHDOG_MARGIN_MS = 100;
const SPAWN_TIMEOUT_MS = 10_000;
const MAX_WORKERS = 8;
const MAX_IDLE = 2;
// QuickJS cannot even create a context below this; tiny limits would corrupt the wasm module.
const MIN_MEMORY_BYTES = 256 * 1024;

const failure = (kind: Failure['kind'], message: string): Failure => ({ ok: false, kind, message });

interface Slot {
  worker: Worker;
  dead: boolean;
  onMessage?: (m: { type: string; reply?: GuestReply; poisoned?: boolean }) => void;
  onDead?: (f: Failure) => void;
}

const live = new Set<Slot>();
const idle: Slot[] = [];
const waiters: Array<() => void> = [];

/** Live worker threads, for leak tests and diagnostics. */
export function sandboxStats(): { live: number; idle: number } {
  return { live: live.size, idle: idle.length };
}

/** Terminate idle workers (e.g. at shutdown). */
export async function shutdownSandbox(): Promise<void> {
  closing = true;
  const slots = [...live];
  idle.length = 0;
  await Promise.allSettled(slots.map((s) => s.worker.terminate()));
}

function retire(slot: Slot): void {
  if (!slot.dead) {
    slot.dead = true;
    live.delete(slot);
    const i = idle.indexOf(slot);
    if (i >= 0) idle.splice(i, 1);
    slot.worker.terminate().catch(() => undefined);
  }
  wake();
  ensureWarm();
}

let closing = false;
let warming = false;

// Replace a retired worker in the background so the next call does not pay thread
// start-up and wasm load time.
function ensureWarm(): void {
  if (closing || warming || idle.length > 0 || live.size >= MAX_WORKERS) return;
  warming = true;
  spawn().then(
    (slot) => {
      warming = false;
      if (closing) retire(slot);
      else release(slot);
    },
    () => {
      warming = false;
    },
  );
}

function wake(): void {
  const next = waiters.shift();
  if (next) next();
}

function spawn(): Promise<Slot> {
  return new Promise((resolve, reject) => {
    let slot: Slot | undefined;
    const timer = setTimeout(() => {
      if (slot) retire(slot);
      reject(new Error('worker start timeout'));
    }, SPAWN_TIMEOUT_MS);
    try {
      const worker = new Worker(new URL('./worker.ts', import.meta.url), {
        execArgv: [],
        env: {},
        resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
      });
      worker.unref();
      const s: Slot = { worker, dead: false };
      slot = s;
      live.add(s);
      const died = (f: Failure) => {
        const cb = s.onDead;
        s.onDead = undefined;
        s.onMessage = undefined;
        if (!s.dead) {
          s.dead = true;
          live.delete(s);
          const i = idle.indexOf(s);
          if (i >= 0) idle.splice(i, 1);
          worker.terminate().catch(() => undefined);
        }
        clearTimeout(timer);
        if (cb) cb(f);
        else reject(new Error(f.message));
        wake();
        ensureWarm();
      };
      worker.on('error', (e: Error & { code?: string }) => {
        died(e?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? failure('memory', 'sandbox worker ran out of memory') : failure('unavailable', 'sandbox worker crashed'));
      });
      worker.on('exit', () => died(failure('unavailable', 'sandbox worker exited unexpectedly')));
      worker.on('message', (m: { type: string; reply?: GuestReply; poisoned?: boolean }) => {
        if (m?.type === 'ready') {
          clearTimeout(timer);
          resolve(s);
          return;
        }
        s.onMessage?.(m);
      });
    } catch (e) {
      clearTimeout(timer);
      reject(e instanceof Error ? e : new Error('spawn failed'));
    }
  });
}

async function acquire(): Promise<Slot> {
  closing = false;
  for (;;) {
    const s = idle.pop();
    if (s && !s.dead) return s;
    if (live.size < MAX_WORKERS) return spawn();
    await new Promise<void>((r) => waiters.push(r));
  }
}

function release(slot: Slot): void {
  slot.onMessage = undefined;
  slot.onDead = undefined;
  if (slot.dead) return;
  if (idle.length >= MAX_IDLE) {
    retire(slot);
    return;
  }
  idle.push(slot);
  wake();
}

let nextId = 1;

function dispatch(slot: Slot, code: string, inputText: string, limits: Limits): Promise<GuestReply> {
  return new Promise((resolve) => {
    const id = nextId++;
    let settled = false;
    const settle = (r: GuestReply, reusable: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      if (reusable) release(slot);
      else {
        slot.onMessage = undefined;
        slot.onDead = undefined;
        retire(slot);
      }
      resolve(r);
    };
    const watchdog = setTimeout(
      () => settle(failure('timeout', 'deadline exceeded'), false),
      limits.deadlineMs + WATCHDOG_MARGIN_MS,
    );
    slot.onMessage = (m) => {
      if (m.type === 'result' && m.reply) settle(m.reply, !m.poisoned);
    };
    slot.onDead = (f) => settle(f, false);
    try {
      slot.worker.postMessage({ type: 'job', id, code, inputText, limits });
    } catch {
      settle(failure('unavailable', 'sandbox failure'), false);
    }
  });
}

function normalise(limits: Limits): Limits {
  const n = (v: number, d: number, min: number) => (Number.isFinite(v) ? Math.max(min, Math.floor(v)) : d);
  return {
    deadlineMs: n(limits.deadlineMs, DEFAULT_LIMITS.deadlineMs, 0),
    memoryBytes: n(limits.memoryBytes, DEFAULT_LIMITS.memoryBytes, MIN_MEMORY_BYTES),
    stackBytes: n(limits.stackBytes, DEFAULT_LIMITS.stackBytes, 16 * 1024),
    maxOutputBytes: n(limits.maxOutputBytes, 0, 0),
  };
}

async function execute(code: string, inputs: unknown, rawLimits: Limits): Promise<RunResult> {
  if (typeof code !== 'string') return failure('badcode', 'code must be a string');
  let inputText: string | undefined;
  try {
    inputText = JSON.stringify(inputs === undefined ? null : inputs);
  } catch {
    return failure('error', 'inputs are not JSON-serialisable');
  }
  if (typeof inputText !== 'string') return failure('error', 'inputs are not JSON-serialisable');
  const limits = normalise(rawLimits);

  let slot: Slot;
  try {
    slot = await acquire();
  } catch {
    return failure('unavailable', 'sandbox worker could not start');
  }
  const reply = await dispatch(slot, code, inputText, limits);
  if (!reply.ok) return reply;
  // Size cap is checked on the raw text before any parsing on the host.
  if (Buffer.byteLength(reply.text, 'utf8') > limits.maxOutputBytes) return failure('badoutput', 'output exceeds size cap');
  try {
    return { ok: true, output: JSON.parse(reply.text) as unknown };
  } catch {
    return failure('badoutput', 'output is not valid JSON');
  }
}

export async function runTransform(code: string, inputs: unknown, limits: Limits = DEFAULT_LIMITS): Promise<RunResult> {
  try {
    return await execute(code, inputs, limits ?? DEFAULT_LIMITS);
  } catch {
    return failure('unavailable', 'sandbox failure');
  }
}
