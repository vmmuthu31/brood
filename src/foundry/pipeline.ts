// One request's life, from quote to bond. Everything needed to carry on is read back from the event
// log, so a call after a crash or a restart resumes where the last one stopped. Callers must not run
// two of these for one service at the same time.
import { randomUUID } from 'node:crypto';
import type { NewEvent, State } from '../domain/types.ts';
import { type EventStore, hashOf } from '../kernel/events.ts';
import type { Economy } from '../kernel/economy.ts';
import { replay, transition } from '../kernel/machine.ts';
import { PIPELINE_DEFAULTS, type Quote, quote } from '../kernel/quote.ts';
import type { Fetcher } from '../sources/fetcher.ts';
import { build, BuildError, repair, ServiceSpec, type Tier } from './builder.ts';
import { Exam, examine, type HiddenCases, type Verdict } from './examiner.ts';
import { attack, type Finding, proposeInputs } from './redteam.ts';
import type { SignedVerdict, Signer } from './verdict.ts';

export const BUILD_ATTEMPTS = 2;
export const MAX_REPAIRS = 2;
/** Repairs the model could not be asked for before the repair is given up. */
export const MAX_REPAIR_INTERRUPTIONS = 2;
export const MAX_BUILD_ROUNDS = 4;
const HOUR_MS = 3_600_000;
export const PRICE_FLOOR = 10_000n;
const MAX_FAILED_EXAMS = 2; // the first failure buys one rebuild
const MAX_INCONCLUSIVE_EXAMS = 3;

export interface PipelineDeps {
  store: EventStore;
  fetcher: Fetcher;
  /** Buys one completion on a tier. A jobId is never used twice; serviceOfJob says which service it is for. */
  ask: (jobId: string, prompt: string, tier: Tier) => Promise<string>;
  foundryId: string;
  meterPrice: bigint; // tinybars per 'fast' ask
  meterPriceStrong?: bigint; // per 'strong' ask; twice meterPrice if not given
  askLimit: AskLimit;
  /** Signs every verdict. It holds the key; only the public key and the signed verdict leave the pipeline. */
  signer: Signer;
  /** The books' policy, read for each new request. Without it requests are quoted at the default margin. */
  economy?: () => Economy;
  /** The warranty premium a request with this activation fee is quoted with. Without it, PIPELINE_DEFAULTS.premium. */
  premium?: (activationFee: bigint) => bigint;
  /**
   * The Foundry's own network cost of carrying one service (the HCS messages of its book, mostly), counted as a
   * running cost in the quote. Without it 0: the quote then ignores network fees (the offline tests do).
   */
  publicationCost?: bigint;
}

/** Room held for the asks of one build round. */
interface Hold {
  /** Records that an ask is starting. */
  use(serviceId: string, jobId: string): void;
  /** Gives back what was not used. */
  release(): void;
}

/**
 * Caps the asks started in any rolling hour, all services together. Nobody has paid when an ask is
 * made, so this bounds what strangers can make us spend. Started asks are counted from the event log,
 * so a restart does not reset the count.
 */
export class AskLimit {
  #store: EventStore;
  #actor: string;
  #perHour: number;
  #held = 0; // asks that running rounds may still start

  constructor(store: EventStore, actor: string, perHour: number) {
    this.#store = store;
    this.#actor = actor;
    this.#perHour = perHour;
  }

  /** Holds room for this many asks, or returns undefined if the hour does not have it. */
  hold(asks: number): Hold | undefined {
    const since = Date.now() - HOUR_MS;
    const started = this.#store.all().filter((e) => {
      const at = (e.data as { askedAt?: unknown } | null)?.askedAt;
      return typeof at === 'number' && at > since;
    }).length;
    if (started + this.#held + asks > this.#perHour) return undefined;
    this.#held += asks;
    let left = asks;
    return {
      use: (serviceId, jobId) => {
        this.#store.append({ ...meta(this.#actor, { jobId, askedAt: Date.now() }), serviceId, type: 'note' });
        left--;
        this.#held--;
      },
      release: () => {
        this.#held -= left;
        left = 0;
      },
    };
  }
}

/** No ask is left in this hour. The service is where the last finished step put it. */
export class AskLimitReached extends Error {
  override name = 'AskLimitReached';
}

/** The service a jobId belongs to. Service ids never contain ':'. */
export const serviceOfJob = (jobId: string): string => jobId.split(':', 1)[0]!;

export interface NewRequest {
  need: string;
  exam: Exam;
  pricePerCall: bigint;
  activationFee: bigint;
}

