# Testnet probe results

Run on 2026-12-01, about 09:42 UTC. All checks that ran are read-only and need no key. No account was created, no faucet used, and no payment made.

| Check | Status |
|---|---|
| x402 payment (`pnpm probe`) | not tested: needs user keys |
| LLM endpoint | not tested: needs `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY` |
| Facilitator `GET /supported` | works |
| Unpaid request gets 402 with our price | works |
| Mirror node `/api/v1/accounts/{account}` | works |
| Mirror node `/api/v1/transactions` | works |
| Mirror node `/api/v1/network/exchangerate` | works |
| Chainlink HBAR/USD on Hedera testnet | works |
| SaucerSwap testnet router `0.0.1414040` quote | not tested: left out of this run |
| ENSv2 ETHRegistry has code on Sepolia | works |

## Pinned time and oracle (stage 2, task 2)

Run on 2026-12-02, about 09:00 UTC, read-only, no key. `asOf` was one hour before the run (`1796178739.000000000` by curl, `1796179009.000000000` through `mirrorFetcher`). Every route honours it, so none is made to refuse `asOf`. To tell "honoured" from "ignored", each route was also called with `1790000000.000000000` (about 2026-09-21) and gave an answer from then.

| Route | Query added | Result |
|---|---|---|
| `/api/v1/accounts/0.0.2` | `timestamp=lte:<asOf>` | works: HTTP 200, `balance.timestamp` `1796178119.335308873` (not after asOf). With the old asOf: `1789999809.659905104`, balance `3388400928349641071`, against `3384455146630009185` now |
| `/api/v1/transactions?account.id=0.0.2&limit=10` | `&timestamp=lte:<asOf>` | works: HTTP 200, newest `consensus_timestamp` `1796178737.718712104`. With the old asOf: `1789999999.560051104` |
| `/api/v1/network/exchangerate` | `timestamp=<asOf>` | works: HTTP 200, `timestamp` `1796176861.452659004`, `current_rate` `{"cent_equivalent":154091,"hbar_equivalent":30000}`. With the old asOf: `timestamp` `1789488065.280160388` |
| `eth_call` `0xfeaf968c` to `0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a` via `https://testnet.hashio.io/api` | none | works: HTTP 200, 160-byte result (five words). Answer `0x4da880` = `5089408` (0.05089408 USD), updatedAt `0x6b0f8fcb` = `1796181963` |

The oracle has no historical form: `latest` is fixed in the request, and `oracle.hbar_usd` refuses `asOf` with `ParamError`. Through `mirrorFetcher` the oracle returned `{"price_usd":0.05089408,"updated_at":1796181975,"stale":false}`.

## Example request under the stage 2 examiner (stage 2, task 10)

Run on 2026-12-03, read-only, no key, no payment. `examples/balance-request.json` now carries `asOfOffsetSeconds: 3600` (the buyer kit turns it into an `asOf` one hour before it runs) and one cross-check, `balance` against `/balance/balance` of `mirror.account`, tolerance 0. Through `mirrorFetcher`, with a hand-written `map` service (`account` from `/account`, `balance` from `/balance/balance`) and the example's visible and hidden cases (`0.0.3`, `0.0.4`, `0.0.5`), `examine` returned `pass` with no failures. No oracle cross-check is in the example (it has no price field, and the oracle has no historical form).

## Facilitator

`GET https://api.testnet.blocky402.com/supported` returned HTTP 200. The Hedera entry:

```json
{"x402Version":2,"scheme":"exact","network":"hedera:testnet","extra":{"feePayer":"0.0.7162784","assetTransferMethods":["cryptoTransfer","transferExecutor"],"executors":["0.0.11141171","0.0.11223704","0.0.11426068"]}}
```

## Unpaid request (real 402 shape)

A local express route built with `resourceServer()` and `paidRoute("0.0.2", 100_000n, "Brood probe")` was called without payment. `0.0.2` is a placeholder payee. Status 402, body `{"error":"Payment required"}`. The requirements are in the base64 `PAYMENT-REQUIRED` response header, not in the body. Decoded:

```json
{
  "x402Version": 2,
  "error": "Payment required",
  "resource": { "url": "http://127.0.0.1:60853/paid", "description": "Brood probe", "mimeType": "" },
  "accepts": [
    {
      "scheme": "exact",
      "network": "hedera:testnet",
      "amount": "100000",
      "asset": "0.0.0",
      "payTo": "0.0.2",
      "maxTimeoutSeconds": 300,
      "extra": { "feePayer": "0.0.7162784" }
    }
  ]
}
```

## Settlement header

Not observed live. From the `@x402/core` 2.32.0 types, the middleware sends `PAYMENT-RESPONSE`: base64 JSON with `success`, `transaction`, `network`, and optional `payer`, `errorReason`, `amount`.

## Mirror node

Base `https://testnet.mirrornode.hedera.com`, all HTTP 200.

- `/api/v1/accounts/0.0.2`: `account` `"0.0.2"`, `balance.balance` `3384460476858585549` (tinybars). This is above JavaScript's safe integer range, so plain `JSON.parse` loses precision.
- `/api/v1/transactions?account.id=0.0.2&limit=1`: one entry, `transaction_id` `0.0.90-1796118119-153000508`, `result` `SUCCESS`.
- `/api/v1/network/exchangerate`: `current_rate` `{"cent_equivalent":157754,"hbar_equivalent":30000}` (about 5.258 US cents per HBAR).

## Chainlink HBAR/USD

RPC `https://testnet.hashio.io/api`, chain id `0x128` (296). Contract `0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a`.

- `eth_getCode`: non-empty.
- `description()`: `HBAR / USD`.
- `decimals()`: 8.
- `latestRoundData()`: answer `5274136` (0.05274136 USD), updatedAt `1796117684` (2026-12-01T09:34:44Z), about 8 minutes old.

## ENSv2 ETHRegistry

RPC `https://ethereum-sepolia-rpc.publicnode.com`, chain id `0xaa36a7` (11155111), block `0xbae955`. `eth_getCode` for `0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4` returned 16000 bytes of code. This shows only that a contract exists at the address, not that it is the ENSv2 registry.

## End-to-end run (`pnpm e2e`)

**Not yet run.** It needs the user's accounts, keys and a model endpoint. There are no HashScan links, settlement ids or topic id to record yet.

Checked without keys: the offline end-to-end test (now with a sandboxed code spec, the Red Team, signed verdicts and fee booking) (`test/e2e.test.ts`, fake facilitator, mirror node, model and topic submission), and, read-only on 2026-12-01, the example request's exam against the live mirror node with a hand-written service description (verdict `pass`).
