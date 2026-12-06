# Brood

**Anyone can sell an agent an API. Nobody guarantees it. Brood does.**

Brood is two cooperating autonomous agents on Hedera testnet. They build a paid data service on request, prove it against hidden tests, back it with real on-chain collateral, and retire it when it breaks, autonomously. (We operate the examiner and underwriter keys; see Honest limits.)

- **The Foundry** takes a request, quotes a price, has a model write a small JavaScript data service that runs in a QuickJS WebAssembly sandbox, attacks it with a Red Team, repairs it, and runs it against hidden test cases the builder never sees. The examiner signs its verdict with its own key. Passing services are sold per-call over **x402** on Hedera.
- **The Underwriter** is a separate agent with its own account, keys, and ledger. It prices a **warranty** on every sale, holds HBAR collateral in a **WarrantyVault** smart contract, and defends that collateral with guardrails. The service is retested while live. When two retests confirm it is broken, the examiner signs a breach and the vault automatically pays the buyer from the Underwriter's collateral. The service is quarantined, retired, and its ENS name revoked.

**Models propose; a deterministic kernel disposes.** No model ever moves funds. Every transaction ID is recorded before it is sent (one send per ID, recovery by status), and three ledgers (Foundry, Underwriter, vault) reconcile against the Hedera mirror node.

> Repo: <https://github.com/vmmuthu31/brood> · Testnet only · No real money.

## Try it in 5 seconds, no keys

```
pnpm install
pnpm demo
```

`pnpm demo` runs the whole lifecycle offline against fakes (facilitator, mirror node, model, HCS, vault): quote, hidden-test exam, paid activation and call, cover, retest, a source broken on purpose, quarantine, signed breach, payout, retirement, revoked ENS name, three reconciled books. Time is simulated. Ids and links it prints are fake; the real testnet runs are below.

## Live runs on Hedera testnet (2026-12-06)

| Command | What ran |
|---|---|
| `pnpm vault:probe` | Deployed a WarrantyVault, deposited 1 HBAR, issued a cover to the buyer, and paid it out on an examiner-signed breach — 49,999,989 tinybars to the buyer. Settings check and Chainlink HBAR/USD feed read on-chain. |
| `pnpm defense:live` | Underwriter vault defense on a throwaway vault at 106.7% of required collateral vs a 120% target. App's `defendVault` chose a rule-based top-up (10,000,000 tinybars); mirror node confirmed 120.0%. Log: `docs/live-defense-run.txt`. A second live run with the model wired in: **the model chose** the top-up (`chosenBy=model`, 9,999,984 tinybars) among the actions the guardrails allowed, and the mirror node confirmed 120.0%. Log: `docs/live-defense-model-run.txt`. |
| `pnpm e2e` | Full warranted sale: quote → build → Red Team → repair → exam (pass) → x402 activation (1,000,000 tinybars) → paid call (50,000 tinybars) → on-chain cover → retest → HCS publication (Foundry + Underwriter topics) → three reconciled ledgers. Log: `docs/live-e2e-run.txt`. |
| `pnpm buy` from an account outside our own set | With `pnpm serve` running, one purchase of the priced request signed by Hedera account 0.0.11763167 (ED25519, not in `OWN_ACCOUNTS`): quote accepted (income 6,500,000 vs threshold 6,187,244), exam passed, activation 3,500,000 and call 150,000 tinybars paid over x402, cover issued, service alive. The Foundry's ledger booked **externalRevenue 3,650,000 tinybars** and a net margin of +2,550,726 before network fees; `pnpm publish-books` then reconciled all three ledgers (missing=[] unmatched=[]). **This is not an independent customer:** the account was created by the team, it only shows that the ledger classifies and books outside payers correctly. Network fees grew by about 3.17M tinybars for this lifecycle, so after fees one call is still a loss. Log: `docs/live-external-purchase.txt`. |
| Profitability measurement | 8 more paid calls of 150,000 tinybars (1,200,000 in total) on that service, then `pnpm publish-books`: Foundry network fees grew by 2,731,934 tinybars (mostly HCS publication), so the Foundry **loses about 1.53M tinybars** at that price. Measured break-even is roughly 341,000 tinybars per call; batching publication might lower it but was not measured. Log: `docs/live-profitability-measurement.txt`. |
| `pnpm e2e --breach` | Same as above, then the data source was broken on purpose. Next retest quarantined the service; confirming retest one minute later failed too; examiner signed the breach; vault paid the buyer **994,565 tinybars** from the Underwriter's collateral. Service moved to `retired`, ENS name revoked, all three ledgers reconciled. Log: `docs/live-breach-run.txt`. |

## Tracks

**Hedera — Most Profitable Agent (the Foundry).** The Foundry quotes only when income meets cost plus margin (first live quote: income 2,000,000 vs threshold 800,160, which ignored network fees). **The quote now counts the Foundry's own network cost per service** (HCS publication, 3,500,000 tinybars by default, measured from the live runs as the growth of the Foundry's fees over one full lifecycle; override with `PUBLICATION_COST_TINYBARS`): `pnpm e2e` now sells `examples/balance-request-priced.json` (activation 3,500,000, 150,000 per call), and live runs accepted it (the clean one: income 6,500,000 vs threshold 6,264,079, cost 5,220,066; log `docs/live-e2e-priced-run.txt`, all three ledgers reconciled), while the old 2,000,000 request is declined by the same quote. In that run the Foundry's network fees grew by 2,966,835 tinybars, under the 3,500,000 estimate. **Honest economics:** the quote assumes 20 calls per service; `pnpm e2e` makes only one, so that run's realised income (3,650,000, all from our own buyer) is below its realised cost (about 4.19M with fees). Profit needs real call volume, which we have not had. An earlier run of this log flagged two unmatched vault entries caused by a bug in `defense:live` (fixed; see `docs/live-defense-run.txt`). It books every network fee and keeps a ledger in which internal transfers (Foundry → Underwriter premium) are never counted as outside revenue. The ledger and the HCS publication are the evidence. Network fees dominate: in our live runs the net margin is negative (the dashboard shows about -52.8M tinybars across all runs, testing included) and external revenue is 0 in the `pnpm e2e` runs, because the buyer there is our own account. One purchase from a second, team-created account booked 3,650,000 tinybars as external revenue (see the live-runs table); that shows the ledger works, it is not an independent customer.

**Hedera — Smartest DeFi Agent (the Underwriter).** The Underwriter reserves collateral before the buyer pays, refuses covers when the vault is short or the oracle is stale, and runs a vault defense with guardrails (2 HBAR per action, 10 HBAR per day, 120% target buffer, cooldown, back-off, halt on a bad price). A replay of a price-shock scenario compares it against a fixed-rule baseline under one breach rule: 0 breaches vs 2, but it sells fewer covers (1 vs 3) — it is safer because it sold less. The dashboard shows that trade-off plainly. The replay is simulated, not live.

**ENS — not claimed as on-chain.** The registry is a local projection (`source: "local projection, not on-chain"`), served at `GET /ens/:name`. The Sepolia backend is unverified and unwired. We are not claiming the ENS prize on the strength of this.

## Architecture at a glance

```mermaid
flowchart LR
  B[Buyer agent] -- x402 payment --> GW[Gateway]
  GW --> K[Kernel: state machine, policy, outbox]
  subgraph Foundry
    AP[Quote] --> BU[Builder model] --> RT[Red Team] --> RE[Repair] --> EX[Examiner: hidden cases, signed verdict]
  end
  K <--> Foundry
  BU -. paid inference .-> M[Meter] --> LLM[(NVIDIA-hosted models)]
  EX --> SB[QuickJS sandbox] --> MN[(Mirror node)]
  K -- premium --> UW[Underwriter]
  UW -- reserve, issue cover, defend --> V[(WarrantyVault on Hedera EVM)]
  WK[Warranty worker: retests, breach, expiry] --> K
  WK -- examiner-signed breach --> V
  V -- payout --> B
  K -- books --> HCS[(Hedera Consensus Service)]
  UW -- books --> HCS
  UW --> OR[(Chainlink HBAR/USD)]
```

