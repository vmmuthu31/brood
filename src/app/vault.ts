// Collateral into the vault: `pnpm vault:deposit <tinybars>`. Each deposit is written down in the
// Underwriter's store before anything is sent, under a transaction id saved in the outbox, so a run that
// stops halfway is finished by the next one, never sent twice.
import { TransactionId } from '@hiero-ledger/sdk';
import { type EventStore, hashOf } from '../kernel/events.ts';
import type { Outbox } from '../kernel/outbox.ts';
import { SubmitError } from '../ledger/hcs.ts';
import { canonicalTxId, type Ledger } from '../ledger/ledger.ts';
import { hederaTransfer } from '../payments/transfer.ts';
import { hederaVault, type Vault } from '../vault/client.ts';
import type { WarrantyConfig } from './config.ts';
import type { StackWarranty } from './stack.ts';

/** The store's service id for the Underwriter's own vault notes, which belong to no service. */
const VAULT_NOTES = 'vault';
const MAX_TINYBARS = 2n ** 63n - 1n;

export interface DepositDeps {
  /** The Underwriter's store and ledger. */
  store: EventStore;
  ledger: Ledger;
  /**
   * The vault's ledger. Left out for a vault that is not ours to keep books for (the probe's throwaway vault):
   * then the deposit is booked in the Underwriter's ledger alone, so its account still reconciles.
   */
  vaultLedger?: Ledger;
  outbox: Outbox;
  vault: Vault;
  underwriterId: string;
  amount: bigint;
  /** Also make a new deposit after finishing one an earlier run left halfway. Default: only finish it. */
  alsoNew?: boolean;
  /**
   * Who asked for the deposit, written down with it: 'defense' for the Underwriter's own vault defense, whose
   * daily cap counts only its own deposits (depositedSince). Absent for a deposit by hand.
   */
  purpose?: 'defense';
  /** The clock in milliseconds, written down with a deposit that has a purpose. Default: Date.now. */
  now?: () => number;
  newTxId?: (accountId: string) => string;
  log?: (line: string) => void;
}

export interface Deposited {
  txId: string;
  amount: bigint;
}

const defaultTxId = (accountId: string): string => canonicalTxId(TransactionId.generate(accountId).toString());

// Per vault, so a deposit to one vault is never finished by sending it to another.
const intentId = (vaultId: string, n: number) => `vault:${vaultId}:deposit:${n}`;
const doneId = (vaultId: string, n: number) => `vault:${vaultId}:deposit:${n}:done`;

type Intent = { amount: string; purpose?: string; at?: number };
type Done = { deposit: { txId: string; amount: string; refused?: string } };

/**
 * Tinybars deposited to this vault for purpose whose intent was written down at or after since (milliseconds):
 * those that landed and those whose outcome is not known yet. A refused one moved nothing and is not counted.
 */
export function depositedSince(store: EventStore, vaultId: string, purpose: 'defense', since: number): bigint {
  const notes = new Map(store.all(VAULT_NOTES).map((e) => [e.id, e.data]));
  let sum = 0n;
  for (let n = 1; notes.has(intentId(vaultId, n)); n++) {
    const intent = notes.get(intentId(vaultId, n)) as Intent;
    if (intent.purpose !== purpose || intent.at === undefined || intent.at < since) continue;
    const done = notes.get(doneId(vaultId, n)) as Done | undefined;
    if (done?.deposit.refused === undefined) sum += BigInt(intent.amount);
  }
  return sum;
}

/** The latest deposit to this vault for purpose: when it was asked for, and what became of it so far. */
export interface LastDeposit {
  /** Milliseconds, when its intent was written down: just before it was sent. */
  at: number;
  amount: bigint;
  /** Set once it is known: the id it went under. */
  txId?: string;
  /** It landed. */
  landed: boolean;
  /** It was refused, with this status: nothing moved. */
  refused?: string;
}

/** The latest deposit to this vault made for purpose, if any. */
export function lastDeposit(store: EventStore, vaultId: string, purpose: 'defense'): LastDeposit | undefined {
  const notes = new Map(store.all(VAULT_NOTES).map((e) => [e.id, e.data]));
  let last: LastDeposit | undefined;
  for (let n = 1; notes.has(intentId(vaultId, n)); n++) {
    const intent = notes.get(intentId(vaultId, n)) as Intent;
    if (intent.purpose !== purpose || intent.at === undefined) continue;
    const done = (notes.get(doneId(vaultId, n)) as Done | undefined)?.deposit;
    last = {
      at: intent.at, amount: BigInt(intent.amount), landed: done !== undefined && done.refused === undefined,
      ...(done?.txId !== undefined && { txId: done.txId }), ...(done?.refused !== undefined && { refused: done.refused }),
    };
  }
  return last;
}

/** A deposit was refused by the network: nothing moved, and it is never sent again. */
export class DepositRefused extends Error {
  override name = 'DepositRefused';
  readonly status: string;

  constructor(amount: bigint, status: string) {
    super(`the deposit of ${amount} tinybars was refused by the network (${status})`);
    this.status = status;
  }
}

