import { z } from 'zod';
import { DEFAULT_LIMITS, type Limits, runTransform } from '../sandbox/run.ts';
import {
  type Fetcher, MappingError, paramsFor, ParamError, SOURCE_IDS, SourceError, type SourceId, takesParams, TimeoutError,
} from '../sources/fetcher.ts';
import type { Exam } from './examiner.ts';

const MAX_POINTER = 256;
export const MAX_CODE = 4000;

// The next three also serve the exam schemas.
export const MAX_FIELDS = 20;

/** A name in an output schema. */
export const FieldName = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);

/** A record with min to max keys. zod alone would drop a "__proto__" key silently; this refuses it. */
export function boundedRecord<K extends z.ZodType<string, string>, V extends z.ZodType>(
  key: K,
  value: V,
  min: number,
  max: number,
) {
  return z
    .custom<z.input<z.ZodRecord<K, V>>>((input) => {
      if (typeof input !== 'object' || input === null || Object.hasOwn(input, '__proto__')) return false;
      const size = Object.keys(input).length;
      return size >= min && size <= max;
    })
    .pipe(z.record(key, value));
}

/** RFC 6901 JSON pointer. */
export const Pointer = z.string().max(MAX_POINTER).regex(/^(?:\/(?:[^~/]|~[01])*)*$/);

/** Stage 1 form: a source and where in its answer each field is. A spec without kind is this. */
const MapSpec = z.strictObject({
  kind: z.literal('map').default('map'),
  source: z.enum(SOURCE_IDS),
  fields: boundedRecord(FieldName, Pointer, 1, MAX_FIELDS),
});

/** Model-written JavaScript that the host runs in the sandbox, over one or two sources. */
const CodeSpec = z.strictObject({
  kind: z.literal('code'),
  sources: z
    .array(z.enum(SOURCE_IDS))
    .min(1)
    .max(2)
    .refine((ids) => new Set(ids).size === ids.length, 'sources must be distinct'),
  code: z.string().min(1).max(MAX_CODE),
});

/** All a model may produce: sources from the list, and either pointers or code. Never a URL or a param. */
export const ServiceSpec = z.union([MapSpec, CodeSpec]);
export type ServiceSpec = z.infer<typeof ServiceSpec>;

export function sameFields(names: string[], schema: Exam['outputSchema']): boolean {
  const wanted = Object.keys(schema);
  return names.length === wanted.length && wanted.every((n) => names.includes(n));
}