export interface Service extends NewRequest {
  id: string;
  state: State;
  quote: Pick<Quote, 'accept' | 'income' | 'cost' | 'reason'> | undefined;
  spec: ServiceSpec | undefined; // the latest one built
}

export interface ExamOutcome {
  state: State;
  failures: string[];
  reason?: NonNullable<Verdict['reason']> | 'build_failed' | 'build_unavailable';
}

/** The model could not be asked. The service stays in 'building' and a later call starts a new round. */
export class BuildUnavailable extends Error {
  override name = 'BuildUnavailable';
}

type StoredVerdict = Pick<Verdict, 'verdict' | 'failures' | 'reason'>;

const strongPrice = (deps: PipelineDeps): bigint => deps.meterPriceStrong ?? 2n * deps.meterPrice;
const priceOf = (deps: PipelineDeps, tier: Tier): bigint => (tier === 'fast' ? deps.meterPrice : strongPrice(deps));

/** What a quote assumes the build costs: a fast attempt, a strong retry and the fast Red Team ask. */
export const buildCostOf = (meterPrice: bigint, meterPriceStrong: bigint = 2n * meterPrice): bigint =>
  2n * meterPrice + meterPriceStrong;

/** Event fields for a change made by actor, with hashes of what went in and what came out. */
function meta(actor: string, data: unknown, input: unknown = data, cost = 0n) {
  return { id: randomUUID(), actor, inputHash: hashOf(input), outputHash: hashOf(data), cost, data };
}

const dataOf = <T>(event: NewEvent | undefined): T | undefined => event?.data as T | undefined;
const isVerdict = (e: NewEvent): boolean => e.type === 'note' && (e.data as { verdict?: unknown }).verdict !== undefined;

/** The service as its events describe it, or undefined if there is no such service. */
export function loadService(store: EventStore, id: string): Service | undefined {
  const events = store.all(id);
  const state = replay(events).get(id);
  if (state === undefined) return undefined;
  // Amounts inside event data are decimal strings.
  const asked = dataOf<{ need: string; exam: unknown; pricePerCall: string; activationFee: string }>(
    events.find((e) => e.to === 'requested'),
  )!;
  const quoted = dataOf<{ accept: boolean; income: string; cost: string; reason: string }>(
    events.find((e) => e.to === 'quoted' || e.to === 'declined'),
  );
  const builtAt = events.findLastIndex((e) => e.to === 'red_team');
  // The spec the build made, or the last repair of it.
  let spec: unknown = builtAt < 0 ? undefined : dataOf<{ spec: unknown }>(events[builtAt])!.spec;
  for (const e of builtAt < 0 ? [] : events.slice(builtAt + 1)) {
    const repaired = e.type === 'note' ? (e.data as { repairedSpec?: unknown } | null)?.repairedSpec : undefined;
    if (repaired !== undefined) spec = repaired;
  }
  return {
    id,
    state,
    need: asked.need,
    exam: Exam.parse(asked.exam),
    pricePerCall: BigInt(asked.pricePerCall),
    activationFee: BigInt(asked.activationFee),
    quote: quoted && {
      accept: quoted.accept,
      income: BigInt(quoted.income),
      cost: BigInt(quoted.cost),
      reason: quoted.reason,
    },
    spec: spec === undefined ? undefined : ServiceSpec.parse(spec),
  };
}

/** Records a request and quotes it. No model is asked. */
export function openRequest(deps: PipelineDeps, request: NewRequest): { id: string; state: State; quote: Quote } {
  // Read first: a policy that throws must not leave a request with no quote.
  const policy = deps.economy?.();
  const premium = deps.premium?.(request.activationFee) ?? PIPELINE_DEFAULTS.premium;
  const id = randomUUID();
  transition(deps.store, id, 'requested', meta(deps.foundryId, request));
  const inputs = {
    ...PIPELINE_DEFAULTS,
    ...(policy && { marginBps: policy.marginBps }),
    premium,
    activationFee: request.activationFee,
    pricePerCall: request.pricePerCall,
    buildCost: buildCostOf(deps.meterPrice, strongPrice(deps)),
    runningCost: deps.publicationCost ?? 0n,
    priceFloor: PRICE_FLOOR,
  };
  // A refusal by policy is a decline like any other, with its reason in the stored decline data.
  const result: Quote =
    policy?.accept === false
      ? { ...quote(inputs), accept: false, reason: policy.reason ?? 'declined by economy policy' }
      : quote(inputs);
  const state = result.accept ? 'quoted' : 'declined';
  transition(deps.store, id, state, meta(deps.foundryId, { ...inputs, ...result }, inputs));
  return { id, state, quote: result };
}

