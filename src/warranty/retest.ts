// Retests of a live, warranted service. A retest reruns the exam's visible cases as of the exam's asOf with
// their expectations, the same params live, and a few fresh accounts taken from recent transactions. Only the
// pinned reruns and determinism can fail it: see retest().
import { isDeepStrictEqual } from 'node:util';
import { type Exam, holds, isStale, within } from '../foundry/examiner.ts';
import { execute, type ServiceSpec } from '../foundry/builder.ts';
import { resolve } from '../foundry/spec.ts';
import { hashOf } from '../kernel/events.ts';
import { type Fetcher, historicalPart, honoursAsOf, paramsFor, SourceError, type SourceId, TimeoutError } from '../sources/fetcher.ts';

/** How long after a failing retest it is confirmed by another. */
export const CONFIRM_DELAY_MS = 60_000;
/** How often a healthy warranted service is retested. */
export const RETEST_INTERVAL_MS = 900_000;
/** Fresh accounts per retest. */
export const FRESH_ACCOUNTS = 2;

const MIRROR = 'https://testnet.mirrornode.hedera.com';
const ACCOUNT = /^0\.0\.\d{1,10}$/;
const TIMEOUT_MS = 10_000;

/** One case of a retest: what it was, how it ended, and the hash of everything it saw and gave. */
export interface CaseResult {
  label: string;
  params: Record<string, string>;
  /** Rerun as of the exam's asOf, with the exam's expectations. */
  pinned: boolean;
  outcome: 'pass' | 'fail' | 'inconclusive';
  /** hashOf({label, params, pinned, documents, outputs}). */
  hash: string;
}

export interface RetestResult {
  outcome: 'pass' | 'fail' | 'inconclusive';
  /** Name cases by number and fields of the public schema only. */
  failures: string[];
  cases: CaseResult[];
  /** '0x' + hashOf({cases: the case hashes, failures}): what the breach signature commits to. */
  evidence: `0x${string}`;
}

export interface RetestOptions {
  /**
   * caseKey of the pinned cases that passed in an earlier retest of this service. A pinned case can fail only
   * if it is here: historical fields do not change, so a case that passed on them before and fails now shows a
   * source that changed what it says about the past. A case not here is inconclusive.
   */
  baseline?: string[];
}

/** Whether the exam has anything to check beyond the schema and determinism. */
export const checksBeyondSchema = (exam: Exam): boolean => exam.rules.length > 0 || (exam.crossChecks ?? []).length > 0;

/**
 * Up to FRESH_ACCOUNTS accounts that paid for recent transactions on testnet, as case params. [] if no
 * visible case takes params, or if the mirror node cannot be read: the retest then runs the visible cases only.
 */
