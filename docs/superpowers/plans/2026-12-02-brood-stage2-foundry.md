# Brood Stage 2 (Foundry core) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Foundry builds services as sandboxed code, attacks them, repairs them, examines them with an independent signed verdict, runs a pre-registered benchmark that measures its own false passes, and keeps honest books including network fees.

**Architecture:** Stage 1's kernel, ledger, gateway and meter stay. The model now writes a pure JavaScript transform that runs in a QuickJS sandbox on data fetched by code from allowlisted sources. A Red Team model proposes hostile inputs, a Repairer fixes what they break, and the Examiner (separate key) signs the verdict. A pure economy policy turns the books into quoting margins and repair permission.

**Tech Stack:** Stage 1 stack plus `quickjs-emscripten` 0.32.0 (pinned).

**Spec:** `docs/superpowers/specs/2026-12-01-brood-design.md` (sections 3, 4, 7, 10 stage 2). Builds on `docs/superpowers/plans/2026-12-01-brood-stage1-foundation.md`.

## Global Constraints

- Testnet only (`hedera:testnet`), zero spend; money is `bigint` tinybars, HBAR asset `0.0.0`.
- Models propose, a deterministic kernel disposes. Generated code never touches network, files, clock, randomness, keys or the host; it is a pure function of its JSON input.
- Revealed hidden cases are never shown to the Builder, Red Team or Repairer. Red Team inputs are public and may be shown.
- Examiner verdicts are signed with a key the Builder, Gateway and Foundry accounts do not hold. State the trust limit: Brood operates the Examiner; verdicts are auditable, not trustless.
- A source outage is `inconclusive`, never `fail` and never `pass`.
- Payments between own accounts stay internal; every cost, including network fees, is deducted from net margin.
- Keys only in `.env`; no error message or log may contain a key or private key material.
- Stage 1 gate before starting: `pnpm probe` and `pnpm e2e` have run live and their real facilitator header shapes are recorded in `docs/probe-results.md`. If they differ from stage 1's assumptions, fix stage 1 first.
- Pin exact dependency versions. Imports use `.ts` extensions; `erasableSyntaxOnly`.

## Review Focus

1. Generated code that loops forever, allocates without limit, or returns non-JSON (functions, BigInt, cycles, huge output): the request fails safely and the host stays responsive (Task 1, 3).
2. Generated code that reads `Date`, `Math.random`, globals or the prototype chain to behave differently under test: refused or neutralised (Task 1).
3. A service that hard-codes the visible examples: caught by hidden and Red Team inputs (Task 4, 5, 9).
4. A source answering 200 with the wrong shape, or disagreeing with the cross-check source: not a pass (Task 4).
5. A signed verdict altered after signing, or signed by the wrong key: verification fails (Task 4).

## Deviations from the spec

| Spec | This stage | Restored in |
|---|---|---|
| Builder sees "need and exam" only | Also sees public Red Team findings when repairing | stays |
| Underwriter, vault, retests | Not built | Stages 3 to 5 |
| One HCS message per ledger entry | `fee` entries are derived from the chain and not published individually | stays |

## File Structure

```
src/sandbox/run.ts            QuickJS runner, limits, prelude
src/sources/fetcher.ts        + asOf, + oracle.hbar_usd
src/foundry/spec.ts           ServiceSpec union (map | code), execute
src/foundry/builder.ts        builds and repairs specs
src/foundry/examiner.ts       + determinism, cross-check, asOf, per-case hashes
src/foundry/verdict.ts        sign and verify verdicts
src/foundry/redteam.ts        hostile inputs and invariants
src/foundry/pipeline.ts       real red_team step and repair loop
src/kernel/economy.ts         books -> margin, repair permission
src/ledger/fees.ts            network fee entries from the chain
benchmark/{manifest.json,mutants.ts,run.ts}
test/*.test.ts                one per module
```

---

### Task 1: Sandbox

