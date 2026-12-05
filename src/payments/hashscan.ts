// Links to the public testnet explorer.
import { canonicalTxId } from '../ledger/ledger.ts';

const HASHSCAN = 'https://hashscan.io/testnet';
const TX_ID = /^(\d+\.\d+\.\d+)@(\d+)\.(\d{9})$/;

/** The explorer page of a transaction, whose id is written as the mirror node writes it. */
export function hashscanTx(txId: string): string {
  const match = TX_ID.exec(canonicalTxId(txId));
  const id = match ? `${match[1]}-${match[2]}-${match[3]}` : encodeURIComponent(txId);
  return `${HASHSCAN}/transaction/${id}`;
}

export const hashscanAccount = (id: string): string => `${HASHSCAN}/account/${encodeURIComponent(id)}`;
export const hashscanTopic = (id: string): string => `${HASHSCAN}/topic/${encodeURIComponent(id)}`;
