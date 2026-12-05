# Brood Foundation (Stages 0 and 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One request becomes one examined, paid data service on Hedera testnet, with Brood paying for inference and publishing its books.

**Architecture:** An event-sourced kernel owns all state and money. The model only emits a declarative service description, which code validates, examines and serves over x402. Stages 2 to 5 (sandbox and Red Team, Warranty Vault, Underwriter, Registry) get their own plans.

**Tech Stack:** Node 26, TypeScript, pnpm, vitest 5, `node:sqlite`, zod 4, express 5, `@x402/{core,express,fetch,hedera}` 2.32.0, `@hiero-ledger/sdk` 2.90.1.

**Spec:** `docs/superpowers/specs/2026-12-01-brood-design.md`

## Global Constraints

- Testnet only (`hedera:testnet`); zero spend: faucets, free-tier or local models, free hosting.
- Check the event's rule on writing code before the start. If forbidden, do not commit project code until then.
- Models propose, a deterministic kernel disposes. No model output reaches a key, a URL or a payment amount unvalidated.
- Money is `bigint` tinybars (1 HBAR = 100_000_000). No floating point money. HBAR asset id is `0.0.0`.
- Payments between accounts listed in `OWN_ACCOUNTS` are `internal` and never counted as revenue.
- The inference meter is ours: disclosed in the README, counted only as a cost.
- Secrets live in `.env`, which is git-ignored. The user creates the Hedera accounts and enters the keys.
- Facilitator: `https://api.testnet.blocky402.com`. Mirror node: `https://testnet.mirrornode.hedera.com`.
- Pin exact dependency versions.

## Deviations from the spec, for this stage only

| Spec                                | Stage 1                                                      | Restored in |
| ----------------------------------- | ------------------------------------------------------------ | ----------- |
| Deposit held in escrow              | Buyer pays an activation fee over x402 after a passing exam  | Stage 3     |
| Builder writes a transform function | Builder emits a field mapping; no generated code runs        | Stage 2     |
| Meter charges per token             | Fixed price per call (x402 `exact` needs the price up front) | stays       |
| `red_team`, `bonded` states         | Passed through with a `skipped` event                        | Stages 2, 3 |
| "Sold only if alive and covered"    | Alive check only                                             | Stage 3     |

## Review Focus

1. The same settlement is reported twice: one ledger entry (Task 3).
2. A source answers 200 with a missing field: caller gets 502 and is not charged (Task 8).
3. The model returns non-JSON or an unlisted source: build fails within budget, nothing is fetched (Task 7).
4. Inference is paid but the model call fails: the cost is still booked (Task 6).
5. A crash between sending and recording a payment: it is not sent again (Task 4).

## File Structure

```
src/domain/{money,types}.ts        shared types
src/kernel/{events,machine,outbox,quote}.ts
src/ledger/{ledger,hcs}.ts
src/payments/{x402-client,x402-server}.ts
src/meter/{server,client}.ts
src/sources/fetcher.ts             allowlisted data sources
src/foundry/{builder,examiner,pipeline}.ts
src/gateway/server.ts
src/buyer/cli.ts
scripts/{probe,e2e}.ts
test/*.test.ts                     one per src module
```

---

### Task 1: Scaffold and testnet probe

**Files:** Create `package.json`, `tsconfig.json`, `.gitignore`, `.env.example`, `src/payments/x402-client.ts`, `src/payments/x402-server.ts`, `scripts/probe.ts`, `docs/probe-results.md`

**Interfaces — Produces:**

- `payingFetch(accountId: string, privateKey: string): typeof fetch`
- `resourceServer(): x402ResourceServer`
- `paidRoute(payTo: string, amount: bigint, description: string)` returning a route config with `accepts: [{scheme:"exact", network:"hedera:testnet", payTo, price:{asset:"0.0.0", amount: amount.toString()}}]`
- `readSettlement(header: string): {txId: string; payer: string}` accepting either a `transaction` or `transactionId` field

