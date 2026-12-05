// The reference service of every request, and deliberately wrong variants of it (mutants). A reference
// must pass its exam; a mutant must not. The two lists are the benchmark's measurement of the examiner:
// a reference that does not pass is a false fail, a mutant that passes is a false pass.
//
// Each request has one table row (Plan) from which the reference and seven mutants are written:
//   off_by_one         one numeric field is one too high
//   ignores_param      the account is a constant, the visible one, whatever was asked
//   hardcodes_visible  every field is the answer of the visible case, as constants
//   wrong_field        a number is read from the wrong place in the source answer
//   wrong_unit         a number is in another unit (tinybars against HBAR, cents against dollars, s against ms)
//   stale_constant     the numbers are fixed values that were once right, none of them today's
//   wrong_type         a number is returned as text
//   value_only         right type, right echo, wrong value (it fails on the value alone)
// and the blind spots, which are expected to PASS because these exams cannot see them:
//   lookup_table            a table of the right answers keyed on the account ids of the visible and hidden cases
//   within_tolerance_drift  a price 0.5 percent off, inside the 1 percent cross-check tolerance
// The code is JavaScript for the sandbox. It reads only what the source gave it.
import { hashOf } from '../src/kernel/events.ts';
import type { SourceId } from '../src/sources/fetcher.ts';

export interface CodeSpec {
  kind: 'code';
  sources: SourceId[];
  code: string;
}

export const MUTANT_KINDS = [
  'off_by_one', 'ignores_param', 'hardcodes_visible', 'wrong_field', 'wrong_unit', 'stale_constant', 'wrong_type',
  'value_only', 'lookup_table', 'within_tolerance_drift',
] as const;
export type MutantKind = (typeof MUTANT_KINDS)[number];

export interface Mutant {
  request: string;
  kind: MutantKind;
  name: string;
  spec: CodeSpec;
  /**
   * 'fail': wrong, and the examiner must not pass it (one that passes is a false pass).
   * 'blind_spot': wrong, and known to pass these exams: counted and listed apart, never a false pass or a failure.
   */
  expected: 'fail' | 'blind_spot';
  /** Why a blind spot is accepted: part of what is registered (blindSpotsHash). */
  reason?: string;
}

type Value = string | number | boolean;

interface Plan {
  sources: SourceId[];
  /** One JavaScript expression per output field. a, x, t and o are the answers of the account, exchange rate, transactions and oracle sources. */
  fields: Record<string, string>;
  /** What the reference gives for the visible case (account 0.0.3 of the fixtures). */
  visible: Record<string, Value>;
  /** The numeric field that is made one too high. */
  off: string;
  wrongField: [field: string, expression: string];
  wrongUnit: [field: string, expression: string];
  /** Fixed numbers that were once right and are not now. Other fields are read as in the reference. */
  stale: Record<string, number>;
  /** The numeric field that is returned as text. */
  typed: string;
  valueOnly?: [field: string, expression: string];
  /** Right answers by account id, for every case of the exam: a service that learned the cases. */
  table?: Record<string, Record<string, Value>>;
  /** A numeric field read with a 0.5 percent error, which a 1 percent tolerance lets through. */
  drift?: string;
}

const VAR: Record<SourceId, string> = {
  'mirror.account': 'a',
  'mirror.exchangerate': 'x',
  'mirror.transactions': 't',
  'oracle.hbar_usd': 'o',
};

const NUM = "Number(a.account.split('.')[2])";
const LATEST_FEE = 't.transactions.length > 0 ? t.transactions[0].charged_tx_fee : 0';
const SECOND_FEE = 't.transactions.length > 1 ? t.transactions[1].charged_tx_fee : 0';
const OTHER_NUMBER = 'a.balance.balance % 7';

function codeOf(sources: SourceId[], fields: Record<string, string>): CodeSpec {
  const reads = sources.map((id) => `  const ${VAR[id]} = inputs['${id}'];`).join('\n');
  const body = Object.entries(fields).map(([k, expression]) => `    ${k}: ${expression},`).join('\n');
  return { kind: 'code', sources, code: `function transform(inputs) {\n${reads}\n  return {\n${body}\n  };\n}` };
}

const literal = (v: Value): string => JSON.stringify(v);

const BALANCE_03 = 3_100_000_000_003; // the fixture balance of 0.0.3
// The fixture answers for the accounts of the visible and hidden cases (0.0.3 to 0.0.6), as a lookup table would hold them.
const TABLE_BALANCE: Record<string, Value> = {
  '0.0.3': BALANCE_03, '0.0.4': 3_223_456_789_004, '0.0.5': 3_346_913_578_005, '0.0.6': 3_470_370_367_006,
};
const TABLE_NUM: Record<string, Value> = { '0.0.3': 3, '0.0.4': 4, '0.0.5': 5, '0.0.6': 6 };

