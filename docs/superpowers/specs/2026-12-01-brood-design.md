# Brood: design v2.1

Status: v2 approved; v2.1 fixes accepted. Nothing is built. Testnet only, zero spend.

Priority: 1 Foundry, 2 Underwriter, 3 Registry. The Registry stays small, and is dropped if the first two are unfinished.

## 1. Pitch

**Anyone can sell an agent an API. Nobody guarantees it.**

Brood is an autonomous economy that **builds** a data service on request, **proves** it against hidden tests, **guarantees** it with collateral, **defends** that collateral against market moves, and **retires** what no longer pays.

| | Foundry | Underwriter | Registry |
|---|---|---|---|
| Track | Hedera: Most Profitable Agent | Hedera: Smartest DeFi Agent | ENS: AI Agents with ENSv2 |
| Question it answers | Can it run a business? | Can it keep a promise solvent? | Can a stranger verify whom to trust? |
| Own identity | Hedera account A | Hedera account B | ENS parent name on Sepolia |
| Decides | What to build, price, repair, retire | Premium, coverage, collateral, hedging | Nothing: enforces permissions and publishes state |
| Judge sees | Outside payments, costs, margin per service | A price shock, a decision, a transaction, solvency restored | A name resolving to a payable, health-flagged service; a revoked name |

The two Hedera agents have separate accounts, keys, ledgers, logs and demo segments. They trade: Foundry pays Underwriter a premium. That flow is labelled **internal** and is never counted as outside revenue.

## 2. Goals, non-goals, anti-goals

**Goals:** a full lifecycle on testnet; each track essential and separately judgeable; measured accuracy; outside paying wallets; public live demo.

**Non-goals:** mainnet; arbitrary software generation (read-only data services only); a token; a general marketplace.

**Anti-goals:** a bolted-on second or third track; wallets we control counted as customers; a model that can move funds directly; services that pass by hard-coding; a demo that only works when scripted.

## 3. Architecture

**Rule: models propose, a deterministic kernel disposes.**

```mermaid
flowchart TB
  B[Buyer agent] --> GW[x402 Gateway]
  GW --> K[Kernel: state machine, policy, budgets]
  K <--> EV[(Event store and outbox)]
  subgraph Foundry
    AP[Appraiser] --- BU[Builder] --- RT[Red Team] --- RE[Repairer]
  end
  subgraph Assurance
    EX[Examiner] --- UW[Underwriter]
  end
  K <--> Foundry
  K <--> Assurance
  BU --> SB[Sandbox] --> FE[Fetcher: allowlist]
  EX --> SB
  K --> H[Hedera: vault contract, HCS, schedules]
  K --> E[Sepolia: ENSv2 registry]
  UW --> O[Price oracle] 
  UW --> DEX[SaucerSwap testnet]
  H --> D[Dashboard and replay]
  E --> D
```

### Roles

| Role | Model or code | May do | May never do |
|---|---|---|---|
| Kernel | Code | Move state, enforce budgets, sign through role keys | Call a model to authorise funds |
| Appraiser | Model + formula | Estimate cost, demand and difficulty | Set a price below the floor |
| Builder | Model | Write a pure transform and name sources | See hidden cases, touch network or keys |
| Red Team | Model | Generate hostile inputs to break the candidate | Change the code it attacks |
| Examiner | Code, own key | Reveal cases, run exams and retests, sign verdicts | Take instructions from Builder |
| Repairer | Model | Patch a quarantined service within a budget | Return it to sale without a new exam |
| Underwriter | Model chooses among computed actions | Price cover, move collateral, swap, within limits | Touch locked coverage or exceed caps |
| Namer | Code | Write ENS records from kernel state | Originate state |
| Bookkeeper | Code | Post ledger entries, reconcile with the chain | Edit past entries |

### Orchestration

- Every change is an event: `{id, service, type, actor, input hash, output hash, cost}`. State is a fold over events, so any run can be replayed.
- External actions go through an outbox with idempotency keys. A crash never pays or names twice.
- A birth is a saga: escrow, exam, bond, endpoint, name. Each step has a compensating step (refund, unlock, delist).
- Hedera is authoritative. ENS is a projection of it, and a reconciler repairs drift.
- Each job has a token and money budget. Exhaustion ends the job cleanly.
- Key events are anchored to HCS: verdicts, ledger entries, underwriting decisions.

