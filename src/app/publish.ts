// Brings the public record up to date without buying anything: book the capital and network fees, publish what is
// pending and compare the ledger with the chain. With the warranty, the same for the Underwriter (to its own topic,
// with the vault's ledger) and the vault: each of the three ledgers is compared with its own account.
import { bookFees, feeTotal } from '../ledger/fees.ts';
import { bookCapital, PublishIncomplete, publishPending, reconcileSettled, type Submit } from '../ledger/hcs.ts';
import { hashscanTopic } from '../payments/hashscan.ts';
import { lockDataDir } from './lock.ts';
import { openData, openWarrantyData } from './stack.ts';

export interface PublishBooks {
  dataDir: string;
  foundryId: string;
  meterId: string;
  ownAccounts: string[]; // besides the Foundry and the meter
  topicId?: string; // without one, a topic is created
  createTopic: () => Promise<string>;
  submit: Submit;
  mirrorFetch: typeof fetch;
  retry?: { attempts?: number; delayMs?: number };
  log?: (line: string) => void;
  warranty?: {
    underwriterId: string;
    vaultId: string;
    topicId?: string; // without one, a topic is created
    createTopic: () => Promise<string>;
    submit: Submit;
  };
}

export interface PublishReport {
  published: number;
  stuck: PublishIncomplete['stuck'];
  reconciliation: { missing: string[]; unmatched: string[] };
  /** With the warranty: the Underwriter's and the vault's ledgers against their accounts. */
  reconciliations?: { underwriter: PublishReport['reconciliation']; vault: PublishReport['reconciliation'] };
  /** Why the record is not complete. Empty if it is. */
  problems: string[];
}

/** The topic to publish to: the given one, or a new one whose id is printed to be kept. */
export async function topicFor(
  topicId: string | undefined,
  createTopic: () => Promise<string>,
  log: (line: string) => void,
  envName = 'TOPIC_ID',
): Promise<string> {
  let id = topicId;
  if (id === undefined) {
    id = await createTopic();
    log(`created an HCS topic. Add this line to .env: ${envName}=${id}`);
  }
  log(`HCS topic ${hashscanTopic(id)}`);
  return id;
}

/** The two lists of a reconciliation, on one line. */
export function differences({ missing, unmatched }: PublishReport['reconciliation']): string {
  const list = (ids: string[]) => `[${ids.join(', ')}]`;
  return `missing=${list(missing)} unmatched=${list(unmatched)}`;
}

export async function publishBooks(o: PublishBooks): Promise<PublishReport> {
  const { log = console.log, mirrorFetch, foundryId } = o;
  const release = lockDataDir(o.dataDir);
  try {
    const own = [foundryId, o.meterId, ...o.ownAccounts];
    const { ledger, store, outbox } = openData(o.dataDir, own);
    log(`capital entries booked now: ${await bookCapital(ledger, foundryId, mirrorFetch)}`);
    const topicId = await topicFor(o.topicId, o.createTopic, log);
    // Before publishing and reconciling, so what the chain charged so far is in the books they see.
    log(`network fee entries booked now: ${(await bookFees(ledger, foundryId, mirrorFetch)).booked}`);
    log(`network fees total=${feeTotal(ledger)} tinybars`);

    const problems: string[] = [];
    let published = 0;
    let stuck: PublishReport['stuck'] = [];
    /** Publishes, keeping what is stuck as a problem: the rest of the record still goes out. */
    const publish = async (deps: Parameters<typeof publishPending>[0]): Promise<number> => {
      try {
        return await publishPending(deps);
      } catch (error) {
        if (!(error instanceof PublishIncomplete)) throw error;
        stuck = [...stuck, ...error.stuck];
        problems.push(error.message);
        return error.published;
      }
    };
    // The Underwriter's capital and fees are booked before anything is published, as the Foundry's are.
    const w = o.warranty;
    let uw: ReturnType<typeof openWarrantyData> | undefined;
    let uwTopic: string | undefined;
    if (w !== undefined) {
      uw = openWarrantyData(o.dataDir, [...own, w.underwriterId, w.vaultId]);
      log(`underwriter capital entries booked now: ${await bookCapital(uw.ledger, w.underwriterId, mirrorFetch, { throughout: true })}`);
      uwTopic = await topicFor(w.topicId, w.createTopic, log, 'UNDERWRITER_TOPIC_ID');
      log(`underwriter network fee entries booked now: ${(await bookFees(uw.ledger, w.underwriterId, mirrorFetch)).booked}`);
    }

    published += await publish({ ledger, store, outbox, topicId, mirrorFetch, submit: o.submit, payer: foundryId });
    log(`published ${published} messages to topic ${topicId}`);
    if (w !== undefined && uw !== undefined && uwTopic !== undefined) {
      const common = { store: uw.store, outbox, topicId: uwTopic, mirrorFetch, submit: w.submit, payer: w.underwriterId };
      // The vault's ledger goes to the Underwriter's topic: the Underwriter operates the vault.
      const count = (await publish({ ...common, ledger: uw.ledger })) + (await publish({ ...common, ledger: uw.vaultLedger }));
      log(`published ${count} messages to topic ${uwTopic}`);
      published += count;
    }

    // Even with items stuck: the ledgers and the chain can be compared regardless.
    const reconciliation = await reconcileSettled(ledger, foundryId, mirrorFetch, o.retry);
    log(differences(reconciliation));
    if (reconciliation.missing.length + reconciliation.unmatched.length > 0) {
      problems.push('the ledger and the chain differ');
    }
    if (w === undefined || uw === undefined) return { published, stuck, reconciliation, problems };
    const reconciliations = {
      underwriter: await reconcileSettled(uw.ledger, w.underwriterId, mirrorFetch, o.retry),
      vault: await reconcileSettled(uw.vaultLedger, w.vaultId, mirrorFetch, o.retry),
    };
    for (const [owner, r] of Object.entries(reconciliations)) {
      log(`${owner}: ${differences(r)}`);
      if (r.missing.length + r.unmatched.length > 0) problems.push(`the ${owner} ledger and the chain differ`);
    }
    return { published, stuck, reconciliation, reconciliations, problems };
  } finally {
    release();
  }
}
