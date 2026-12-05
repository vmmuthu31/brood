import type { Tier } from '../foundry/builder.ts';
import type { Outbox } from '../kernel/outbox.ts';
import type { Ledger } from '../ledger/ledger.ts';
import { payingFetch, readReceipt } from '../payments/x402-client.ts';

/** Covers the meter's 60 s model limit and then verification and settlement. */
export const METER_TIMEOUT_MS = 180_000;

/** The fetch to give infer. It signs only a payment of exactly the price, in HBAR, to the meter. */
export function meterFetch(
  accountId: string,
  privateKey: string,
  meter: { meterId: string; price: bigint },
): typeof fetch {
  return payingFetch(accountId, privateKey, { amount: meter.price, payTo: meter.meterId });
}

/** How one tier is bought. */
export interface TierDeps {
  fetch: typeof fetch; // from meterFetch with exactly this price: infer books it and relies on nothing else being signed
  url: string;
  price: bigint;
}

interface Deps extends TierDeps {
  ledger: Ledger;
  outbox: Outbox;
  meterId: string;
  timeoutMs?: number;
  /** The 'strong' tier, at its own url and price. Without it only 'fast' can be bought. */
  strong?: TierDeps;
}

/**
 * Buys one completion from the meter, at most once per jobId. Any settlement the meter reports is
 * booked at the agreed price before the answer is looked at. A job that throws is never paid again:
 * later calls with its jobId throw NeedsReview.
 */
export function infer(
  all: Deps,
  jobId: string,
  prompt: string,
  serviceId: string | null = null,
  tier: Tier = 'fast',
): Promise<string> {
  const bought = tier === 'strong' ? all.strong : all;
  if (bought === undefined) return Promise.reject(new Error(`inference ${jobId}: no ${tier} tier is set up`));
  // The tier's own fetch, url and price, so what is booked is what that tier's fetch may sign.
  const deps: Deps = { ...all, ...bought };
  const act = async (): Promise<string> => {
    const res = await deps.fetch(deps.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt }),
      signal: AbortSignal.timeout(deps.timeoutMs ?? METER_TIMEOUT_MS),
    });
    const header = res.headers.get('PAYMENT-RESPONSE');
    let paid = ''; // names the payment in every error after it
    if (header !== null) {
      const { txId, amount } = readReceipt(header);
      paid = ` (payment ${txId})`;
      book(deps, jobId, txId, serviceId);
      if (amount !== undefined && amount !== deps.price.toString()) {
        throw new Error(
          `inference ${jobId}: meter reports ${amount} tinybars settled, booked the price of ${deps.price}${paid}`,
        );
      }
    }
    if (!res.ok) throw new Error(`inference ${jobId}: meter answered HTTP ${res.status}${paid}`);
    const body = (await res.json().catch((cause: unknown) => {
      throw new Error(`inference ${jobId}: could not read the meter answer${paid}`, { cause });
    })) as { text?: unknown } | null;
    if (typeof body?.text !== 'string') throw new Error(`inference ${jobId}: meter answer has no text${paid}`);
    return body.text;
  };
  // The meter keeps nothing to ask about, so an unfinished job cannot be recovered.
  return deps.outbox.run(`inference:${jobId}`, act, async () => null);
}

/** Throws unless this call wrote the entry. The money has moved, so every error names the payment. */
function book(deps: Deps, jobId: string, txId: string, serviceId: string | null): void {
  let added: boolean;
  try {
    added = deps.ledger.record({
      txId,
      serviceId,
      direction: 'out',
      kind: 'inference',
      counterparty: deps.meterId,
      amount: deps.price,
    });
  } catch (cause) {
    throw new Error(`inference ${jobId}: payment ${txId} settled but not recorded`, { cause });
  }
  if (!added) throw new Error(`inference ${jobId}: payment ${txId} was already recorded`);
}