/** Counted from the log, so rounds and job ids carry on across restarts. */
const roundsStarted = (store: EventStore, id: string): number =>
  store.all(id).filter((e) => e.type === 'note' && 'round' in (e.data as object)).length;

/** One build round, which ends in 'red_team' with a spec, or in 'failed'. */
async function buildRound(deps: PipelineDeps, { id, need, exam }: Service, round: number, hold: Hold): Promise<void> {
  const started = { ...meta(deps.foundryId, { round }), id: `${id}:round:${round}` };
  if (!deps.store.append({ ...started, serviceId: id, type: 'note' })) {
    throw new Error(`build round ${round} of ${id} was already started`);
  }
  let attempt = 0;
  let answered = 0;
  let spent = 0n;
  const ask = async (prompt: string, tier: Tier) => {
    const jobId = `${id}:build:${round}:${++attempt}`;
    hold.use(id, jobId); // recorded before the money can move
    const answer = await deps.ask(jobId, prompt, tier);
    answered++;
    spent += priceOf(deps, tier);
    return answer;
  };
  let spec: ServiceSpec;
  try {
    spec = await build(need, exam, ask, BUILD_ATTEMPTS);
  } catch (cause) {
    if (!(cause instanceof BuildError)) {
      // The answers were paid for, and no transition will carry their cost.
      if (answered > 0) {
        const data = { abandonedRound: round, answered };
        note(deps, id, data, spent);
      }
      throw new BuildUnavailable(`build round ${round} of ${id} could not finish`, { cause });
    }
    const data = { round, reason: 'build_failed', failures: [cause.message] };
    transition(deps.store, id, 'failed', meta(deps.foundryId, data, { need, exam }, spent));
    return;
  }
  const data = { round, spec };
  transition(deps.store, id, 'red_team', meta(deps.foundryId, data, { need, exam }, spent));
}

const accountOf = (params: Finding['params']): string =>
  /^\d{1,10}\.\d{1,10}\.\d{1,10}$/.test(params.account ?? '') ? ` (account ${params.account})` : '';

/** A finding as the repairer sees it: its fixed code, and the account only if it is a plain id. */
export const describeFinding = ({ problem, params }: Finding): string => `${problem}${accountOf(params)}`;

type Role = 'redteam' | 'repair';
/** The next jobId of this role in this round: unique because every ask is recorded before it is made. */
function nextJob(deps: PipelineDeps, id: string, role: Role, round: number): string {
  const prefix = `${id}:${role}:${round}:`;
  const used = deps.store.all(id).filter((e) => {
    const jobId = e.type === 'note' ? (e.data as { jobId?: unknown } | null)?.jobId : undefined;
    return typeof jobId === 'string' && jobId.startsWith(prefix);
  }).length;
  return `${prefix}${used + 1}`;
}

/**
 * The Red Team on the built spec, then repairs while it finds something, up to MAX_REPAIRS and only if
 * the books allow repair. It ends with a note {redTeam: {findings, repaired, remaining}}; once that is stored it
 * is never run again. A crash part way resumes from the stored inputs and repairs, with new job ids.
 * Only the findings, fixed codes, go to the repairer: never an exam case or a verdict.
 */
