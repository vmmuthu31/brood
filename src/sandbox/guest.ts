import { getQuickJS, type QuickJSContext, type QuickJSHandle } from 'quickjs-emscripten';
import type { Limits, RunResult } from './run.ts';

// Guest execution. This module runs inside the sandbox worker thread (worker.ts),
// never on the main thread. The in-guest interrupt handler is the fast path for
// deadlines; the host's wall-clock watchdog (run.ts) backs it up for native
// built-ins that never poll the handler.

/** Set when a dispose or context creation failed: the wasm module may be corrupt and the worker must be retired. */
export const health = { poisoned: false };

export type GuestReply = { ok: true; text: string } | Extract<RunResult, { ok: false }>;

const MAX_MESSAGE = 200;

// Runs before the model's code. Everything it needs later (JSON, Promise) is
// captured in a closure and the driver is installed as a non-writable,
// non-configurable global, so the guest cannot forge the output framing by
// reassigning globals. Reply codes: K<json> ok, E<msg> thrown, M memory,
// N no transform, B<reason> bad output.
const PRELUDE = String.raw`(function () {
  'use strict';
  const g = globalThis;
  for (const n of ['fetch', 'process', 'require', 'setTimeout']) {
    if (typeof g[n] !== 'undefined') throw new Error('sandbox setup: forbidden global ' + n);
  }
  const deny = function () { throw new TypeError('code generation is disabled'); };
  const FP = Function.prototype;
  Object.defineProperty(deny, 'prototype', { value: FP });
  for (const proto of [
    FP,
    Object.getPrototypeOf(function* () {}),
    Object.getPrototypeOf(async function () {}),
    Object.getPrototypeOf(async function* () {}),
  ]) {
    Object.defineProperty(proto, 'constructor', { value: deny, writable: false, configurable: false });
  }
  Object.defineProperty(g, 'Function', { value: deny, writable: true, configurable: true });
  for (const name of ['eval', 'Date', 'SharedArrayBuffer', 'Atomics', 'WebAssembly']) {
    try { delete g[name]; } catch (e) {}
  }
  delete Math.random;

  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const PromiseCtor = Promise;

  const classify = function (e) {
    let kind = 'E';
    let msg = 'error';
    try {
      if (e !== null && (typeof e === 'object' || typeof e === 'function')) {
        const name = e.name;
        const m = e.message;
        msg = typeof m === 'string' ? m : 'non-string error message';
        if (name === 'InternalError' && (m === 'out of memory' || m === 'string too long')) kind = 'M';
      } else if (typeof e === 'string') {
        msg = e;
      } else {
        msg = 'non-error value thrown: ' + typeof e;
      }
      msg = msg.slice(0, 400);
    } catch (x) {
      msg = 'unreadable error';
    }
    return kind + msg;
  };

  const run = function (inputText, max) {
    let result;
    try {
      if (typeof transform !== 'function') return 'N';
      result = transform(parse(inputText));
    } catch (e) {
      return classify(e);
    }
    let text;
    try {
      if (result instanceof PromiseCtor) return 'Bpromise';
      text = stringify(result);
    } catch (e) {
      return classify(e)[0] === 'M' ? 'M' : 'Bstringify';
    }
    if (typeof text !== 'string') return 'Bunserialisable';
    if (text.length > max) return 'Btoolarge';
    return 'K' + text;
  };
  Object.defineProperty(g, '__run', { value: run, writable: false, configurable: false, enumerable: false });

  // Freeze everything reachable from the built-ins (prototypes, constructors,
  // Math, JSON, Reflect, iterator prototypes...). globalThis itself stays open
  // so the guest can declare its own functions.
  const seen = new Set([g]);
  const queue = [g];
  while (queue.length) {
    const o = queue.pop();
    const keys = Reflect.ownKeys(o);
    for (const k of keys) {
      const d = Object.getOwnPropertyDescriptor(o, k);
      if (!d) continue;
      for (const v of [d.value, d.get, d.set]) {
        if (v !== null && (typeof v === 'object' || typeof v === 'function') && !seen.has(v)) {
          seen.add(v);
          queue.push(v);
        }
      }
    }
    const p = Object.getPrototypeOf(o);
    if (p !== null && !seen.has(p)) { seen.add(p); queue.push(p); }
    if (o !== g) Object.freeze(o);
  }
})();`;

function sanitise(raw: string): string {
  const cleaned = raw
    .replace(/[^\x20-\x7e]+/g, ' ')
    .replace(/\S*[\\/]\S*/g, '[path]')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, MAX_MESSAGE);
}

const fail = (kind: Extract<RunResult, { ok: false }>['kind'], message: string): Extract<RunResult, { ok: false }> => ({
  ok: false,
  kind,
  message: sanitise(message),
});

