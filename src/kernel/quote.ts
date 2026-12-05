export interface QuoteInput {
  activationFee: bigint;
  pricePerCall: bigint;
  expectedCalls: number;
  buildCost: bigint;
  repairProbBps: number;
  runningCost: bigint;
  premium: bigint;
  marginBps: number;
  priceFloor: bigint;
}

export interface Quote {
  accept: boolean;
  income: bigint;
  cost: bigint;
  reason: string;
}

// Defaults the pipeline quotes with.
export const PIPELINE_DEFAULTS = {
  expectedCalls: 20,
  repairProbBps: 5000,
  marginBps: 2000,
  premium: 0n,
} as const;

const MONEY_FIELDS = [
  'activationFee',
  'pricePerCall',
  'buildCost',
  'runningCost',
  'premium',
  'priceFloor',
] as const;

const COUNT_FIELDS = ['expectedCalls', 'repairProbBps', 'marginBps'] as const;

function validate(i: QuoteInput): void {
  for (const f of MONEY_FIELDS) {
    const v: unknown = i[f];
    if (typeof v !== 'bigint') throw new TypeError(`quote: ${f} must be a bigint tinybar amount`);
    if (v < 0n) throw new RangeError(`quote: ${f} must not be negative (got ${v})`);
  }
  for (const f of COUNT_FIELDS) {
    const v = i[f];
    if (!Number.isInteger(v)) throw new TypeError(`quote: ${f} must be an integer (got ${v})`);
    if (v < 0) throw new RangeError(`quote: ${f} must not be negative (got ${v})`);
  }
}

export function quote(i: QuoteInput): Quote {
  validate(i);

  const income = i.activationFee + i.pricePerCall * BigInt(i.expectedCalls);
  const cost =
    i.buildCost +
    (i.buildCost * BigInt(i.repairProbBps)) / 10000n +
    i.runningCost +
    i.premium;
  const threshold = (cost * (10000n + BigInt(i.marginBps))) / 10000n;

  if (i.pricePerCall < i.priceFloor) {
    return {
      accept: false,
      income,
      cost,
      reason: `price per call ${i.pricePerCall} is below the floor ${i.priceFloor}`,
    };
  }
  if (income < threshold) {
    return {
      accept: false,
      income,
      cost,
      reason: `income ${income} is below the threshold ${threshold} (cost ${cost} plus ${i.marginBps} bps margin)`,
    };
  }
  return {
    accept: true,
    income,
    cost,
    reason: `income ${income} meets the threshold ${threshold} (cost ${cost} plus ${i.marginBps} bps margin)`,
  };
}
