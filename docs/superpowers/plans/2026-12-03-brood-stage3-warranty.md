# Brood Stage 3 (Warranty Vault, retests, payout) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every sold service is backed by HBAR collateral in an on-chain vault, retested while it is on sale, and paid out to its buyer when two retests prove it broken.

**Architecture:** A Solidity `WarrantyVault` holds the Underwriter's collateral and pays only against a breach signed by the Examiner key. The Underwriter is a second agent with its own account, ledger, event log and HCS topic; in this stage its decisions are a pure rule-based policy. A kernel worker issues cover after activation, runs retests, and settles breaches, all resumable through the outbox.

**Tech Stack:** Stage 2 stack plus `solc` 0.8.39, `@ethereumjs/evm` 10.1.3 (tests only) and `ethers` 6.16.0 (ABI coding and keccak only), all pinned.

**Spec:** `docs/superpowers/specs/2026-12-01-brood-design.md` (sections 3, 5, 7, 10 stage 3).

## Global Constraints

- Testnet only (`hedera:testnet`, EVM chain id 296), zero spend. Money is `bigint` tinybars; USD is `bigint` with 8 decimals (`usdE8`).
- Foundry, Underwriter and vault each have their own account and ledger. Foundry and Underwriter have separate keys, event logs and HCS topics. Every transfer among them is internal, never outside revenue.
- The Examiner key differs from every funded key and never holds HBAR.
- Collateral backing live cover leaves the vault only by payout or by release at expiry.
- No service is sold unless it is `alive` and its cover is on chain.
- `inconclusive` never pays out and never releases funds.
- Coverage never exceeds the USD value of the activation fee when cover is issued, so a buyer cannot profit by arranging a breach.
- The word is "warranty", never "insurance", in code, messages and docs.
- Keys only in `.env`; no log or error may contain key material.
- Every external action that moves money goes through the outbox with its transaction id saved before the send.
- Imports use `.ts`; `erasableSyntaxOnly`. Work in a worktree cut from `main`.

## Review Focus

1. Oracle older than 3600 s, zero or negative: no cover issued, nothing withdrawn or paid; the breach is retried later, not lost (Tasks 1, 6).
2. A crash between premium paid and cover issued, or between payout sent and state moved: resumes, never pays twice (Tasks 5, 6).
3. A healthy service tested with a fresh account that has no data: `inconclusive`, never a breach (Task 6).
4. A beneficiary that cannot receive HBAR: the payout is credited for later claim, the vault stays solvent (Task 1).
5. Two buyers activating when collateral covers only one: the second is refused before paying (Task 5).

## Deviations from the spec

| Spec | This stage | Restored in |
|---|---|---|
| Model chooses underwriting actions | Pure rules decide | Stage 4 |
| Reprice, halt, top up, swap on a price shock | Only the initial and manual deposit; new cover is refused when under-backed | Stage 4 |
| Price-shock replay on a second vault | The contract takes any feed address; no replay | Stage 4 |
| Expiry scheduled on chain (HIP-1215) | Permissionless `expire` only | Stage 4 |
| Repairer patches a quarantined service | A quarantined service recovers by passing a retest, or is settled | Later |
| Threshold-key approval above a limit | Per-cover cap only | Stage 4 |

## Unverified, settled by the Task 7 probe

Hedera's docs disagree on whether `msg.value` and `balance` inside the EVM are tinybars or 18-decimal units. The vault therefore takes `unitsPerHbar` in its constructor (assumed `100_000_000`). Also unverified live: payout to an ECDSA alias address, and how the mirror node lists contract-made transfers.

## File Structure

```
contracts/WarrantyVault.sol     the vault
contracts/out/WarrantyVault.json committed abi + bytecode
scripts/compile.ts              solc -> contracts/out
src/vault/breach.ts             examiner breach signature
src/vault/client.ts             deploy, call, read the vault
src/underwriter/policy.ts       pure pricing and capacity rules
src/underwriter/agent.ts        quote, reserve, issue cover
src/warranty/retest.ts          retest of a live service
src/warranty/worker.ts          cover, retest, settle, expire
```