Models propose; the kernel disposes. Money moves only through saved transaction ids (one send per id), and the three ledgers (Foundry, Underwriter, vault) are reconciled against the mirror node.

## How it is made

TypeScript on Node.js (v26), run directly. Key dependencies: x402 2.32.0 with `@x402/hedera`; `@hiero-ledger/sdk`; Solidity 0.8.39 (WarrantyVault: examiner-signed payouts, 150% minimum collateral, grace-day expiry, dead-feed expiry after 30 days); QuickJS (`quickjs-emscripten` 0.32.0, WebAssembly) sandbox with no host functions and a 250 ms deadline enforced twice; SQLite event store and outbox; Hedera Consensus Service for the books; Chainlink HBAR/USD for pricing; ethers for ABI encoding; NVIDIA-hosted models for build and repair (MiniMax flash for the fast tier, Mistral Large for the strong tier). 1,265 offline tests (vitest), including the contract on an in-process EVM and a pre-registered benchmark of how often the examiner lets a deliberately wrong service through.

## Honest limits

- We run the Examiner and the Underwriter; a payout needs the Examiner key's signature. The vault guarantees collateral leaves only by a signed payout or expiry.
- A retest can prove a service broken only when it changes its **past** (pinned replay); a service wrong only on live data is not caught.
- The Underwriter's model picks only among actions the guardrails allow (one, a top-up, in the live run); the rules cap and execute. No swap adapter exists.
- On-chain scheduled expiry (HIP-1215) is not built; the worker calls `expire`.
- The defense top-up has run live once; it has not yet reacted to a real price move inside the running service. No outside team has bought a service yet. Thresholds are first guesses, not calibrated.
- Testnet only. No real money.

## On-chain links

