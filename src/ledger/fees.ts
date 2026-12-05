// Network fees are a real cost, so they enter the ledger: the fee of every transaction the account paid
// for is booked, whether or not the transaction also moved value.
import { accountHistory } from './hcs.ts';
import type { Ledger } from './ledger.ts';

const FEE_COLLECTOR = '0.0.98'; // the Hedera fee collection account: an outsider, not one of ours

/**
 * Books the fee of each transaction the account paid for as an 'out' 'fee' entry to 0.0.98, once, in the
 * amount the mirror node says it charged. Returns how many were added and their total. A fee-only
 * transaction is booked under its own id; one that also moved value under <id>/fee, which leaves the id
 * to the payment.
 *
 * Failed transactions: a failure the account paid for and was charged for IS booked (the network kept
 * the fee, so net margin must carry it); one it was not charged for, or did not pay for, is not.
 * A child transaction (nonce above 0) is not booked: its fee is part of its parent's.
 *
 * The whole history is read before anything is written, so a mirror error books nothing and a count
 * never claims more than was recorded. An id booked earlier is not booked again: the ledger keeps one
 * 'out' entry per id.
 */
export async function bookFees(
  ledger: Ledger,
  accountId: string,
  mirrorFetch: typeof fetch,
): Promise<{ booked: number; total: bigint }> {
  const fees: { id: string; fee: bigint }[] = [];
  for await (const { id, moved, fee, child } of accountHistory(accountId, mirrorFetch, true)) {
    // moved leaves the fee out, so a payment booked by the ledger itself does not include it.
    if (fee > 0n && !child) fees.push({ id: moved === 0n ? id : `${id}/fee`, fee });
  }
  let booked = 0;
  let total = 0n;
  for (const { id, fee } of fees) {
    const entry = { txId: id, serviceId: null, direction: 'out', kind: 'fee', counterparty: FEE_COLLECTOR } as const;
    if (ledger.record({ ...entry, amount: fee })) {
      booked++;
      total += fee;
    }
  }
  return { booked, total };
}

/** Every network fee in the ledger, in tinybars. */
export function feeTotal(ledger: Ledger): bigint {
  return ledger.entries().reduce((sum, e) => (e.kind === 'fee' ? sum + e.amount : sum), 0n);
}