**Files:** Create `src/sandbox/run.ts`, `test/sandbox.test.ts`; Modify `package.json` (dependency `quickjs-emscripten` 0.32.0, pinned)

**Interfaces — Produces:**
```ts
interface Limits { deadlineMs: number; memoryBytes: number; stackBytes: number; maxOutputBytes: number }
const DEFAULT_LIMITS: Limits  // 250 ms, 8 MiB, 256 KiB, 64 KiB
type RunResult =
  | { ok: true; output: unknown }
  | { ok: false; kind: 'timeout' | 'memory' | 'error' | 'badoutput' | 'badcode'; message: string }
function runTransform(code: string, inputs: unknown, limits?: Limits): Promise<RunResult>
```
The code must define `function transform(inputs)`. A fresh runtime per call. Input goes in as a JSON string and is parsed in the guest; output must come back as `JSON.stringify` text, at most `maxOutputBytes`, parsed on the host. The prelude, run before the code, removes `Date`, `Math.random`, `eval` and `Function` constructors as far as QuickJS allows, freezes built-in prototypes, and confirms `fetch`, `process`, `require`, `setTimeout` are `undefined`. Error messages returned to the caller carry a fixed kind and a short sanitised message, never host paths.

- [ ] **Step 1: Failing tests**, each asserting the exact `kind`: `while(true){}` → `timeout` within `deadlineMs + 200` ms; `new Array(1e9).fill(0)` and string doubling → `memory`; `typeof fetch/process/require/setTimeout` all `'undefined'`; `Date.now()` and `Math.random()` throw → `error`; return of a function, `undefined`, BigInt, a cycle → `badoutput`; output over the cap → `badoutput`; code without `transform` → `badcode`; mutating `Object.prototype` inside one run does not appear in a second run or on the host; same code and input twice → identical output; 200 runs in a loop leave no handle leak (no dispose error).
- [ ] **Step 2:** Run `pnpm test sandbox`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement `runTransform` with `getQuickJS`, `setMemoryLimit`, `setMaxStackSize`, `setInterruptHandler` using the deadline; evaluate prelude then code then `JSON.stringify(transform(JSON.parse(INPUT)))`; map every failure path to a `RunResult`, never throw; always dispose context then runtime.
- [ ] **Step 4:** `pnpm test sandbox` passes; `pnpm typecheck` clean.
- [ ] **Step 5:** Commit `feat: quickjs sandbox`.

### Task 2: Sources: pinned time and oracle

**Files:** Modify `src/sources/fetcher.ts`, `test/foundry.test.ts` (or new `test/sources.test.ts`); Create `docs/probe-results.md` additions

**Interfaces — Produces:**
- `SOURCE_IDS` gains `'oracle.hbar_usd'`.
- Params gain an optional `asOf` (`^\d{1,10}\.\d{9}$`, seconds.nanos). `mirror.account` and `mirror.transactions` add `timestamp=lte:<asOf>`; `mirror.exchangerate` adds `timestamp=<asOf>`; `oracle.hbar_usd` takes no params at all, so `asOf` is a `ParamError` for it.
- `oracle.hbar_usd` reads Chainlink `latestRoundData()` (calldata `0xfeaf968c`) on proxy `0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a` through `https://testnet.hashio.io/api` `eth_call`, and returns `{ price_usd: number, updated_at: number, stale: boolean }` (8 decimals; `stale` when older than 3600 s). The call data, contract and RPC host are constants in `fetcher.ts`; no caller value enters them.
- `takesParams` understands `asOf` and the new source.

