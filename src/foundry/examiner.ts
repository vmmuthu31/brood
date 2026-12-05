import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { hashOf } from '../kernel/events.ts';
import {
  type Fetcher, paramsFor, SOURCE_IDS, SourceError, type SourceId, takesParams, TimeoutError,
} from '../sources/fetcher.ts';
import { boundedRecord, execute, FieldName, isOfType, MAX_FIELDS, type ServiceSpec } from './builder.ts';
import { Pointer, requestsFor, resolve } from './spec.ts';

// The schemas refuse unknown keys instead of dropping them, so a parsed value hashes like the raw one.
// Limitation of this stage: expect holds fixed values, so an expectation on live data that changes
// (a balance, the latest transaction, the exchange rate) can fail a correct service. Deferred.

// -0 hashes like 0 but does not compare equal to it, so a commitment could not tell them apart.
const ExpectedNumber = z.number().refine((n) => !Object.is(n, -0), 'negative zero is not allowed');

/** One call of the service, with the output values it must give. */
export const Case = z.strictObject({
  params: boundedRecord(z.string().max(32), z.string().max(64), 0, 4),
  expect: boundedRecord(
    FieldName,
    z.union([z.string().max(512), ExpectedNumber, z.boolean()]),
    0,
    MAX_FIELDS,
  ).optional(),
});
export type Case = z.infer<typeof Case>;

/** What is committed to by Exam.hiddenHash, and revealed only to the examiner. */
export const HiddenCases = z.strictObject({
  cases: z.array(Case).min(1).max(20),
  salt: z.string().min(16).max(128),
});
export type HiddenCases = z.infer<typeof HiddenCases>;

/** What is wrong with expectations that no output of this schema could meet. */
function unmeetable(expect: Case['expect'], schema: Record<string, 'string' | 'number' | 'boolean'>): string[] {
  return Object.entries(expect ?? {}).flatMap(([field, value]) => {
    // An unknown key is not named: in a hidden case it is itself hidden.
    if (!Object.hasOwn(schema, field)) return ['expects a field outside the output schema'];
    return isOfType(value, schema[field]!) ? [] : [`field ${field} is expected with a value it can never have`];
  });
}

const Rule = z.strictObject({
  field: FieldName,
  op: z.enum(['min', 'max', 'nonEmpty']),
  value: z.number().optional(),
});

const DAY_MS = 86_400_000;
export const MAX_ASOF_AGE_MS = 30 * DAY_MS;
/**
 * The mirror node's answer as of a recent time is not final (balances at a timestamp are accurate to about
 * 15 minutes), so a pinned answer could still change: asOf must be at least this old.
 */
export const MIN_ASOF_AGE_MS = 20 * 60_000;
const AS_OF = /^\d{1,10}\.\d{9}$/;

/** Why asOf is not usable, judged against the clock: not seconds.nanos, under 20 minutes old, or over 30 days old. */
function asOfProblem(asOf: string, nowMs: number): string | undefined {
  if (!AS_OF.test(asOf)) return 'asOf must look like 1700000000.000000000';
  const ms = Number(asOf.slice(0, asOf.indexOf('.'))) * 1000;
  if (ms > nowMs) return 'asOf must not be in the future';
  if (ms > nowMs - MIN_ASOF_AGE_MS) return 'asOf must be at least 20 minutes in the past';
  if (ms < nowMs - MAX_ASOF_AGE_MS) return 'asOf must not be older than 30 days';
  return undefined;
}

/** Another source's reading of one number, which the examiner (never the service) fetches and compares. */
const CrossCheck = z.strictObject({
  field: FieldName,
  source: z.enum(SOURCE_IDS),
  pointer: Pointer,
  tolerancePct: z.number().min(0).max(50),
});
export type CrossCheck = z.infer<typeof CrossCheck>;
export const MAX_CROSS_CHECKS = 4;

