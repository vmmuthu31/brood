// Live testnet probe: one paid request from the buyer to the meter account.
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from '@x402/core/http';
import { paymentMiddleware } from '@x402/express';
import express from 'express';
import { checkId } from '../src/app/config.ts';
import { payingFetch, readSettlement } from '../src/payments/x402-client.ts';
import { paidRoute, resourceServer } from '../src/payments/x402-server.ts';

const required = ['METER_ID', 'BUYER_ID', 'BUYER_KEY'];
const missing = required.filter((name) => !process.env[name]);
if (missing.length > 0) {
  console.error(`probe: missing env vars: ${missing.join(', ')}. Copy .env.example to .env and fill them in.`);
  process.exit(1);
}
const { METER_ID, BUYER_ID, BUYER_KEY } = process.env as Record<string, string>;
// Before anything uses them: the route and the 402 answer would print a key pasted here.
try {
  checkId('METER_ID', METER_ID);
  checkId('BUYER_ID', BUYER_ID);
} catch (error) {
  console.error(`probe: ${(error as Error).message}`);
  process.exit(1);
}

const buyerFetch = payingFetch(BUYER_ID, BUYER_KEY);
const app = express();
app.use(paymentMiddleware({ 'GET /paid': paidRoute(METER_ID, 100_000n, 'Brood probe') }, resourceServer()));
app.get('/paid', (_req, res) => {
  res.json({ ok: true });
});

const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/paid`;

try {
  const unpaid = await fetch(url);
  console.log('unpaid status:', unpaid.status);
  console.log('402 body:', await unpaid.text());
  const required402 = unpaid.headers.get('PAYMENT-REQUIRED');
  console.log('PAYMENT-REQUIRED:', required402 ? JSON.stringify(decodePaymentRequiredHeader(required402), null, 2) : null);

  const paid = await buyerFetch(url);
  console.log('paid status:', paid.status);
  console.log('paid body:', await paid.text());
  const header = paid.headers.get('PAYMENT-RESPONSE');
  console.log('raw PAYMENT-RESPONSE:', header);
  if (header) {
    console.log('decoded:', JSON.stringify(decodePaymentResponseHeader(header), null, 2));
    const settlement = readSettlement(header);
    console.log('settlement:', settlement);
  }
  if (paid.status !== 200 || !header) {
    console.error('probe: payment failed');
    process.exitCode = 1;
  }
} finally {
  server.close();
}
