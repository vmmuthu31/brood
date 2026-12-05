import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
import type { RouteConfig } from '@x402/core/server';
import { ExactHederaScheme } from '@x402/hedera/exact/server';

export const FACILITATOR_URL = 'https://api.testnet.blocky402.com';

export function resourceServer(): x402ResourceServer {
  return new x402ResourceServer(new HTTPFacilitatorClient({ url: FACILITATOR_URL })).register(
    'hedera:testnet',
    new ExactHederaScheme(),
  );
}

/** Route config priced in tinybars of HBAR (asset 0.0.0). */
export function paidRoute(payTo: string, amount: bigint, description: string) {
  if (amount <= 0n) throw new RangeError(`price must be positive tinybars, got ${amount}`);
  return {
    accepts: [
      {
        scheme: 'exact',
        network: 'hedera:testnet',
        payTo,
        price: { asset: '0.0.0', amount: amount.toString() },
      },
    ],
    description,
  } satisfies RouteConfig;
}