### Lifecycle

`requested → quoted → building → red-team → exam → bonded → alive ⇄ quarantined → settled → retired`

Failure exits: `declined`, `failed → refunded`, `breached → paid out`.

## 4. Foundry (Most Profitable Agent)

- First service class only: HBAR market and chain facts, returned as structured data with required fields, source, freshness bound and numeric cross-checks.
- A request carries: need, output schema, rules, visible examples, a hash of hidden cases (committed before the build starts), per-call price, deposit.
- Accept only if `expected income > build cost + expected repair cost + premium + running cost`, with a margin. Declines are logged with the numbers.
- It routes work to the cheapest model that has passed that class of task, and escalates only on failure.
- It adapts as balance falls: raises margins, stops speculative repairs, then shuts down gracefully.
- Outputs: x402 endpoints, profit and loss per service, ledger on HCS.
- Books show four columns: outside revenue, external input costs, internal transfers, net margin. Both agents' faucet seeds are capital. Net margin deducts every cost, including payments to our own meter and premiums; internal inflows are never revenue.

## 5. Underwriter (Smartest DeFi Agent)

Brood's own protocol, the **Warranty Vault** (Solidity on Hedera).

- Coverage is promised in USD terms; collateral is mainly HBAR. A price fall can leave a promise under-backed: that is the risk the agent manages. A stable token is used only if stage 0 finds a usable one.
- It is a service warranty, never described as insurance.
- The primary objective is solvency, not yield.
- The Underwriter funds the vault from its own faucet seed (booked as capital) plus premiums. Payouts are made in the vault's assets at the oracle price, up to the covered amount.
- Replay and price-shock demos run on a second vault with a settable price feed, labelled as simulated on screen. The live vault reads the real testnet oracle.
- Collateral ratio `= collateral value / outstanding coverage`.
- Required ratio rises with measured volatility and with service risk.
- Premium `= coverage × failure probability × loading + cost of locked capital`.
- Failure probability is a Beta estimate updated by every retest, pooled by data source.
- Live inputs: oracle price (Chainlink HBAR/USD testnet), volatility, retest results, source outages.
- Guaranteed DeFi action: deposit or top up collateral in the vault. This must work without any exchange liquidity.
- Candidate actions, preferred order: reprice new cover, cap or halt new births, top up from retained earnings or reserve, request human signature, and swap on SaucerSwap only if pool depth and slippage limits allow.
- In a shortfall, the price-shock run must end in an executed top-up or swap, not only a policy change.
- The kernel computes each action's cost and resulting ratio. The model chooses and explains; invalid choices are rejected; if the model is unavailable, a rule-based fallback acts.
- Guardrails: per-action and daily caps, slippage limit, stale-oracle block, threshold-key approval above a limit.
- **Proof of smartness:** replay identical price and failure histories through the agent and a fixed-rule baseline; report breaches, capital used and premiums earned. Publish the result even if the agent loses.
- Warranty expiry is scheduled on-chain (HIP-1215), with a permissionless settle call as fallback because testnet bugs have been reported.

## 6. Registry (ENS)

- Minimum scope is the stage 5 line in section 10; extra records and lineage come only after it works.
- Parent name with its own subname registry; one subname per service; lineage recorded.
- Records follow ENSIP-25, 26, 28 and 31: registry link, endpoint, signed account list, payment preference, plus warranty status and coverage.
- Enhanced Access Control: service key edits endpoint only; Examiner edits health only; Underwriter edits coverage only; parent revokes.
- The buyer kit takes a name alone, checks health and cover, then pays.

## 7. Accuracy and security

- Exam layers: schema, rules, hidden cases, cross-source comparison, metamorphic checks, Red Team inputs, latency.
- The Examiner signs each verdict with its own Hedera key. Verdict, input and output hashes, cost and reason go to HCS; per-case hashes are published after the exam.
- Verdicts: `pass`, `fail`, `inconclusive` (source disagreement or outage). Inconclusive never pays out or releases funds.
- Revealed hidden cases are never shown to Builder or Repairer. Retests use fresh inputs checked by rules and cross-source comparison.
- Sandbox: no network, files or clock; CPU and memory limits; data only through the Fetcher.
- Request text and source data are untrusted and never reach a role that holds keys.
- Pre-registered benchmark, committed before the build: fixed requests (including impossible and malicious ones), case hash, pass criteria, Underwriter baseline rules and metrics. Report pass rate, **false passes**, cost per birth.
- **Trust limit, stated openly:** Brood operates the Examiner. Verdicts are auditable, not trustless.
- The README has a "what would make this fail" section: bad oracle, thin liquidity, model failure, malicious request, source outage, Examiner compromise.