---

### Task 1: Vault contract

**Files:** Create `contracts/WarrantyVault.sol`, `scripts/compile.ts`, `contracts/out/WarrantyVault.json`, `test/vault-contract.test.ts`; Modify `package.json` (pinned deps, script `compile`)

**Interfaces — Produces:**
```solidity
constructor(address feed, address examiner, uint256 unitsPerHbar, uint256 maxPriceAge, uint256 minRatioBps)
function deposit() external payable;                       // anyone may add collateral
function issue(bytes32 id, address beneficiary, uint256 coverageUsdE8, uint64 expiry) external; // underwriter
function payout(bytes32 id, bytes32 evidence, uint64 breachedAt, uint8 v, bytes32 r, bytes32 s) external; // anyone
function expire(bytes32 id) external;                      // anyone, after expiry + 1 day
function withdraw(uint256 amount) external;                // underwriter, free collateral only
function claim() external;                                 // collects a payout whose push failed
function required() external view returns (uint256);       // collateral needed now, in vault units
function covers(bytes32) external view returns (address beneficiary, uint256 coverageUsdE8, uint64 expiry, uint8 status); // 0 none,1 live,2 paid,3 expired
```
Rules: `underwriter = msg.sender` at deploy. `required = totalCoverageUsdE8 * unitsPerHbar / priceE8 * minRatioBps / 10000`; free collateral is `balance - owed - required`. Price is read from `latestRoundData()`; revert if `answer <= 0` or `now - updatedAt > maxPriceAge` (`issue`, `withdraw`, `payout`, `required`). `issue` rejects a used id, zero coverage, a past expiry, and any issue that leaves `balance - owed < required`. `payout` needs a live cover, `breachedAt <= expiry`, `breachedAt <= now`, and `ecrecover(keccak256(abi.encode(keccak256("brood.breach.v1"), block.chainid, address(this), id, evidence, breachedAt)), v, r, s) == examiner`; amount is `min(coverageUsdE8 * unitsPerHbar / priceE8, balance - owed)`; state is set before the transfer; a failed push adds to `owed[beneficiary]`. Events: `Deposited`, `Issued`, `Paid(id, amount, evidence)`, `Expired`, `Withdrawn`.

