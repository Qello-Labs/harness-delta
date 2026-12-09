import type { z } from 'zod';
import type { EventLogHeads, LocalEventPaths } from './event-log.mjs';
import type { OpsDestination, OpsFailureStatus } from './ops-notification.mjs';
import type { Product } from './discovery.mjs';

export type AnchoredOpsDestination = Omit<OpsDestination, 'kind' | 'require_private'> & {
  readonly anchor_author_id: number;
};
export const anchoredOpsDestinationSchema: z.ZodType<AnchoredOpsDestination>;

export interface EventAnchor {
  readonly lane: Product;
  readonly seq: number;
  readonly head_digest: string;
  readonly idempotency_key: string;
}

export interface AnchorOptions {
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => string;
  readonly readToken?: string;
  readonly writeToken?: string;
  readonly failAfterSealBeforeUpgrade?: boolean;
  readonly failBeforePublish?: boolean;
  readonly failAfterPublishBeforeAck?: boolean;
}

export type AnchoredFailureStatus =
  | OpsFailureStatus
  | 'anchor_integrity_failed'
  | 'already_anchored'
  | 'concurrent_run_active'
  | 'clock_skew_exceeded'
  | 'anchor_rollback'
  | 'anchor_divergence'
  | 'acknowledged_anchor_missing';
export const anchoredFailureCodes: readonly AnchoredFailureStatus[];

type AnchoredProjection = Pick<AnchoredOpsDestination, 'repository_id' | 'issue_id' | 'anchor_author_id'> & {
  readonly anchoring_mode: 'anchored';
  readonly pending_count: number;
  readonly lanes: EventLogHeads;
  readonly secret_incident_detected: boolean;
};
type Verification = AnchoredProjection & { readonly status: 'event_log_verified'; readonly acknowledged_count: number };
type Publication<S extends 'anchors_synchronized' | 'anchored_transition_complete'> = AnchoredProjection & {
  readonly status: S;
  readonly anchors_published: number;
  readonly anchors_acknowledged: number;
};
type AnchorCommand = 'verify-event-log' | 'sync-anchors' | 'transition-to-anchored';
type StoreInput = Pick<LocalEventPaths, 'stateDb'> & { readonly destination: AnchoredOpsDestination };
export type AnchoredCommandResult =
  | { readonly exitCode: 0; readonly output: Verification | Publication<'anchors_synchronized' | 'anchored_transition_complete'> }
  | { readonly exitCode: 2; readonly output: { readonly status: AnchoredFailureStatus } };

export function parseEventAnchorComment(body: unknown): EventAnchor | null;
export function renderEventAnchorBytes(payload: EventAnchor): string;
export function verifyAnchoredEventLog(input: StoreInput, options?: Omit<AnchorOptions, 'writeToken'>): Promise<Verification>;
export function syncAnchors(input: StoreInput, options?: AnchorOptions): Promise<Publication<'anchors_synchronized'>>;
export function transitionToAnchoredMode(input: StoreInput & LocalEventPaths, options?: AnchorOptions): Promise<Publication<'anchored_transition_complete'>>;
export function runAnchoredCommand(command: AnchorCommand, argv: readonly string[], options?: AnchorOptions): Promise<AnchoredCommandResult>;