/** The Exam schema; now is read at parse time so tests can inject a clock. */
export function examSchema(now: () => number = Date.now) {
  return z
    .strictObject({
      outputSchema: boundedRecord(FieldName, z.enum(['string', 'number', 'boolean']), 1, MAX_FIELDS),
      rules: z.array(Rule).max(40),
      // Not below the fetcher's timeout, so a limit cannot be set that a working source misses.
      maxLatencyMs: z.int().min(5000).max(10_000),
      visible: z.array(Case).max(10),
      hiddenHash: z.string().regex(/^[0-9a-f]{64}$/),
      /** Consensus time every source is asked as of: past, and at most 30 days old. */
      asOf: z.string().optional(),
      crossChecks: z.array(CrossCheck).max(MAX_CROSS_CHECKS).optional(),
    })
    .superRefine(({ outputSchema, rules, visible, asOf, crossChecks }, ctx) => {
      visible.forEach(({ expect }, i) => {
        for (const message of unmeetable(expect, outputSchema)) {
          ctx.addIssue({ code: 'custom', path: ['visible', i, 'expect'], message });
        }
      });
      rules.forEach(({ field, op, value }, i) => {
        const type = Object.hasOwn(outputSchema, field) ? outputSchema[field] : undefined;
        const fits = op === 'nonEmpty'
          ? type === 'string' && value === undefined
          : type === 'number' && value !== undefined;
        if (!fits) {
          ctx.addIssue({
            code: 'custom',
            path: ['rules', i],
            message: 'min and max need a number field and a value; nonEmpty needs a string field and no value',
          });
        }
      });
      const problem = asOf === undefined ? undefined : asOfProblem(asOf, now());
      if (problem !== undefined) ctx.addIssue({ code: 'custom', path: ['asOf'], message: problem });
      crossChecks?.forEach(({ field }, i) => {
        if (!Object.hasOwn(outputSchema, field) || outputSchema[field] !== 'number') {
          ctx.addIssue({ code: 'custom', path: ['crossChecks', i, 'field'], message: 'a cross-check needs a number field of the schema' });
        }
      });
    });
}
export const Exam = examSchema();
export type Exam = z.infer<typeof Exam>;

export interface Verdict {
  verdict: 'pass' | 'fail' | 'inconclusive';
  failures: string[];
  /** Why an inconclusive verdict was reached. */
  reason?: 'defective_exam' | 'source_unavailable';
  /** hashOf({case, salt}) per hidden case, in order. Released only with a verdict, once it is computed. */
  caseHashes?: string[];
}

// A rule that cannot be evaluated is a broken rule.
export function holds({ op, value: limit }: Exam['rules'][number], value: unknown): boolean {
  if (op === 'nonEmpty') return typeof value === 'string' && value.length > 0;
  if (typeof value !== 'number' || typeof limit !== 'number') return false;
  return op === 'min' ? value >= limit : op === 'max' && value <= limit;
}

type LabelledCase = Case & { label: string };

/** Every set of one or two sources: the most a service can use. */
const SOURCE_SETS: SourceId[][] = SOURCE_IDS.flatMap((a, i) => [[a], ...SOURCE_IDS.slice(i + 1).map((b) => [a, b])]);

/** Whether one set of sources could be asked for this case, judged by the same projection execute uses. */
function serves(set: SourceId[], params: Case['params'], asOf?: string): boolean {
  try {
    requestsFor(set, params, asOf);
    return true;
  } catch {
    return false;
  }
}

/** Whether source can be asked with the params of this case, projected the way the examiner will. */
function askable(source: SourceId, params: Case['params'], asOf?: string): boolean {
  try {
    return takesParams(source, paramsFor(source, params, asOf));
  } catch {
    return false;
  }
}

