import type { ToolUpdateOptions } from './tool-update.mjs';
import type { EventLogHeads } from './tool-update/event-log.mjs';
import type { OpsConfirmationResult, OpsDeliveryResult, OpsOptions } from './tool-update/ops-notification.mjs';
import type { ScheduledDiscoveryResult } from './tool-update/scheduled-discovery.mjs';
import type { AnchoredCommandResult, AnchorOptions } from './tool-update/anchored-ops.mjs';

export interface ToolUpdateCommandOptions extends ToolUpdateOptions, OpsOptions, AnchorOptions {
  readonly nodeMajor?: number;
  readonly toolUpdateRunner?: (argv: readonly string[], options: ToolUpdateOptions) => unknown;
}

interface DiscoveryFields {
  readonly observation_id: string;
  readonly heads: {
    readonly github: string | null;
    readonly npm_latest: string | null;
    readonly npm_stable: string | null;
  };
}

type FailureStatus =
  | 'unsupported_node'
  | 'invalid_arguments'
  | 'invalid_record'
  | 'invalid_baseline'
  | 'record_too_large'
  | 'record_conflict'
  | 'record_read_failed'
  | 'record_write_failed'
  | 'unsafe_output'
  | 'source_snapshot_unavailable'
  | 'source_scope_changed'
  | 'source_drift'
  | 'baseline_ahead'
  | 'observation_mismatch'
  | 'discovery_incomplete'
  | 'invalid_review'
  | 'review_conflict'
  | 'review_commit_conflict'
  | 'difference_identity_mismatch'
  | 'difference_judgment_conflict'
  | 'internal_error';

export type ToolUpdateCommandResult =
  | OpsDeliveryResult
  | OpsConfirmationResult
  | AnchoredCommandResult
  | ScheduledDiscoveryResult
  | { readonly exitCode: 0; readonly output: { readonly status: 'event_log_verified'; readonly anchoring_mode: 'local'; readonly lanes: EventLogHeads } }
  | { readonly exitCode: 0; readonly output: DiscoveryFields & { readonly status: 'metadata_reconciled'; readonly candidate_id: string } }
  | { readonly exitCode: 0; readonly output: { readonly status: 'assessment_created'; readonly assessment_id: string } }
  | {
      readonly exitCode: 2;
      readonly output: DiscoveryFields & {
        readonly status: 'release_mismatch' | 'discovery_incomplete' | 'metadata_conflict';
        readonly candidate_id: null;
      };
    }
  | { readonly exitCode: 2; readonly output: { readonly status: FailureStatus } };

export function runToolUpdateCommand(argv: readonly string[], options?: ToolUpdateCommandOptions): Promise<ToolUpdateCommandResult>;
