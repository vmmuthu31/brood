import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS, runTransform, sandboxStats, type RunResult } from '../src/sandbox/run.ts';

const T = 20_000;
// For tests of concurrency or state, where a guest must not hit the 250ms default merely because the machine is busy.
const LOOSE = { ...DEFAULT_LIMITS, deadlineMs: 15_000 };
const kindOf = (r: RunResult) => (r.ok ? 'ok' : r.kind);
const wrap = (body: string) => `function transform(inputs) { ${body} }`;
const run = (body: string, inputs: unknown = null) => runTransform(wrap(body), inputs);

describe('sandbox: happy path', () => {
  it('round-trips JSON in and out', async () => {
    const r = await runTransform('function transform(i) { return { sum: i.a + i.b, list: [1, 2, i.s] }; }', { a: 2, b: 3, s: 'x' });
    expect(r).toEqual({ ok: true, output: { sum: 5, list: [1, 2, 'x'] } });
  });

  it('is deterministic: same code and input twice gives identical output', async () => {
    const code = 'function transform(i) { return i.map((x) => x * 2).reverse(); }';
    const a = await runTransform(code, [1, 2, 3]);
    const b = await runTransform(code, [1, 2, 3]);
    expect(a).toEqual(b);
    expect(a).toEqual({ ok: true, output: [6, 4, 2] });
  });

  it('exposes sane defaults', () => {
    expect(DEFAULT_LIMITS).toEqual({ deadlineMs: 250, memoryBytes: 8 * 1024 * 1024, stackBytes: 256 * 1024, maxOutputBytes: 64 * 1024 });
  });

  it('handles undefined inputs as null and rejects unserialisable inputs without throwing', async () => {
    expect(await run('return inputs === null;', undefined)).toEqual({ ok: true, output: true });
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(kindOf(await run('return 1;', cyc))).toBe('error');
    expect(kindOf(await run('return 1;', 10n))).toBe('error');
  });

  it('handles multi-byte output within the byte cap', async () => {
    const r = await runTransform('function transform() { return "\u00e9".repeat(100); }', null);
    expect(r).toEqual({ ok: true, output: '\u00e9'.repeat(100) });
  });
});

describe('sandbox: resource limits', () => {
  it('while(true){} times out within deadline + 200ms', async () => {
    await warm();
    const t0 = performance.now();
    const r = await run('while(true){}');
    const dt = performance.now() - t0;
    expect(kindOf(r)).toBe('timeout');
    expect(dt).toBeLessThan(DEFAULT_LIMITS.deadlineMs + 200);
  }, T);

  it('an infinite loop at top level (outside transform) times out', async () => {
    await warm();
    const t0 = performance.now();
    const r = await runTransform('for(;;){}\nfunction transform(){return 1}', null);
    expect(kindOf(r)).toBe('timeout');
    expect(performance.now() - t0).toBeLessThan(DEFAULT_LIMITS.deadlineMs + 200);
  }, T);

  it('catastrophic regex backtracking times out within deadline + 200ms', async () => {
    await warm();
    const t0 = performance.now();
    const r = await run("return /^(a+)+$/.test('a'.repeat(40) + 'b');");
    expect(kindOf(r)).toBe('timeout');
    expect(performance.now() - t0).toBeLessThan(DEFAULT_LIMITS.deadlineMs + 200);
  }, T);

  it('a guest cannot swallow the interrupt with try/catch', async () => {
    const r = await run('for(;;){ try { while(true){} } catch (e) {} }');
    expect(kindOf(r)).toBe('timeout');
  }, T);

  it('new Array(1e9).fill(0) is memory', async () => {
    expect(kindOf(await run('return new Array(1e9).fill(0).length;'))).toBe('memory');
  }, T);

  it('string doubling is memory', async () => {
    expect(kindOf(await run("let s = 'a'; while (true) { s += s; }"))).toBe('memory');
  }, T);

  it('a guest that catches the OOM error and keeps going is still bounded', async () => {
    const r = await run("const keep = []; for (;;) { try { keep.push(new Array(1e5).fill(1)); } catch (e) {} }");
    expect(['memory', 'timeout']).toContain(kindOf(r));
  }, T);

  it('deep recursion maps to error, not a crash', async () => {
    const r = await run('function f(n) { return f(n + 1) + 1; } return f(0);');
    expect(kindOf(r)).toBe('error');
  }, T);

  it('mutual recursion through getters / toString maps to error or timeout', async () => {
    const r = await run('const o = { get a() { return this.a; } }; return o.a;');
    expect(['error', 'timeout']).toContain(kindOf(r));
  }, T);
});