function readStringProp(context: QuickJSContext, target: QuickJSHandle, key: string): string | undefined {
  let handle: QuickJSHandle | undefined;
  try {
    handle = context.getProp(target, key);
    return context.typeof(handle) === 'string' ? context.getString(handle) : undefined;
  } catch {
    return undefined;
  } finally {
    try {
      handle?.dispose();
    } catch {
      // already gone
    }
  }
}

// Describe a guest exception without ever calling dump(), which runs guest
// code (JSON.stringify) and disposes the handle behind our back.
function describeThrown(context: QuickJSContext, error: QuickJSHandle): { name: string; message: string } {
  try {
    const t = context.typeof(error);
    if (t === 'string') return { name: '', message: context.getString(error) };
    if (t === 'object' || t === 'function') {
      return {
        name: readStringProp(context, error, 'name') ?? '',
        message: readStringProp(context, error, 'message') ?? 'non-string error message',
      };
    }
    return { name: '', message: `non-error value thrown: ${t}` };
  } catch {
    return { name: '', message: 'unreadable error' };
  }
}

const isMemoryError = (name: string, message: string) =>
  name === 'InternalError' && (message === 'out of memory' || message === 'string too long');

function clamp(n: number, fallback: number): number {
  return Number.isFinite(n) ? Math.max(1, Math.floor(n)) : fallback;
}

export async function executeGuest(code: string, inputText: string, limits: Limits): Promise<GuestReply> {
  if (typeof code !== 'string') return fail('badcode', 'code must be a string');

  const maxOutput = Math.max(0, Math.floor(Number.isFinite(limits.maxOutputBytes) ? limits.maxOutputBytes : 0));
  const deadlineMs = Number.isFinite(limits.deadlineMs) ? Math.max(0, limits.deadlineMs) : 250;

  const QuickJS = await getQuickJS();
  const runtime = QuickJS.newRuntime();
  let context: QuickJSContext | undefined;
  try {
    runtime.setMemoryLimit(clamp(limits.memoryBytes, 8 * 1024 * 1024));
    runtime.setMaxStackSize(clamp(limits.stackBytes, 256 * 1024));
    let interrupted = false;
    const deadline = performance.now() + deadlineMs;
    runtime.setInterruptHandler(() => {
      if (performance.now() >= deadline) interrupted = true;
      return interrupted;
    });
    context = runtime.newContext();

    const evaluate = (source: string, filename: string): { ok: true; value: QuickJSHandle } | { ok: false; result: GuestReply } => {
      const ctx = context!;
      const res = ctx.evalCode(source, filename);
      if ('value' in res) return { ok: true, value: res.value };
      try {
        if (interrupted) return { ok: false, result: fail('timeout', 'deadline exceeded') };
        const { name, message } = describeThrown(ctx, res.error);
        if (interrupted) return { ok: false, result: fail('timeout', 'deadline exceeded') };
        if (isMemoryError(name, message)) return { ok: false, result: fail('memory', 'memory limit exceeded') };
        if (name === 'SyntaxError') return { ok: false, result: fail('badcode', message) };
        return { ok: false, result: fail('error', message) };
      } finally {
        res.error.dispose();
      }
    };

    const prelude = evaluate(PRELUDE, 'guest.js');
    if (!prelude.ok) return prelude.result as GuestReply;
    prelude.value.dispose();

    const user = evaluate(code, 'guest.js');
    if (!user.ok) return user.result as GuestReply;
    user.value.dispose();

    const driver = evaluate(`__run(${JSON.stringify(inputText)}, ${maxOutput})`, 'guest.js');
    if (!driver.ok) return driver.result as GuestReply;
    let reply: string;
    try {
      if (context.typeof(driver.value) !== 'string') return fail('error', 'sandbox protocol violation');
      reply = context.getString(driver.value);
    } finally {
      driver.value.dispose();
    }

    const tag = reply[0];
    const body = reply.slice(1);
    switch (tag) {
      case 'K': {
        return { ok: true, text: body };
      }
      case 'E':
        return fail('error', body);
      case 'M':
        return fail('memory', 'memory limit exceeded');
      case 'N':
        return fail('badcode', 'code must define function transform(inputs)');
      case 'B':
        return fail('badoutput', badOutputMessage(body));
      default:
        return fail('error', 'sandbox protocol violation');
    }
  } finally {
    try {
      context?.dispose();
    } catch {
      health.poisoned = true;
    }
    try {
      runtime.dispose();
    } catch {
      health.poisoned = true;
    }
  }
}

function badOutputMessage(reason: string): string {
  switch (reason) {
    case 'promise':
      return 'transform returned a promise; it must return JSON data synchronously';
    case 'unserialisable':
      return 'transform returned a value JSON cannot represent';
    case 'toolarge':
      return 'output exceeds size cap';
    default:
      return 'output could not be serialised as JSON';
  }
}