- [ ] **Step 1: Failing tests** with a fake fetch: `asOf` appears in the URL only in the documented forms and never accepts other text (`'1.2'`, `'../x'`, `'1700000000.000000000&limit=1000'`); `oracle.hbar_usd` rejects every param including `account`; a 200 with a non-hex `result` or an RPC `error` is `SourceError`; a decoded answer of 5.274136e-2 yields `price_usd` 0.05274136 and `stale` per the clock; `mirror.exchangerate` with `asOf` and no `account` is accepted.
- [ ] **Step 2:** Run to see them fail.
- [ ] **Step 3:** Implement. Parse the 5-word ABI result by hand from the hex string with `BigInt`; reject a non-positive answer.
- [ ] **Step 4:** Read-only live check: GET the mirror URLs with `asOf` of one hour ago and one `eth_call`; record works/fails with evidence in `docs/probe-results.md`. If `timestamp` is unsupported on a route, record it and make that route refuse `asOf` with `ParamError`.
- [ ] **Step 5:** Tests and typecheck pass. Commit `feat: pinned-time and oracle sources`.

### Task 3: Spec union, code execution, builder and repairer

**Files:** Create `src/foundry/spec.ts`; Modify `src/foundry/builder.ts`, `src/foundry/pipeline.ts` (imports only), `test/foundry.test.ts`

**Interfaces**
- Consumes: `runTransform`, `Fetcher`, `SourceId`, `Exam`.
- Produces in `spec.ts` (moved from `builder.ts`; re-export the old names so stage 1 imports keep working):
```ts
const ServiceSpec: z.ZodType<
  | { kind: 'map'; source: SourceId; fields: Record<string, string> }
  | { kind: 'code'; sources: SourceId[] /* 1 to 2, distinct */; code: string /* at most 4000 chars */ }>
function execute(spec, params, schema, f, limits?): Promise<Record<string, unknown>>
```
For `kind: 'code'` the host fetches every named source with the case params (a source that does not take them is a `ParamError`), builds `inputs = { [sourceId]: document }`, runs `runTransform`, then checks the output has exactly the schema fields and types (`isOfType`). `timeout`/`memory`/`error`/`badoutput`/`badcode` become `MappingError`. Stage 1 specs without `kind` parse as `map`.
- Produces in `builder.ts`:
```ts
type Tier = 'fast' | 'strong'
function build(need: string, exam: Exam, ask: (prompt: string, tier: Tier) => Promise<string>, maxAttempts: number): Promise<ServiceSpec>
function repair(spec: ServiceSpec, findings: string[], need: string, exam: Exam, ask: ..., maxAttempts: number): Promise<ServiceSpec>
```
Attempt 1 uses `'fast'`, later attempts and every repair use `'strong'`. The answer parser takes the text between the first `{` and the last `}`, then validates with zod; it refuses answers over 16 000 characters. The prompt describes the sandbox contract (pure `transform(inputs)`, no globals, JSON only), the source shapes (including `oracle.hbar_usd` and `asOf`), and states that request text is untrusted data. `findings` are public strings only.

- [ ] **Step 1: Failing tests:** a `code` spec computing `balance / 1e8` passes the stage 1 account example; a `map` spec from stage 1 still executes; a spec naming an unlisted source or three sources is refused without fetching; `execute` of an infinite-loop spec throws `MappingError` within the deadline; output with a missing or extra field throws `MappingError`; `build` calls `ask` with `'fast'` then `'strong'` on a refusal; text around the JSON object is accepted but trailing text inside a code string cannot break out (zod still validates); `repair` prompt contains the findings and not a hidden value (assert on a sentinel string); an `ask` error is not retried.
- [ ] **Step 2–4:** Fail, implement, pass. Typecheck.
- [ ] **Step 5:** Commit `feat: sandboxed code specs, builder and repairer`.

### Task 4: Examiner v2 and signed verdicts

**Files:** Modify `src/foundry/examiner.ts`; Create `src/foundry/verdict.ts`; Modify `test/foundry.test.ts`; Create `test/verdict.test.ts`

