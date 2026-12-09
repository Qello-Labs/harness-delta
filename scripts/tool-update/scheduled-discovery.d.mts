import type { ToolUpdateOptions } from '../tool-update.mjs';
import type { Observation, Product } from './discovery.mjs';
import type { LocalEventPaths } from './event-log.mjs';

export type ScheduledDiscoveryOptions = ToolUpdateOptions & { readonly failAnchorWriteForTest?: () => never };
export type ScheduledFailureCode =
  | 'invalid_arguments' | 'unsafe_output' | 'invalid_baseline' | 'invalid_record' | 'record_too_large'
  | 'record_conflict' | 'record_read_failed' | 'record_write_failed' | 'source_snapshot_unavailable'
  | 'source_scope_changed' | 'source_drift' | 'anchor_integrity_failed' | 'concurrent_run_active'
  | 'quota_exceeded' | 'anchor_pending' | 'internal_error';
type EventFields = {
  readonly lane: Product;
  readonly seq: number;
  readonly event_hash: string;
  readonly period_key: string;
  readonly observation_id: string;
  readonly heads: Observation['heads'];
  readonly observations_pruned: number;
};
type Reconciled = EventFields & { readonly status: 'metadata_reconciled'; readonly candidate_id: string } & (
  | { readonly event_kind: 'candidate_detected'; readonly wake: true }
  | { readonly event_kind: 'discovery_deduplicated'; readonly wake: false }
);
type Failed = EventFields & {
  readonly status: Exclude<Observation['result'], 'metadata_reconciled'>;
  readonly candidate_id: null;
  readonly event_kind: 'discovery_failed';
  readonly wake: false;
};

export type ScheduledDiscoveryResult =
  | { readonly exitCode: 0; readonly output: Reconciled }
  | { readonly exitCode: 2; readonly output: Failed | { readonly status: ScheduledFailureCode } };
export type LaunchdOptions = Omit<LocalEventPaths, 'anchorFile'> & {
  readonly label: string;
  readonly product: Product;
  readonly nodePath: string;
  readonly repoRoot: string;
  readonly outDir: string;
  readonly anchorFile?: string;
  readonly standardOutPath: string;
  readonly standardErrorPath: string;
  readonly baselinePath?: string;
  readonly hour?: number;
  readonly minute?: number;
  readonly retainObservations?: number;
};

export function parseEventLogArgs(argv: readonly string[]): LocalEventPaths;
export function runScheduledDiscovery(argv: readonly string[], options?: ScheduledDiscoveryOptions): Promise<ScheduledDiscoveryResult>;
export function renderLaunchdPlist(options: LaunchdOptions): string;