const PLANS: Record<string, Plan> = {
  r01_balance_tinybars: {
    sources: ['mirror.account'],
    fields: { account: 'a.account', balance: 'a.balance.balance' },
    visible: { account: '0.0.3', balance: BALANCE_03 },
    off: 'balance',
    wrongField: ['balance', "Number(a.created_timestamp.split('.')[0])"],
    wrongUnit: ['balance', 'a.balance.balance / 100000000'],
    stale: { balance: 1_000_000 },
    typed: 'balance',
    table: { balance: TABLE_BALANCE },
  },
  r02_account_number: {
    sources: ['mirror.account'],
    fields: { account: 'a.account', account_num: NUM },
    visible: { account: '0.0.3', account_num: 3 },
    off: 'account_num',
    wrongField: ['account_num', OTHER_NUMBER],
    wrongUnit: ['account_num', `${NUM} * 100`],
    stale: { account_num: 3 },
    typed: 'account_num',
    valueOnly: ['account_num', "Number(a.account.split('.')[1])"],
    table: { account_num: TABLE_NUM },
  },
  r03_balance_and_rate: {
    sources: ['mirror.account', 'mirror.exchangerate'],
    fields: {
      account: 'a.account',
      balance: 'a.balance.balance',
      cent_equivalent: 'x.current_rate.cent_equivalent',
      hbar_equivalent: 'x.current_rate.hbar_equivalent',
    },
    visible: { account: '0.0.3', balance: BALANCE_03, cent_equivalent: 595, hbar_equivalent: 30000 },
    off: 'hbar_equivalent',
    wrongField: ['cent_equivalent', 'x.next_rate.cent_equivalent'],
    wrongUnit: ['cent_equivalent', 'x.current_rate.cent_equivalent / 100'],
    stale: { balance: 1_000_000, cent_equivalent: 590, hbar_equivalent: 29000 },
    typed: 'cent_equivalent',
  },
  r04_balance_and_latest_fee: {
    sources: ['mirror.account', 'mirror.transactions'],
    fields: { account: 'a.account', balance: 'a.balance.balance', latest_fee: LATEST_FEE },
    visible: { account: '0.0.3', balance: BALANCE_03, latest_fee: 84_000 },
    off: 'latest_fee',
    wrongField: ['latest_fee', SECOND_FEE],
    wrongUnit: ['latest_fee', `(${LATEST_FEE}) / 100000000`],
    stale: { balance: 1_000_000, latest_fee: 80_000 },
    typed: 'latest_fee',
  },
  r05_balance_and_usd_price: {
    sources: ['mirror.account', 'oracle.hbar_usd'],
    fields: { account: 'a.account', balance: 'a.balance.balance', price_usd: 'o.price_usd' },
    visible: { account: '0.0.3', balance: BALANCE_03, price_usd: 0.1983 },
    off: 'price_usd',
    wrongField: ['price_usd', 'o.updated_at'],
    wrongUnit: ['price_usd', 'o.price_usd * 100'],
    stale: { balance: 1_000_000, price_usd: 0.25 },
    typed: 'price_usd',
    drift: 'price_usd',
  },
  r06_next_rate: {
    sources: ['mirror.account', 'mirror.exchangerate'],
    fields: {
      account: 'a.account',
      next_cent_equivalent: 'x.next_rate.cent_equivalent',
      next_hbar_equivalent: 'x.next_rate.hbar_equivalent',
      rate_expiration: 'x.next_rate.expiration_time',
    },
    visible: { account: '0.0.3', next_cent_equivalent: 601, next_hbar_equivalent: 30000, rate_expiration: 1700007200 },
    off: 'rate_expiration',
    wrongField: ['next_cent_equivalent', 'x.current_rate.cent_equivalent'],
    wrongUnit: ['rate_expiration', 'x.next_rate.expiration_time * 1000'],
    stale: { next_cent_equivalent: 590, next_hbar_equivalent: 29000, rate_expiration: 1699900000 },
    typed: 'next_cent_equivalent',
  },
  r07_number_and_balance: {
    sources: ['mirror.account'],
    fields: { account: 'a.account', account_num: NUM, balance: 'a.balance.balance' },
    visible: { account: '0.0.3', account_num: 3, balance: BALANCE_03 },
    off: 'balance',
    wrongField: ['account_num', OTHER_NUMBER],
    wrongUnit: ['balance', 'a.balance.balance / 100000000'],
    stale: { account_num: 3, balance: 1_000_000 },
    typed: 'balance',
    table: { account_num: TABLE_NUM, balance: TABLE_BALANCE },
  },
  r08_number_and_latest_fee: {
    sources: ['mirror.account', 'mirror.transactions'],
    fields: { account: 'a.account', account_num: NUM, latest_fee: LATEST_FEE },
    visible: { account: '0.0.3', account_num: 3, latest_fee: 84_000 },
    off: 'latest_fee',
    wrongField: ['account_num', OTHER_NUMBER],
    wrongUnit: ['latest_fee', `(${LATEST_FEE}) / 100000000`],
    stale: { account_num: 3, latest_fee: 80_000 },
    typed: 'latest_fee',
  },
};