async function redTeam(deps: PipelineDeps, service: Service, round: number): Promise<void> {
  const { id, need, exam } = service;
  const events = deps.store.all(id);
  const since = events.slice(events.findLastIndex((e) => e.to === 'red_team') + 1);
  const stored = (key: string): Record<string, any>[] =>
    since
      .filter((e) => e.type === 'note' && typeof e.data === 'object' && e.data !== null && Object.hasOwn(e.data, key))
      .map((e) => e.data as Record<string, any>);
  if (stored('redTeam').length > 0) return;
  const allowRepair = deps.economy === undefined || deps.economy().allowRepair;

  const holdFor = (asks: number): Hold => {
    const hold = deps.askLimit.hold(asks);
    if (hold === undefined) throw new AskLimitReached(`no asks left this hour for service ${id}`);
    return hold;
  };
  /** An ask of this role, recorded before the money can move. */
  const asker = (role: Role, hold: Hold) => {
    let spent = 0n;
    return {
      ask: async (prompt: string, tier: Tier): Promise<string> => {
        const jobId = nextJob(deps, id, role, round);
        hold.use(id, jobId);
        const answer = await deps.ask(jobId, prompt, tier);
        spent += priceOf(deps, tier);
        return answer;
      },
      spent: () => spent,
    };
  };

  // Without repair the model's inputs would feed nothing, so it is not asked: only FIXED_INPUTS are tried.
  let inputs: Record<string, string>[] | undefined = allowRepair ? stored('proposed')[0]?.proposed : [];
  if (inputs === undefined) {
    const hold = holdFor(1);
    const asked = asker('redteam', hold);
    try {
      inputs = await proposeInputs(service.spec!, exam, asked.ask);
    } finally {
      hold.release();
    }
    note(deps, id, { proposed: inputs }, asked.spent());
  }

  let repaired = stored('repairedSpec').length;
  // A repair the model refused is not paid for again after a crash.
  let abandoned = stored('abandonedRepair').length > 0;
  // A model that stays unreachable must not hold the service in 'red_team' for ever.
  let interrupted = stored('repairInterrupted').length;
  const giveUp = () => {
    note(deps, id, { abandonedRepair: repaired + 1, reason: 'unavailable' });
    abandoned = true;
  };
  if (!abandoned && interrupted >= MAX_REPAIR_INTERRUPTIONS) giveUp(); // a crash before it was written
  let first: number | undefined = stored('repairedSpec')[0]?.found;
  let remaining = 0;
  let spec = service.spec!;
  for (;;) {
    const findings = await attack(spec, exam, inputs, deps.fetcher, exam.asOf === undefined ? {} : { asOf: exam.asOf });
    first ??= findings.length;
    remaining = findings.length;
    if (findings.length === 0 || !allowRepair || abandoned || repaired >= MAX_REPAIRS) break;
    const hold = holdFor(BUILD_ATTEMPTS);
    const asked = asker('repair', hold);
    try {
      spec = await repair(spec, findings.map(describeFinding), need, exam, asked.ask, BUILD_ATTEMPTS);
    } catch (cause) {
      if (!(cause instanceof BuildError)) {
        // The model could not be asked: the repair is not forfeited. What was paid is booked, and a later
        // call asks again under a new job id.
        note(deps, id, { repairInterrupted: repaired + 1 }, asked.spent());
        if (++interrupted >= MAX_REPAIR_INTERRUPTIONS) {
          giveUp();
          break;
        }
        throw new BuildUnavailable(`repair of ${id} could not finish`, { cause });
      }
      // The model refused twice. What was paid is booked, and the exam judges the spec as it is.
      note(deps, id, { abandonedRepair: repaired + 1, reason: 'refused' }, asked.spent());
      abandoned = true;
      break;
    } finally {
      hold.release();
    }
    repaired++;
    note(deps, id, { repairedSpec: spec, found: first }, asked.spent());
  }
  note(deps, id, { redTeam: { findings: first, repaired, remaining } });
}

/** Runs the exam once on the current spec and records the verdict. The hidden cases are not stored. */
async function sitExam(deps: PipelineDeps, { id, spec, exam }: Service, hidden: HiddenCases): Promise<void> {
  const result = await examine(spec!, exam, hidden, deps.fetcher);
  const { verdict, failures, reason } = result;
  const inputHash = hashOf({ spec, hiddenHash: exam.hiddenHash });
  // The same value is signed and stored (and so published), so the record and the signature can be matched.
  const outputHash = hashOf(result);
  const signed = deps.signer.sign({
    serviceId: id,
    verdict,
    ...(reason === undefined ? {} : { reason }),
    inputHash,
    outputHash,
    hiddenHash: exam.hiddenHash,
    caseHashes: result.caseHashes ?? [],
  });
  const data = {
    verdict,
    failures,
    inputHash,
    outputHash,
    ...(reason === undefined ? {} : { reason }),
    signed,
  };
  deps.store.append({
    id: randomUUID(),
    serviceId: id,
    type: 'note',
    actor: 'examiner',
    inputHash: data.inputHash,
    outputHash: data.outputHash,
    cost: 0n,
    data,
  });
}

/**
 * Makes the move that the stored verdicts on the current spec call for, and returns true. Returns
 * false if they call for none, so only another exam can take the service further.
 */
