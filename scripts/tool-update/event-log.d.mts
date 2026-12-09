import type { Observation, Product } from './discovery.mjs';

export type LocalEventPaths = { readonly stateDb: string; readonly anchorFile: string };
export type EventKind = 'candidate_detected' | 'discovery_deduplicated' | 'discovery_failed';
export type EventInput = {
  readonly lane: Product;
  readonly event_kind: EventKind;
  readonly period_key: string;
  readonly occurred_at: string;
  readonly candidate_id: string | null;
  readonly observation_id: string | null;
  readonly result_status: Observation['result'];
};
export type EventRow = EventInput & { readonly seq: number; readonly prev_hash: string; readonly event_hash: string };
export type EventLogHeads = Readonly<Record<Product, { readonly seq: number; readonly head_hash: string }>>;
export type LocalEventWriter = {
  readonly hasPeriod: (lane: Product, period: string) => boolean;
  readonly hasCandidate: (lane: Product, id: string) => boolean;
  readonly protectedObservations: () => Set<string>;
  readonly append: (input: EventInput) => EventRow;
};

export function checkLocalPath(path: string, kind: 'directory' | 'file'): import('node:fs').BigIntStats | undefined;
export function localPathContains(parent: string, child: string): boolean;
export function validateLocalEventPaths(paths: LocalEventPaths): LocalEventPaths;
export function verifyLocalEventLog(paths: LocalEventPaths): EventLogHeads;
export function withLocalEventLog<T>(
  paths: LocalEventPaths & { readonly beforeVerify?: () => void | Promise<void> },
  use: (log: LocalEventWriter) => T | Promise<T>,
  failAnchorWriteForTest?: () => never
): Promise<T>;