export async function freshParams(exam: Exam, mirrorFetch: typeof fetch): Promise<Record<string, string>[]> {
  if (!exam.visible.some((c) => Object.hasOwn(c.params, 'account'))) return [];
  const known = new Set(exam.visible.map((c) => c.params.account));
  try {
    const res = await mirrorFetch(`${MIRROR}/api/v1/transactions?limit=25&order=desc`, {
      headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { transactions?: { transaction_id?: unknown }[] };
    const out: Record<string, string>[] = [];
    for (const t of Array.isArray(body.transactions) ? body.transactions : []) {
      const payer = typeof t?.transaction_id === 'string' ? t.transaction_id.split(/[-@]/, 1)[0]! : '';
      if (!ACCOUNT.test(payer) || known.has(payer)) continue;
      known.add(payer);
      out.push({ account: payer });
      if (out.length >= FRESH_ACCOUNTS) break;
    }
    return out;
  } catch {
    return [];
  }
}

/** Every document one run was given, sorted, and whether any says stale. */
function recording(f: Fetcher) {
  const seen: [string, unknown][] = [];
  const fetcher: Fetcher = async (source, params) => {
    const document = await f(source, params);
    seen.push([`${source}${JSON.stringify(params)}`, document]);
    return document;
  };
  return {
    fetcher,
    /** Replays what this run was given, cut down to its historical fields: nothing is fetched again. */
    historical: (async (source, params) => {
      const found = seen.find(([key]) => key === `${source}${JSON.stringify(params)}`);
      if (found === undefined) throw new SourceError(`${source} was not asked in the run being replayed`);
      return historicalPart(source, found[1]);
    }) as Fetcher,
    documents: () => [...seen].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    stale: () => seen.some(([, d]) => isStale(d)),
  };
}

const errorOf = (error: unknown): Error => (error instanceof Error ? error : new Error('failed'));
/** What the evidence records of one run: the output, or only the kind of error. */
const shown = (r: Record<string, unknown> | Error): unknown => (r instanceof Error ? { error: r.name } : r);
const sourcesOf = (spec: ServiceSpec): SourceId[] => (spec.kind === 'map' ? [spec.source] : spec.sources);

/**
 * Live data is the buyer's to change: they own the visible accounts and can sway the fresh ones. So only two
 * things fail a retest. A visible case rerun as of the exam's asOf that no longer meets its expectations or
 * rules, or cannot be mapped, where every source the service reads honours asOf, where the service gives the
 * same result on the historical fields alone (historicalPart), and where the case passed on them before
 * (opts.baseline). And different outputs from identical documents. Everything else that is wrong (a live or fresh rule breach or mapping error, a
 * cross-check that disagrees, a pinned mismatch through a source that answers only live, an outage, a stale or
 * drifting document, a run that ran out of time) is inconclusive.
 */
export async function retest(
  spec: ServiceSpec, exam: Exam, fresh: Record<string, string>[], f: Fetcher, opts: RetestOptions = {},
): Promise<RetestResult> {
  const baseline = new Set(opts.baseline ?? []);
  const failures: string[] = [];
  const cases: CaseResult[] = [];
  const asOf = exam.asOf;
  // Whether a pinned mismatch can be the service's fault: every source it reads gives the pinned history.
  const history = asOf !== undefined && sourcesOf(spec).every(honoursAsOf);
  const plan = [
    ...(asOf === undefined ? [] : exam.visible.map((c, i) => ({ params: c.params, expect: c.expect, label: `pinned case ${i + 1}`, pinned: true }))),
    ...exam.visible.map((c, i) => ({ params: c.params, expect: undefined, label: `visible case ${i + 1}`, pinned: false })),
    ...fresh.map((params, i) => ({ params, expect: undefined, label: `fresh case ${i + 1}`, pinned: false })),
  ];
  if (plan.length === 0) failures.push('no case to retest');
  const run = async (params: Record<string, string>, fetcher: Fetcher, pinned: boolean) => {
    try {
      return await execute(spec, params, exam.outputSchema, fetcher, pinned ? { asOf } : {});
    } catch (error) {
      return errorOf(error);
    }
  };

  for (const { params, expect, label, pinned } of plan) {
    let outcome: CaseResult['outcome'] = 'pass';
    const doubt = (m: string) => {
      if (outcome === 'pass') outcome = 'inconclusive';
      failures.push(m);
    };
    const fail = (m: string) => {
      outcome = 'fail';
      failures.push(m);
    };
    let unproven = false;
    /**
     * A breach of the exam's own terms: a fail only where the pinned history is the service's to answer for,
     * and only for a case that has passed on the same historical fields before, so that what changed is the
     * source and not something the service read beside them.
     */
    const breach = (m: string) => {
      if (!(pinned && history)) return doubt(m);
      if (baseline.has(caseKey({ label, params }))) return fail(m);
      failures.push(m);
      if (!unproven) doubt(`${label}: no earlier pass on historical fields to compare with`);
      unproven = true;
      return undefined;
    };
    const first = recording(f);
    const output = await run(params, first.fetcher, pinned);
    const second = recording(f);
    const again = first.stale() || output instanceof SourceError ? output : await run(params, second.fetcher, pinned);
    const documents = first.documents();
    const extra: unknown[] = [];
    let historical: Record<string, unknown> | Error | undefined;
    const judge = async (): Promise<void> => {
      if (first.stale() || second.stale()) return doubt(`${label}: source is stale`);
      if (output instanceof SourceError || again instanceof SourceError) return doubt(`${label}: source unavailable`);
      if (!isDeepStrictEqual(documents, second.documents())) return doubt(`${label}: source answered differently between runs`);
      if (output instanceof TimeoutError || again instanceof TimeoutError) return doubt(`${label}: the code ran out of time`);
      const bothErrors = output instanceof Error && again instanceof Error;
      if (!bothErrors && (output instanceof Error || again instanceof Error || !isDeepStrictEqual(output, again))) {
        return fail(`${label}: not deterministic`);
      }
      if (pinned) {
        // The same run on the historical fields alone must give the same result, or the service reads
        // something the buyer could have changed since asOf.
        historical = await run(params, first.historical, true);
        if (historical instanceof TimeoutError) return doubt(`${label}: the code ran out of time`);
        // A run that never got to judge the code (the sandbox was unavailable) says nothing either way.
        if (historical instanceof SourceError) return doubt(`${label}: the run on historical fields could not finish`);
        const same = historical instanceof Error
          ? output instanceof Error && historical.name === output.name
          : !(output instanceof Error) && isDeepStrictEqual(historical, output);
        if (!same) return doubt(`${label}: reads fields that are not historical`);
      }
      if (output instanceof Error) return breach(`${label}: could not map the request to the output schema`);
      for (const rule of exam.rules) {
        if (!Object.hasOwn(output, rule.field) || !holds(rule, output[rule.field])) breach(`${label}: field ${rule.field} breaks rule ${rule.op}`);
      }
      for (const [field, expected] of Object.entries(expect ?? {})) {
        if (!Object.hasOwn(output, field) || !isDeepStrictEqual(output[field], expected)) breach(`${label}: field ${field} is not as expected`);
      }
      return undefined;
    };
    await judge();
    // Cross-checks only ever doubt: another source disagreeing does not say which one is wrong.
    if (!(output instanceof Error) && !(again instanceof Error) && (outcome as CaseResult['outcome']) !== 'inconclusive') {
      for (const [i, check] of (exam.crossChecks ?? []).entries()) {
        let document: unknown;
        try {
          document = await f(check.source, paramsFor(check.source, params, pinned ? asOf : undefined));
        } catch {
          doubt(`${label}: cross-check ${i + 1} source unavailable`);
          continue;
        }
        extra.push({ crossCheck: i + 1, document });
        if (isStale(document)) {
          doubt(`${label}: cross-check ${i + 1} source is stale`);
          continue;
        }
        let reference: unknown;
        try {
          reference = resolve(document, check.pointer, check.field);
        } catch {
          reference = undefined;
        }
        if (typeof reference !== 'number' || !Number.isFinite(reference)) doubt(`${label}: cross-check ${i + 1} found no number at its pointer`);
        else if (!within(output[check.field] as number, reference, check.tolerancePct)) {
          doubt(`${label}: field ${check.field} is outside the cross-check ${i + 1} tolerance`);
        }
      }
    }
    const hash = hashOf({
      label, params, pinned, documents, crossChecks: extra, outputs: [shown(output), shown(again)],
      ...(historical !== undefined && { historical: shown(historical) }),
    });
    cases.push({ label, params, pinned, outcome, hash });
  }
  const outcome = cases.some((c) => c.outcome === 'fail')
    ? 'fail'
    : cases.length === 0 || cases.some((c) => c.outcome === 'inconclusive') ? 'inconclusive' : 'pass';
  return { outcome, failures, cases, evidence: `0x${hashOf({ cases: cases.map((c) => c.hash), failures })}` };
}

/** Names a case across retests: its label and params. */
export const caseKey = (c: { label: string; params: Record<string, string> }): string => hashOf({ label: c.label, params: c.params });
