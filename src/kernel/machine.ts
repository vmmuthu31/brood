import type { NewEvent, State } from '../domain/types.ts';
import type { EventStore } from './events.ts';

const MOVES: Record<State, readonly State[]> = {
  requested: ['quoted', 'declined'],
  declined: [],
  quoted: ['building'],
  building: ['red_team', 'failed'],
  red_team: ['exam', 'building'],
  exam: ['bonded', 'building', 'failed'],
  bonded: ['alive', 'refunded'],
  alive: ['quarantined', 'retired'],
  quarantined: ['alive', 'settled', 'retired'],
  settled: ['retired'],
  retired: [],
  failed: ['refunded'],
  refunded: [],
};

/** Current state of every service: a fold over its transition events. */
export function replay(events: NewEvent[]): Map<string, State> {
  const states = new Map<string, State>();
  for (const e of events) {
    if (e.type === 'transition' && e.to) states.set(e.serviceId, e.to);
  }
  return states;
}

/** The only way to move a service. Throws, and writes nothing, if the move is not allowed. */
// Assumes a single writer process: the check and the append are not one database transaction.
export function transition(
  store: EventStore,
  serviceId: string,
  to: State,
  meta: Omit<NewEvent, 'serviceId' | 'type' | 'to'>,
): void {
  const from = replay(store.all(serviceId)).get(serviceId);
  const allowed: readonly State[] = from === undefined ? ['requested'] : MOVES[from];
  if (!allowed.includes(to)) {
    throw new Error(`illegal transition for ${serviceId}: ${from ?? 'none'} -> ${to}`);
  }
  if (!store.append({ ...meta, serviceId, type: 'transition', to })) {
    throw new Error(`duplicate event id ${meta.id}: ${serviceId} not moved to ${to}`);
  }
}