- [ ] **Step 1:** User action: create three ECDSA testnet accounts at portal.hedera.com (foundry, meter, buyer) and fill `.env`: `FOUNDRY_ID/KEY`, `METER_ID/KEY`, `BUYER_ID/KEY`, `OWN_ACCOUNTS`, `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY`. Done when all three show a balance on HashScan.
- [ ] **Step 2:** `git init`, pnpm project (`"type":"module"`, scripts `test: vitest run`, `typecheck: tsc --noEmit`, `probe: node --env-file=.env scripts/probe.ts`). `.gitignore` includes `.env`, `*.db`.
- [ ] **Step 3:** Implement the four functions with `HTTPFacilitatorClient` (`@x402/core/server`), `ExactHederaScheme` (`@x402/hedera/exact/{server,client}`), `createClientHederaSigner`, `PrivateKey.fromStringECDSA`, `wrapFetchWithPayment`.
- [ ] **Step 4:** `probe.ts` starts an express route priced 100_000n tinybars payable to meter, calls it from buyer, prints the 402 body, status, raw `PAYMENT-RESPONSE` and decoded JSON.
- [ ] **Step 5:** Run `pnpm probe`. Expected: status 200 and a transaction id visible on HashScan testnet. If the price object or header shape differs from the interfaces above, fix `x402-*.ts` and record the real shape. Also record in `docs/probe-results.md`, each as works/fails with evidence: LLM endpoint, three mirror-node source URLs, Chainlink HBAR/USD `0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a`, SaucerSwap testnet router `0.0.1414040` quote, ENSv2 ETHRegistry `0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4` has code on Sepolia.
- [ ] **Step 6:** `pnpm typecheck` passes. Commit `chore: scaffold and testnet probe`.

**Gate:** if Step 5 payment fails, stop and fix before Task 2.

### Task 2: Events and state machine

**Files:** Create `src/domain/money.ts`, `src/domain/types.ts`, `src/kernel/events.ts`, `src/kernel/machine.ts`; Test `test/machine.test.ts`

**Interfaces — Produces:**

```ts
type State =
  | "requested"
  | "declined"
  | "quoted"
  | "building"
  | "red_team"
  | "exam"
  | "bonded"
  | "alive"
  | "quarantined"
  | "settled"
  | "retired"
  | "failed"
  | "refunded";
interface NewEvent {
  id: string;
  serviceId: string;
  type: "transition" | "note";
  actor: string;
  to?: State;
  inputHash: string;
  outputHash: string;
  cost: bigint;
  data: unknown;
}
class EventStore {
  constructor(path: string);
  append(e: NewEvent): boolean;
  all(serviceId?: string): NewEvent[];
}
function replay(events: NewEvent[]): Map<string, State>;
function transition(
  store: EventStore,
  serviceId: string,
  to: State,
  meta: Omit<NewEvent, "serviceId" | "type" | "to">,
): void;
function hashOf(value: unknown): string; // sha256 of key-sorted JSON, bigint as string
```

Allowed moves: requested→quoted|declined; quoted→building; building→red_team|failed; red_team→exam|building; exam→bonded|building|failed; bonded→alive; alive→quarantined|retired; quarantined→alive|settled; settled→retired; failed→refunded. A service with no events accepts only `requested`.

- [ ] **Step 1: Failing tests**

```ts
it("rejects an illegal move", () => {
  to("requested");
  expect(() => to("alive")).toThrow(/illegal/i);
});
it("ignores a duplicate event id", () => {
  expect(store.append(e)).toBe(true);
  expect(store.append(e)).toBe(false);
  expect(store.all()).toHaveLength(1);
});
it("replays to the same state after reopening", () => {
  walkToAlive();
  expect(replay(new EventStore(path).all()).get("s1")).toBe("alive");
});
it("hashes independently of key order", () =>
  expect(hashOf({ a: 1, b: 2n })).toBe(hashOf({ b: 2n, a: 1 })));
```

- [ ] **Step 2:** `pnpm test machine` fails.
- [ ] **Step 3:** Implement with `node:sqlite` `DatabaseSync`; append-only table, `id` primary key; no update or delete statements.
- [ ] **Step 4:** Tests pass. Commit `feat: event store and state machine`.

### Task 3: Ledger

**Files:** Create `src/ledger/ledger.ts`; Test `test/ledger.test.ts`

**Interfaces — Produces:**

