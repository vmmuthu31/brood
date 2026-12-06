# Brood: submission text

Copy-paste material for the ETHGlobal Agentic Markets form. Everything here is checked against what ran; anything not run is under "Honest limits".

## One line

**Brood builds it, proves it, backs it, and buries it**: an autonomous economy on Hedera testnet that builds a paid data service on request, proves it against hidden tests, guarantees it with real on-chain collateral, and retires what breaks.

## Short description

Anyone can sell an agent an API. Nobody guarantees it. Brood is two cooperating Hedera agents:

- **The Foundry** takes a request, quotes a price, has a model write a small JavaScript data service that runs in a QuickJS sandbox, attacks it with a Red Team, repairs it, and examines it against hidden test cases the builder never sees. The examiner signs its verdict with its own key. The service is then sold per call over **x402** on Hedera.
- **The Underwriter** is a second agent with its own account, key, ledger and logs. It prices a **warranty** on every sale, holds HBAR collateral in a **WarrantyVault** smart contract, and defends that collateral (top-ups under hard caps, run live once). The service is retested while on sale. When two retests prove it broken, the examiner signs a breach and the vault **pays the buyer from the Underwriter's collateral**. The service is then quarantined and retired.

Models propose; a deterministic kernel disposes. A model never moves funds. Every transaction id is saved before it is sent (one send per id, recovery by status), and three ledgers (Foundry, Underwriter, vault) must reconcile against the mirror node.

## What ran live on Hedera testnet (2026-12-06)

- `pnpm vault:probe`: deployed a WarrantyVault, deposited 1 HBAR, issued a cover to the buyer, and paid it out on an examiner-signed breach. The buyer received 49,999,989 tinybars. The settings check passed and the Chainlink HBAR/USD feed was read on-chain.
- `pnpm defense:live`: the Underwriter's vault defense on a throwaway vault. The vault held 106.7% of the collateral its cover requires, against a 120% target. The app's own `defendVault` chose a top-up (10,000,000 tinybars, rule-based) and the mirror node then showed exactly 120.0%. Log: `docs/live-defense-run.txt`. A second live run had the **model choose** the top-up (`chosenBy=model`, 9,999,984 tinybars; it only picks among guardrail-allowed actions, here a single one) and the mirror node again showed 120.0%. Log: `docs/live-defense-model-run.txt`.
- `pnpm e2e`: one warranted sale end to end: quote, build, Red Team, repair, exam (passed), paid x402 activation (1,000,000 tinybars, settled through the facilitator) and a paid call (50,000 tinybars), on-chain cover, retest, publication to two HCS topics (Foundry and Underwriter), and reconciliation with nothing missing or unmatched in all three ledgers. Full log: `docs/live-e2e-run.txt`.
- `pnpm e2e --breach`: the same sale, then the data source was broken on purpose. The next retest quarantined the service, a confirming retest a minute later failed too, the examiner signed the breach, and the vault paid the buyer 994,565 tinybars from the Underwriter's collateral. The service went to `retired`, its ENS name was revoked (HTTP 410), and all three ledgers reconciled with nothing missing or unmatched. Log: `docs/live-breach-run.txt`.

- `pnpm buy` from an account outside our own set: with `pnpm serve` running, one purchase signed by a separate testnet account (ED25519, not in `OWN_ACCOUNTS`). The Foundry's ledger booked 3,650,000 tinybars as **external revenue** and a +2,550,726 net margin before network fees; all three ledgers then reconciled. This account was created by the team, so it is **not an independent customer**; it shows the ledger classifies outside payers correctly. After about 3.17M tinybars of network fees one call is still a loss. Log: `docs/live-external-purchase.txt`.
- **Profitability measurement** (`docs/live-profitability-measurement.txt`): 8 further paid calls (150,000 tinybars each, 1,200,000 in total) added 2,731,934 tinybars of Foundry network fees, mostly HCS publication. So at 150,000 per call the Foundry **loses** about 1.53M tinybars; the measured break-even is roughly 341,000 tinybars per call. We report this instead of claiming profit.

## Tracks