/** The value at pointer, walking own properties and array indexes only. */
export function resolve(document: unknown, pointer: string, field: string): unknown {
  const missing = () => new MappingError(`field ${field}: nothing at its pointer`);
  if (pointer === '') return document;
  if (!pointer.startsWith('/')) throw missing();
  let current = document;
  for (const raw of pointer.slice(1).split('/')) {
    const key = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (
      typeof current !== 'object' || current === null || key === '__proto__' ||
      (Array.isArray(current) && !/^(?:0|[1-9]\d*)$/.test(key)) || !Object.hasOwn(current, key)
    ) {
      throw missing();
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** Whether a mapped output may hold value in a field of this type. */
export function isOfType(value: unknown, type: Exam['outputSchema'][string]): boolean {
  if (type === 'number') {
    // An integer outside the safe range has already lost digits in JSON.parse.
    return typeof value === 'number' && Number.isFinite(value) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value));
  }
  return (type === 'string' || type === 'boolean') && typeof value === type;
}

/**
 * The request of each source, built and checked before any fetch. Each source gets only the params it
 * takes (and asOf if it can answer as of a past time); a param that no source takes is a ParamError.
 */
export function requestsFor(
  sources: readonly SourceId[],
  params: Record<string, string>,
  asOf?: string,
): (readonly [SourceId, Record<string, string>])[] {
  const requests = sources.map((id) => {
    const p = paramsFor(id, params, asOf);
    if (!takesParams(id, p)) throw new ParamError(`${id} cannot be asked with these params`);
    return [id, p] as const;
  });
  if (!Object.keys(params).every((k) => requests.some(([, p]) => Object.hasOwn(p, k)))) {
    throw new ParamError('a param is taken by none of the sources');
  }
  return requests;
}

async function fetchSource(f: Fetcher, source: SourceId, params: Record<string, string>): Promise<unknown> {
  try {
    return await f(source, params);
  } catch (cause) {
    if (cause instanceof SourceError || cause instanceof MappingError) throw cause;
    throw new SourceError(`${source} failed`, { cause });
  }
}

/** The output must hold exactly the schema's fields, each of its type. */
function checked(output: unknown, schema: Exam['outputSchema']): Record<string, unknown> {
  if (typeof output !== 'object' || output === null || Array.isArray(output)) {
    throw new MappingError('the code did not return an object');
  }
  if (!sameFields(Object.keys(output), schema)) throw new MappingError('output fields differ from the output schema');
  return Object.fromEntries(
    Object.entries(schema).map(([field, type]) => {
      const value = (output as Record<string, unknown>)[field];
      if (!isOfType(value, type)) throw new MappingError(`field ${field}: not a usable ${type}`);
      return [field, value];
    }),
  );
}

const SANDBOX_MESSAGES = {
  timeout: 'the code ran out of time',
  memory: 'the code ran out of memory',
  error: 'the code failed',
  badoutput: 'the code gave output that is not usable',
  badcode: 'the code could not be loaded',
  unavailable: 'the sandbox is unavailable',
} as const;

/** Fetches all; when several fail, a SourceError is reported in preference to a MappingError. */
async function fetchAll(f: Fetcher, requests: ReturnType<typeof requestsFor>): Promise<unknown[]> {
  const settled = await Promise.allSettled(requests.map(([id, p]) => fetchSource(f, id, p)));
  const failures = settled.flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []));
  if (failures.length > 0) throw failures.find((e) => e instanceof SourceError) ?? failures[0];
  return settled.map((r) => (r as PromiseFulfilledResult<unknown>).value);
}

async function executeCode(
  spec: Extract<ServiceSpec, { kind: 'code' }>,
  params: Record<string, string>,
  schema: Exam['outputSchema'],
  f: Fetcher,
  opts: { limits?: Limits; asOf?: string },
): Promise<Record<string, unknown>> {
  // Every request is built before the first fetch, so a source that cannot be given its params costs nothing.
  const requests = requestsFor(spec.sources, params, opts.asOf);
  const documents = await fetchAll(f, requests);
  const inputs = Object.fromEntries(spec.sources.map((id, i) => [id, documents[i]]));
  const result = await runTransform(spec.code, inputs, opts.limits ?? DEFAULT_LIMITS);
  // A host-side failure says nothing about the code.
  if (!result.ok && result.kind === 'unavailable') throw new SourceError('the sandbox is unavailable');
  if (!result.ok && result.kind === 'timeout') throw new TimeoutError(SANDBOX_MESSAGES.timeout);
  if (!result.ok) throw new MappingError(SANDBOX_MESSAGES[result.kind]);
  return checked(result.output, schema);
}

/**
 * Runs a service once. The result has exactly the fields of schema. Throws SourceError or MappingError.
 * For code, each source is asked with paramsFor(source, params, opts.asOf): the model never picks a param.
 */
export async function execute(
  spec: ServiceSpec,
  params: Record<string, string>,
  schema: Exam['outputSchema'],
  f: Fetcher,
  opts: { limits?: Limits; asOf?: string } = {},
): Promise<Record<string, unknown>> {
  const parsed = ServiceSpec.safeParse(spec);
  if (!parsed.success) throw new MappingError('the service description is not valid');
  const s = parsed.data;
  if (s.kind === 'code') return executeCode(s, params, schema, f, opts);
  if (!sameFields(Object.keys(s.fields), schema)) throw new MappingError('mapped fields differ from the output schema');
  const [[, request]] = requestsFor([s.source], params, opts.asOf) as [readonly [SourceId, Record<string, string>]];
  const document = await fetchSource(f, s.source, request);
  return Object.fromEntries(
    Object.entries(schema).map(([field, type]) => {
      const value = resolve(document, s.fields[field]!, field);
      if (!isOfType(value, type)) throw new MappingError(`field ${field}: not a usable ${type}`);
      return [field, value];
    }),
  );
}