```ts
interface Entry {
  txId: string;
  serviceId: string | null;
  direction: "in" | "out";
  kind: "capital" | "activation" | "call" | "inference" | "fee";
  counterparty: string;
  amount: bigint;
}
class Ledger {
  constructor(path: string, ownAccounts: string[]);
  record(e: Entry): boolean; // false if (txId, direction) already recorded
  books(serviceId?: string): {
    externalRevenue: bigint;
    externalCosts: bigint;
    internalIn: bigint;
    internalCosts: bigint;
    capital: bigint;
    netMargin: bigint;
  };
  entries(): (Entry & { internal: boolean })[];
}
```

Every `out` entry is a cost, split by whether the counterparty is in `ownAccounts`. `netMargin = externalRevenue - externalCosts - internalCosts`. `capital` and internal inflows never enter revenue.

- [ ] **Step 1: Failing tests**

```ts
it("never counts own wallets as revenue", () => {
  l.record(inbound(BUYER, 500n));
  l.record(inbound("0.0.999", 300n, "t2"));
  expect(l.books()).toMatchObject({
    externalRevenue: 300n,
    internalIn: 500n,
    netMargin: 300n,
  });
});
it("records a settlement once", () => {
  expect(l.record(x)).toBe(true);
  expect(l.record(x)).toBe(false);
});
it("keeps capital out of margin", () => {
  l.record(capital(10n ** 10n));
  expect(l.books().netMargin).toBe(0n);
});
it("deducts payments to our own meter", () => {
  l.record(outbound(METER, 40n));
  expect(l.books()).toMatchObject({
    internalCosts: 40n,
    externalCosts: 0n,
    netMargin: -40n,
  });
});
```

- [ ] **Step 2:** Fails. **Step 3:** Implement. **Step 4:** Passes. Commit `feat: ledger with internal-flow separation`.

### Task 4: Outbox

**Files:** Create `src/kernel/outbox.ts`; Test `test/outbox.test.ts`

**Interfaces — Produces:**

```ts
class Outbox {
  constructor(path: string);
  run<T>(
    key: string,
    act: () => Promise<T>,
    recover: () => Promise<T | null>,
  ): Promise<T>;
}
```

Rows move `pending → done`. A `done` key returns the stored result. A `pending` key from an earlier crash calls `recover`; a result completes the row; `null` throws `NeedsReview` and never calls `act` again. An `act` that throws leaves the row pending.

- [ ] **Step 1: Failing tests** `runs act once for two calls`; `after a crash calls recover, not act`; `unrecoverable pending throws NeedsReview and act count stays 1`; `concurrent calls with one key invoke act once`.
- [ ] **Step 2:** Fails. **Step 3:** Implement (insert row before calling `act`; in-process promise map for concurrency). **Step 4:** Passes. Commit `feat: idempotent outbox`.

### Task 5: Quoting

**Files:** Create `src/kernel/quote.ts`; Test `test/quote.test.ts`

**Interfaces — Produces:**

```ts
interface QuoteInput {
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
function quote(i: QuoteInput): {
  accept: boolean;
  income: bigint;
  cost: bigint;
  reason: string;
};
```

`income = activationFee + pricePerCall*expectedCalls`; `cost = buildCost + buildCost*repairProbBps/10000 + runningCost + premium`; accept iff `pricePerCall >= priceFloor` and `income >= cost*(10000+marginBps)/10000`. Defaults used by the pipeline: calls 20, repair 5000, margin 2000, premium 0.

- [ ] **Step 1: Failing tests** with `buildCost 1000n, repair 5000, running 0n, margin 2000` (threshold 1800n): income 1800n accepts; 1799n declines; price below floor declines with reason containing `floor`.
- [ ] **Step 2–4:** Fail, implement, pass. Commit `feat: quoting rule`.

### Task 6: Paid inference meter

**Files:** Create `src/meter/server.ts`, `src/meter/client.ts`; Test `test/meter.test.ts`

**Interfaces**

- Consumes: Task 1 payment functions; `Ledger`, `Outbox`.
- Produces: `meterApp(opts: {payTo: string; price: bigint; complete: (prompt: string) => Promise<string>; paywall?: RequestHandler}): Express` serving `POST /complete {prompt} -> {text}`; `infer(deps: {fetch: typeof fetch; url: string; ledger: Ledger; outbox: Outbox; meterId: string; price: bigint}, jobId: string, prompt: string): Promise<string>`.

