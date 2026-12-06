// Live dashboard data and self-contained HTML view for Brood (Foundry, Underwriter, ENS, and Replay).
import { loadService, signedVerdictOf } from '../foundry/pipeline.ts';
import { DEFAULT_ECONOMY_CONFIG, economy } from '../kernel/economy.ts';
import type { EventStore } from '../kernel/events.ts';
import type { Ledger } from '../ledger/ledger.ts';
import { serviceSubname } from '../registry/ens.ts';
import type { Underwriter } from '../underwriter/agent.ts';
import { MAX_COVER_TINYBARS } from '../underwriter/policy.ts';
import { PRICE_SHOCK_SCENARIO, replayComparison } from '../underwriter/replay.ts';

const decimals = <T extends object>(value: T) =>
  Object.fromEntries(Object.entries(value).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]));

export interface DashboardSnapshot {
  generatedAt: string;
  foundryId: string;
  /** Only where covers are sold. */
  coverageCapTinybars?: string;
  books: Record<string, string>;
  /** Where the ENS records come from ("local projection, not on-chain"); absent when none is projected. */
  ensSource?: string;
  economy: { mode: string; marginBps: number; allowRepair: boolean; accept: boolean };
  services: Array<{
    id: string;
    ensName: string;
    state: string;
    need: string;
    pricePerCall: string;
    activationFee: string;
    /** Only where covers are sold: the fee up to the cap, whose USD value at issue the cover promises. */
    coverTinybars?: string;
    verdict?: string;
    coverStatus?: string;
  }>;
  replay: {
    scenario: string;
    agentBeatBaseline: boolean;
    summary: string;
    agent: Record<string, unknown>;
    baseline: Record<string, unknown>;
  };
}

export async function buildDashboardSnapshot(opts: {
  store: EventStore;
  ledger: Ledger;
  foundryId: string;
  underwriter?: Underwriter;
  ensSource?: string;
}): Promise<DashboardSnapshot> {
  const books = opts.ledger.books();
  const econ = economy(books, DEFAULT_ECONOMY_CONFIG);
  const ids = [...new Set(opts.store.all().map((e) => e.serviceId))];
  const services = ids
    .map((id) => loadService(opts.store, id))
    .filter((s): s is NonNullable<typeof s> => s !== undefined)
    .map((s) => {
      const cap = s.activationFee < MAX_COVER_TINYBARS ? s.activationFee : MAX_COVER_TINYBARS;
      const v = signedVerdictOf(opts.store, s.id);
      return {
        id: s.id,
        ensName: serviceSubname(s.id),
        state: s.state,
        need: s.need,
        pricePerCall: s.pricePerCall.toString(),
        activationFee: s.activationFee.toString(),
        ...(v !== undefined && { verdict: v.payload.verdict }),
        ...(opts.underwriter !== undefined && { coverStatus: opts.underwriter.status(s.id), coverTinybars: cap.toString() }),
      };
    });

  const cmp = await replayComparison(PRICE_SHOCK_SCENARIO);
  return {
    generatedAt: new Date().toISOString(),
    foundryId: opts.foundryId,
    ...(opts.underwriter !== undefined && { coverageCapTinybars: MAX_COVER_TINYBARS.toString() }),
    ...(opts.ensSource !== undefined && { ensSource: opts.ensSource }),
    books: decimals(books) as Record<string, string>,
    economy: { mode: econ.mode, marginBps: econ.marginBps, allowRepair: econ.allowRepair, accept: econ.accept },
    services,
    replay: {
      scenario: cmp.scenario,
      agentBeatBaseline: cmp.agentBeatBaseline,
      summary: cmp.summary,
      agent: decimals(cmp.agent),
      baseline: decimals(cmp.baseline),
    },
  };
}