- [ ] **Step 1: Failing tests** on `@ethereumjs/evm` with a mock feed (settable price and `updatedAt`, defined in the test's Solidity): issue within and beyond collateral; stale, zero and negative price revert; payout with a good signature, a wrong signer, another vault's signature, a replay, `breachedAt` after expiry; price halved gives a larger HBAR payout capped at the balance; a reverting beneficiary leaves `owed` and `claim` pays it; `withdraw` cannot touch required or owed; non-underwriter `issue`/`withdraw` revert; `expire` before grace reverts and after it frees collateral; recompiling matches the committed artifact.
- [ ] **Step 2:** `pnpm test vault-contract` fails (no artifact).
- [ ] **Step 3:** Write the contract and `compile.ts` (`solc` standard JSON, optimizer 200 runs, `evmVersion: cancun`).
- [ ] **Step 4:** `pnpm compile && pnpm test vault-contract && pnpm typecheck` all pass.
- [ ] **Step 5:** Commit `feat: warranty vault contract`.

### Task 2: Breach signature and vault client

**Files:** Create `src/vault/breach.ts`, `src/vault/client.ts`, `test/vault-client.test.ts`

**Interfaces — Consumes:** Task 1 ABI; `Submit`-style error rules from `src/ledger/hcs.ts` (`SubmitError.rejected`).
**Produces:**
```ts
// breach.ts
interface BreachClaim { chainId: 296; vault: `0x${string}`; coverId: `0x${string}`; evidence: `0x${string}`; breachedAt: number }
interface SignedBreach { claim: BreachClaim; v: 27 | 28; r: `0x${string}`; s: `0x${string}` }
const coverIdOf = (serviceId: string): `0x${string}`   // '0x' + sha256(serviceId)
function breachSigner(key: PrivateKey): { evmAddress: `0x${string}`; sign(claim: BreachClaim): SignedBreach }
// client.ts
interface VaultTx { txId: string }
interface Vault {
  vaultId: string; evmAddress: `0x${string}`;
  issue(txId: string, a: { coverId; beneficiary; coverageUsdE8: bigint; expiry: number }): Promise<VaultTx>;
  payout(txId: string, b: SignedBreach): Promise<VaultTx>;
  expire(txId: string, coverId): Promise<VaultTx>;
  deposit(txId: string, amount: bigint): Promise<VaultTx>;
  cover(coverId): Promise<{ beneficiary; coverageUsdE8: bigint; expiry: number; status: 0|1|2|3 }>;
  state(): Promise<{ balance: bigint; required: bigint; priceE8: bigint; updatedAt: number }>;
  evmAddressOf(accountId: string): Promise<`0x${string}`>;   // mirror /api/v1/accounts/{id}.evm_address
}
function hederaVault(o: { operatorId: string; operatorKey: string; vaultId: string; mirrorFetch?: typeof fetch }): Vault
```
`sign` uses `PrivateKey.sign` over the `abi.encode` bytes (the SDK hashes with keccak256) and `getRecoveryId` for `v`. Writes use `ContractExecuteTransaction` with the given transaction id, explicit gas, no id regeneration, one attempt. Reads use mirror `POST /api/v1/contracts/call`. `cover()` is the recovery check for every write.

- [ ] **Step 1: Failing tests:** a signature from `breachSigner` is accepted by `payout` on the Task 1 EVM harness; a second chain id or evidence is rejected; `coverIdOf` is stable; reads decode canned mirror answers and throw on a malformed or non-200 one; an invalid operator key error contains no key text.
- [ ] **Step 2:** Run, see them fail. **Step 3:** Implement. **Step 4:** Tests and typecheck pass. **Step 5:** Commit `feat: vault client and breach signature`.

### Task 3: Ledger kinds and HBAR transfer

**Files:** Modify `src/ledger/ledger.ts`, `src/ledger/hcs.ts`; Create `src/payments/transfer.ts`; Test `test/ledger.test.ts`, `test/hcs.test.ts`

**Interfaces — Produces:**
- `Entry.kind` gains `'premium' | 'payout' | 'deposit' | 'withdraw'`. `books()` leaves `deposit` and `withdraw` out of revenue, costs and margin (they move own collateral) and `Books` gains `deposited: bigint` (net into the vault).
- `hederaTransfer(accountId, privateKey): (txId: string, to: string, amount: bigint) => Promise<void>`, same `SubmitError` contract and redaction as `hederaSubmit`.
- `publishPending` also publishes notes carrying `underwriting` or `retest`, as `{v:1, type, eventId, serviceId, ...}` with fields named one by one: underwriting `{action, coverageUsdE8, premium, ratioBps, txId}`, retest `{outcome, evidence}`. Retest notes never use a `verdict` key, so `judge` and `signedVerdictOf` ignore them.

- [ ] **Step 1: Failing tests:** a deposit changes `deposited` and not `netMargin`; an internal premium is `internalCosts` for the payer and `internalIn` for the receiver; a payout to an outsider is `externalCosts`; underwriting and retest messages contain exactly the listed fields and stay under 1024 bytes; transfer errors are redacted and mark only definitive rejections.
- [ ] **Step 2–4:** Fail, implement, pass. **Step 5:** Commit `feat: warranty ledger kinds and transfers`.

### Task 4: Underwriting policy

**Files:** Create `src/underwriter/policy.ts`, `test/policy.test.ts`

**Interfaces — Produces:**
```ts
interface Record { passes: number; fails: number }                    // retests, pooled by sorted source ids
function failureBps(r: Record): number                                 // ceil(10000 * (1+fails) / (20+passes+fails))
function ratioBps(a: { prices: bigint[]; failureBps: number }): number // 15000 + min(10000, 2*maxDrawdownBps) + min(5000, failureBps)
function coverageOf(fee: bigint, priceE8: bigint): bigint              // floor(fee * priceE8 / 1e8)
function premiumOf(a: { coverage: bigint /*tinybars*/; failureBps: number; ratioBps: number }): bigint
  // ceil(coverage*failureBps*15000 / 1e8) + ceil(coverage*ratioBps*10 / 1e8)
function canCover(a: { balance; required; reserved; coverage /*tinybars*/; ratioBps: number }): boolean
  // balance - required - reserved >= ceil(coverage * ratioBps / 10000)
const COVER_TERM_S = 86_400; const MAX_COVER_TINYBARS = 100_000_000n; const FAILURE_PRIOR = '1 of 20';
```

- [ ] **Step 1: Failing tests:** no history gives `failureBps = 500`; ratio for flat prices is `15500`; a 10% fall adds 2000; caps hold; premium of `100_000_000n` at 500 and 15500 is `7_500_000n + 155_000n`; `canCover` is false one tinybar short; negative or non-bigint input throws.
- [ ] **Step 2–4:** Fail, implement, pass. **Step 5:** Commit `feat: underwriting policy`.

### Task 5: Underwriter agent and cover at activation

**Files:** Create `src/underwriter/agent.ts`, `test/underwriter.test.ts`; Modify `src/gateway/server.ts`, `src/foundry/pipeline.ts`, `src/buyer/cli.ts`

**Interfaces — Consumes:** `Vault`, `hederaTransfer`, policy.
**Produces:**
```ts
interface Underwriter {
  quote(service: Service): Promise<{ premium: bigint; coverageUsdE8: bigint; ratioBps: number }>;
  reserve(service: Service): Promise<boolean>;     // false: not enough free collateral or stale price
  release(serviceId: string): void;
  issue(serviceId: string, payment: { txId: string; payer: string; amount: bigint }): Promise<void>; // resumable
}
function underwriter(o: { store; ledger; vaultLedger; outbox; vault: Vault; payPremium; foundryStore; foundryLedger; foundryId; underwriterId }): Underwriter
```
- `openRequest` quotes with the Underwriter's premium (`PipelineDeps.premium?: (activationFee) => bigint`).
- The activate route calls `reserve` before the paywall; `false` answers 409 with nothing charged. On settlement it stores an `activationPaid` note and runs `issue` after the response. `issue` pays the premium (Foundry to Underwriter), issues cover on chain for the payer's EVM address, then calls `activate`. The reservation survives restart by reading `activationPaid` notes with no cover.
- While cover is pending the service stays `bonded`, and the route answers 409 `cover is being issued`.
- The buyer CLI polls `GET /requests/:id` until `alive`, 90 s at most.
- Every decision (reserve, refuse, premium, issue) is an `underwriting` note in the Underwriter's own event store, never the Foundry's.
- Without an `underwriter` in the deps (stage 2 tests only), behaviour is unchanged.

- [ ] **Step 1: Failing tests** with a fake vault and transfer: happy path ends `alive` with one premium in both ledgers, internal; two reservations when only one fits; a throw after the premium and a throw after `issue` each resume without a second payment or second cover; stale price refuses before the paywall; a paid activation is never charged again.
- [ ] **Step 2–4:** Fail, implement, pass. **Step 5:** Commit `feat: underwriter issues cover at activation`.

### Task 6: Retests, breach, payout, expiry

**Files:** Create `src/warranty/retest.ts`, `src/warranty/worker.ts`, `test/warranty.test.ts`

**Interfaces — Produces:**
```ts
interface RetestResult { outcome: 'pass' | 'fail' | 'inconclusive'; failures: string[]; evidence: `0x${string}` } // evidence = '0x' + hashOf(inputs, outputs, failures)
function retest(spec: ServiceSpec, exam: Exam, fresh: Record<string,string>[], f: Fetcher): Promise<RetestResult>
function freshParams(exam: Exam, mirrorFetch: typeof fetch): Promise<Record<string,string>[]> // up to 2 accounts from recent transactions; [] if no case takes params
const CONFIRM_DELAY_MS = 60_000; const RETEST_INTERVAL_MS = 900_000;
function warrantyTick(deps, now: number): Promise<void>   // one pass over every service; never overlaps itself
```
Retest rules: visible params are rerun, live (no `asOf`), without their `expect`; schema, rules, cross-checks and determinism apply, and a mapping error there is `fail`. For fresh params a mapping or source error is `inconclusive`; only a rule, cross-check or determinism breach on a produced output is `fail`. Any source outage or stale document with nothing wrong is `inconclusive`. An exam with no rules and no cross-checks is retested on schema and determinism only, and its cover note says so.

Retest, payout and expiry notes go to the Underwriter's event store, with actor `examiner` for retests.

Worker: finish pending `issue`s; `alive` + fail → `quarantined`; `quarantined`, at least `CONFIRM_DELAY_MS` later: pass → `alive`, fail → sign breach (`breachedAt` = first failing retest), `payout` through the outbox, record the payout in the vault ledger (`out`, `payout`, beneficiary), `settled` → `retired`. A breach past expiry is not signed. Expired cover after grace: `expire`, then `retired`; an expired service stops being sold at `expiry`, not at grace.

- [ ] **Step 1: Failing tests:** healthy service stays `alive`; broken source output fails twice and is paid once; one fail then pass returns to `alive`; outage never pays; fresh account with no data is `inconclusive`; stale oracle at payout leaves `quarantined` and pays on a later tick; crash after the payout is sent does not pay again (recovery reads `cover().status`); expiry retires; two overlapping ticks run once.
- [ ] **Step 2–4:** Fail, implement, pass. **Step 5:** Commit `feat: retests, payout and expiry`.

### Task 7: Wiring, live probe, docs

**Files:** Modify `src/app/{config,stack,e2e,publish}.ts`, `scripts/{serve,e2e,publish}.ts`, `.env.example`, `package.json`, `README.md`, `benchmark/registered.json`, `benchmark/report.json`; Create `scripts/{vault-deploy,vault-deposit,vault-probe}.ts`; Test `test/e2e.test.ts`

**Interfaces — Produces:** env `UNDERWRITER_ID`, `UNDERWRITER_KEY`, `VAULT_ID`, `UNDERWRITER_TOPIC_ID`; config rejects an Underwriter equal to the Foundry, meter or buyer account and an Examiner key equal to its key. `serve` and `e2e` require them and run `warrantyTick` on a timer. The Underwriter's faucet seed is booked as capital with `bookCapital`, its ledger and store are published to its own topic, and the Foundry and vault accounts are among its own accounts. Each of the three ledgers is reconciled against its account. `GET /services/:id/warranty` returns cover id, coverage, expiry, last retest and vault state; `GET /books` returns `{foundry, underwriter, vault}`. Scripts: `pnpm vault:deploy`, `pnpm vault:deposit <tinybars>`, `pnpm vault:probe`.

`vault:probe` deploys a throwaway vault, deposits 1 HBAR, issues a cover to the buyer, pays it out and prints: the contract balance reading against 1 HBAR (settles `unitsPerHbar`), the buyer's balance change, and the mirror transaction list of the vault.

- [ ] **Step 1: Failing e2e test** with fakes: request → exam → activate → cover → call → break the source → two ticks → payout → `retired`; books show the premium internal and the payout in the vault ledger.
- [ ] **Step 2–4:** Fail, implement, `pnpm test && pnpm typecheck` pass.
- [ ] **Step 5:** README: how the warranty works, what a retest does and does not check, trust limits (Brood runs the Examiner, so a payout depends on it signing), thresholds are guesses, "warranty" not insurance.
- [ ] **Step 6:** `pnpm benchmark:register --local && pnpm benchmark:run` in the clean worktree; commit both JSON files (the code they cover changed).
- [ ] **Step 7:** Commit `feat: wire the warranty into serve and e2e`.
- [ ] **Step 8 (needs the user's testnet accounts):** `pnpm probe`, `pnpm vault:probe`; record both outputs in `docs/probe-results.md`; if the units differ from the assumption, change `unitsPerHbar` in `vault-deploy` and rerun the probe. Then `pnpm vault:deploy`, `pnpm vault:deposit`, `pnpm e2e`. Until this runs, the README states the vault has never run on testnet.