The meter calls an OpenAI-compatible `POST {LLM_BASE_URL}/chat/completions` with `temperature: 0`. A settled payment must be booked from the `PAYMENT-RESPONSE` header whatever the status. x402 normally skips settlement on a failed response; if no header arrives, nothing is booked.

- [ ] **Step 1: Failing tests** with a fake fetch: `books one inference cost per successful job`; `books the cost when the response carries a settlement but status is 500, then throws`; `books nothing without a settlement header`; `same jobId twice pays once`; `quota error from the model returns 503`.
- [ ] **Step 2–4:** Fail, implement, pass. Commit `feat: paid inference meter`.

### Task 7: Sources, builder, examiner

**Files:** Create `src/sources/fetcher.ts`, `src/foundry/builder.ts`, `src/foundry/examiner.ts`; Test `test/foundry.test.ts`

**Interfaces — Produces:**

```ts
type SourceId =
  | "mirror.account"
  | "mirror.transactions"
  | "mirror.exchangerate";
type Fetcher = (
  source: SourceId,
  params: Record<string, string>,
) => Promise<unknown>;
const ServiceSpec: z.ZodType<{
  source: SourceId;
  fields: Record<string, string /* JSON pointer */>;
}>;
interface Case {
  params: Record<string, string>;
  expect?: Record<string, unknown>;
}
interface Exam {
  outputSchema: Record<string, "string" | "number" | "boolean">;
  rules: { field: string; op: "min" | "max" | "nonEmpty"; value?: number }[];
  maxLatencyMs: number;
  visible: Case[];
  hiddenHash: string;
}
function execute(
  spec: ServiceSpec,
  params: Record<string, string>,
  schema: Exam["outputSchema"],
  f: Fetcher,
): Promise<Record<string, unknown>>; // throws SourceError | MappingError
function build(
  need: string,
  exam: Exam,
  ask: (prompt: string) => Promise<string>,
  maxAttempts: number,
): Promise<ServiceSpec>;
function examine(
  spec: ServiceSpec,
  exam: Exam,
  hidden: { cases: Case[]; salt: string },
  f: Fetcher,
): Promise<{ verdict: "pass" | "fail" | "inconclusive"; failures: string[] }>;
```

Source URLs on the mirror node: `mirror.account` → `/api/v1/accounts/{account}`; `mirror.transactions` → `/api/v1/transactions?account.id={account}&limit=10`; `mirror.exchangerate` → `/api/v1/network/exchangerate` (no params). `expect` values compare by deep equality. `account` params must match `^0\.0\.\d{1,10}$`; unknown params are rejected; URLs are built only in `fetcher.ts`; redirects are not followed; timeout 5000 ms. `hiddenHash = hashOf({cases, salt})`. `hidden` must hold at least one case. `build` never receives `hidden`.

- [ ] **Step 1: Failing tests**

```ts
it("rejects a non-allowlisted source without fetching"); // ask returns {"source":"http://evil"}; fetch spy count 0; build rejects
it("stops after maxAttempts on non-JSON"); // ask spy called exactly 2 times for maxAttempts 2
it("fails a mismatched hidden commitment"); // verdict 'fail', failure mentions 'commitment'
it("fails a mapping that ignores params"); // hidden cases expect different values per account
it("is inconclusive on a source outage"); // fetcher throws SourceError
it("fails a missing field or wrong type"); // MappingError -> 'fail'
it("rejects an account param containing a path"); // '0.0.1/../x' throws
it("never puts hidden values in the build prompt"); // captured prompt lacks the hidden account id
```

- [ ] **Step 2–4:** Fail, implement, pass. Commit `feat: sources, builder and examiner`.

### Task 8: Pipeline and gateway

**Files:** Create `src/foundry/pipeline.ts`, `src/gateway/server.ts`; Test `test/gateway.test.ts`

**Interfaces**

- Consumes: everything above.
- Produces HTTP:
  - `POST /requests {need, exam, pricePerCall, activationFee}` → `{id, state, quote}`
  - `POST /requests/:id/exam {cases, salt}` → runs build and exam → `{state, failures}`
  - `POST /requests/:id/activate` → x402, price = activation fee → `bonded → alive`
  - `GET /services/:id?…params` → x402, price = pricePerCall → mapped data
  - `GET /services/:id`-state and totals at `GET /requests/:id`, `GET /books`