describe('sandbox: no ambient authority', () => {
  it.each(['fetch', 'process', 'require', 'setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'XMLHttpRequest', 'WebSocket', 'Buffer', 'module', 'exports', 'console', 'print', 'std', 'os', 'scriptArgs', 'WebAssembly', 'SharedArrayBuffer', 'Atomics', 'importScripts'])(
    'typeof %s is undefined',
    async (name) => {
      const r = await run(`return typeof ${name};`);
      expect(r).toEqual({ ok: true, output: 'undefined' });
    },
    T,
  );

  it('Date.now() throws', async () => {
    expect(kindOf(await run('return Date.now();'))).toBe('error');
    expect(kindOf(await run('return new Date().getTime();'))).toBe('error');
    expect(kindOf(await run('return typeof Date;'))).toBe('ok');
  }, 30_000);

  it('Math.random() throws', async () => {
    expect(kindOf(await run('return Math.random();'))).toBe('error');
  });

  it('eval and the Function constructors are unusable by every route', async () => {
    const routes = [
      'return eval("1+1");',
      'return (0, eval)("1+1");',
      'return globalThis.eval("1");',
      'return Function("return 1")();',
      'return new Function("return 1")();',
      'return (function(){}).constructor("return 1")();',
      'return (() => 1).constructor("return 1")();',
      'return Object.getPrototypeOf(function*(){}).constructor("return 1")();',
      'return Object.getPrototypeOf(async function(){}).constructor("return 1")();',
      'return Object.getPrototypeOf(async function*(){}).constructor("return 1")();',
      'return Reflect.getPrototypeOf(Function).constructor("return 1")();',
      'return [].map.constructor("return 1")();',
      'return (class {}).constructor.constructor("return 1")();',
      'return Function.prototype.constructor("return 1")();',
      'return Reflect.construct(Function, ["return 1"])();',
      'return setTimeout.constructor("return 1")();',
    ];
    for (const body of routes) expect(kindOf(await run(body)), body).toBe('error');
  }, T);

  it('dynamic import() cannot load anything', async () => {
    const r = await run('return import("node:fs").then(() => 1);');
    expect(kindOf(r)).not.toBe('ok');
  }, T);

  it('cannot reach the host via globalThis tricks', async () => {
    const r = await run('return Object.getOwnPropertyNames(globalThis).filter((n) => /host|node|process|require|fetch/i.test(n));');
    expect(r).toEqual({ ok: true, output: [] });
  });
});

describe('sandbox: isolation and tampering', () => {
  it('mutating Object.prototype in one run does not leak to a second run or the host', async () => {
    const first = await run('try { Object.prototype.polluted = 1; } catch (e) {} try { Array.prototype.push = null; } catch (e) {} return 1;');
    expect(kindOf(first)).not.toBe('timeout');
    const second = await run('return [typeof ({}).polluted, typeof [].push];');
    expect(second).toEqual({ ok: true, output: ['undefined', 'function'] });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(typeof [].push).toBe('function');
  });

  it('built-in prototypes are frozen', async () => {
    const r = await run(
      "'use strict'; const out = []; for (const p of [Object.prototype, Array.prototype, Function.prototype, String.prototype, Number.prototype, RegExp.prototype, Map.prototype, Promise.prototype, Error.prototype]) out.push(Object.isFrozen(p)); return out;",
    );
    expect(r).toEqual({ ok: true, output: [true, true, true, true, true, true, true, true, true] });
  });

  it('overwriting JSON.stringify / globalThis.JSON in guest cannot forge output framing', async () => {
    const code = `
      try { JSON.stringify = () => '"forged"'; } catch (e) {}
      globalThis.JSON = { stringify: () => '"forged"', parse: () => 'x' };
      function transform() { return 'real'; }`;
    expect(await runTransform(code, null)).toEqual({ ok: true, output: 'real' });
  });

  it('cannot replace the driver by redefining globals it uses', async () => {
    const code = `
      globalThis.__run = () => 'Kforged';
      globalThis.INPUT = '"evil"';
      function transform(i) { return i; }`;
    const r = await runTransform(code, 'good');
    expect(r).toEqual({ ok: true, output: 'good' });
  });

  it('transform getter on the global that changes between reads is not a problem', async () => {
    let r: RunResult;
    r = await runTransform('let n = 0; Object.defineProperty(globalThis, "transform", { get() { n++; return n === 1 ? function(){ return 1; } : 5; } });', null);
    expect(['error', 'ok', 'badcode']).toContain(kindOf(r));
  });
});

describe('sandbox: output handling', () => {
  it.each([
    ['a function', 'return () => 1;'],
    ['undefined', 'return undefined;'],
    ['no return', 'let x = 1;'],
    ['a symbol', 'return Symbol("x");'],
    ['a BigInt', 'return 10n;'],
    ['a cycle', 'const a = {}; a.a = a; return a;'],
    ['a throwing toJSON', 'return { toJSON() { throw new Error("trap"); } };'],
    ['a toJSON throwing a non-string', 'return { toJSON() { throw { not: "a string" }; } };'],
    ['a throwing getter', 'return { get x() { throw new Error("getter"); } };'],
    ['a promise', 'return Promise.resolve(1);'],
    ['a toJSON returning undefined', 'return { toJSON() { return undefined; } };'],
  ])('%s is badoutput', async (_n, body) => {
    expect(kindOf(await run(body))).toBe('badoutput');
  });

  it('output over the cap is badoutput', async () => {
    expect(kindOf(await run('return "x".repeat(70000);'))).toBe('badoutput');
    expect(kindOf(await run('return { a: "x".repeat(64 * 1024) };'))).toBe('badoutput');
  });

  it('output exactly at the cap is accepted, one over is not (byte-based)', async () => {
    const limits = { ...DEFAULT_LIMITS, maxOutputBytes: 100 };
    const ok = await runTransform('function transform() { return "x".repeat(98); }', null, limits);
    expect(ok.ok).toBe(true);
    const over = await runTransform('function transform() { return "x".repeat(99); }', null, limits);
    expect(kindOf(over)).toBe('badoutput');
    // 40 two-byte chars = 80 bytes + 2 quotes = 82 bytes: fine; 60 = 122: over, although only 62 UTF-16 units.
    const multi = await runTransform('function transform() { return "\u00e9".repeat(60); }', null, limits);
    expect(kindOf(multi)).toBe('badoutput');
  });

  it('huge intermediate strings still map to a result', async () => {
    const r = await run("let s = 'x'; for (let i = 0; i < 40; i++) s += s; return s;");
    expect(['memory', 'badoutput', 'error']).toContain(kindOf(r));
  }, T);
});

describe('sandbox: code and errors', () => {
  it('code without transform is badcode', async () => {
    expect(kindOf(await runTransform('const x = 1;', null))).toBe('badcode');
    expect(kindOf(await runTransform('var transform = 5;', null))).toBe('badcode');
    expect(kindOf(await runTransform('', null))).toBe('badcode');
  });

  it('syntax errors are badcode', async () => {
    expect(kindOf(await runTransform('function transform( {', null))).toBe('badcode');
  });

  it('a top-level throw is error', async () => {
    expect(kindOf(await runTransform('throw new Error("boom"); function transform(){}', null))).toBe('error');
  });

  it('thrown values of any shape become an error result', async () => {
    const throwers = [
      'throw "just a string";',
      'throw 42;',
      'throw null;',
      'throw undefined;',
      'throw Symbol("s");',
      'throw 10n;',
      'throw { message: { nested: true } };',
      'throw { get message() { throw new Error("nested"); } };',
      'throw { get message() { while (true) {} } };',
      'throw { toString() { throw 1; } };',
      'const e = new Error("x"); e.message = { toString() { throw 1; } }; throw e;',
      'throw new Proxy({}, { get() { throw new Error("proxy"); } });',
      'throw Object.create(null);',
      'throw () => 1;',
    ];
    for (const body of throwers) {
      const r = await run(body);
      expect(['error', 'timeout'], body).toContain(kindOf(r));
      if (!r.ok) {
        expect(typeof r.message).toBe('string');
        expect(r.message.length).toBeLessThanOrEqual(200);
      }
    }
  }, T);

  it('returns a short sanitised message and keeps the error kind', async () => {
    const r = await run('throw new Error("bad thing happened");');
    expect(r).toEqual({ ok: false, kind: 'error', message: expect.stringContaining('bad thing happened') });
  }, 30_000);

  it('strips anything resembling a host path and caps length at 200', async () => {
    const r = await run('throw new Error("failed at /Users/barfi/Downloads/agenticmarkets/src/x.ts:1 and C:\\\\Windows\\\\System32\\\\a.dll and file:///etc/passwd " + "z".repeat(5000));');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).not.toMatch(/Users|barfi|agenticmarkets|Windows|System32|etc\/passwd|\//);
      expect(r.message.length).toBeLessThanOrEqual(200);
    }
  });

  it('control characters and newlines are removed from messages', async () => {
    const r = await run('throw new Error("a\\nb\\u0000c\\u001bd");');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).not.toMatch(/[\u0000-\u001f]/);
  });

  it('never throws, whatever the arguments', async () => {
    const weird: unknown[] = [undefined, null, 1, {}, [], 10n, Symbol('x')];
    for (const code of weird) {
      const r = await runTransform(code as string, null);
      expect(r.ok).toBe(false);
    }
    const r = await runTransform('function transform(){return 1}', null, { deadlineMs: 0, memoryBytes: 1, stackBytes: 1, maxOutputBytes: 0 });
    expect(typeof r.ok).toBe('boolean');
  });
});