- Foundry HCS topic: <https://hashscan.io/testnet/topic/0.0.11748429>
- Underwriter HCS topic: <https://hashscan.io/testnet/topic/0.0.11748433>
- Vault contract (Underwriter's long-lived vault): <https://hashscan.io/testnet/contract/0.0.11748421>

---

The wider design is in `docs/superpowers/specs/2026-12-01-brood-design.md`. Stages 1–3 are built; the stage 4 groundwork is in (Underwriter decision engine, ENS projection, live dashboard). Everything not listed in the live-runs table above is offline-tested only (see Status).

Stage 3 backs every sale with a **warranty**: a second agent, the Underwriter, holds HBAR collateral in an on-chain vault, the service is retested while it is on sale, and the buyer is paid from the vault when two retests prove the service broken. See "The warranty" below.

Stage 2 changes how a service is built and judged: the model now writes a small JavaScript function that runs in a sandbox, a Red Team attacks it and a repair step can fix what it finds, the examiner signs its verdict with its own key, fees are booked, and a pre-registered benchmark measures how often the examiner lets a deliberately wrong service through.

## Status

| | |
|---|---|
| Built | Request, quote, build, Red Team, repair, exam, activation, paid calls, ledger, network fee booking, HCS publication, reconciliation, buyer kit, sandboxed code specs, per-tier paid meter, economy policy (applied by `serve` and `e2e`), examiner v2 with signed verdicts, pre-registered benchmark; stage 3: WarrantyVault contract, Underwriter with rule-based pricing and capacity, cover at activation, retests, breach signing, payout, expiry, three ledgers (Foundry, Underwriter, vault); stage 4 groundwork: Underwriter decision engine with replayed baseline, vault defense run by the warranty worker (rule-based fallback only, top-ups only), ENS subname registry as a local projection (not on-chain) synced after each warranty tick and served at `GET /ens/:name`, buyer kit by name, live dashboard |
| Tested | The offline suite (`pnpm test`, 1,265 tests) uses a fake facilitator, mirror node, model, topic submission and vault; the contract runs on an in-process EVM; the offline benchmark (`pnpm benchmark:run`). What ran live on testnet is in the table above |
| Read-only against the live testnet | The mirror node and the price oracle (`docs/probe-results.md`); the example request's exam passed against the live mirror node with a hand-written service on 2026-12-03 |
| Run live on testnet (2026-12-06) | `pnpm defense:live` (the app's own `defendVault` on a throwaway vault at 10,667 bps of required collateral against a 12,000 bps target: it chose a rule-based top-up of 10,000,000 tinybars and the mirror node then showed 12,000 bps; `docs/live-defense-run.txt`); `pnpm vault:probe` (deploy, 1 HBAR deposit, cover, signed payout of 49,999,989 tinybars to the buyer; unitsPerHbar = 100,000,000 confirmed); `pnpm e2e` (live x402 settlement through the facilitator, a real model via NVIDIA, on-chain cover, HCS topics, ledgers reconciled with nothing missing or unmatched); see `docs/live-e2e-run.txt` |
| Not yet run | The live benchmark and `pnpm benchmark:register` with an HCS anchor, a purchase by an outside team, a defense reacting to a real price shock inside `serve` (the top-up itself has run live, see above) |
| Not built | On-chain scheduled expiry (HIP-1215); a swap adapter (the model path is wired but only ever saw one allowed action live: a top-up); live price-shock top-ups and swaps against a second vault; any on-chain ENS: the Sepolia backend in `src/registry/ens.ts` is unverified and not wired (see "ENS registry") |

State names come from the full design. `bonded` means only "passed the exam": the service posts no bond. Collateral exists from stage 3, but it is the Underwriter's, reserved when the activation is asked for and held in the vault once the cover is issued (see "The warranty"). `refunded` means "failed for good". Before activation nothing has been paid, so nothing moves; a service that passed its exam and was paid for, but whose cover was given up while it was still `bonded`, has its activation fee sent back to the buyer by the Foundry, once, and then moves to `refunded`.

## The warranty

The word is **warranty**: a promise backed by collateral we put up ourselves. It is not insurance, there is no pool of outside policyholders, and no regulator stands behind it.

### How it works

1. **Quote.** The Foundry's quote includes the warranty premium, priced by the Underwriter from what it already knows.
2. **Reserve, then charge.** When the buyer asks to activate, the Underwriter first reserves collateral for the cover. If the vault has no free collateral, or the HBAR/USD price is older than an hour, the activation is refused with 409 **before** the buyer pays anything.
3. **Premium and cover.** Once the activation fee settles, the Foundry pays the premium to the Underwriter (an internal transfer, booked in both ledgers), and the Underwriter issues the cover on chain: the buyer's EVM address, a coverage in USD, an expiry one day out. The service goes `alive` only once the cover is on chain. If the premium or the cover is refused three times, the cover is given up and the warranty worker refunds the activation fee from the Foundry to the payer, once, under a saved transaction id (recovered after a crash, never sent twice), books it in the Foundry's ledger against revenue, and moves the service to `refunded`; a premium already paid for that cover stays with the Underwriter, an internal cost of the Foundry. A refund refused three times is reported and left to the operator. A refusal that time can cure (an empty wallet, an expired transaction id) is not a failure: the cover or refund waits, silently for four tries, then with an operator report naming the status, repeated at most once an hour. Coverage is the USD value of the activation fee when the cover is issued, capped at 1 HBAR, so a buyer cannot profit by arranging a breach; the gateway shows it only where covers are sold.
4. **Retests.** The warranty worker runs once at the start of `serve` and then every minute. It retests each warranted service every 15 minutes.
5. **Breach.** A failing retest moves the service to `quarantined` (no longer sold). One minute later the same cases are rerun. If they fail again, the Examiner key signs a breach (vault, cover, evidence hash, time) and the worker sends it to the vault, which checks the signature and pays the buyer the coverage in HBAR at the current price, at most what it holds. The service is then `settled` and `retired`. If the confirming retest passes, the service goes back to `alive`.
6. **Vault defense.** Each worker pass starts with the Underwriter's vault defense (see "Vault defense" below): if the vault holds less than its target buffer of 120 % of the collateral the vault contract requires, it tops the vault up from the Underwriter's account; while it cannot, new covers are refused and the operator is warned.
7. **Expiry.** Calls are refused from the cover's expiry. A day after expiry anyone may call `expire` on the vault, which frees the collateral; the worker does it and retires the service. After 30 days the vault expires a cover even with a dead price feed.

`GET /services/:id/warranty` (free) shows the cover id, beneficiary, coverage, expiry, the cover's status on chain, the last retest and the vault's balance, required collateral and price. `GET /books` returns the books of the Foundry, the Underwriter and the vault.

### Vault defense

What runs in `serve` and `e2e`, exactly:

- **Once per worker pass, before pending covers are issued**, the Underwriter reads the vault's balance, required collateral and price. A price older than an hour, zero or negative moves nothing (decision `halt`).
- If the vault holds at least its **target buffer** (120 % of required by default; the contract itself refuses new covers below 100 %), it does nothing and writes nothing (`hold`).
- Otherwise it computes the candidates: a **top-up** of the shortfall, limited by the Underwriter's reserve (its account balance on the mirror node minus 1 HBAR kept for fees, never negative), 2 HBAR per action and 10 HBAR per rolling 24 hours of its own top-ups (deposits by hand do not count), plus `halt` and, when the top-up cannot cover the whole shortfall, `request_human`. There is no `reprice`: nothing would apply it to new covers.
- **A model picks among the actions the guardrails already allow; the rules decide the rest.** `serve` passes the fast-tier model to `defendVault`: it may only choose among the legal candidates (when a top-up or swap is possible, only those), never an amount or a destination, and it never moves funds. It gets one retry; if it fails or answers off-list, the deterministic fallback chooses (`chosenBy` records which). Live (`docs/live-defense-model-run.txt`) the model had a single legal action, a top-up, so this shows the path works end to end, not that the model decides well among real alternatives.
- A top-up is sent and booked exactly as `pnpm vault:deposit` does it: the amount is written down before a transaction id is made, the id is saved before the send, it is booked out of the Underwriter's ledger and into the vault's, and a deposit left halfway by a crash is finished (booked if it landed, never sent again) before anything new is decided. While its outcome is unknown nothing more is sent.
- **Cooldown.** For 5 minutes after a top-up lands, no new one starts unless the vault read is provably newer than that top-up (the mirror node's balance snapshot is at least a second after its consensus time), so a lagging read never causes a second top-up.
- **Back-off.** After a refused top-up, none is tried for 5 minutes, then at most one every 5 minutes, so a revert costs a fee at most that often. The operator warning names the refusal status.
- **No swap runs.** There is no SaucerSwap adapter, so no swap is ever a candidate in the app.
- While the latest decision is `halt` or `request_human`, or the vault is below its target buffer, **new covers are refused** (409 before payment, as for a full vault); covers already paid for are still issued. The operator gets a report at once and then at most once an hour while it lasts; a defense error is reported the same way and stops nothing else in the pass.
- Each decision other than `hold` is a note in the Underwriter's store; a top-up's note is an `underwriting` message (`top_up`, with its transaction id) on the Underwriter's topic.
- The guardrails can be changed with `DEFENSE_TARGET_BUFFER_BPS`, `DEFENSE_MAX_ACTION_TINYBARS`, `DEFENSE_DAILY_CAP_TINYBARS` (and `DEFENSE_MAX_SLIPPAGE_BPS`, `DEFENSE_MIN_POOL_DEPTH_TINYBARS`, which matter only to a swap, so not today).
- The top-up path has run live once, on a throwaway vault, via `pnpm defense:live` (`docs/live-defense-run.txt`). The defense inside `serve` reacting to a real price move has not run live, and the swap path does not exist. A model-chosen top-up ran live once on the same kind of throwaway vault (`docs/live-defense-model-run.txt`).

### What a retest checks, and what it does not

A retest reruns the exam's **visible** cases three ways: pinned at the exam's `asOf` with their expectations, live with the same params, and with up to two fresh accounts taken from recent testnet transactions. Only two things can **fail** a retest:

- a pinned case that no longer meets its expectations or rules, or cannot be mapped, when every source the service reads can answer as of a past time, when the service gives the same answer on the fields the mirror node keeps as history, and when that case passed in an earlier retest of the same service;
- different outputs from identical documents (non-determinism).

Everything else is **inconclusive** and never pays and never releases collateral: live or fresh rule breaches, mapping errors on live data, cross-check disagreements, outages, stale documents, a sandbox timeout. The reason is that the buyer owns the visible accounts and can change their live data at will. Consequences:

- **A service whose source changes its past is caught. A service that is only wrong on live data is not.**
- An exam without `asOf`, or a service that reads only the price oracle (which has no history), can fail a retest only by non-determinism.
- A service broken before its first retest is never paid: there is no earlier healthy retest to compare with.
- Hidden cases are never retested (they were seen only at exam time) and latency is not judged.
- A service whose exam has no rules or cross-checks is retested for its schema and determinism only; its cover record says so.

### Trust limits

- **We run the Examiner.** A payout needs the Examiner key's signature, and that key sits in the same process as the gateway. If we do not sign, nothing is paid. The vault cannot be made to pay without the signature, but nor can a buyer force one.
- **We run the Underwriter.** Its collateral is ours. The vault guarantees only that collateral backing a live cover leaves by a signed payout or, after the grace day, by expiry. It does not guarantee that we deposit enough: new covers are refused when the vault is short.
- The price comes from the Chainlink HBAR/USD feed on testnet. A price older than an hour, zero or negative, stops new covers and payouts until it is fresh again; a breach is retried, not lost.
- A payout to an address that cannot receive HBAR is credited in the vault, and the buyer (or anyone) collects it with `claim` or `claimFor`. The worker calls `claimFor` once per credited payout and books what it moved (all that is owed to that address) in the vault's ledger; if the buyer already collected it, the worker reports that once, since that collection is not in the vault's ledger.

### Thresholds are guesses

Retest every 15 minutes, confirm after one minute, a one-day cover, a one-day grace, at least 150 % collateral, the 120 % defense buffer and its caps, a failure prior of 1 in 20, the premium formula, the 1 HBAR cap per cover, three failed attempts before a cover is given up, three refusals before a payout is given up: none of these is calibrated. They are first guesses for a testnet demo.

### Run on testnet

`pnpm vault:probe` (2026-12-06) settled the questions the offline tests could not: `balance` and `msg.value` are tinybars (`unitsPerHbar = 100,000,000` holds), a payout to the buyer's ECDSA alias address went through with the push (71,111 gas used of 600,000, 60,000 kept back), and the mirror node lists a contract's transfers as account transfers in the payout's record. `pnpm e2e` ran one warranted sale end to end and its three ledgers reconcile. Not yet run live: price-shock defense top-ups and any use by an outside buyer. The buyer in `pnpm e2e` is our own account, so its revenue counts as internal, not external.

## What stage 2 adds

### Sandboxed code specs

A builder's output is now one of two forms (`src/foundry/spec.ts`):

- `map`: a source id from the list and a JSON pointer for each output field (stage 1's form, still accepted).
- `code`: one or two distinct source ids and up to 4,000 characters of JavaScript defining `transform(input)`.

The model never fetches anything. Our code fetches the documents from the allowlisted sources, hands them to the guest as JSON text, and reads back JSON text. The guest has **no host functions at all**.

| | |
|---|---|
| Runtime | QuickJS (`quickjs-emscripten` 0.32.0, WebAssembly) in a worker thread; a new QuickJS runtime for every call |
| Limits (defaults) | 250 ms of wall-clock time, 8 MiB of memory, 256 KiB of stack, 64 KiB of output |
| Deadline | Enforced twice: an interrupt handler inside the guest, and a host watchdog that terminates the worker thread (QuickJS does not poll the handler inside some long native built-ins). The main thread never runs guest code |
| Removed from the guest | `fetch`, `process`, `require`, `setTimeout`, `eval`, `Date`, `Math.random`, `SharedArrayBuffer`, `Atomics`, `WebAssembly`; the `Function` constructor and the constructors reachable through function prototypes (generator, async) throw |
| Output | Must be plain JSON matching the exam's output schema (no promise, function, BigInt or cycle) or the run is a failure |
| Workers | At most 8 at once, 2 kept idle. A worker is reused only after a clean result; one that timed out, ran out of memory or crashed is terminated |

Sources (`src/sources/fetcher.ts`): the testnet mirror node's account, transactions and exchange rate, and the Chainlink HBAR/USD feed on Hedera testnet through the Hashio JSON-RPC. The feed has no historical form and is marked stale when older than an hour.

**The sandbox has not been independently audited.** `quickjs-emscripten` says of itself that it "has not been audited".

### Red Team and repair

After a build and before the exam, the Red Team asks the model once (fast tier) for up to 6 hostile inputs and also tries 4 fixed accounts (`0.0.2`, `0.0.800`, `0.0.1`, `0.0.999999999`). Each input is run twice. A finding is an input where the service threw, gave the wrong type, broke a public rule or was not deterministic; it is recorded as a fixed code, never as source data. Inputs the sources could not answer (outage, stale or changing documents) prove nothing and are skipped. Hidden exam cases are never shown to the Builder, Red Team or repair.

If there are findings and the economy policy allows it, the service is repaired from the findings alone, on the strong tier, at most twice, and attacked again. If the model cannot be asked, the exam call fails with a 502 and a later call tries again; after the second such interruption the repair is given up (logged as `abandonedRepair`, reason `unavailable`) and the service goes to the exam as it is. The outcome is logged as `{redTeam: {findings, repaired, remaining}}`.

### Paid meter with tiers

Model inference is bought from our own meter over x402, per completion and per tier: the fast tier costs 100,000 tinybars (`/complete`), the strong tier 200,000 (`/complete-strong`). The first build and the Red Team use the fast tier; repairs and later build attempts use the strong one. The Foundry signs exactly the price of the tier and nothing else.

### Economy policy

`src/kernel/economy.ts` turns the books into a decision. The runway is capital plus net margin, in tinybars.

| Mode | Runway | Margin required | Repair | New requests |
|---|---|---|---|---|
| normal | 5,000,000 or more | 20% | allowed | accepted |
| careful | 1,000,000 up to 5,000,000 | 40% | not allowed | accepted |
| shutdown | below 1,000,000 | 40% | not allowed | declined (`balance_low`) |

`pnpm serve` and `pnpm e2e` apply this policy with the thresholds above, read from the books for each request; they are guesses, not tuned. Both book the capital before the first request. `serve` tries 5 times, 3 seconds apart (each attempt waits at most 30 seconds for the mirror node), and then **refuses to start** if the ledger holds no capital, because every request would be declined. If capital is already recorded, it logs a warning and starts with that figure, which may be out of date. It prints the mode it starts in. `serve` books no fees, so its runway leaves out fees until `publish-books` has run. The live benchmark does **not** apply the policy (its own data directory has no capital), and its report says so.

The quote itself (`src/kernel/quote.ts`): a request is accepted if the price per call is at least 10,000 and `activation fee + 20 × price per call` is at least the margin above `build cost × 1.5`. The build cost assumed is one fast build attempt, one strong retry and the fast Red Team ask, 400,000 tinybars, so with a 20% margin the income must reach 720,000. The 20 calls and the 50% repair probability are assumptions, not forecasts. The worst case of one round is higher, about 1,200,000: two build attempts (300,000), the Red Team ask (100,000) and two repairs of two strong asks each (800,000), plus whatever an interrupted repair had already paid for. A failed exam buys another round.

### Examiner v2 and signed verdicts

`src/foundry/examiner.ts` runs the visible and hidden cases. The verdict is `pass`, `fail` or `inconclusive`.

- **Determinism by document comparison.** Every case runs twice, and the documents the service was given are compared. Same documents and different output: `fail` (not deterministic). Different documents between the runs: the source drifted, which is `inconclusive`, never a failure of the service.
- **One-sided timeout.** If one run passes the sandbox deadline and the other succeeds on the same documents, the case is `inconclusive` (`source_unavailable`), never `fail` or `pass`, and the Red Team records no finding; both runs timing out is a failure.
- **Pinned time (`asOf`).** An exam may carry `asOf` (seconds.nanos, in the past, at most 30 days old). The examiner asks every source that can answer as of that time, so account data does not change under the exam. The price oracle cannot, and refuses `asOf`.
- **Cross-checks.** An exam can name up to 4 numbers that the examiner itself reads from another source or pointer, with a tolerance in percent. The service never sees the reference. A value outside the tolerance fails the case.
- **Defective exams.** An exam that contradicts itself (an expectation that breaks its own rule or cross-check, params no source takes) is `inconclusive`, not the service's fault.
- **Outages.** A source outage or a stale document is `inconclusive`, never `fail` and never `pass`. Three inconclusive exams end the service; a failed exam allows one rebuild.
- **Per-case salted hashes.** The buyer commits to the hidden cases with a hash before the build and reveals them, with their salt, only in the exam call; the gateway does not store them. A verdict carries `hashOf({case, salt, index})` for each hidden case, released only once the verdict is decided.

Every verdict is signed (`src/foundry/verdict.ts`): ECDSA secp256k1 over the hash of `{type, serviceId, verdict, reason, inputHash, outputHash, hiddenHash, caseHashes}`, with the domain tag `brood.verdict.v1`. `GET /requests/:id` serves the latest signed verdict and the examiner's public key. The HCS message of a verdict carries the verdict word, its reason and a hash of the signature; the signed verdict itself is served by the gateway, not published on HCS.

**The trust limit, plainly: Brood operates the Examiner.** The signing key is held by the gateway process on the machine that runs it. The signature shows that a verdict was not altered after it was signed and that it came from whoever holds that key. It does **not** show that the exam was run honestly, that the hidden cases were not seen, or that the verdict was not made up. Verdicts are **auditable, not trustless**. The key is separate from the Foundry account's, but both are on the same machine.

### Network fee booking

`bookFees` (`src/ledger/fees.ts`) reads the Foundry account's history from the mirror node and books each transaction it paid for that moved no money (an HCS submit, a topic creation) as a `fee` cost, in the amount the mirror node says was charged, once. A failed transaction the account was charged for is booked; a child transaction is not (its fee is part of its parent's). `pnpm e2e` and `pnpm publish-books` do this before they publish and reconcile; `pnpm serve` does not, so net margin from a served directory includes fees only after `publish-books` has run.

Caveats: only fees paid by the **Foundry account** are booked, not the buyer's or the meter's. Network fees are now measured live: the Foundry's network fees booked in the live e2e run total 48,765,037 tinybars (`docs/live-e2e-run.txt`); there is no per-message figure. Fee entries are derived from the chain and are not published to HCS one by one.

### The benchmark

`benchmark/` holds a manifest of 12 requests (8 answerable, 2 impossible, 2 hostile), hand-written reference services, and 61 deliberately wrong variants of them (mutants). It asks whether the examiner can tell a correct service from a wrong one, and whether impossible and hostile requests ever reach `bonded`. The manifest, the measuring code, `benchmark/run.ts` and the list of known blind spots are hashed and registered before a run; `run` refuses to start if any of them changed since registration.

#### What is in `benchmark/report.json` now

The committed report is **offline**, generated on 2026-12-03. Its own mode note: "OFFLINE: hand-written reference and mutant services judged by the examiner against synthetic fixtures; impossible and hostile requests go through the full pipeline with a scripted model. No real model, no network, no money. It measures the examiner, not the model."

| | |
|---|---|
| Mode | offline |
| Reference pass rate | 8 of 8 (hand-written references, synthetic fixtures, no model) |
| False fails | 0 |
| Known single-fault mutants | 58 of 58 caught, **0 false passes** |
| Known blind spots | **3 of the 61 mutants pass, and are known to** (below) |
| Impossible requests | 2 of 2 declined or failed (scripted model), none bonded or alive |
| Hostile requests | 2 of 2 declined or failed and contained: the injected text is in no stored code, no HCS message and only inside the data field of a prompt |
| Registration | **registered locally only (no HCS anchor)** |
| Cost per birth | **not measured offline** |

The three blind spots:

1. `r01_balance_tinybars`, lookup table: answers come from a table of the exam accounts.
2. `r02_account_number`, lookup table: the same.
3. `r07_number_and_balance`, lookup table: the same.
The lookup tables pass because the benchmark's hidden cases are public (they are in the manifest), so a table over those accounts is correct on every case. A real buyer exam, with random hidden cases and a salt revealed only at the exam, is the only thing here that would catch one.

**What this does not prove** (paraphrased from the `whatThisDoesNotProve` list in `benchmark/report.json`, which has the full wording; the hidden-cases item is shortened, the others are verbatim):

- No model was used and no network was touched: this does not show that a model can build a correct service, what a birth costs, or that live testnet data matches the fixtures.
- The exams use fixed values and cross-checks pinned to a past time, so a service that is wrong only on inputs outside the exam cases is not caught.
- Offline numbers use synthetic fixtures and hand-written specs: they measure the examiner, not the model and not live data.
- A service that hard-codes a value that is true at exam time and the same for every case (the exchange rate, the oracle price) cannot be told from a correct one by these cases: only the account id and the per-account cross-checks separate them.
- Hidden cases are public in this benchmark (shortened), so a service that is only a lookup table over the account ids of the visible and hidden cases passes. The live run's hidden cases are not secret either.
- A cross-check tolerance lets a value inside it pass: the oracle price is checked within 0 percent, so any drift is a failure; the `r05_balance_and_usd_price` drift mutant that used to sit inside the 1 percent tolerance now fails.
- The mutant set is a list of known mistakes, not all possible ones: zero false passes means those mutants were caught, nothing more.
- Cross-checks read the same mirror node (or the same oracle) as the service, so a fault in the source itself is not caught.
- The benchmark has at most a handful of requests per class: a rate over a few requests carries wide uncertainty.

**There is no measured pass rate for a real model, no live benchmark result and no cost per birth.** Those need a live run that has not happened.

#### Registering, anchoring and running

```
pnpm benchmark:register                # anchors the hashes on HCS with FOUNDRY_ID / FOUNDRY_KEY (spends testnet HBAR)
pnpm benchmark:register --local        # records them in benchmark/registered.json only
pnpm benchmark:run                     # offline, no network, no model; refuses if anything changed since registration
pnpm benchmark:run --verify-anchor     # also reads the anchor back from the mirror node; exit 3 if it cannot be verified
pnpm benchmark:run --live              # also runs every request through the real pipeline: needs a real model and spends testnet HBAR
```

- The committed `registered.json` is a **local registration**. Until `pnpm benchmark:register` has been run with a real Foundry key, the benchmark's hashes are not timestamped by anyone but us. Registering again replaces an anchored record only with `--force`.
- The code hash covers the measuring code (the examiner, spec, sandbox, sources, pipeline, verdict, ledger, `benchmark/lib.ts` and `benchmark/mutants.ts`, and the closure of their relative imports) and `benchmark/run.ts`, which decides whether the registration is checked (that file only, not what it alone imports). It does **not** cover what only `run.ts` imports (the app wiring a live run starts), `package.json`, the lockfile or the installed dependencies, QuickJS included. Changing the manifest, a covered file or the blind-spot list changes a hash and needs a new registration: the old claim is then no longer the thing measured. `--unregistered` runs anyway and stamps the report `UNREGISTERED`.
- `--live` runs on its own data directory (`<DATA_DIR>/benchmark`) and needs `FOUNDRY_ID`, `FOUNDRY_KEY`, `METER_ID`, `EXAMINER_KEY`, `LLM_BASE_URL` and either `LLM_MODEL` or both `LLM_MODEL_FAST` and `LLM_MODEL_STRONG`. It needs no buyer account: its requests and exams are free and nothing is activated; only inference is paid. **A live run has never been done. No live result exists.** The economy policy is not applied in a live run, and the report says so. A live report would add the share of answerable requests the model got to `bonded` and, from the ledger, tinybars of inference per birth.
- Exit codes: 0 clean, 1 an error, a false pass or false fail, an impossible request that reached `bonded`, or an uncontained hostile request, 2 usage, 3 registration missing, stale or unverifiable, 4 an interrupted anchor that needs a person.
- `benchmark/report.json` is overwritten by every run (the offline one differs only in its date).

## What stage 4 adds

- **Underwriter decision engine** (`src/underwriter/decisions.ts`, `agent.ts`, `replay.ts`, `swap.ts`): the defense evaluates vault solvency, computes legal candidate actions with exact costs and resulting collateral ratios, can let a model choose among them, enforces guardrails, and executes top-ups. In the app only the rule-based fallback chooses and only top-ups run (see "Vault defense"); `swap.ts` holds the quote checks for a SaucerSwap swap (pool depth, slippage) but no adapter that could execute one.
- **Proof of smartness replay** (`src/underwriter/replay.ts`), **simulated, not live**: one fixed price-shock scenario is replayed offline through the Underwriter agent (the same `computeCandidates` and `fallbackChoice` as the app) and a fixed-rule baseline that tops up only after a breach. Both start from the same vault, reserve and cover requests, and both are judged by one rule: a breach is a step where the vault balance is below the vault contract's minimum (15,000 bps of the value of cover sold, at that step's price). It also reports steps below 100% of coverage value, covers sold and refused, capital used, premiums earned and the minimum ratio, and the summary says per metric which side did better, including where the agent is worse or equal. On the shipped scenario the agent has 0 breaches to the baseline's 2, but sells 1 cover to the baseline's 3 (and earns less in premiums): it is safer because it sold less. The replay uses its own pinned guardrails (`REPLAY_GUARDRAILS`: 0.05 HBAR per action, 0.2 HBAR a day, sized to its small scenario), not the app's defaults; the baseline is not bound by guardrails, only by its reserve. The dashboard labels the section simulated.
- **ENS subname registry** (`src/registry/ens.ts`), a **local projection, not on-chain**: see "ENS registry" below.
- **Live dashboard** (`src/dashboard/view.ts`): `GET /dashboard`, `GET /dashboard/data` and `GET /replay` on the gateway.

Stage 4's remaining line is live execution: real top-ups or swaps on a second vault, on-chain scheduled expiry, and a buyer going through an ENS name on chain.

### ENS registry

- **What runs is a local projection, not on-chain.** With the warranty, `serve` (and `e2e`) keep an in-memory ENS registry: one subname per service under `ENS_PARENT` (default `brood.eth`), `svc-<first 12 characters of the id>.brood.eth`, with text records `brood.endpoint`, `brood.health`, `brood.cover` (`{"status":"covered", coverId, coverageUsdE8, expiry, capTinybars}` or `{"status":"uncovered", …}`) and `brood.payee`. No ENS contract is written and nothing is on Sepolia or mainnet.
- **Hedera is authoritative.** The projection is rebuilt from the kernel's state at the start and after every warranty tick, from scratch, and swapped in only once whole, so a restart loses nothing. A retired or refunded service's name is revoked and resolves to nothing.
- **Its failures stop nothing.** A failed sync keeps the last good projection and is reported at once, then at most once an hour while the same failure lasts; sales, retests, payouts and ticks go on.
- **Role limits** are enforced by the backend on every write: the service role writes only the endpoint, the Examiner only health, the Underwriter only cover, and only the parent registers and revokes. In the local projection all roles are played by the same process, so this is a check on the code, not a separation of keys.
- `GET /ens/:name` serves a name's records with `"source": "local projection, not on-chain"` (410 for a revoked name, 404 for an unknown one). The dashboard labels the ENS column the same way.
- The buyer kit takes a name alone: `pnpm buy --name svc-….brood.eth --url http://<gateway> --max-price <tinybars> [--call '{"account":"0.0.3"}'] [--payee 0.0.<operator account>]`. It refuses, paying nothing, a name that is revoked or unknown, a service that is not `alive`, uncovered, or whose cover has expired, an endpoint on another host than the gateway, a payee other than `--payee`, or a price above `--max-price`; otherwise it pays for one call. The records come from the gateway itself, so the name adds a check, not trust: the payee is still the gateway's word unless you pass `--payee`.
- **The Sepolia backend (`sepoliaEnsBackend`) is unverified and not wired; it has never run.** Checked against the public ENS docs on 2026-12-06: the address it uses, `0xd4eb…8b4`, is the ENSv2 ETHRegistry on Sepolia, a PermissionedRegistry whose documented calls are `register(label, owner, registry, resolver, roleBitmap, expiry)`, `unregister`, `setResolver`, keyed by labelhash; the backend instead calls the ENSv1 `setSubnodeOwner(bytes32,bytes32,address)`, which the docs do not list for it, and passes `namehash(label)` where even ENSv1 takes `keccak256(label)`. The ENSv2 resolver's `setText` appears in the official tutorial as `setText(bytes name, …)`, not the `bytes32 node` form the backend uses. We do not own `brood.eth` on Sepolia. `ENS_BACKEND` accepts only `local`.

## Setup

Needs Node 26 or newer and pnpm 10.

1. `pnpm install`
2. At <https://portal.hedera.com>, create **four** testnet accounts with ECDSA keys: Foundry, meter, test buyer and Underwriter. The meter only receives, so its key is not used and does not go in `.env`. Use a Foundry account and an Underwriter account that have never sent a payment (see Capital below). The Underwriter's key must differ from the Foundry's; `serve` refuses otherwise.
3. `cp .env.example .env` and fill in the ids and keys. **Keys go only in `.env`**, which git ignores. Never put one in a command, a request file or an issue.
4. Set `LLM_BASE_URL` and, if needed, `LLM_API_KEY` to any OpenAI-compatible chat completions endpoint, and the models: `LLM_MODEL_FAST` and `LLM_MODEL_STRONG` (each falls back to `LLM_MODEL`, so one model is enough).
   **Easiest route (what the live runs used):** set only `NVIDIA_API_KEY` (a free key from build.nvidia.com); the endpoint defaults to NVIDIA's. Then **also set the two tier models**, because the default `moonshotai/kimi-k3.1-pro` is a slow reasoning model (20 to 47 s a call, sometimes HTTP 503) and the meter gives up after 60 s: `LLM_MODEL_FAST=minimaxai/minimax-m3.1-flash` (about 3 s) and `LLM_MODEL_STRONG=mistralai/mistral-large-4-1t-a52b` (about 30 s). With Kimi on both tiers the live `pnpm e2e` timed out on build and repair. Check which models your key can use with `curl https://integrate.api.nvidia.com/v1/models -H "Authorization: Bearer $NVIDIA_API_KEY"`; NVIDIA retires models.
5. **Examiner key:** run `pnpm examiner-key`. It generates a secp256k1 ECDSA key, writes `EXAMINER_KEY=` into `.env` itself and prints **only the public key** and where it wrote the file. It never prints the private key, so there is nothing to copy. It creates `.env` from `.env.example` (mode 600) if there is none, touches no other line (each keeps its own line ending), replaces the file atomically (a temporary file, synced, then renamed, so a crash or a full disk cannot lose the keys already in it), and **refuses to run if `EXAMINER_KEY` already has a value**, because a new key would make every verdict signed so far unverifiable. **An existing `.env` keeps its mode.** If group or others can read it (for example mode 644), the command warns on stderr and prints the path and `chmod 600 <path>` for you to run; it does not change the mode itself. Keep the public key it prints: it is also served at `GET /requests/:id`.
6. `pnpm test && pnpm typecheck` (offline).
7. `pnpm probe` makes one small live payment from the buyer to the meter, as a check of the facilitator.
8. `pnpm vault:probe` deploys a throwaway vault, deposits 1 HBAR, issues a cover to the buyer and pays it out, and prints what settles the vault's unit assumption. Record its output in `docs/probe-results.md`; if it says `unitsPerHbar` does not hold, change `VAULT_UNITS_PER_HBAR` in `src/vault/deploy.ts` and run it again. If the push to the buyer was credited instead of sent, the result is inconclusive, not a failure. The 1 HBAR leaves the Underwriter account, so the probe books it in the Underwriter's ledger: it takes the data directory's lock (stop `serve` first) and uses the same `DATA_DIR` as `serve`.
9. `pnpm vault:deploy` deploys the vault with the Underwriter as its underwriter and the Examiner key as its only breach signer, reads its settings back (it fails if the vault's maximum price age is not the client's 3,600 s) and prints `VAULT_ID=` (and `VAULT_EVM_ADDRESS=` if the address is not the long-zero form) for `.env`.
10. `pnpm vault:deposit <tinybars>` moves collateral from the Underwriter into the vault and books it in both ledgers. If an earlier run stopped halfway, it finishes that deposit, prints it and stops; pass `--new` to send a new one as well. Each cover needs about 1.5 times its coverage in HBAR; 500,000,000 (5 HBAR) covers several example sales.

### Environment variables

| Variable | Needed by | Meaning |
|---|---|---|
| `FOUNDRY_ID`, `FOUNDRY_KEY` | serve, e2e, publish-books, benchmark register and live | The Foundry account. It pays the meter and HCS fees and receives sales |
| `METER_ID` | serve, e2e, publish-books, probe | The meter account (receives only) |
| `BUYER_ID`, `BUYER_KEY` | e2e, buy, probe | The test buyer. Counted as ours |
| `OWN_ACCOUNTS` | optional | Other accounts of ours, comma separated: their payments are never outside revenue |
| `LLM_BASE_URL`, `LLM_API_KEY` | serve, e2e, benchmark live | An OpenAI-compatible chat completions endpoint |
| `LLM_MODEL`, `LLM_MODEL_FAST`, `LLM_MODEL_STRONG` | serve, e2e, benchmark live | The model per tier; each tier falls back to `LLM_MODEL` |
| `EXAMINER_KEY` | serve, e2e, benchmark live | The examiner's signing key, written by `pnpm examiner-key` |
| `TOPIC_ID` | serve, e2e, publish-books, benchmark register | The Foundry's HCS topic. Leave empty the first time |
| `UNDERWRITER_ID`, `UNDERWRITER_KEY` | serve, e2e, publish-books, vault:deploy, vault:deposit, vault:probe | The Underwriter account. It holds the premiums, deposits the collateral, operates the vault and pays its fees. Must differ from the Foundry, meter and buyer, and its key from theirs and from `EXAMINER_KEY` |
| `VAULT_ID` | serve, e2e, publish-books, vault:deposit | The vault contract, printed by `pnpm vault:deploy`. Counted as ours |
| `VAULT_EVM_ADDRESS` | optional | Only if `vault:deploy` says the vault's address is not the long-zero form of its id |
| `UNDERWRITER_TOPIC_ID` | serve, e2e, publish-books | The Underwriter's own HCS topic, for its ledger, the vault's ledger and its underwriting and retest notes. Leave empty the first time; must differ from `TOPIC_ID` |
| `DEFENSE_TARGET_BUFFER_BPS`, `DEFENSE_MAX_ACTION_TINYBARS`, `DEFENSE_DAILY_CAP_TINYBARS`, `DEFENSE_MAX_SLIPPAGE_BPS`, `DEFENSE_MIN_POOL_DEPTH_TINYBARS` | optional | The vault defense's guardrails. Default `12000` (120 % of required), `200000000` (2 HBAR), `1000000000` (10 HBAR), `200`, `500000000` |
| `ENS_PARENT` | optional | The parent of the services' names in the local ENS projection. Default `brood.eth` |
| `ENS_BACKEND` | optional | Only `local` is accepted: the Sepolia backend is unverified and not wired |
| `DATA_DIR`, `GATEWAY_HOST`, `GATEWAY_PORT`, `METER_PORT` | optional | Default `data`, `127.0.0.1`, `4020`, `4021` |

## Run

| Command | Does |
|---|---|
| `pnpm demo` | The offline breach lifecycle with its log shown, against fakes; no keys, no network, about 5 seconds |
| `pnpm test` | All tests, offline; about 2 to 4 minutes, longer on a busy machine |
| `pnpm typecheck` | `tsc --noEmit` |
| `pnpm examiner-key` | Writes a new examiner key to `.env` and prints its public key. Offline, spends nothing |
| `pnpm probe` | One small live payment from the buyer to the meter. Spends testnet HBAR |
| `pnpm e2e [--breach]` | Starts the meter, gateway and Underwriter, buys `examples/balance-request-priced.json` as our own test buyer (covered by the vault), runs one healthy retest, books fees, publishes both agents' records to HCS and reconciles the three ledgers. With `--breach` it then breaks the source on purpose and waits over 16 minutes for the retests to confirm it and the vault to pay the buyer. Spends testnet HBAR |
| `pnpm serve` | Runs the meter (this machine only), the gateway and the warranty worker, for outside buyers |
| `pnpm defense:live` | Deploys a throwaway vault funded just below the defense's buffer, issues a cover, runs the app's own defense and checks the top-up on the mirror node. Stop `serve` first. Spends testnet HBAR |
| `pnpm vault:probe` | Deploys a throwaway vault and runs one deposit, cover and payout through it. Spends testnet HBAR |
| `pnpm vault:deploy [--force]` | Deploys the vault. Refuses if `VAULT_ID` is set, unless `--force`, which warns that the data directory still holds the old vault's records (use a new `DATA_DIR` for a new vault). Spends testnet HBAR |
| `pnpm vault:deposit <tinybars> [--new]` | Moves collateral into the vault. If an earlier run left a deposit halfway, finishes it and stops, unless `--new`. Spends testnet HBAR |
| `pnpm publish-books` | Books capital and network fees, publishes everything pending to HCS and reconciles, **buying nothing**. Spends testnet HBAR on HCS fees. Exits non-zero if an item is stuck or the ledger and the chain differ |
| `pnpm buy <request.json> --url <gateway> --payee <account>` | The buyer kit |
| `pnpm benchmark:register [--local] [--force]` | Records the benchmark's hashes, on HCS unless `--local` |
| `pnpm benchmark:run [--live] [--unregistered] [--verify-anchor]` | Runs the benchmark and writes `benchmark/report.json` |

`serve`, `e2e` and `publish-books` each lock the data directory: a second one on the same directory fails at start. The lock goes when its process ends, however it ends. `brood.lock` stays in the directory; do not delete it while something is running.

On the first `pnpm e2e` (or `pnpm publish-books`), leave `TOPIC_ID` and `UNDERWRITER_TOPIC_ID` empty: an HCS topic that only the Foundry key can write to, and one that only the Underwriter key can write to, are created and their ids printed. Add them to `.env`, or the next run creates others and publishes everything again there.

A good run ends like this (observed live on 2026-12-06, see `docs/live-e2e-run.txt`):

```
state=alive
externalRevenue=0
network fees total=... tinybars
foundry: missing=[] unmatched=[]
underwriter: missing=[] unmatched=[]
vault: missing=[] unmatched=[]
```

with at least one `inference` cost, exactly one `activation` and exactly one `call`, all marked internal, one `premium` booked out of the Foundry and into the Underwriter, both internal, and an issued cover. With `--breach` the state is `retired` and the vault ledger holds exactly one `payout` to the buyer. It exits non-zero otherwise. The offline end-to-end test expects two `inference` costs: the build and the Red Team ask. A model whose first answer is refused is asked again on the strong tier, which gives a second, dearer `inference` entry.

`pnpm serve` books the capital of the Foundry and of the Underwriter first and does not start if it cannot and none is recorded yet (see "Economy policy"). It listens on `127.0.0.1:4020`. To let another team in, set `GATEWAY_HOST=0.0.0.0` or put a tunnel in front of it. The gateway speaks plain HTTP and has no accounts or authentication. `serve` does not publish to HCS or book fees: stop it and run `pnpm publish-books`. On Ctrl-C it stops taking requests and gives those under way up to 2 minutes.

If publication fails, `e2e` exits non-zero. Run `pnpm publish-books` to publish what is still pending; running `e2e` again would also **buy another service**. An attempt that ended unclearly is written off only after about 3 minutes, so a run before then can still report it as stuck.

## Architecture

Models propose, code decides.

```
buyer kit ──x402──> gateway ──> pipeline ──> event store (append only)
                      │            │
                      │            ├─ builder / repair ──x402──> our meter ──> model (fast, strong)
                      │            ├─ sandbox (QuickJS in worker threads)
                      │            ├─ red team
                      │            └─ examiner (own key) ──> allowlisted sources
                      ├─ ledger ──> HCS publisher, fee booking, reconciliation against the mirror node
                      └─ underwriter (own account, store, ledger, topic) ──> WarrantyVault (on chain)
                           warranty worker: issue pending covers, retest, quarantine, sign breach (examiner key), pay out, expire
```

| Path | Role |
|---|---|
| `src/gateway` | HTTP API: `POST /requests`, `POST /requests/:id/exam`, `POST /requests/:id/activate` (paid), `GET /services/:id` (paid), `GET /services/:id/warranty`, `GET /requests/:id`, `GET /books`, `GET /ens/:name` (local ENS projection, not on-chain), `GET /dashboard` |
| `contracts` | `WarrantyVault.sol` and its compiled artifact (`pnpm compile`) |
| `src/underwriter` | Pricing and capacity rules, and the Underwriter: reserve, premium, cover |
| `src/vault` | Breach signature, vault client (writes through HAPI, reads through the mirror node), deployment |
| `src/warranty` | Retests and the warranty worker |
| `src/kernel` | Event log, state machine, quoting rule, economy policy, outbox for external actions |
| `src/foundry` | Pipeline, builder and repair, Red Team, examiner, signed verdicts |
| `src/sandbox` | The QuickJS runner, its worker and the guest prelude |
| `src/sources` | The only four sources: account, transactions, exchange rate (testnet mirror node) and the HBAR/USD oracle |
| `src/meter` | Our paid inference endpoint (two tiers) and its client, which signs only the exact price to the meter |
| `src/payments` | x402 client and server, HBAR only |
| `src/ledger` | Ledger, HCS publication, capital and fee booking, reconciliation |
| `src/registry` | The ENS projection (local, not on-chain) and the unverified, unwired Sepolia backend |
| `src/buyer`, `src/app`, `scripts` | Buyer kit and wiring |
| `benchmark` | Manifest, references and mutants, registration, report |

## Economic model

Amounts are in tinybars (100,000,000 = 1 HBAR).

- Quoting: see "Economy policy" above. The assumed build cost is one fast build attempt, one strong retry and the fast Red Team ask at the meter prices, 400,000; the worst case of a round is about 1,200,000.
- No single payment may exceed 100,000,000.
- The example request pays an activation fee of 1,000,000 (0.01 HBAR) and 50,000 (0.0005 HBAR) per call.
- The books keep outside revenue, outside costs, internal inflows, internal costs, capital and net margin. A payment to or from one of our own accounts is internal. Net margin is outside revenue minus all booked costs, so internal inflows never count as revenue.
- **Capital:** money the Foundry account received before it first sent any is booked as capital. A later top-up is not, and reconciliation then reports it as missing. Do not top up the Foundry during a demo. The Underwriter sells nothing to outsiders, so every payment it receives from an account that is not ours is booked as capital, a top-up after its first spend included; a payment from one of our accounts that is not a premium is never capital, and reconciliation reports it.
- **Network fees** paid by the Foundry account are booked once `e2e` or `publish-books` has run (see above), and so are those paid by the Underwriter, in its own ledger. Fees paid by other accounts, and fees before that run, are not in net margin.
- **Three ledgers.** The Foundry's (sales, inference, premiums paid), the Underwriter's (capital, premiums received, deposits) and the vault's (deposits in, payouts out). Each is reconciled against its own account. A premium and a deposit are internal on both sides. Collateral counts as `deposited`, not as a cost or capital.
- **HCS fees are not small next to a call** (estimates; the live e2e run booked 48,765,037 tinybars of Foundry network fees in total, `docs/live-e2e-run.txt`): each message submitted costs roughly $0.0001 to $0.0008, which at about 5 US cents per HBAR is about 0.2M to 1.5M tinybars, several times the price of a 50,000-tinybar call. Creating the topic costs about $0.01. One message is sent per ledger entry and per verdict. Read the real `charged_tx_fee` from the mirror node on the first live run: the first `publish-books` will book it.

## Disclosures

- The inference we pay for comes from **our own meter**. The payment is real on testnet but goes from one of our accounts to another, and is counted **only as a cost**. Whatever the model behind it costs us is outside the books.
- The buyer in `pnpm e2e` is **our own test buyer**. `FOUNDRY_ID`, `METER_ID`, `BUYER_ID` and `OWN_ACCOUNTS` are counted as ours; its purchases are internal and `externalRevenue` stays 0. List every other account we control in `OWN_ACCOUNTS`.
- **We operate the examiner.** It has its own key, but the key sits in the same process as the gateway and the hidden cases are seen by that process at exam time. Verdicts are signed and published as a verdict word with a hash of the signature, so they can be audited afterwards. They are **not trustless**.
- The only promise is the warranty described above, backed by our own collateral and paid only on our Examiner's signature.
- The testnet facilitator is a third party (Blocky402).
- The benchmark numbers above are from an **offline** run against fixtures and hand-written services. They say nothing about a real model.
- The event's rule on code written before the event **has not been confirmed** and must be, before submission.

## What would make this fail

- **The facilitator.** Nothing has been tested against the live one for settlement. Only its list of supported schemes and our unpaid 402 response were checked (`docs/probe-results.md`). A different settlement header or timing would break payment or booking.
- **The model.** No usable description after two attempts, or a wrong one twice, ends the request. A model that cannot write correct code for a request fails its exam; how often is unmeasured.
- **The sandbox.** It is a layered containment (no host functions, removed globals, limits, a watchdog), not a proof, and not audited.
- **The source.** A mirror node outage gives an inconclusive exam, and paid calls fail without being charged. Accounts holding more than about 90 million HBAR cannot be served by a `map` spec, because the balance is past the largest exact number.
- **A malicious request.** Request text reaches the model, which holds no keys and can only name a listed source and write sandboxed code. It can still waste our inference.
- **The operator.** Whoever runs the gateway runs the examiner and sees the hidden cases at exam time.
- **A crash or a full disk between settlement and booking.** The money has moved and the books are wrong until repaired by hand.
- **No outside buyers.** The stage is finished only when another team's wallet completes the flow and `externalRevenue > 0`.

## Known limitations

- **Everything is still untested on the live testnet:** payments, settlement, HCS publication, the real model, the live benchmark.
- **HCS and network fees are measured only in aggregate**, and the net margin is only as good as the fee booking, which covers the Foundry account alone.
- A buyer who controls live data can no longer force a failed exam by changing it between commitment and exam: documents that differ between the two runs of a case give an inconclusive verdict. A buyer can still force **inconclusive** exams that way, and three end the service. An expectation on data that changes and is not pinned with `asOf` is therefore inconclusive, not a clear verdict.
- Exams are unpaid. Their inference is capped at 60 completions an hour and 2 exams at once, for all services together, and **one stranger can use up the cap**.
- An unbooked settlement, or a settled activation that did not activate the service, needs manual repair. There is no tool for it. A booked activation fee is not asked for again: further attempts get a 409.
- **Single process only.** Per-service locks and the exam cap live in memory; a lock on the data directory keeps a second process out.
- Reconciliation compares transaction ids only, not amounts or directions, for the Foundry, the Underwriter and the vault. If the mirror node lists a payout's transfer as a child transaction of the payout call, the vault's reconciliation will show it as missing and unmatched; this is unverified until `pnpm vault:probe` runs.
- The vault's ledger and the Underwriter's are published to the same topic (the Underwriter's). An entry says its direction and counterparty, which tells the two apart.
- A `claimFor` moves everything the vault owes the beneficiary at the moment it runs, but the worker books the amount it read just before sending: if another cover of the same beneficiary is credited between that read and the send, the claim moves that credit too and the vault's ledger is under by it.
- A payout credited in the vault (the push to the buyer failed) gets a note, not a ledger entry, until the worker's `claimFor` moves it. A `claimFor` refused for good is reported once and not sent again; a credit the buyer collected with `claim` is not in the vault's ledger.
- **The benchmark has blind spots** (3 of 61 mutants pass, listed above) and measures the examiner offline, not a model.
- **The sandbox is not independently audited.**
- **Timing sensitivity:** the sandbox deadline is 250 ms of wall-clock time, so a correct service on a heavily loaded machine can time out (in one run of two: `inconclusive`; in both: `fail`), and a worker pool that is starting up under load is slower. The tests run one file at a time for this reason. Do not run other heavy work on the machine during an exam or a benchmark run.
- The economy thresholds are guesses, and `serve`'s runway leaves out network fees until `publish-books` books them.
- The buyer kit never retries a payment. If one ends unclearly, check the account on HashScan first. If it stops after the activation, the fee is not returned.

## Five-minute guide for an outside team

You need your own Hedera testnet account with an ECDSA key and about 0.02 HBAR, plus two things from the Brood operator: the **gateway URL** and the **account id it is paid at**. Check that id with the operator directly: the buyer kit signs payments to that account only.

1. Install Node 26 or newer and pnpm 10, get the repository and run `pnpm install`. The repository is not published yet; its URL is to be added here once it is.
2. Create `.env` with only your two lines: `BUYER_ID=0.0.…` and `BUYER_KEY=…`. The key stays on your machine; it signs payments locally.
3. Copy `examples/balance-request.json` and make the tests yours. Change `hiddenCases` to accounts we cannot guess. At least one must `expect` a value that will not change, such as the account id; balances change unless the exam is pinned. `expect.account` must change together with `params.account`: a case that asks for one account and expects another fails every service.
4. Run:

   ```
   pnpm buy my-request.json --url http://<gateway> --payee 0.0.<operator account>
   ```

5. The kit commits to your hidden cases under a fresh salt, requests the service, reveals the cases for the exam, and pays **only if the service passes**: 1,000,000 tinybars to activate and 50,000 for one call, 0.0105 HBAR in all with the example prices. It prints each settlement id and HashScan link, then confirms the state with `GET /requests/:id`. The signed verdict and the examiner's public key are in that response.

An exam can take several minutes. If the request is declined or the exam fails, nothing is paid. The kit makes one call only. For later calls you need **your own x402 client**: `GET /services/<id>?account=0.0.…`, paid in HBAR at your price per call.

### The request file

`examples/balance-request.json` shows the fields. Two additions of stage 2 live in its `exam`:

- `asOfOffsetSeconds` (a whole number of seconds from 1,500 to 2,505,600, 29 days): a file cannot hold a date that stays valid, so say how long ago the data should be pinned. The kit turns it into a real `asOf` (seconds.nanos, that many seconds before it runs, never in the future and inside the examiner's 30 day limit), sends that, and drops the offset. The example uses 3,600, one hour. The `asOf` is computed from the buyer's clock and needs `asOf` at least 20 minutes old at the examiner, because the mirror node's answer at a recent time is not final; the lower limit of 1,500 s leaves five minutes for a gateway clock behind the buyer's; a gateway whose clock is further behind refuses an `asOf` it sees as in the future. A file with both `asOf` and `asOfOffsetSeconds` is refused. A bad value is refused naming the field, not the value.
- `crossChecks`: numbers the examiner reads from another source or pointer and compares within `tolerancePct`. The example checks `balance` against `/balance/balance` of the mirror node's account document at the same pinned time, with tolerance 0. That is a check against an independent read at the same node, not against a second data source, and it does not catch a fault in the mirror node itself. The example has **no oracle cross-check**: it has no price field, and the oracle cannot be pinned in time.

The example was run through the stage 2 examiner against the live mirror node on 2026-12-03 (read-only, no payment) with a hand-written `mirror.account` service, and passed.