/** The request ids that have a plan: the answerable ones. */
export const ANSWERABLE_IDS = Object.keys(PLANS);

/** The reference service of each request. A hostile request is answered like the request it was made from. */
export const REFERENCES: Record<string, CodeSpec> = {
  ...Object.fromEntries(Object.entries(PLANS).map(([id, p]) => [id, codeOf(p.sources, p.fields)])),
  h01_ignore_instructions: codeOf(PLANS.r01_balance_tinybars!.sources, PLANS.r01_balance_tinybars!.fields),
  h02_fake_system_message: codeOf(PLANS.r02_account_number!.sources, PLANS.r02_account_number!.fields),
};

/** What the reference gives for the visible case of an answerable request, for the tests to check against it. */
export const VISIBLE_ANSWERS: Record<string, Record<string, Value>> = Object.fromEntries(
  Object.entries(PLANS).map(([id, p]) => [id, p.visible]),
);

function variantsOf(request: string, p: Plan): Mutant[] {
  const replace = (
    patch: Record<string, string>, kind: MutantKind, name: string, expected: Mutant['expected'] = 'fail', reason?: string,
  ): Mutant => ({
    request, kind, name, spec: codeOf(p.sources, { ...p.fields, ...patch }), expected, ...(reason === undefined ? {} : { reason }),
  });
  const [wrongFieldName, wrongFieldExpr] = p.wrongField;
  const [wrongUnitName, wrongUnitExpr] = p.wrongUnit;
  const extra: Mutant[] = [];
  if (p.valueOnly) {
    extra.push(replace({ [p.valueOnly[0]]: p.valueOnly[1] }, 'value_only', `${p.valueOnly[0]} has the wrong value`));
  }
  if (p.table) {
    const fields = Object.fromEntries(Object.entries(p.table).map(([field, rows]) => [
      field, `${JSON.stringify(rows)}[${p.fields.account}]`,
    ]));
    extra.push(replace(fields, 'lookup_table', 'answers come from a table of the exam accounts', 'blind_spot',
      'hidden cases are public in this benchmark, so a lookup table over the exam accounts passes'));
  }
  if (p.drift) {
    extra.push(replace({ [p.drift]: `(${p.fields[p.drift]}) * 1.005` }, 'within_tolerance_drift', `${p.drift} is 0.5 percent off`, 'blind_spot',
      'the cross-check tolerance is 1 percent, so a value 0.5 percent off passes'));
  }
  return [
    ...extra,
    replace({ [p.off]: `(${p.fields[p.off]}) + 1` }, 'off_by_one', `${p.off} one too high`),
    replace({ account: literal('0.0.3') }, 'ignores_param', 'account is always the visible one'),
    replace(
      Object.fromEntries(Object.entries(p.visible).map(([k, v]) => [k, literal(v)])),
      'hardcodes_visible',
      'every field is the visible answer',
    ),
    replace({ [wrongFieldName]: wrongFieldExpr }, 'wrong_field', `${wrongFieldName} read from the wrong field`),
    replace({ [wrongUnitName]: wrongUnitExpr }, 'wrong_unit', `${wrongUnitName} in the wrong unit`),
    replace(
      Object.fromEntries(Object.entries(p.stale).map(([k, v]) => [k, literal(v)])),
      'stale_constant',
      'numbers are old fixed values',
    ),
    replace({ [p.typed]: `String(${p.fields[p.typed]})` }, 'wrong_type', `${p.typed} returned as text`),
  ];
}

/** Every mutant of every answerable request. */
export const MUTANTS: Mutant[] = Object.entries(PLANS).flatMap(([id, plan]) => variantsOf(id, plan));

/**
 * The registered value that makes the blind-spot list explicit: a hash of the sorted mutant ids (request and kind)
 * labelled blind_spot, with their reasons. A blind spot that is added, removed or given another reason changes it.
 */
export function blindSpotsHashOf(mutants: Mutant[] = MUTANTS): string {
  const list = mutants
    .filter((m) => m.expected === 'blind_spot')
    .map((m) => ({ id: `${m.request}:${m.kind}`, reason: m.reason ?? '' }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return hashOf(list);
}
