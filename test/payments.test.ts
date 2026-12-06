import { PrivateKey, Transaction, TransferTransaction } from '@hiero-ledger/sdk';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_TINYBARS_PER_PAYMENT, payingFetch, readSettlement } from '../src/payments/x402-client.ts';
import { paidRoute } from '../src/payments/x402-server.ts';

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');

describe('readSettlement', () => {
  it('reads the transaction field', () => {
    const header = encodePaymentResponseHeader({
      success: true,
      transaction: '0.0.7@1.2',
      network: 'hedera:testnet',
      payer: '0.0.5',
    });
    expect(readSettlement(header)).toEqual({ txId: '0.0.7@1.2', payer: '0.0.5' });
  });

  it('reads the transactionId field', () => {
    const header = encode({ success: true, transactionId: '0.0.7@1.2', payer: '0.0.5' });
    expect(readSettlement(header)).toEqual({ txId: '0.0.7@1.2', payer: '0.0.5' });
  });

  it.each(['', 'not base64!!', Buffer.from('not json').toString('base64'), encode(null), encode('text')])(
    'rejects garbage %j with a clear error',
    (header) => {
      expect(() => readSettlement(header)).toThrow(/invalid settlement header/);
    },
  );

  it('rejects a missing transaction id', () => {
    expect(() => readSettlement(encode({ success: true, payer: '0.0.5' }))).toThrow(/no transaction/);
  });

  it('rejects a missing payer', () => {
    expect(() => readSettlement(encode({ success: true, transaction: 't' }))).toThrow(/no payer/);
  });

  it.each([
    ['a missing payer', { success: true, transaction: '0.0.7@1.2' }],
    ['a failed settlement', { success: false, transaction: '0.0.7@1.2', payer: '0.0.5' }],
    ['a failed settlement naming transactionId', { success: false, transactionId: '0.0.7@1.2' }],
  ])('names the transaction when rejecting %s', (_name, body) => {
    expect(() => readSettlement(encode(body))).toThrow('0.0.7@1.2');
  });

  it('rejects a failed settlement', () => {
    const header = encode({ success: false, errorReason: 'transaction_failed', transaction: 't', payer: '0.0.5' });
    expect(() => readSettlement(header)).toThrow(/transaction_failed/);
  });
});

describe('paidRoute', () => {
  it('produces the exact shape', () => {
    expect(paidRoute('0.0.42', 100_000n, 'desc')).toStrictEqual({
      accepts: [
        { scheme: 'exact', network: 'hedera:testnet', payTo: '0.0.42', price: { asset: '0.0.0', amount: '100000' } },
      ],
      description: 'desc',
    });
  });

  it.each([0n, -1n])('rejects price %s', (amount) => {
    expect(() => paidRoute('0.0.42', amount, 'desc')).toThrow(RangeError);
  });
});

// Offline: fetch is stubbed and the key is a throwaway that belongs to no account.
describe('payingFetch', () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubPaywall(network: `${string}:${string}`, amount: bigint, asset = '0.0.0') {
    const signatures: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const signature = new Request(input, init).headers.get('PAYMENT-SIGNATURE');
      if (signature) {
        signatures.push(signature);
        return new Response('ok');
      }
      const header = encodePaymentRequiredHeader({
        x402Version: 2,
        resource: { url: 'http://localhost/paid' },
        accepts: [
          {
            scheme: 'exact',
            network,
            asset,
            amount: amount.toString(),
            payTo: '0.0.42',
            maxTimeoutSeconds: 60,
            extra: { feePayer: '0.0.7' },
          },
        ],
      });
      return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': header } });
    });
    return signatures;
  }

  const pay = () => payingFetch('0.0.5', PrivateKey.generateECDSA().toStringRaw())('http://localhost/paid');

  it('signs an HBAR transfer of the asked amount', async () => {
    const signatures = stubPaywall('hedera:testnet', 100_000n);
    expect((await pay()).status).toBe(200);
    const { payload } = decodePaymentSignatureHeader(signatures[0]!);
    const tx = Transaction.fromBytes(Buffer.from(payload.transaction as string, 'base64')) as TransferTransaction;
    const transfers = [...tx.hbarTransfers].map(([id, hbar]) => [id.toString(), hbar.toTinybars().toString()]);
    expect(Object.fromEntries(transfers)).toEqual({ '0.0.5': '-100000', '0.0.42': '100000' });
  });

  const limited = (limit: { amount: bigint; payTo: string }) =>
    payingFetch('0.0.5', PrivateKey.generateECDSA().toStringRaw(), limit)('http://localhost/paid');

  it('signs a payment that matches the limit exactly', async () => {
    const signatures = stubPaywall('hedera:testnet', 100_000n);
    expect((await limited({ amount: 100_000n, payTo: '0.0.42' })).status).toBe(200);
    expect(signatures).toHaveLength(1);
  });

  it.each([
    ['a smaller amount', { amount: 100_001n, payTo: '0.0.42' }, '0.0.0'],
    ['a larger amount', { amount: 99_999n, payTo: '0.0.42' }, '0.0.0'],
    ['another payee', { amount: 100_000n, payTo: '0.0.43' }, '0.0.0'],
    ['another asset', { amount: 100_000n, payTo: '0.0.42' }, '0.0.429274'],
  ])('with a limit, refuses %s', async (_name, limit, asset) => {
    const signatures = stubPaywall('hedera:testnet', 100_000n, asset);
    await expect(limited(limit)).rejects.toThrow(/filtered out by policies|rejected by spendControls/);
    expect(signatures).toHaveLength(0);
  });

  it('refuses to pay more than the cap', async () => {
    const signatures = stubPaywall('hedera:testnet', MAX_TINYBARS_PER_PAYMENT + 1n);
    await expect(pay()).rejects.toThrow(/spendControls/);
    expect(signatures).toHaveLength(0);
  });

  it('refuses mainnet', async () => {
    const signatures = stubPaywall('hedera:mainnet', 100_000n);
    await expect(pay()).rejects.toThrow(/No network\/scheme registered/);
    expect(signatures).toHaveLength(0);
  });

  // 0.0.429274 is testnet USDC, which x402 allows by default.
  it.each(['0.0.429274', '0.0.999'])('refuses asset %s', async (asset) => {
    const signatures = stubPaywall('hedera:testnet', 100_000n, asset);
    await expect(pay()).rejects.toThrow(/filtered out by policies|rejected by spendControls/);
    expect(signatures).toHaveLength(0);
  });

  const errorChain = (error: unknown): string =>
    error instanceof Error ? `${error.message}\n${error.stack}\n${errorChain(error.cause)}` : String(error);

  const thrownBy = (act: () => unknown): unknown => {
    try {
      act();
    } catch (error) {
      return error;
    }
    throw new Error('did not throw');
  };

  it.each(['not-a-key-SECRET', `0xzz${'a'.repeat(62)}`, 'ab'.repeat(31)])(
    'does not echo the malformed private key %s',
    (key) => {
      const error = thrownBy(() => payingFetch('0.0.5', key)) as Error;
      expect(error.message).toBe('invalid ECDSA or DER private key for account 0.0.5');
      expect(error.cause).toBeUndefined();
      expect(errorChain(error)).not.toContain(key);
    },
  );

  it('does not echo a key passed in the account id position', () => {
    const key = 'ab'.repeat(32);
    const error = thrownBy(() => payingFetch(key, '0.0.5'));
    expect((error as Error).message).toBe('invalid Hedera account id');
    expect(errorChain(error)).not.toContain(key);
  });
});
