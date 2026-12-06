// The Underwriter's vault defense as it runs in the app: deposits booked as `pnpm vault:deposit` books them,
// recovered after a crash, guardrails, the model's choice, and the gate on new cover. Offline: fakes only.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventStore } from '../src/kernel/events.ts';
import { NeedsReview, Outbox } from '../src/kernel/outbox.ts';
import { Ledger } from '../src/ledger/ledger.ts';
import { depositToVault } from '../src/app/vault.ts';
import {
  computeCandidates, DEFAULT_GUARDRAILS, defendVault, defense, DEFENSE_FEE_BUFFER_TINYBARS, type DefenseDeps, mirrorReserve,
} from '../src/underwriter/decisions.ts';
import type { Hex } from '../src/vault/breach.ts';
import type { TxStatus, Vault, VaultState } from '../src/vault/client.ts';

const UW = '0.0.200';
const VAULT = '0.0.300';
const NOW = 1_800_000_000_000;
const PRICE = 10_000_000n;

let dir: string;
let store: EventStore;
let ledger: Ledger;
let vaultLedger: Ledger;
let outbox: Outbox;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brood-def-'));
  store = new EventStore(join(dir, 'uw.db'));
  ledger = new Ledger(join(dir, 'uw-ledger.db'), [UW, VAULT]);
  vaultLedger = new Ledger(join(dir, 'vault-ledger.db'), [UW, VAULT]);
  outbox = new Outbox(join(dir, 'outbox.db'));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fakeVault(state: VaultState) {
  const txs = new Map<string, TxStatus>();
  const chain = {
    state,
    deposits: [] as { txId: string; amount: bigint }[],
    /** The next deposit lands and then the connection drops: an outcome only txStatus can tell. */
    crashAfterDeposit: false,
    /** The next deposit never lands and its outcome stays unknown. */
    lostDeposit: false,
  };
  const vault: Vault = {
    vaultId: VAULT,
    evmAddress: `0x${'00'.repeat(19)}01` as Hex,
    async deposit(txId, amount) {
      if (txs.has(txId) || chain.deposits.some((d) => d.txId === txId)) throw new Error(`transaction id ${txId} sent twice`);
      if (chain.lostDeposit) {
        chain.lostDeposit = false;
        throw new Error('connection reset before sending');
      }
      chain.deposits.push({ txId, amount });
      chain.state = { ...chain.state, balance: chain.state.balance + amount };
      txs.set(txId, 'success');
      if (chain.crashAfterDeposit) {
        chain.crashAfterDeposit = false;
        throw new Error('connection reset');
      }
      return { txId };
    },
    issue: async () => { throw new Error('not used'); },
    payout: async () => { throw new Error('not used'); },
    expire: async () => { throw new Error('not used'); },
    cover: async () => ({ beneficiary: `0x${'00'.repeat(20)}` as Hex, coverageUsdE8: 0n, expiry: 0, status: 0 }),
    state: async () => chain.state,
    evmAddressOf: async () => `0x${'ab'.repeat(20)}` as Hex,
    txStatus: async (txId) => txs.get(txId) ?? 'unknown',
    payoutOf: async () => undefined,
    revertOf: async () => undefined,
    consensusTimeOf: async () => undefined,
  };
  return { chain, vault };
}

let seq = 0;
const newTxId = (account: string) => `${account}@1700000000.${String(++seq).padStart(9, '0')}`;
const fresh = (balance: bigint, required: bigint): VaultState => ({ balance, required, priceE8: PRICE, updatedAt: NOW / 1000 });

function deps(vault: Vault, extra: Partial<DefenseDeps> = {}): DefenseDeps {
  return {
    store, ledger, vaultLedger, outbox, vault, underwriterId: UW,
    availableReserve: () => 100_000_000n, now: () => NOW, newTxId, ...extra,
  };
}

const defenseNotes = () => store.all('underwriter:defense');

