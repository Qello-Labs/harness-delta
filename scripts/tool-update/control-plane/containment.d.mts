import type { Lane } from './protocol.mjs';
import type { PolicyStore } from './policy-store.mjs';
import type { ReviewBinding } from './principals.mjs';

export type RunnerUser = 'hd-runner-codex' | 'hd-runner-claude';
export interface PfContainmentConfig {
  readonly runnerUser: RunnerUser;
  readonly proxyPort: number;
}
export interface RunnerConfig extends PfContainmentConfig {
  readonly uid: number;
  readonly gid: number;
  readonly homeDir: string;
  readonly runRoot: string;
  readonly tmpDir: string;
}
export interface RunnerIsolation {
  readonly codex: RunnerConfig & { readonly runnerUser: 'hd-runner-codex' };
  readonly claude_code: RunnerConfig & { readonly runnerUser: 'hd-runner-claude' };
}
export function validateRunnerIsolation(input: unknown): RunnerIsolation;
export function assertKeylessContainmentEnvironment(input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly credentialDirs: readonly string[];
}): void;
/** Renders UID-attributable TCP/UDP rules only. PF cannot match ICMP/ICMPv6 by UID. */
export function renderPfContainmentRules(input: PfContainmentConfig): string;
export function validatePfContainmentRules(rulesText: string, input: PfContainmentConfig): true;

export interface ProxyTelemetry {
  readonly tunnels_opened: number;
  readonly tunnels_denied: number;
  readonly tunnels_deadline_closed: number;
  readonly active_tunnels: number;
}
export type ProxyEvent =
  | { readonly reason: 'destination_not_allowed'; readonly target: string | null }
  | { readonly reason: 'method_not_allowed'; readonly target: null }
  | { readonly reason: 'tunnel_limit_exceeded' | 'tunnel_deadline_exceeded'; readonly target: string };
export interface ContainmentConnectProxy {
  readonly host: '127.0.0.1';
  readonly port: number;
  telemetry(): ProxyTelemetry;
  close(): Promise<void>;
}
export function createContainmentConnectProxy(input: {
  readonly port?: number;
  readonly allowedDestinations: readonly string[];
  readonly maxTunnels: number;
  readonly tunnelDeadlineMs: number;
  readonly onEvent?: (event: ProxyEvent) => void;
}): Promise<ContainmentConnectProxy>;

export interface ProcessTeardownProof {
  readonly teardown_verified: boolean;
  readonly surviving_pids: readonly number[];
}
export interface ProcessGroupResult extends ProcessTeardownProof {
  readonly ok: boolean;
  readonly timedOut: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly pgid: number | null;
  readonly stdout_bytes: number;
  readonly stderr_bytes: number;
}
/** Verifies the owned process group, not processes that deliberately leave that group. */
export function verifyProcessTreeTeardown(pgid: number, options?: { readonly timeoutMs?: number }): Promise<ProcessTeardownProof>;
/** Synthetic group lifecycle proof, not a security boundary for programs that can leave the group. */
export function runContainedProcessGroup(input: {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: {
    readonly HOME?: string;
    readonly TMPDIR?: string;
    readonly HTTPS_PROXY?: string;
    readonly CODEX_HOME?: string;
    readonly CLAUDE_CONFIG_DIR?: string;
    readonly OPENAI_API_KEY?: string;
    /** Synthetic fixture credential only; must begin with `synthetic-`. */
    readonly HARNESS_DELTA_TRIAL_OAUTH?: string;
  };
  readonly maxWallMs: number;
  readonly graceMs?: number;
  readonly signal?: AbortSignal;
  /** Optional additional check that can veto, but cannot replace, the OS proof. */
  readonly teardownCheck?: (pgid: number) => boolean;
}): Promise<ProcessGroupResult>;
export function runR2BackendDeniedProbe(input?: { readonly maxWallMs?: number; readonly teardownCheck?: (pgid: number) => boolean }): Promise<{
  readonly ok: true;
  readonly backend_denied: true;
  readonly teardown_verified: true;
  readonly proxy_closed: true;
}>;