/** Sends deposit n at most once, recovers it by id, and books it in both ledgers if it landed. */
async function settle(d: Omit<DepositDeps, 'amount'>, n: number, amount: bigint): Promise<Deposited & { ok: boolean; status?: string }> {
  const { store, outbox, vault, underwriterId } = d;
  const newTxId = d.newTxId ?? defaultTxId;
  const mk = async () => ({ txId: newTxId(underwriterId) });
  const { txId } = await outbox.run(`${intentId(vault.vaultId, n)}:plan`, mk, mk);
  const outcome = await outbox.run<{ ok: boolean; status?: string }>(
    intentId(vault.vaultId, n),
    async () => {
      try {
        await vault.deposit(txId, amount);
        return { ok: true };
      } catch (error) {
        if (error instanceof SubmitError && error.rejected) return { ok: false, status: error.status ?? 'rejected' };
        throw error;
      }
    },
    async () => {
      const s = await vault.txStatus(txId);
      return s === 'unknown' ? null : { ok: s === 'success' };
    },
  );
  if (!outcome.ok) {
    const status = outcome.status ?? 'failed';
    note(store, underwriterId, doneId(vault.vaultId, n), { deposit: { txId, amount: amount.toString(), refused: status } });
    return { txId, amount, ok: false, status };
  }
  d.ledger.record({ txId, serviceId: null, direction: 'out', kind: 'deposit', counterparty: vault.vaultId, amount });
  d.vaultLedger?.record({ txId, serviceId: null, direction: 'in', kind: 'deposit', counterparty: underwriterId, amount });
  note(store, underwriterId, doneId(vault.vaultId, n), { deposit: { txId, amount: amount.toString() } });
  return { txId, amount, ok: true };
}

function note(store: EventStore, underwriterId: string, id: string, data: Record<string, unknown>): boolean {
  return store.append({
    id, serviceId: VAULT_NOTES, type: 'note', actor: underwriterId,
    inputHash: hashOf(data), outputHash: hashOf(data), cost: 0n, data,
  });
}

/**
 * Finishes every deposit to this vault an earlier run left halfway, booking each that landed, and sends nothing
 * new. Throws NeedsReview while one may still land.
 */
export async function finishDeposits(
  d: Omit<DepositDeps, 'amount' | 'alsoNew' | 'purpose'>,
): Promise<{ resumed: Deposited[]; refused: Deposited[]; next: number }> {
  const { store, vault, log = console.log } = d;
  const ids = () => new Set(store.all(VAULT_NOTES).map((e) => e.id));
  const resumed: Deposited[] = [];
  const refused: Deposited[] = [];
  let n = 1;
  for (; ids().has(intentId(vault.vaultId, n)); n++) {
    if (ids().has(doneId(vault.vaultId, n))) continue;
    const intent = store.all(VAULT_NOTES).find((e) => e.id === intentId(vault.vaultId, n))!.data as Intent;
    const amount = BigInt(intent.amount);
    log(`finishing a deposit of ${amount} tinybars that an earlier run left halfway`);
    const { ok, txId, amount: settled } = await settle(d, n, amount);
    (ok ? resumed : refused).push({ txId, amount: settled });
  }
  return { resumed, refused, next: n };
}

/**
 * Finishes any deposit to this vault an earlier run left halfway; if there was one, stops there unless alsoNew.
 * Otherwise deposits amount tinybars from the Underwriter into the vault. Each deposit that landed is booked out
 * of the Underwriter's ledger and, when given, into the vault's. Throws if an earlier deposit may still land (run
 * again later) or if the new one was refused.
 */
export async function depositToVault(
  d: DepositDeps,
): Promise<{ resumed: Deposited[]; refused: Deposited[]; deposited?: Deposited }> {
  const { store, vault, underwriterId } = d;
  // Checked before anything is written down: an intent that can never be sent would be retried for ever.
  if (typeof d.amount !== 'bigint' || d.amount <= 0n || d.amount > MAX_TINYBARS) {
    throw new RangeError('a deposit must be a positive number of tinybars no larger than 2^63 - 1');
  }
  const { resumed, refused, next: n } = await finishDeposits(d);
  // Collateral asked for once is not sent twice by running the command again: a new deposit needs alsoNew.
  if (resumed.length + refused.length > 0 && !d.alsoNew) return { resumed, refused };
  // The amount is written down before an id is made, so a crash in between keeps the amount asked for.
  const intent: Intent = { amount: d.amount.toString(), ...(d.purpose !== undefined && { purpose: d.purpose, at: (d.now ?? Date.now)() }) };
  note(store, underwriterId, intentId(vault.vaultId, n), intent);
  const { ok, status, txId, amount } = await settle(d, n, d.amount);
  if (!ok) throw new DepositRefused(d.amount, status ?? 'failed');
  return { resumed, refused, deposited: { txId, amount } };
}

/** The Underwriter and its vault on testnet, from the config: what serve and e2e run the warranty with. */
export function testnetWarranty(foundry: { id: string; key: string }, w: WarrantyConfig): StackWarranty {
  return {
    underwriterId: w.underwriter.id,
    vault: hederaVault({
      operatorId: w.underwriter.id, operatorKey: w.underwriter.key, vaultId: w.vaultId,
      ...(w.vaultEvmAddress && { evmAddress: w.vaultEvmAddress }),
    }),
    // The premium leaves the Foundry's account, signed with the Foundry's key.
    payPremium: hederaTransfer(foundry.id, foundry.key),
    guardrails: w.guardrails,
  };
}
