# Stage 4-6 Wiring Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development.

**Goal:** Make the existing stage 4-6 code run inside the app, correctly and honestly.

**Spec:** `docs/superpowers/specs/2026-12-01-brood-design.md` (sections 5, 6, 7, 9)

## Global Constraints

- Testnet only. No live transaction, deploy or model call while building; do not read `.env`.
- Every external write goes through the outbox with a saved transaction id; nothing is sent twice.
- All three ledgers (Foundry, Underwriter, vault) must still reconcile.
- Never call the warranty insurance. A model chooses only among actions the kernel computed.
- Test first. `pnpm typecheck` and `pnpm test` pass at the end of each task. Offline tests only.

## Review Focus

- A restart in the middle of a refund, claim or top-up must not send money twice.
- A shortfall must end in funds moving, or in new cover being refused and an operator warning.
- A stale or missing oracle price must move nothing.
- The replay must judge both sides by the same breach rule, and report it if the agent loses.
- An ENS failure must never stop sales, retests or payouts.

---

### Task 1: Safety of refund, claim and waiting covers

**Files:** `src/underwriter/agent.ts` (`refund`), `src/warranty/worker.ts` (`claimFor` path, `tick`), `src/app/stack.ts`; tests beside them.

These were written outside a reviewed plan. Review them against the Global Constraints and fix what fails: refund (amount, payer, one send under crash, unknown outcome, ledger, publication, service state), `claimFor` for a credited payout (once, booked correctly in the vault ledger), and the coverage cap shown to buyers.

- [ ] A cover that is waiting (`RefusedForNow`, e.g. empty wallet) is reported to the operator once it has waited 5 attempts, naming the status, and again at most once an hour. Test: 4 waits silent, 5th reported, 6th silent.
- [ ] Commit.

### Task 2: Underwriter defense runs

**Files:** `src/underwriter/decisions.ts`, `src/underwriter/agent.ts`, `src/warranty/worker.ts`, `src/app/stack.ts`, `src/app/config.ts`.

**Interfaces:** consumes `defendVault(deps: DefenseDeps): Promise<DefenseDecision>`.

- [ ] `warrantyTick` calls `defendVault` once per pass, before pending issues. A defense error is reported and does not stop the pass.
- [ ] Reserve = Underwriter account balance from the mirror node minus a fee buffer of 100_000_000 tinybars, never negative.
- [ ] Guardrails come from config with `DEFAULT_GUARDRAILS` as defaults.
- [ ] When `top_up` or `swap` is a candidate, the model may choose only among those.
- [ ] While the latest defense decision is `halt` or `request_human`, or the vault is below the target buffer, `canReserve` and `reserve` return false. Remove `reprice` unless it changes the ratio and premium of new covers.
- [ ] A deposit by defense is booked exactly as `pnpm vault:deposit` books it, and is recovered after a crash without a second send. A `hold` writes no note.
- [ ] The model, if used, is paid for through the meter from the Underwriter's account and booked in its ledger; otherwise only the fallback is wired and the README says so.
- [ ] No swap adapter is wired unless a real one exists. README states what runs.
- [ ] Commit.

### Task 3: Fair replay

**Files:** `src/underwriter/replay.ts`, `src/dashboard/view.ts`, README, tests.

- [ ] Both sides are judged by one rule: breach = vault balance below the vault contract's required collateral at that step's price (the same fixed minimum ratio for both). Also report the number of steps where balance < 100% of coverage value.
- [ ] Both sides get the same reserve, covers requested and guardrail-free capital; the table shows covers sold and refused so caution is not shown as free.
- [ ] The summary says who did better on each metric, including where the agent is worse. The page labels it "simulated".
- [ ] Commit.

### Task 4: ENS sync runs

**Files:** `src/registry/ens.ts`, `src/app/stack.ts`, `src/app/config.ts`, `src/gateway/server.ts`, `src/buyer/cli.ts`, README.

- [ ] `syncRegistry` runs after each warranty tick against `localEnsBackend` by default; its errors are reported and never stop the tick.
- [ ] `GET /ens/:name` returns the records from that backend; the buyer CLI can take a name, and refuses one that is revoked, not `alive`, or uncovered.
- [ ] The local backend is labelled "local projection, not on-chain" in API, dashboard and README.
- [ ] `sepoliaEnsBackend`: check its ABI calls against the real ENSv2 interfaces (read public docs only). If they cannot be verified, keep it unwired and say so in the README. Never describe it as working.
- [ ] Commit.