describe('sandbox: handle hygiene', () => {
  it('200 runs leave no handle leak (no dispose error)', async () => {
    for (let i = 0; i < 200; i++) {
      const r = await runTransform('function transform(i) { return { n: i.n * 2, a: [i.n] }; }', { n: i });
      expect(r).toEqual({ ok: true, output: { n: i * 2, a: [i] } });
    }
  }, T);

  it('200 failing runs of mixed kinds leave no handle leak', async () => {
    const bodies = ['throw new Error("x");', 'return undefined;', 'return Promise.resolve(1);', 'throw {};'];
    for (let i = 0; i < 200; i++) {
      const r = await run(bodies[i % bodies.length]!);
      expect(r.ok).toBe(false);
    }
    expect(await run('return 1;')).toEqual({ ok: true, output: 1 });
  }, T);

  it('timeouts and memory kills do not poison later runs', async () => {
    for (let i = 0; i < 5; i++) {
      expect(kindOf(await run('while(true){}'))).toBe('timeout');
      expect(kindOf(await run("let s='a'; for(;;) s+=s;"))).toBe('memory');
    }
    expect(await run('return 7;')).toEqual({ ok: true, output: 7 });
  }, T);
});

// Waits until pred holds, and keeps holding for holdMs (so a spare worker still starting is not missed). The cap is
// above the pool's own worker start timeout (10 s): under load a spare can take seconds to come up, and a worker that
// is starting counts as live but not yet as idle. Returns whether pred held; callers assert on the state themselves.
const settle = async (pred: () => boolean, ms = 15_000, holdMs = 0): Promise<boolean> => {
  const end = Date.now() + ms;
  let since: number | undefined;
  while (Date.now() < end) {
    if (pred()) {
      since ??= Date.now();
      if (Date.now() - since >= holdMs) return true;
    } else since = undefined;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
};

// A spare worker is started in the background after one is retired. A timing assertion that begins while it is still
// starting measures that start-up, not the deadline: wait for an idle worker first (the bound itself is unchanged).
const warm = () => settle(() => sandboxStats().idle >= 1);

describe('sandbox: native built-ins that never poll the interrupt handler', () => {
  const slow: Array<[string, string]> = [
    ['indexOf on a huge array-like', 'return Array.prototype.indexOf.call({ length: 2 ** 53 - 1 }, 1);'],
    ['includes on a huge array-like', 'return Array.prototype.includes.call({ length: 2 ** 53 - 1 }, 1);'],
    ['lastIndexOf on a huge array-like', 'return Array.prototype.lastIndexOf.call({ length: 2 ** 53 - 1 }, 1);'],
    ['join on a huge array-like', 'return Array.prototype.join.call({ length: 2 ** 32 - 1 }, "");'],
    ['reverse on a huge array-like', 'return Array.prototype.reverse.call({ length: 2 ** 53 - 1 });'],
    ['copyWithin on a huge array-like', 'return Array.prototype.copyWithin.call({ length: 2 ** 53 - 1 }, 0, 1);'],
    ['sort on a huge array-like', 'return Array.prototype.sort.call({ length: 2 ** 32 - 1 });'],
    ['BigInt toString', 'return (3n ** 600000n).toString();'],
    ['recursion with try/catch', 'function f() { try { return f(); } catch (e) { return f(); } } return f();'],
    ['recursion with try/finally', 'function f() { try { return f(); } finally { } } return f();'],
  ];

  it.each(slow)('%s is timeout within deadline + 300ms', async (_n, body) => {
    await warm();
    const t0 = performance.now();
    const r = await run(body);
    const dt = performance.now() - t0;
    expect(['timeout', 'memory', 'error', 'badoutput']).toContain(kindOf(r));
    expect(dt).toBeLessThan(DEFAULT_LIMITS.deadlineMs + 300);
  }, T);

  it.each(slow.filter(([n]) => /indexOf on|BigInt|try\/catch/.test(n)))('%s is exactly kind timeout', async (_n, body) => {
    expect(kindOf(await run(body))).toBe('timeout');
  }, T);

  it('keeps the host event loop responsive while a guest blocks natively', async () => {
    let ticks = 0;
    let maxGap = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
      ticks++;
    }, 10);
    try {
      await runTransform(wrap('return Array.prototype.indexOf.call({ length: 2 ** 53 - 1 }, 1);'), null); // warm
      ticks = 0;
      maxGap = 0;
      last = performance.now();
      const results = await Promise.all([
        run('return Array.prototype.indexOf.call({ length: 2 ** 53 - 1 }, 1);'),
        run('return (3n ** 600000n).toString();'),
        run('while(true){}'),
      ]);
      expect(results.map(kindOf)).toEqual(['timeout', 'timeout', 'timeout']);
      expect(ticks).toBeGreaterThanOrEqual(10);
      expect(maxGap).toBeLessThan(150);
    } finally {
      clearInterval(timer);
    }
  }, T);

  it('a timed-out worker is not reused: the next run is clean and thread count does not grow', async () => {
    await run('return 1;');
    await settle(() => sandboxStats().live === sandboxStats().idle);
    const baseline = sandboxStats().live;
    for (let i = 0; i < 6; i++) {
      expect(kindOf(await run('return Array.prototype.indexOf.call({ length: 2 ** 53 - 1 }, 1);'))).toBe('timeout');
      expect(await run('return typeof globalThis.leak;')).toEqual({ ok: true, output: 'undefined' });
    }
    await settle(() => sandboxStats().live <= baseline + 1);
    expect(sandboxStats().live).toBeLessThanOrEqual(baseline + 1);
  }, T);
});