- `gatewayApp(deps: {store, ledger, fetcher, ask, paywall: (amount: bigint) => RequestHandler, foundryId: string}): Express`

Quote inputs: `buildCost = meter price * 2` (two attempts), `runningCost 0n`, `priceFloor 10_000n`. The quote's numbers are stored in the `quoted` or `declined` event. Amounts arrive as decimal strings and must be positive integers. Request body limit 16 kB. State is checked before the paywall, so a non-alive service answers 409 without asking for payment. Data is produced before settlement: a failure answers 502 and nothing settles. Revenue is recorded on response `finish` from the settlement header. Inconclusive exams leave the service in `exam` for retry; a failed exam allows one rebuild, then `failed → refunded`.

- [ ] **Step 1: Failing tests** (fake paywall that sets the settlement header only when status < 400): `declined quote never calls the model`; `activation before a passing exam is 409`; `activation moves to alive and books activation`; `paid call books one call entry`; `source missing a field returns 502 and books nothing`; `dead service returns 409 without a 402`; `negative or fractional price is 400`; `own-wallet payer is booked internal`.
- [ ] **Step 2–4:** Fail, implement, pass. Commit `feat: pipeline and x402 gateway`.

### Task 9: Publish to HCS and reconcile

**Files:** Create `src/ledger/hcs.ts`; Test `test/hcs.test.ts`

**Interfaces — Produces:**

```ts
type Submit = (topicId: string, message: string) => Promise<string /* txId */>;
function publishPending(deps: {
  ledger: Ledger;
  store: EventStore;
  outbox: Outbox;
  submit: Submit;
  topicId: string;
}): Promise<number>;
function reconcile(
  ledger: Ledger,
  accountId: string,
  mirrorFetch: typeof fetch,
): Promise<{ missing: string[]; unmatched: string[] }>;
```

One message per ledger entry and per verdict event, under 1024 bytes, containing ids, amounts, `internal`, and hashes only. `missing` = chain transfers for the account absent from the ledger; `unmatched` = ledger entries absent on chain. Normalise `0.0.x@s.n` and `0.0.x-s-n` transaction ids before comparing.

- [ ] **Step 1: Failing tests** `publishes each item once across two runs`; `message omits request text and stays under 1024 bytes`; `reconcile matches both id formats`; `reconcile follows mirror pagination links`.
- [ ] **Step 2–4:** Fail, implement with `TopicMessageSubmitTransaction`, pass. Commit `feat: HCS publication and reconciliation`.

### Task 10: Buyer kit, end-to-end run, README

**Files:** Create `src/buyer/cli.ts`, `scripts/e2e.ts`, `README.md`

**Interfaces — Consumes:** the Task 8 HTTP API. Produces CLI `node --env-file=.env src/buyer/cli.ts <request.json> --url <gateway>` that commits the hidden hash, requests, reveals, activates and makes one paid call, printing HashScan links.

- [ ] **Step 1:** Implement the CLI and `examples/balance-request.json` (need: HBAR balance of an account; source `mirror.account`; field `balance` number, rule `min 0`).
- [ ] **Step 2:** `e2e.ts` starts meter and gateway, runs the CLI flow, publishes to HCS, reconciles. Expected output: `state=alive`, one `inference` cost, one `activation` and one `call` entry marked internal, `externalRevenue=0`, `missing=[] unmatched=[]`.
- [ ] **Step 3:** README: setup, architecture, economic model, disclosures (our meter, our test buyer, Stage 1 limits), a "what would make this fail" section, five-minute guide for an outside team using their own wallet.
- [ ] **Step 4:** `pnpm typecheck && pnpm test` pass; paste the e2e HashScan links into `docs/probe-results.md`. Commit `feat: buyer kit and end-to-end run`.

**Stage exit:** an outside team's wallet completes the buyer flow and `externalRevenue > 0`.

## Not in this plan

Adaptive balance behaviour, model routing, sandbox, Red Team and benchmark (Stage 2); Warranty Vault, retests, payouts (3); Underwriter (4); Registry (5); dashboard and videos (6). The pre-registered benchmark belongs to Stage 2.
