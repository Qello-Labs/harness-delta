import type { z } from 'zod';

export interface OpsDestination {
  readonly schema_version: 1;
  readonly kind: 'ops_notification_destination';
  readonly repository_owner: string;
  readonly repository_name: string;
  readonly repository_id: number;
  readonly require_private: true;
  readonly issue_number: number;
  readonly issue_id: number;
  readonly approver_user_id: number;
  readonly approver_login: string;
}

export interface DiscoveryNotice {
  readonly schema_version: 1;
  readonly kind: 'discovery_notice';
  readonly card_id: string;
  readonly lane: 'codex' | 'claude_code';
  readonly seq: number;
  readonly period_key: string;
  readonly target: string;
  readonly candidate_id: string;
  readonly observation_id: string;
  readonly event_hash: string;
}

export interface DeliveryTestTask {
  readonly schema_version: 1;
  readonly kind: 'delivery_test_task';
  readonly task_id: string;
  readonly task_nonce: string;
  readonly issued_at: string;
}

export type OpsNotificationCard = DiscoveryNotice | DeliveryTestTask;
export type OpsCommand = 'notify-ops' | 'confirm-ops-test';

export interface OpsOptions {
  readonly token?: string;
  readonly fetchImpl?: typeof fetch;
}

interface DestinationIds {
  readonly repository_id: number;
  readonly issue_id: number;
}

export type OpsFailureStatus =
  | 'invalid_arguments'
  | 'invalid_destination'
  | 'unsafe_output'
  | 'record_read_failed'
  | 'projection_rejected'
  | 'auth_token_invalid'
  | 'destination_not_private'
  | 'destination_drift'
  | 'delivery_failed'
  | 'internal_error';

type OpsFailure = { readonly exitCode: 2; readonly output: { readonly status: OpsFailureStatus } };

export type OpsDeliveryResult =
  | OpsFailure
  | {
      readonly exitCode: 0;
      readonly output: DestinationIds & {
        readonly status: 'notification_delivered';
        readonly kind: OpsNotificationCard['kind'];
        readonly target_id: string;
        readonly comment_id: number;
        readonly body_sha256: string;
      };
    };

interface ConfirmationFields extends DestinationIds {
  readonly task_id: string;
  readonly secret_incident_detected: boolean;
}

export type OpsConfirmationResult =
  | OpsFailure
  | {
      readonly exitCode: 0;
      readonly output: ConfirmationFields & {
        readonly status: 'delivery_confirmed';
        readonly comment_id: number;
        readonly confirmed_at: string;
      };
    }
  | {
      readonly exitCode: 2;
      readonly output: ConfirmationFields & {
        readonly status: 'delivery_pending';
        readonly comment_id: null;
        readonly confirmed_at: null;
      };
    };

export const opsIdSchema: z.ZodType<string>;
export const opsTimestampSchema: z.ZodType<string>;
export const opsFailureCodes: readonly OpsFailureStatus[];
export const opsDestinationSchema: z.ZodType<OpsDestination>;
export const opsNotificationCardSchema: z.ZodType<OpsNotificationCard>;
export function renderOpsCardBytes(card: unknown, approverLogin: string): Buffer;
export function validateOpsCardBytes(bytes: Buffer | string, expectedKind: OpsNotificationCard['kind']): string;
export function verifyOpsDestination(destination: unknown, options?: OpsOptions): Promise<DestinationIds>;
export function deliverOpsNotification(
  input: { readonly destination: unknown; readonly card: unknown },
  options?: OpsOptions
): Promise<OpsDeliveryResult>;
export function verifyDeliveryTestDone(
  input: { readonly destination: unknown; readonly task: unknown },
  options?: OpsOptions
): Promise<OpsConfirmationResult>;
export function runOpsCommand(command: OpsCommand, argv: readonly string[], options?: OpsOptions): Promise<OpsDeliveryResult | OpsConfirmationResult>;
