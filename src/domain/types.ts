export type State =
  | 'requested' | 'declined' | 'quoted' | 'building' | 'red_team' | 'exam' | 'bonded'
  | 'alive' | 'quarantined' | 'settled' | 'retired' | 'failed' | 'refunded';

export interface NewEvent {
  id: string;
  serviceId: string;
  type: 'transition' | 'note';
  actor: string;
  to?: State;
  inputHash: string;
  outputHash: string;
  cost: bigint; // tinybars
  data: unknown; // stored as JSON: a bigint inside it reads back as a decimal string
}
