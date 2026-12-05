// HBAR from one of our accounts to another account, on Hedera testnet.
import { Hbar, TransferTransaction } from '@hiero-ledger/sdk';
import { operatorKey, sendOnce } from '../ledger/hcs.ts';

const MAX_TINYBARS = 2n ** 63n - 1n;

/**
 * Returns a function that sends amount tinybars from accountId to `to` in the transaction txId, and returns
 * once it succeeded. It follows the Submit rules of src/ledger/hcs.ts: the caller saves txId first, one
 * attempt, never another id, and a SubmitError with rejected set only when txId can never succeed. A bad
 * recipient or amount throws before anything is sent.
 */
export function hederaTransfer(accountId: string, privateKey: string) {
  const operator = operatorKey(accountId, privateKey);

  return async (txId: string, to: string, amount: bigint): Promise<void> => {
    // Not echoed: a swapped argument would put the key here.
    if (!/^\d+\.\d+\.\d+$/.test(to) || to === accountId) throw new TypeError('invalid recipient account id');
    if (typeof amount !== 'bigint' || amount <= 0n || amount > MAX_TINYBARS) {
      throw new RangeError('amount must be a positive number of tinybars no larger than 2^63 - 1');
    }
    await sendOnce(accountId, operator, `transfer to ${to}`, txId, () =>
      new TransferTransaction()
        .addHbarTransfer(accountId, Hbar.fromTinybars((-amount).toString()))
        .addHbarTransfer(to, Hbar.fromTinybars(amount.toString())));
  };
}
