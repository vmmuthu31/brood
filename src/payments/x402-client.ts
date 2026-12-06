import { PrivateKey } from '@hiero-ledger/sdk';
import { decodePaymentResponseHeader } from '@x402/core/http';
import { wrapFetchWithPayment, x402Client } from '@x402/fetch';
import { createClientHederaSigner } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';

/** Largest single payment the client will sign: 1 HBAR in tinybars. */
export const MAX_TINYBARS_PER_PAYMENT = 100_000_000n;

// The SDK's parse errors echo their input, so they are replaced rather than wrapped.
function parseKey(accountId: string, privateKey: string): PrivateKey {
  try {
    // A DER-encoded key (the portal's form for ED25519 accounts, or any key type) or a hex ECDSA key.
    return /^(0x)?30[0-9a-fA-F]{2,}$/.test(privateKey) && privateKey.length > 70
      ? PrivateKey.fromStringDer(privateKey.replace(/^0x/, ''))
      : PrivateKey.fromStringECDSA(privateKey);
  } catch {
    throw new Error(`invalid ECDSA or DER private key for account ${accountId}`);
  }
}

/** The one payment a client may sign: exactly this many tinybars of HBAR, to this account. */
export interface PaymentLimit {
  amount: bigint;
  payTo: string;
}

export function payingFetch(accountId: string, privateKey: string, limit?: PaymentLimit): typeof fetch {
  // Checked first and never echoed: a swapped call would put the key here.
  if (!/^\d+\.\d+\.\d+$/.test(accountId)) throw new Error('invalid Hedera account id');
  const signer = createClientHederaSigner(accountId, parseKey(accountId, privateKey), {
    network: 'hedera:testnet',
  });
  const amount = limit?.amount.toString();
  const payTo = limit?.payTo;
  const client = new x402Client()
    .register('hedera:testnet', new ExactHederaScheme(signer))
    // x402 only pays its default assets (USDC) unless others are listed, so HBAR must be allowed here.
    .setSpendControls({
      allowedAssets: [
        { network: 'hedera:testnet', asset: '0.0.0', maxAmountPerPayment: MAX_TINYBARS_PER_PAYMENT.toString() },
      ],
    })
    // Spend controls still admit x402's default assets (USDC), so drop everything but HBAR.
    .registerPolicy((_version, accepts) =>
      accepts.filter(
        (a) => a.asset === '0.0.0' && (limit === undefined || (a.amount === amount && a.payTo === payTo)),
      ),
    );
  return wrapFetchWithPayment(fetch, client);
}

/**
 * Reads a PAYMENT-RESPONSE header that need not name a payer. Throws unless it reports a settlement
 * with a transaction id. Every error names the transaction id if the header has one.
 */
export function readReceipt(header: string): { txId: string; payer?: string; amount?: string } {
  let body: Record<string, unknown>;
  try {
    body = { ...decodePaymentResponseHeader(header) };
  } catch (cause) {
    throw new Error('invalid settlement header: not base64-encoded JSON', { cause });
  }
  const txId = body.transaction || body.transactionId;
  const named = typeof txId === 'string' && txId !== '';
  if (body.success === false) {
    const reason = String(body.errorReason ?? 'no reason given');
    throw new Error(
      `invalid settlement header: settlement failed (${reason})${named ? `, transaction ${txId}` : ''}`,
    );
  }
  if (typeof txId !== 'string' || !named) {
    throw new Error('invalid settlement header: no transaction or transactionId');
  }
  const { payer, amount } = body;
  return {
    txId,
    ...(typeof payer === 'string' && payer !== '' ? { payer } : {}),
    ...(amount === undefined || amount === null ? {} : { amount: String(amount) }),
  };
}

/** Reads a PAYMENT-RESPONSE header. Throws unless it reports a settlement with a transaction id and a payer. */
export function readSettlement(header: string): { txId: string; payer: string } {
  const { txId, payer } = readReceipt(header);
  if (payer === undefined) {
    throw new Error(`invalid settlement header: no payer for transaction ${txId}`);
  }
  return { txId, payer };
}