function judge(deps: PipelineDeps, id: string): boolean {
  const events = deps.store.all(id);
  const verdictsIn = (some: NewEvent[]) => some.filter(isVerdict).map((e) => e.data as StoredVerdict);
  const all = verdictsIn(events);
  const current = verdictsIn(events.slice(events.findLastIndex((e) => e.to === 'red_team') + 1));
  const move = (to: State, data: unknown) => transition(deps.store, id, to, meta(deps.foundryId, data));
  const decisive = current.find((v) => v.verdict !== 'inconclusive' || v.reason === 'defective_exam');

  if (decisive?.verdict === 'pass') {
    move('bonded', {});
    note(deps, id, { skipped: 'bond', stage: 3 });
  } else if (decisive?.verdict === 'fail') {
    if (all.filter((v) => v.verdict === 'fail').length >= MAX_FAILED_EXAMS) {
      move('failed', { failures: decisive.failures });
    } else {
      // Only the move: nothing about the failure goes to the builder.
      move('building', {});
    }
  } else if (decisive !== undefined) {
    move('failed', { failures: decisive.failures, reason: decisive.reason });
  } else {
    const latest = current.at(-1);
    const tries = all.filter((v) => v.verdict === 'inconclusive').length;
    if (latest === undefined || tries < MAX_INCONCLUSIVE_EXAMS) return false;
    move('failed', { failures: latest.failures, reason: latest.reason });
  }
  return true;
}

function note(deps: PipelineDeps, id: string, data: unknown, cost = 0n): void {
  deps.store.append({ ...meta(deps.foundryId, data, data, cost), serviceId: id, type: 'note' });
}

/** Whether runExam has work to do in this state. */
export const canSitExam = (state: State): boolean =>
  state === 'quoted' || state === 'building' || state === 'red_team' || state === 'exam' || state === 'failed';

/**
 * Takes a service as far as these hidden cases can: build, exam, one rebuild after a failure. It ends
 * in 'bonded' or 'refunded', or stays in 'exam' after an inconclusive verdict. The cases must already
 * match the commitment. Throws BuildUnavailable if the model could not be asked, and AskLimitReached,
 * before starting a round, if the hour has no room for it.
 */
export async function runExam(deps: PipelineDeps, id: string, hidden: HiddenCases): Promise<ExamOutcome> {
  const move = (to: State, data: unknown) => transition(deps.store, id, to, meta(deps.foundryId, data));
  let examined = false; // an inconclusive exam is not repeated within one call
  for (;;) {
    const service = loadService(deps.store, id)!;
    switch (service.state) {
      case 'quoted':
      case 'building': {
        const rounds = roundsStarted(deps.store, id);
        if (rounds >= MAX_BUILD_ROUNDS) {
          const failures = [`no build after ${MAX_BUILD_ROUNDS} rounds`];
          move('failed', { reason: 'build_unavailable', failures });
          break;
        }
        const hold = deps.askLimit.hold(BUILD_ATTEMPTS);
        if (hold === undefined) throw new AskLimitReached(`no asks left this hour for service ${id}`);
        try {
          if (service.state === 'quoted') move('building', {});
          await buildRound(deps, service, rounds + 1, hold);
        } finally {
          hold.release();
        }
        examined = false;
        break;
      }
      case 'red_team':
        await redTeam(deps, service, roundsStarted(deps.store, id));
        move('exam', {});
        break;
      case 'exam': {
        if (judge(deps, id)) break;
        if (examined) {
          const last = deps.store.all(id).findLast(isVerdict)!.data as StoredVerdict;
          return { state: 'exam', failures: last.failures, ...(last.reason && { reason: last.reason }) };
        }
        await sitExam(deps, service, hidden);
        examined = true;
        break;
      }
      case 'failed':
        move('refunded', dataOf(deps.store.all(id).findLast((e) => e.to === 'failed')));
        break;
      case 'refunded': {
        const { failures, reason } = dataOf<ExamOutcome>(deps.store.all(id).findLast((e) => e.to === 'refunded'))!;
        return { state: 'refunded', failures, ...(reason && { reason }) };
      }
      case 'bonded':
        return { state: 'bonded', failures: [] };
      default:
        throw new Error(`service ${id} cannot sit an exam in state ${service.state}`);
    }
  }
}

/** The latest signed verdict of a service, if it has sat an exam. */
export function signedVerdictOf(store: EventStore, id: string): SignedVerdict | undefined {
  const last = store.all(id).findLast(isVerdict);
  return (last?.data as { signed?: SignedVerdict } | undefined)?.signed;
}

/** bonded -> alive, on the strength of a settled activation payment. */
export function activate(deps: Pick<PipelineDeps, 'store' | 'foundryId'>, id: string, payment: { txId: string; payer?: string; amount: bigint }): void {
  transition(deps.store, id, 'alive', meta(deps.foundryId, payment));
}