export type ResidueReason = 'scan_incomplete_unreadable' | 'unsafe_symlink_residue' | 'scan_budget_exceeded' | 'credential_residue_match';
export type ResidueScan = Readonly<{ files_scanned: number; matched_hash_count: number }> &
  ({ readonly cleanup_certain: true; readonly reason: null } | { readonly cleanup_certain: false; readonly reason: ResidueReason });
/** Scans declared quiescent roots after runner teardown. */
export function scanCredentialResidue(input: {
  readonly roots: readonly string[];
  readonly releasedKeyHashes: readonly string[];
  readonly maxFiles?: number;
  readonly maxBytesPerFile?: number;
  readonly maxDepth?: number;
}): ResidueScan;

type TriggerReason =
  | ResidueReason
  | 'teardown_unverified'
  | 'proxy_cleanup_unverified'
  | 'local_roots_cleanup_unverified'
  | 'residue_cleanup_uncertain'
  | 'cleanup_outcome_invalid'
  | 'credentialed_cleanup_pending'
  | 'quarantine_state_corrupt';
interface QuarantineTrigger {
  readonly quarantine_id: string;
  readonly trigger_lane: Lane | null;
  readonly trigger_reason: TriggerReason;
  readonly run_id: string | null;
}
export type QuarantineState =
  | { readonly quarantined: false }
  | (QuarantineTrigger & {
      readonly quarantined: true;
      readonly first_trigger: QuarantineTrigger | null;
      readonly credentialed_run_ids?: readonly string[];
    });
export interface QuarantineClearance {
  readonly quarantine_id: string;
  readonly approver_user_id: number;
  readonly affected_keys_revoked: true;
  readonly host_remediated: true;
  readonly cleared_at: string;
}
export type ClearanceResult = { readonly ok: true } | {
  readonly ok: false;
  readonly reason:
    | 'quarantine_clearance_invalid'
    | 'forged_review_channel'
    | 'same_model_family'
    | 'quarantine_state_write_failed'
    | 'affected_key_revocation_unconfirmed';
};
/** Provisions a missing state file in a trusted directory; throws if the file or its lock already exists. */
export function initializeQuarantineStateFile(stateFile: string): void;
/** Shared host gate; in memory unless configured with a durable state file. */
export class HostQuarantineController {
  constructor(input: {
    readonly approverUserId: number;
    readonly reviewerUid: number;
    readonly reviewChannelDir: string;
    readonly reviewSubject: Readonly<Pick<ReviewBinding, 'generation' | 'tree_sha' | 'base_commit' | 'evidence_digests'>>;
    /** Canonical absolute path to a provisioned state file; reserves a sibling `.lock` interlock. */
    readonly stateFile?: string;
  });
  /** Reports configuration, not store health; always check `isLaneAllowed` before launch. */
  get persistent(): boolean;
  get state(): QuarantineState;
  isLaneAllowed(lane: Lane): { readonly ok: true } |
    { readonly ok: false; readonly reason: 'host_quarantined'; readonly quarantine_id: string };
  beginCredentialedCleanup(input: { readonly lane: Lane; readonly run_id: string }):
    { readonly ok: true; readonly authority: object } |
    { readonly ok: false; readonly reason: 'cleanup_outcome_invalid' | 'host_quarantined' };
  finishCredentialedCleanup(authority: object, outcome: unknown): QuarantineState;
  /** `local_roots_cleaned: false` is an independent quarantine trigger; omission is allowed. */
  recordCleanupOutcome(input: unknown): QuarantineState;
  recordCredentialedCleanupOutcome(input: {
    readonly lane: Lane;
    readonly run_id: string;
    readonly teardown_verified: boolean;
    readonly proxy_closed: boolean;
    readonly local_roots_cleaned: boolean;
    readonly residue_scan: ResidueScan;
  }): QuarantineState;
  expectedClearanceReview(input: QuarantineClearance): ReviewBinding;
  clearQuarantine(clearance: unknown, policy?: PolicyStore): ClearanceResult;
}