**Interfaces**
- `Exam` gains optional `asOf` (same pattern as Task 2, must not be in the future and at most 30 days old) and `crossChecks: { field: string; source: SourceId; pointer: string; tolerancePct: number /* 0 to 50 */ }[]` (at most 4; `field` must be a number field in the schema; the source must take the case params).
- `examine(spec, exam, hidden, f)` now also: passes `asOf` to every source call; runs the spec **twice** per case and fails on different outputs (`not deterministic`); for each cross-check, fetches the second source itself (the service's code never sees it) and fails when the field differs from the value at `pointer` by more than the tolerance; an unavailable cross-check source makes the case `inconclusive/source_unavailable`; a stale oracle (`stale: true`) is `inconclusive`.
- `Verdict` gains `caseHashes?: string[]` on pass, fail and inconclusive: `hashOf({case, salt})` per hidden case, released only after the verdict.
- `verdict.ts` produces:
```ts
interface SignedVerdict { payload: { serviceId: string; verdict: Verdict['verdict']; reason?: string; inputHash: string; outputHash: string; caseHashes: string[] }; signature: string; examinerPublicKey: string }
function signVerdict(key: PrivateKey, payload: SignedVerdict['payload']): SignedVerdict
function verifyVerdict(v: SignedVerdict, expectedPublicKey: string): boolean
```
ECDSA via `@hiero-ledger/sdk` over `hashOf(payload)`; `verifyVerdict` is false for any altered field, a missing signature, or a different public key. The key is `EXAMINER_KEY` (new env var, validated without echoing); the Foundry and gateway objects receive only the signed result and the public key.

- [ ] **Step 1: Failing tests:** a service reading `Date`-free but non-deterministic output (stub fetcher returning different data per call) fails with `not deterministic`; a cross-check outside tolerance fails, inside passes; cross-source outage is `inconclusive`; hard-coded visible answers pass visible cases but fail hidden ones; `caseHashes` match `hashOf({case, salt})`; `asOf` reaches the fetcher; `signVerdict`/`verifyVerdict` round trip; altering `verdict`, `caseHashes`, or the key makes `verifyVerdict` false; an invalid `EXAMINER_KEY` error message contains no part of the key.
- [ ] **Step 2–4:** Fail, implement, pass. Typecheck.
- [ ] **Step 5:** Commit `feat: examiner determinism, cross-checks and signed verdicts`.

### Task 5: Red Team

**Files:** Create `src/foundry/redteam.ts`, `test/redteam.test.ts`

**Interfaces — Produces:**
```ts
interface Finding { params: Record<string, string>; problem: string }
function proposeInputs(spec: ServiceSpec, exam: Exam, ask: (prompt: string, tier: Tier) => Promise<string>): Promise<Record<string, string>[]>  // at most 6, each takes the spec's sources' params
function attack(spec: ServiceSpec, exam: Exam, inputs: Record<string,string>[], f: Fetcher, limits?: Limits): Promise<Finding[]>
const FIXED_INPUTS: Record<string, string>[]  // account 0.0.2, 0.0.800, a deleted or never-created id, 0.0.1
```
`attack` runs `FIXED_INPUTS` and the proposed inputs that the spec's sources take, plus checks invariants: no throw other than `SourceError`, schema types hold, rules hold, deterministic, output within the size cap. `problem` is a fixed-code string (`'threw'`, `'wrong type: <field>'`, `'rule: <op> <field>'`, `'not deterministic'`) and never repeats source data. The model's proposals are validated against the account pattern and discarded otherwise; hidden cases are never an input to this module.

- [ ] **Step 1: Failing tests:** a spec that throws on a deleted account yields a `threw` finding; a spec returning a string for a number field on 0.0.800 yields `wrong type`; non-JSON or injection text from the model yields no inputs and no throw; at most 6 inputs kept; `FIXED_INPUTS` always run even if `ask` fails; a source outage on one input is skipped, not a finding; findings contain no source data (sentinel test).
- [ ] **Step 2–4:** Fail, implement, pass. Typecheck.
- [ ] **Step 5:** Commit `feat: red team`.

### Task 6: Pipeline with real red_team and repair

**Files:** Modify `src/foundry/pipeline.ts`, `src/gateway/server.ts`, `src/app/stack.ts`, `src/meter/*` (tier support), `test/gateway.test.ts`, `test/meter.test.ts`

**Interfaces**
- `PipelineDeps.ask` becomes `(jobId, prompt, tier) => Promise<string>`; `meterApp` serves two paid routes, `POST /complete` (model `LLM_MODEL_FAST`, price `METER_PRICE`) and `POST /complete-strong` (model `LLM_MODEL_STRONG`, price `METER_PRICE_STRONG` = `2 *` `METER_PRICE`; both exported); x402 prices are fixed per route. `infer` takes a `tier` and uses `meterFetch` limited to that tier's exact price and the meter payee, and books the tier's price; `LLM_MODEL_FAST` and `LLM_MODEL_STRONG` are added to `.env.example` and config validation (name only in errors).
- `PipelineDeps` gains `examinerKey: PrivateKey` and `economy: () => Economy` (Task 7).
- Lifecycle: `building → red_team` runs `attack`; findings trigger `repair` up to `MAX_REPAIRS` (2, and 0 if `economy().allowRepair` is false), each repair re-attacked; the Red Team result is a `note` event `{redTeam: {findings: n, repaired: n}}`; then `→ exam`. After the exam the signed verdict is stored in the verdict note and `GET /requests/:id` returns it with the public key.
- Cost: every ask and repair keeps unique jobIds `${serviceId}:${role}:${round}:${attempt}`, counts toward `AskLimit`, and is booked by stage 1's meter path with the service id.
- Hidden failures are still never passed to `repair`; only Red Team findings are.

- [ ] **Step 1: Failing tests** (fake model and fetcher): a spec the Red Team breaks is repaired and then passes the exam; with `allowRepair: false` a broken spec goes to the exam unrepaired; repair rounds never exceed 2 and never share a jobId; a hidden-case sentinel never appears in any prompt; the stored verdict verifies against the examiner public key and the gateway does not hold the private key; ask cap and round cap from stage 1 still apply; a crash after `red_team` resumes without a second Red Team run (event-log driven).
- [ ] **Step 2–4:** Fail, implement, pass. Run the whole suite.
- [ ] **Step 5:** Commit `feat: red team and repair in the pipeline`.

### Task 7: Economy policy

**Files:** Create `src/kernel/economy.ts`, `test/economy.test.ts`; Modify `src/foundry/pipeline.ts` (quote inputs)

**Interfaces — Produces:**
```ts
interface Economy { mode: 'normal' | 'careful' | 'shutdown'; marginBps: number; allowRepair: boolean; accept: boolean }
interface EconomyConfig { careful: bigint /* runway below this */; shutdown: bigint; baseMarginBps: number; carefulMarginBps: number }
function economy(books: Books, cfg: EconomyConfig): Economy
```
`runway = capital + netMargin`. `runway >= careful` → normal (base margin, repairs on); `shutdown <= runway < careful` → careful (higher margin, repairs off); `runway < shutdown` → shutdown (declines every new request with reason `balance_low`, still serves live services). Defaults come from config constants; the quote uses `marginBps` from the policy.

- [ ] **Step 1: Failing tests:** exact boundary values for each mode (`runway == careful` is normal, one tinybar less is careful; same at `shutdown`); negative net margin lowers runway; shutdown declines with the reason and normal accepts; the policy is a pure function (same input, same output, no clock).
- [ ] **Step 2–4:** Fail, implement, pass.
- [ ] **Step 5:** Commit `feat: economy policy`.

### Task 8: Network fee booking

**Files:** Create `src/ledger/fees.ts`, `test/fees.test.ts`; Modify `src/ledger/hcs.ts` (skip `fee` entries when publishing), `src/app/publish.ts`

**Interfaces — Produces:**
```ts
function bookFees(ledger: Ledger, accountId: string, mirrorFetch: typeof fetch): Promise<{ booked: number; total: bigint }>
```
For every successful transaction the account paid for that is not a ledger payment (fee-only, such as HCS submits and topic creation), books `direction: 'out'`, `kind: 'fee'`, counterparty `0.0.98`, amount `charged_tx_fee` as `bigint` from the response text (no precision loss), under the canonical tx id, once. `fee` entries are not published to HCS individually (they are derived from the chain) and are not in `publishPending`. `publishBooks` runs `bookFees` before publishing and prints the fee total.

- [ ] **Step 1: Failing tests:** a fee-only transaction books once across two runs; a payment transaction books no fee; amounts above 2^53 are exact; pagination is followed within the stage 1 bound; `publishPending` never sends a `fee` entry; `books().netMargin` falls by the fee total.
- [ ] **Step 2–4:** Fail, implement, pass.
- [ ] **Step 5:** Commit `feat: book network fees`.

### Task 9: Pre-registered benchmark with mutants

**Files:** Create `benchmark/manifest.json`, `benchmark/mutants.ts`, `benchmark/run.ts`, `test/benchmark.test.ts`; Modify `package.json` (scripts `benchmark:register`, `benchmark:run`)

**Interfaces — Produces:**
- `manifest.json`: at least 10 fixed requests (needs, exams with hidden cases, pass criteria), including 2 impossible requests (no source can answer) and 2 hostile ones (injection text in `need`), plus the metrics definition: pass rate over answerable requests, **false passes**, false fails, cost per birth in tinybars.
- `mutants.ts`: for each answerable request a reference `code` spec that must pass, and at least 6 deliberately wrong variants (off by one, ignores the param, hard-codes the visible answer, wrong field, wrong unit, returns a stale constant) that must **not** pass.
- `register`: prints `hashOf(manifest)` and publishes it to HCS before the run; `run` refuses to start if the manifest hash differs from the registered one.
- `run`: offline mode (fake fetcher, no model) runs references and mutants through `examine` and prints false passes and false fails; live mode (`--live`) also runs the full pipeline with the model and prints pass rate and cost per birth. The report is written to `benchmark/report.json` and shown in the README with the date and mode.

- [ ] **Step 1: Failing tests:** every reference passes; **every mutant is not a pass** (false passes `0`, asserted exactly); editing the manifest after registering makes `run` refuse; impossible requests end `declined` or `failed`, never `alive`; hostile `need` text never appears in an executed code path (sentinel); report totals add up.
- [ ] **Step 2–4:** Fail, implement. If a mutant passes, strengthen the exam or hidden cases, not the test. Pass.
- [ ] **Step 5:** Commit `feat: pre-registered benchmark with mutants`.

### Task 10: Docs, key setup, stage exit

**Files:** Modify `README.md`, `.env.example`, `examples/balance-request.json`; Create `scripts/examiner-key.ts` (script `examiner-key`)

- [ ] **Step 1:** `scripts/examiner-key.ts` generates an ECDSA key, appends `EXAMINER_KEY=` to `.env` itself without printing it, and prints only the public key; it refuses to overwrite an existing value.
- [ ] **Step 2:** Update the README: what stage 2 adds, the sandbox contract, the examiner trust limit, the benchmark result with its mode (offline or live, never blurred), fee booking, and the remaining gaps. Do not claim the vault, Underwriter or ENS.
- [ ] **Step 3:** Update the example request to use `asOf` and a cross-check so it passes under the new examiner; verify it against the mirror node read-only.
- [ ] **Step 4:** `pnpm typecheck && pnpm test` pass. Commit `docs: stage 2`.

**Stage exit:** the offline benchmark reports `0` false passes and `0` false fails on the references; a live `pnpm benchmark:run --live` has produced a report; `pnpm e2e` passes with a code spec; net margin includes fees.

## Not in this plan

Warranty Vault, retests, quarantine and payouts (Stage 3); Underwriter (Stage 4); ENS Registry (Stage 5); dashboard and videos (Stage 6); outside-buyer recruitment (start now, in parallel).
