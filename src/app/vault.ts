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
  newTxId?: (accountId: string) => string;
  log?: (line: string) => void;
}

export interface Deposited {
  txId: string;
  amount: bigint;
}

const defaultTxId = (accountId: string): string => canonicalTxId(TransactionId.generate(accountId).toString());

/**
 * Finishes any deposit to this vault an earlier run left halfway; if there was one, stops there unless alsoNew.
 * Otherwise deposits amount tinybars from the Underwriter into the vault. Each deposit that landed is booked out
 * of the Underwriter's ledger and, when given, into the vault's. Throws if an earlier deposit may still land (run
 * again later) or if the new one was refused.
 */
export async function depositToVault(
  d: DepositDeps,
): Promise<{ resumed: Deposited[]; refused: Deposited[]; deposited?: Deposited }> {
  const { store, outbox, vault, underwriterId, log = console.log } = d;
  const newTxId = d.newTxId ?? defaultTxId;
  // Checked before anything is written down: an intent that can never be sent would be retried for ever.
  if (typeof d.amount !== 'bigint' || d.amount <= 0n || d.amount > MAX_TINYBARS) {
    throw new RangeError('a deposit must be a positive number of tinybars no larger than 2^63 - 1');
  }
  // Per vault, so a deposit to one vault is never finished by sending it to another.
  const intentId = (n: number) => `vault:${vault.vaultId}:deposit:${n}`;
  const doneId = (n: number) => `vault:${vault.vaultId}:deposit:${n}:done`;
  const ids = () => new Set(store.all(VAULT_NOTES).map((e) => e.id));
  const note = (id: string, data: Record<string, unknown>) =>
    store.append({
      id, serviceId: VAULT_NOTES, type: 'note', actor: underwriterId,
      inputHash: hashOf(data), outputHash: hashOf(data), cost: 0n, data,
    });

  /** Sends deposit n at most once, recovers it by id, and books it if it landed. */
  const settle = async (n: number, amount: bigint): Promise<Deposited & { ok: boolean }> => {
    const mk = async () => ({ txId: newTxId(underwriterId) });
    const { txId } = await outbox.run(`${intentId(n)}:plan`, mk, mk);
    const outcome = await outbox.run<{ ok: boolean; status?: string }>(
      intentId(n),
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
      note(doneId(n), { deposit: { txId, amount: amount.toString(), refused: outcome.status ?? 'failed' } });
      return { txId, amount, ok: false };
    }
    d.ledger.record({ txId, serviceId: null, direction: 'out', kind: 'deposit', counterparty: vault.vaultId, amount });
    d.vaultLedger?.record({ txId, serviceId: null, direction: 'in', kind: 'deposit', counterparty: underwriterId, amount });
    note(doneId(n), { deposit: { txId, amount: amount.toString() } });
    return { txId, amount, ok: true };
  };

  const resumed: Deposited[] = [];
  const refused: Deposited[] = [];
  let n = 1;
  for (; ids().has(intentId(n)); n++) {
    if (ids().has(doneId(n))) continue;
    const amount = BigInt((store.all(VAULT_NOTES).find((e) => e.id === intentId(n))!.data as { amount: string }).amount);
    log(`finishing a deposit of ${amount} tinybars that an earlier run left halfway`);
    const { ok, ...done } = await settle(n, amount);
    (ok ? resumed : refused).push(done);
  }
  // Collateral asked for once is not sent twice by running the command again: a new deposit needs alsoNew.
  if (resumed.length + refused.length > 0 && !d.alsoNew) return { resumed, refused };
  // The amount is written down before an id is made, so a crash in between keeps the amount asked for.
  note(intentId(n), { amount: d.amount.toString() });
  const { ok, ...done } = await settle(n, d.amount);
  if (!ok) throw new Error(`the deposit of ${d.amount} tinybars was refused by the network`);
  return { resumed, refused, deposited: done };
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
  };
}