### Invariants (tested)

1. Collateral backing live coverage leaves the vault only by payout, expiry, or a swap that returns the other asset to the vault within the slippage limit.
2. No service is sold unless alive and covered.
3. No fund movement without a kernel-validated event.
4. Internal transfers never appear as outside revenue.
5. Replaying the event log reproduces state and balances.

## 8. Novelty, stated carefully

Verifier-gated escrow, agents that spawn and die, and bonded warranties for agents each exist as separate prototypes (for example AgentPact, Spore.fun, Bonded, AgentBond). My limited searches found none that builds services on demand, uses the buyer's exam as a continuing warranty, and has an agent defend volatile collateral behind it. Pitch the combination, not any single part.

## 9. Pitch and demo (about 4 minutes)

| Time | Beat | Track |
|---|---|---|
| 0:00 | The problem in one line | all |
| 0:20 | An outside agent requests a service; Brood quotes and builds; Red Team breaks the first version; the fix passes | Foundry |
| 1:20 | A buyer resolves the name (direct address if the Registry was dropped) and pays; books update | Foundry, Registry |
| 2:10 | Price falls (labelled replay); Underwriter weighs options and tops up collateral, swapping only if sensible | Underwriter |
| 3:00 | An upstream source is broken on purpose; quarantine, payout, name flagged | all |
| 3:30 | Books, benchmark, baseline comparison | all |

Cut one short video per Hedera track so each judge sees only their agent first. Closing line: **"It builds it, proves it, backs it, and buries it."**

## 10. Delivery plan and cut lines

| Stage | Result | If time runs out |
|---|---|---|
| 0 | Check x402, ENSv2, oracle, swap on testnet | Replace what fails before building |
| 1 | Kernel, ledger, one request to paid service | Minimum entry |
| 2 | Sandbox, Examiner, Red Team, benchmark | Strong Foundry entry |
| 3 | Warranty Vault, retests, payout | The differentiator |
| 4 | Underwriter decisions, top-ups, optional swap, replay baseline | Second Hedera track |
| 5 | Small real Registry: subnames, endpoint, health and cover records, one permission limit, revoke on retire, live demo | Second partner prize; drop if stage 4 is unfinished |
| 6 | Dashboard, videos, outside buyers | Reserve time; never cut |

Suggested split for three people: kernel and Foundry; contracts and Underwriter; ENS, dashboard and buyer kit. Ship the buyer kit as early as stage 2. Have at least three outside paying wallets committed before starting stage 4.

## 11. Zero-cost setup

Hedera testnet faucet (one seed, booked as capital, no top-ups during the demo); Sepolia faucet; hosted x402 facilitator (Blocky402 testnet); free-tier or local models behind our own meter, disclosed and counted only as a cost; free hosting.

## 12. Approaches considered

| Approach | Trade-off |
|---|---|
| Build on request only | Simple; one weak track fit |
| v1 Brood with a surplus-swapping treasury | DeFi track looked bolted on |
| **v2: warranty vault with an underwriting agent (chosen)** | Each track is essential; most work, managed by cut lines |

## 13. Risks and unverified items

- No outside buyers: recruit early. Confirm judges accept testnet revenue.
- Judges may not count payments to our own meter as paying for an input: ask, or add a third-party x402 testnet source.
- Scope is large for a solo builder; with one person, expect to stop after stage 3 or 4.
- ENSv2 is beta; SaucerSwap testnet liquidity may be thin (fallback: skip the swap and top up).
- Oracle address comes from third-party repositories: check on HashScan.
- Event dates, team size, pre-event coding rules, entering both Hedera tracks, and video limits are unconfirmed.

## 14. Left to the builder

Languages and frameworks (suggested: TypeScript, Foundry, SQLite, Next.js), sandbox library, thresholds, dashboard layout.