/** What makes an exam unable to judge any service: no service could pass it, or a wrong one could. */
function defects(
  visible: LabelledCase[], hidden: LabelledCase[], { outputSchema, rules, asOf, crossChecks }: Exam, nowMs: number,
): string[] {
  const cases = [...visible, ...hidden];
  const found: string[] = [];
  const problem = asOf === undefined ? undefined : asOfProblem(asOf, nowMs);
  if (problem !== undefined) found.push(problem);
  const pinned = problem === undefined ? asOf : undefined;
  // A case never carries asOf: the examiner adds it.
  const carrying = cases.filter(({ params }) => Object.hasOwn(params, 'asOf'));
  for (const { label } of carrying) found.push(`${label}: params carry asOf`);
  const clean = cases.filter((c) => !carrying.includes(c));
  for (const { label, params } of clean) {
    if (!SOURCE_SETS.some((set) => serves(set, params, pinned))) found.push(`${label}: params fit no source`);
  }
  // A service uses at most two sources, so one set of sources has to serve every case.
  if (found.length === 0 && !SOURCE_SETS.some((set) => clean.every((c) => serves(set, c.params, pinned)))) {
    found.push('no one source set takes the params of every case');
  }
  (crossChecks ?? []).forEach(({ source, field }, i) => {
    if (!Object.hasOwn(outputSchema, field) || outputSchema[field] !== 'number') {
      found.push(`cross-check ${i + 1}: needs a number field of the schema`);
    }
    for (const { label, params } of clean) {
      if (!askable(source, params, pinned)) found.push(`${label}: cross-check ${i + 1} cannot be given its params`);
    }
  });
  for (const { label, expect } of hidden) {
    found.push(...unmeetable(expect, outputSchema).map((problem) => `${label}: ${problem}`));
  }
  // An expectation that a public rule forbids could never be met: it would fail any service for free.
  for (const { label, expect } of cases) {
    for (const [field, value] of Object.entries(expect ?? {})) {
      if (rules.some((r) => r.field === field && !holds(r, value))) {
        found.push(`${label}: field ${field} is expected with a value that breaks a rule`);
      }
    }
  }
  cases.forEach(({ label, params, expect }, i) => {
    const earlier = cases.slice(0, i).filter((c) => isDeepStrictEqual(c.params, params));
    for (const [field, value] of Object.entries(expect ?? {})) {
      if (!Object.hasOwn(outputSchema, field)) continue;
      const differs = earlier.some(
        (c) => Object.hasOwn(c.expect ?? {}, field) && !isDeepStrictEqual(c.expect![field], value),
      );
      if (differs) found.push(`${label}: field ${field} differs from an earlier case with the same params`);
    }
  });
  for (const field of Object.keys(outputSchema)) {
    const limits = (op: 'min' | 'max') =>
      rules.flatMap((r) => (r.field === field && r.op === op && r.value !== undefined ? [r.value] : []));
    if (Math.max(...limits('min')) > Math.min(...limits('max'))) {
      found.push(`rules for field ${field} have a minimum above the maximum`);
    }
  }
  // Without an expected value a service that ignores what it is asked could pass.
  if (hidden.every(({ expect }) => Object.keys(expect ?? {}).length === 0)) {
    found.push('no hidden case expects any value');
  }
  return found;
}

/** Whether `got` is within tolerancePct of `reference`. A reference of 0 allows only 0. */
export function within(got: number, reference: number, tolerancePct: number): boolean {
  if (reference === 0) return got === 0;
  // A relative epsilon, so 1.05 against 1 is inside 5 percent despite floating point.
  return (Math.abs(got - reference) / Math.abs(reference)) * 100 <= tolerancePct * (1 + 1e-9) + 1e-12;
}

/** Records every document one run of the service was given, and whether any of them says stale. */
function recording(f: Fetcher): { fetcher: Fetcher; documents: () => unknown[]; stale: () => boolean } {
  const seen: [string, unknown][] = [];
  const fetcher: Fetcher = async (source, params) => {
    const document = await f(source, params);
    seen.push([`${source}${JSON.stringify(params)}`, document]);
    return document;
  };
  return {
    fetcher,
    documents: () => [...seen].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    stale: () => seen.some(([, d]) => isStale(d)),
  };
}