export function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Brood — Autonomous Agent Economy Dashboard</title>
  <style>
    :root { --bg:#0b0f17; --card:#131a26; --border:#232f44; --text:#e6edf7; --muted:#8fa3bf; --accent:#4cc9f0; --ok:#38d399; --warn:#fbbf24; --bad:#f87171; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background:var(--bg); color:var(--text); padding:24px; }
    .wrap { max-width:1100px; margin:0 auto; }
    header { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; margin-bottom:20px; }
    h1 { margin:0; font-size:22px; letter-spacing:-0.02em; }
    .sub { color:var(--muted); font-size:13px; }
    .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:12px; margin-bottom:20px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:14px; }
    .label { color:var(--muted); font-size:12px; margin-bottom:6px; }
    .val { font-size:18px; font-weight:600; font-variant-numeric:tabular-nums; }
    .ok { color:var(--ok); } .warn { color:var(--warn); } .bad { color:var(--bad); }
    section { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:16px; margin-bottom:18px; }
    h2 { margin:0 0 12px; font-size:15px; color:var(--accent); }
    table { width:100%; border-collapse:collapse; font-size:13px; }
    th, td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--border); }
    th { color:var(--muted); font-weight:500; }
    .pill { display:inline-block; padding:2px 8px; border-radius:999px; font-size:11px; border:1px solid var(--border); }
    button { background:var(--accent); color:#07111d; border:0; border-radius:8px; padding:8px 14px; font-weight:600; cursor:pointer; }
    @media (max-width:640px) { table { display:block; overflow-x:auto; } }
  </style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>Brood — Autonomous Data-Service Foundry &amp; Warranty Vault</h1>
      <div class="sub" id="meta">Loading live snapshot…</div>
    </div>
    <button onclick="load()">Refresh</button>
  </header>

  <div class="grid" id="books"></div>

  <section>
    <h2>Simulated: Underwriter Price-Shock Replay (Agent vs Fixed-Rule Baseline)</h2>
    <div class="sub" style="margin-bottom:6px;">Simulated, not live: a fixed scenario replayed offline. Both sides are judged by the vault contract's 15,000 bps minimum.</div>
    <div id="replay-summary" class="sub" style="margin-bottom:10px;"></div>
    <table>
      <thead><tr><th>Mode</th><th>Breaches</th><th>Below 100%</th><th>Covers Sold</th><th>Refused</th><th>Halted Ticks</th><th>Min Ratio (bps)</th><th>Capital Used</th><th>Premiums Earned</th></tr></thead>
      <tbody id="replay-rows"></tbody>
    </table>
  </section>

  <section>
    <h2>Services &amp; ENS Projection <span class="sub" id="ens-source">(local projection, not on-chain)</span></h2>
    <table>
      <thead><tr><th>Service</th><th>ENS Name</th><th>State</th><th>Verdict</th><th>Cover</th><th>Price/Call</th><th>Need</th></tr></thead>
      <tbody id="services"></tbody>
    </table>
  </section>
</div>
<script>
const fmt = (n) => Number(n).toLocaleString() + ' tℏ';
// Service fields come from buyers (need) or the store: every one is escaped before it goes into innerHTML.
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
async function load() {
  const res = await fetch('/dashboard/data');
  const d = await res.json();
  document.getElementById('meta').textContent =
    'Foundry ' + d.foundryId + ' · Economy: ' + d.economy.mode.toUpperCase() +
    (d.coverageCapTinybars ? ' · Warranty Cap: 1 HBAR (' + d.coverageCapTinybars + ' tinybars)' : ' · No warranty sold') + ' · ' + d.generatedAt;
  const b = d.books;
  const cards = [
    ['External Revenue', fmt(b.externalRevenue), 'ok'],
    ['Net margin (all runs: testing, inference and network fees; external revenue is separate)', fmt(b.netMargin), BigInt(b.netMargin) >= 0n ? 'ok' : 'warn'],
    ['Capital', fmt(b.capital), ''],
    ['Internal Costs', fmt(b.internalCosts), 'warn'],
    ['Foundry deposits to vault (collateral comes from the Underwriter)', fmt(b.deposited), ''],
    ['Economy Mode', d.economy.mode.toUpperCase() + ' (' + (d.economy.marginBps / 100) + '%)', '']
  ];
  document.getElementById('books').innerHTML = cards.map(([k, v, cls]) =>
    '<div class="card"><div class="label">' + k + '</div><div class="val ' + cls + '">' + v + '</div></div>'
  ).join('');
  document.getElementById('ens-source').textContent = d.ensSource ? '(' + d.ensSource + ')' : '(names only: no ENS records are projected)';
  document.getElementById('replay-summary').textContent = 'Simulated: ' + d.replay.scenario + ' — ' + d.replay.summary;
  const rows = [d.replay.agent, d.replay.baseline].map(r =>
    '<tr><td><strong>' + r.mode + '</strong></td><td>' + r.breaches + '</td><td>' + r.underfundedSteps + '</td><td>' + r.coversSold + '</td><td>' + r.coversRefused + '</td><td>' + r.haltedTicks +
    '</td><td>' + r.minCollateralRatioBps + '</td><td>' + fmt(r.capitalUsed) + '</td><td>' + fmt(r.premiumsEarned) + '</td></tr>'
  ).join('');
  document.getElementById('replay-rows').innerHTML = rows;
  document.getElementById('services').innerHTML = d.services.length === 0
    ? '<tr><td colspan="7" class="sub">No services requested yet.</td></tr>'
    : d.services.map(s =>
      '<tr><td><code>' + esc(String(s.id).slice(0, 8)) + '…</code></td><td><code>' + esc(s.ensName) + '</code>' + (s.state === 'retired' || s.state === 'refunded' ? ' (revoked)' : '') + '</td>' +
      '<td><span class="pill">' + esc(s.state) + '</span></td><td>' + esc(s.verdict || '—') + '</td>' +
      '<td>' + (s.coverStatus ? esc(s.coverStatus) + ' (USD value of ' + esc(fmt(s.coverTinybars)) + ' at issue)' : '—') + '</td>' +
      '<td>' + esc(fmt(s.pricePerCall)) + '</td><td>' + esc(String(s.need).slice(0, 60)) + '</td></tr>'
    ).join('');
}
load();
</script>
</body>
</html>`;
}