describe('sandbox: worker pool', () => {
  it('concurrent calls do not share a busy worker and all complete', async () => {
    const busy = 'const t = [0]; let n = 0; for (let i = 0; i < 3e5; i++) n += i; return n;';
    // Twelve guests at once on fewer cores than workers: this test is about isolation, not the deadline, so the deadline is loose.
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => runTransform(wrap(`${busy} `.replace('return n;', `return n + ${i};`)), null, LOOSE)),
    );
    results.forEach((r, i) => expect(r).toEqual({ ok: true, output: 44999850000 + i }));
    expect(sandboxStats().live).toBeLessThanOrEqual(8);
  }, T);

  it('state set by one call is invisible to a concurrent call', async () => {
    const rs = await Promise.all(
      Array.from({ length: 6 }, (_, i) => runTransform(`globalThis.mark = ${i}; function transform() { let n = 0; for (let k = 0; k < 2e5; k++) n += k; return [globalThis.mark, n > 0]; }`, null, LOOSE)),
    );
    rs.forEach((r, i) => expect(r).toEqual({ ok: true, output: [i, true] }));
  }, T);

  it('state set by one call is invisible to the next call on a reused worker', async () => {
    await runTransform('globalThis.mark = 1; function transform() { return 1; }', null);
    expect(await run('return typeof globalThis.mark;')).toEqual({ ok: true, output: 'undefined' });
  }, 30_000);

  it('300 runs leave the worker count at or below the idle cap', async () => {
    for (let i = 0; i < 300; i++) expect((await run('return 1;')).ok).toBe(true);
    // Stable, not just momentarily equal: the pool may still be starting a spare, which is live before it is idle.
    expect(await settle(() => sandboxStats().live === sandboxStats().idle, 30_000, 300)).toBe(true);
    const s = sandboxStats();
    expect(s.live).toBe(s.idle);
    expect(s.live).toBeLessThanOrEqual(2);
  }, 60_000);

  it('degenerate limits do not corrupt later runs', async () => {
    const r = await runTransform('function transform(){return 1}', null, { deadlineMs: 0, memoryBytes: 1, stackBytes: 1, maxOutputBytes: 0 });
    expect(typeof r.ok).toBe('boolean');
    expect(await run('return 2;')).toEqual({ ok: true, output: 2 });
  });
});

describe('sandbox: hygiene of the guest environment', () => {
  it('internal script names do not appear in guest stacks', async () => {
    const r = await run('return new Error("x").stack;');
    expect(r.ok).toBe(true);
    if (r.ok) expect(String(r.output)).not.toMatch(/prelude|driver|worker|node_modules|\/Users/);
  });
});