export function isStale(document: unknown): boolean {
  return typeof document === 'object' && document !== null && (document as { stale?: unknown }).stale === true;
}

/**
 * Runs the visible and hidden cases. Any wrong result fails the service; a source outage or a stale or
 * drifting source with nothing wrong is inconclusive, and so is a defective exam with a committed hidden
 * set. Each case runs twice: the same documents with different outputs is "not deterministic", different
 * documents is source drift and inconclusive. The one exception: if one run passed the sandbox's wall-clock
 * deadline and the other succeeded, host load may be the cause, so the case is inconclusive (reason
 * 'source_unavailable') and never a pass. Both runs timing out is a fail. Failure messages name a case by number and may name fields
 * of the public output schema, never a param, a value or a source error, so they carry nothing hidden.
 *
 * An exam that contradicts itself (an expect against a rule or against its own cross-check) is not the
 * service's fault: it is inconclusive. Residual limit: a cross-check on a case with no expect for its
 * field and a meaningless pointer cannot be told from a wrong service here, so the Foundry should check
 * the visible cases against the cross-checks before it accepts a job.
 */
export async function examine(
  spec: ServiceSpec,
  exam: Exam,
  hidden: HiddenCases,
  f: Fetcher,
  opts: { now?: () => number } = {},
): Promise<Verdict> {
  // Only the parsed copy is hashed and run, so what is compared is what was committed to.
  const parsed = HiddenCases.safeParse(hidden);
  if (!parsed.success) return { verdict: 'fail', failures: ['hidden cases are empty or malformed'] };
  if (hashOf(parsed.data) !== exam.hiddenHash) {
    return { verdict: 'fail', failures: ['hidden cases do not match the commitment'] };
  }
  const { cases, salt } = parsed.data;
  // The hashes go out only with a verdict that is already decided. The index makes equal cases differ.
  const done = (verdict: Verdict): Verdict => ({
    ...verdict,
    caseHashes: cases.map((c, index) => hashOf({ case: c, salt, index })),
  });
  const label = (kind: string) => (c: Case, i: number) => ({ ...c, label: `${kind} case ${i + 1}` });
  const visible = exam.visible.map(label('visible'));
  const secret = cases.map(label('hidden'));
  const broken = defects(visible, secret, exam, (opts.now ?? Date.now)());
  if (broken.length > 0) return done({ verdict: 'inconclusive', reason: 'defective_exam', failures: broken });
  const failures: string[] = [];
  let wrong = false;
  let flawed = false; // an exam problem that only a fetched document shows
  const fail = (message: string): void => {
    wrong = true;
    failures.push(message);
  };
  const runOnce = (caseParams: Record<string, string>, fetcher: Fetcher) =>
    execute(spec, caseParams, exam.outputSchema, fetcher, exam.asOf === undefined ? {} : { asOf: exam.asOf });

  for (const { label, params, expect } of [...visible, ...secret]) {
    const first = recording(f);
    const start = performance.now();
    let output: Record<string, unknown> | Error;
    try {
      output = await runOnce(params, first.fetcher);
    } catch (error) {
      output = error instanceof Error ? error : new Error('failed');
    }
    const elapsed = performance.now() - start;
    const second = recording(f);
    let again: Record<string, unknown> | Error;
    // A run that already hit a stale document or an outage needs no second look.
    if (first.stale() || output instanceof SourceError) again = output;
    else {
      try {
        again = await runOnce(params, second.fetcher);
      } catch (error) {
        again = error instanceof Error ? error : new Error('failed');
      }
    }
    if (first.stale() || second.stale()) {
      failures.push(`${label}: source is stale`);
      continue;
    }
    if (output instanceof SourceError || again instanceof SourceError) {
      failures.push(`${label}: source unavailable`);
      continue;
    }
    if (!isDeepStrictEqual(first.documents(), second.documents())) {
      failures.push(`${label}: source answered differently between runs`);
      continue;
    }
    if (output instanceof Error || again instanceof Error) {
      if (output instanceof Error && again instanceof Error) fail(`${label}: could not map the request to the output schema`);
      else if (output instanceof TimeoutError || again instanceof TimeoutError) {
        failures.push(`${label}: the code ran out of time in one of two runs`);
      } else fail(`${label}: not deterministic`);
      continue;
    }
    if (!isDeepStrictEqual(output, again)) {
      fail(`${label}: not deterministic`);
      continue;
    }
    if (elapsed > exam.maxLatencyMs) fail(`${label}: over the latency limit`);

    // The examiner asks the second source itself; the service never sees it.
    const references: ({ reference: number } | { skipped: true })[] = [];
    for (const [i, check] of (exam.crossChecks ?? []).entries()) {
      let document: unknown;
      try {
        document = await f(check.source, paramsFor(check.source, params, exam.asOf));
      } catch {
        failures.push(`${label}: cross-check ${i + 1} source unavailable`);
        references.push({ skipped: true });
        continue;
      }
      if (isStale(document)) {
        failures.push(`${label}: cross-check ${i + 1} source is stale`);
        references.push({ skipped: true });
        continue;
      }
      let reference: unknown;
      try {
        reference = resolve(document, check.pointer, check.field);
      } catch {
        reference = undefined;
      }
      if (typeof reference !== 'number' || !Number.isFinite(reference)) {
        // The exam's own pointer found nothing usable: that says nothing about the service.
        flawed = true;
        failures.push(`${label}: cross-check ${i + 1} found no number at its pointer`);
        references.push({ skipped: true });
      } else references.push({ reference });
    }
    // A case that expects a value its own cross-check rejects contradicts itself, whoever is right.
    const excused = new Set<string>();
    (exam.crossChecks ?? []).forEach((check, i) => {
      const ref = references[i]!;
      const expected = Object.hasOwn(expect ?? {}, check.field) ? expect![check.field] : undefined;
      if ('reference' in ref && typeof expected === 'number' && !within(expected, ref.reference, check.tolerancePct)) {
        flawed = true;
        excused.add(check.field);
        failures.push(`${label}: cross-check ${i + 1} contradicts the case`);
      }
    });

    for (const rule of exam.rules) {
      if (!Object.hasOwn(output, rule.field) || !holds(rule, output[rule.field])) {
        const name = Object.hasOwn(exam.outputSchema, rule.field) ? rule.field : '(not in schema)';
        fail(`${label}: field ${name} breaks rule ${rule.op}`);
      }
    }
    for (const [field, expected] of Object.entries(expect ?? {})) {
      if (excused.has(field)) continue;
      if (!Object.hasOwn(output, field)) fail(`${label}: expects a field the output does not have`);
      else if (!isDeepStrictEqual(output[field], expected)) fail(`${label}: field ${field} is not as expected`);
    }
    (exam.crossChecks ?? []).forEach((check, i) => {
      const ref = references[i]!;
      if (!('reference' in ref) || excused.has(check.field)) return;
      // The schema makes a cross-checked field a number, and execute has checked the output against it.
      if (!within(output[check.field] as number, ref.reference, check.tolerancePct)) {
        fail(`${label}: field ${check.field} is outside the cross-check ${i + 1} tolerance`);
      }
    });
  }
  if (wrong) return done({ verdict: 'fail', failures });
  if (flawed) return done({ verdict: 'inconclusive', reason: 'defective_exam', failures });
  if (failures.length > 0) return done({ verdict: 'inconclusive', reason: 'source_unavailable', failures });
  return done({ verdict: 'pass', failures });
}