describe('vault defense', () => {
  it('offers no reprice: only actions that change something', async () => {
    const { candidates } = await computeCandidates({
      state: fresh(8_000_000n, 10_000_000n), reserveTinybars: 0n, dailySpentTinybars: 0n, guardrails: DEFAULT_GUARDRAILS,
    });
    expect(candidates.map((c) => c.kind).sort()).toEqual(['halt', 'request_human']);
  });

  it('books a top-up exactly as pnpm vault:deposit books it, in both ledgers', async () => {
    const { chain, vault } = fakeVault(fresh(8_000_000n, 10_000_000n));
    const decision = await defendVault(deps(vault));
    expect(decision).toMatchObject({ kind: 'top_up', depositTinybars: 4_000_000n, resultingRatioBps: 12_000, belowTarget: false });
    expect(chain.deposits).toEqual([{ txId: decision.txId, amount: 4_000_000n }]);
    expect(ledger.entries()).toEqual([
      { txId: decision.txId, serviceId: null, direction: 'out', kind: 'deposit', counterparty: VAULT, amount: 4_000_000n, internal: true },
    ]);
    expect(vaultLedger.entries()).toEqual([
      { txId: decision.txId, serviceId: null, direction: 'in', kind: 'deposit', counterparty: UW, amount: 4_000_000n, internal: true },
    ]);
    // The same notes as the command: the intent before the send, and its outcome.
    const vaultNotes = store.all('vault').map((e) => e.id);
    expect(vaultNotes).toEqual([`vault:${VAULT}:deposit:1`, `vault:${VAULT}:deposit:1:done`]);
    expect(defenseNotes()).toHaveLength(1);
    expect((defenseNotes()[0]!.data as { underwriting: unknown }).underwriting).toEqual({ action: 'top_up', txId: decision.txId });
  });

  it('finishes a top-up sent before a crash without sending it again, and books it once', async () => {
    const { chain, vault } = fakeVault(fresh(8_000_000n, 10_000_000n));
    chain.crashAfterDeposit = true;
    await expect(defendVault(deps(vault))).rejects.toThrow('connection reset');
    expect(ledger.entries()).toEqual([]);
    // The next pass: the vault now shows the deposit, and the one sent is booked, not sent again.
    const decision = await defendVault(deps(vault));
    expect(chain.deposits).toHaveLength(1);
    expect(decision).toMatchObject({ kind: 'top_up', depositTinybars: 4_000_000n, txId: chain.deposits[0]!.txId });
    expect(ledger.books().deposited).toBe(4_000_000n);
    expect(vaultLedger.books().deposited).toBe(4_000_000n);
    // Healthy now: nothing more.
    expect((await defendVault(deps(vault))).kind).toBe('hold');
    expect(chain.deposits).toHaveLength(1);
    expect(ledger.entries()).toHaveLength(1);
  });

  it('sends nothing more while the outcome of a top-up is unknown', async () => {
    const { chain, vault } = fakeVault(fresh(8_000_000n, 10_000_000n));
    chain.lostDeposit = true;
    await expect(defendVault(deps(vault))).rejects.toThrow('connection reset');
    for (let n = 0; n < 3; n++) await expect(defendVault(deps(vault))).rejects.toThrow(NeedsReview);
    expect(chain.deposits).toEqual([]);
    expect(ledger.entries()).toEqual([]);
  });

  it('writes no note and moves nothing on a hold, and reads no reserve', async () => {
    const { chain, vault } = fakeVault(fresh(12_000_000n, 10_000_000n));
    const reserve = vi.fn(() => 100_000_000n);
    const decision = await defendVault(deps(vault, { availableReserve: reserve }));
    expect(decision.kind).toBe('hold');
    expect(reserve).not.toHaveBeenCalled();
    expect(store.all()).toEqual([]);
    expect(chain.deposits).toEqual([]);
  });

  it('moves nothing and reads no reserve on a stale price', async () => {
    const { chain, vault } = fakeVault({ ...fresh(5_000_000n, 10_000_000n), updatedAt: NOW / 1000 - 3601 });
    const reserve = vi.fn(() => 100_000_000n);
    const decision = await defendVault(deps(vault, { availableReserve: reserve }));
    expect(decision).toMatchObject({ kind: 'halt', halted: true, depositTinybars: 0n });
    expect(reserve).not.toHaveBeenCalled();
    expect(chain.deposits).toEqual([]);
  });

  it('lets the model choose only a top-up or swap when one is possible', async () => {
    const { chain, vault } = fakeVault(fresh(8_000_000n, 10_000_000n));
    const prompts: string[] = [];
    const askModel = async (prompt: string) => {
      prompts.push(prompt);
      return '{"choice":"halt","reason":"just stop selling"}';
    };
    const decision = await defendVault(deps(vault, { askModel }));
    expect(decision).toMatchObject({ kind: 'top_up', chosenBy: 'fallback' });
    expect(chain.deposits).toHaveLength(1);
    expect(prompts[0]).not.toContain('"halt"');
    expect(prompts[0]).not.toContain('request_human');
  });

  it('counts its own top-ups against the daily cap, and asks for a human past it', async () => {
    const guardrails = { ...DEFAULT_GUARDRAILS, maxActionTinybars: 3_000_000n, dailyCapTinybars: 5_000_000n };
    const { chain, vault } = fakeVault(fresh(8_000_000n, 10_000_000n));
    const first = await defendVault(deps(vault, { guardrails }));
    expect(first).toMatchObject({ kind: 'top_up', depositTinybars: 3_000_000n, belowTarget: true });
    chain.state = { ...chain.state, required: 20_000_000n };
    const second = await defendVault(deps(vault, { guardrails }));
    expect(second).toMatchObject({ kind: 'top_up', depositTinybars: 2_000_000n, belowTarget: true });
    const third = await defendVault(deps(vault, { guardrails }));
    expect(third).toMatchObject({ kind: 'request_human', needsHuman: true, halted: true, depositTinybars: 0n });
    expect(chain.deposits.map((d) => d.amount)).toEqual([3_000_000n, 2_000_000n]);
    // A day later the cap is free again.
    chain.state = { ...chain.state, updatedAt: Math.floor((NOW + 86_400_001) / 1000) };
    const later = await defendVault(deps(vault, { guardrails, now: () => NOW + 86_400_001 }));
    expect(later.kind).toBe('top_up');
  });

  it('does not count deposits made by hand against the daily cap', async () => {
    const { chain, vault } = fakeVault(fresh(0n, 0n));
    await depositToVault({ store, ledger, vaultLedger, outbox, vault, underwriterId: UW, amount: 8_000_000n, newTxId, log: () => {} });
    chain.state = { ...chain.state, required: 10_000_000n };
    const guardrails = { ...DEFAULT_GUARDRAILS, dailyCapTinybars: 4_000_000n };
    expect(await defendVault(deps(vault, { guardrails }))).toMatchObject({ kind: 'top_up', depositTinybars: 4_000_000n });
  });

  it('takes the reserve from the mirror node, keeping 1 HBAR for fees, never below zero', async () => {
    const answer = (balance: number) => (async (input: string | URL | Request) => {
      expect(String(input)).toBe('https://testnet.mirrornode.hedera.com/api/v1/accounts/0.0.200');
      return Response.json({ account: UW, balance: { balance, timestamp: '1' } });
    }) as typeof fetch;
    expect(DEFENSE_FEE_BUFFER_TINYBARS).toBe(100_000_000n);
    expect(await mirrorReserve(UW, answer(350_000_000))).toBe(250_000_000n);
    expect(await mirrorReserve(UW, answer(40_000_000))).toBe(0n);
    await expect(mirrorReserve(UW, (async () => new Response('', { status: 503 })) as typeof fetch)).rejects.toThrow('503');
    await expect(mirrorReserve(UW, (async () => Response.json({ balance: {} })) as typeof fetch)).rejects.toThrow();
  });
});

describe('the defense gate on new cover', () => {
  it('refuses while the vault is below its target buffer, and not once it is above', async () => {
    const { chain, vault } = fakeVault(fresh(11_000_000n, 10_000_000n));
    const d = defense(deps(vault));
    expect(d.refusal(chain.state)).toMatch(/target buffer/);
    expect(d.refusal(fresh(12_000_000n, 10_000_000n))).toBeUndefined();
    expect(d.refusal(fresh(5n, 0n))).toBeUndefined();
  });

  it('refuses while the latest decision is halt or request_human, until a later one is not', async () => {
    const { chain, vault } = fakeVault(fresh(8_000_000n, 10_000_000n));
    const d = defense(deps(vault, { availableReserve: () => 0n }));
    expect((await d.run()).kind).toBe('request_human');
    expect(d.latest()?.kind).toBe('request_human');
    expect(d.refusal(fresh(20_000_000n, 10_000_000n))).toMatch(/request_human/);
    chain.state = fresh(20_000_000n, 10_000_000n);
    expect((await d.run()).kind).toBe('hold');
    expect(d.refusal(chain.state)).toBeUndefined();
  });
});