**Hedera: Most Profitable Agent: the Foundry.** It quotes only when income meets cost plus a margin. Our first live quote ignored network fees (income 2,000,000 vs threshold 800,160) and lost money per sale; the quote now counts the Foundry's HCS publication cost (3,500,000 tinybars measured from the live runs) and a clean live run accepted a request at income 6,500,000 vs threshold 6,264,079 (the quote assumes 20 calls per service; our run made one, so realised income is still below realised cost: profit needs real call volume, which we have not had), books every network fee, and keeps a ledger in which internal transfers (Foundry to Underwriter premium) are never counted as outside revenue. The ledger and the HCS publication are the evidence. We report revenue honestly: in our own runs the buyer is our account, so external revenue is 0 and we say so.

**Hedera: Smartest DeFi Agent: the Underwriter.** It reserves collateral before the buyer pays, refuses covers when the vault is short or the oracle is stale, and runs a vault defense with guardrails (2 HBAR per action, 10 HBAR per day, 120% target buffer, cooldown and back-off, halt on a bad price). A replay of a price-shock scenario compares it with a fixed-rule baseline under one breach rule: 0 breaches vs 2, but it sells fewer covers (1 vs 3), and the dashboard shows that trade-off plainly. The replay is simulated, not live.

**ENS: not claimed as on-chain.** The registry is a local projection (`source: "local projection, not on-chain"`), served at `GET /ens/:name`, showing a name resolving to a payable, health-flagged, covered service and revocation. The Sepolia backend is unverified and unwired. We are not claiming the ENS prize on the strength of this.

## How it is made

TypeScript on Node, run directly; x402 2.32.0 with `@x402/hedera`; `@hiero-ledger/sdk`; Solidity 0.8.39 (WarrantyVault: examiner-signed payouts, 150% minimum collateral, grace-day expiry, dead-feed expiry after 30 days); ethers; QuickJS (WebAssembly) sandbox with no host functions, a 250 ms deadline enforced twice; SQLite event store and outbox; Hedera Consensus Service for the books; Chainlink HBAR/USD for pricing; NVIDIA-hosted models for build and repair (MiniMax flash for the fast tier, Mistral Large for the strong tier). 1,265 offline tests (vitest), including the contract on an in-process EVM and a pre-registered benchmark of how often the examiner lets a deliberately wrong service through.

## Honest limits

- We run the Examiner and the Underwriter; the payout needs our examiner key's signature. The vault guarantees collateral leaves only by a signed payout or expiry.
- A retest can prove a service broken only when it changes its **past** (pinned replay); a service wrong only on live data is not caught.
- The Underwriter's model only picks among actions the guardrails allow (a single top-up in the live run), with a rule-based fallback; it never sets amounts or moves funds. No swap adapter exists.
- On-chain scheduled expiry (HIP-1215) is not built; the worker calls `expire`.
- The defense top-up has run live once, on a throwaway vault we under-funded on purpose; it has not yet reacted to a real price move inside the running service. No outside team has bought a service yet. Thresholds are first guesses, not calibrated.
- Known small gaps: `claimFor` can under-book if another cover of the same beneficiary credits between its read and send; the Underwriter keeps the premium on an abandoned cover; the latest defense decision is kept in memory only.
- Testnet only. No real money.

## Try it

`pnpm install && pnpm demo` runs the whole lifecycle offline in seconds, with no keys (fakes; ids and links it prints are fake). Real testnet runs: `docs/live-*.txt`.

## Links

- Demo video (3m12, voiceover and subtitles): `docs/video/brood-demo.mp4`, subtitles `docs/video/brood-demo.srt`. It is narrated slides built from the real run logs and a live dashboard capture, not one continuous screen recording; it says so in its first scene. Rebuild with `python3 docs/video/make_video.py`.
- Repo: https://github.com/vmmuthu31/brood
- Live run log: `docs/live-e2e-run.txt`; breach run: `docs/live-breach-run.txt`
- Foundry HCS topic: https://hashscan.io/testnet/topic/0.0.11748429
- Underwriter HCS topic: https://hashscan.io/testnet/topic/0.0.11748433
- Vault contract (Underwriter's long-lived vault): https://hashscan.io/testnet/contract/0.0.11748421
- Design: `docs/superpowers/specs/2026-12-01-brood-design.md`
