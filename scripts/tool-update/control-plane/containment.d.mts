import type { Lane } from './protocol.mjs';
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
  readonly env?: { readonly HOME?: string; readonly TMPDIR?: string };
  readonly maxWallMs: number;
  readonly graceMs?: number;
  readonly signal?: AbortSignal;
  /** Optional additional check that can veto, but cannot replace, the OS proof. */
  readonly teardownCheck?: (pgid: number) => boolean;
}): Promise<ProcessGroupResult>;
export function runR2BackendDeniedProbe(): Promise<{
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

type TriggerReason = ResidueReason | 'teardown_unverified' | 'proxy_cleanup_unverified' | 'residue_cleanup_uncertain' | 'cleanup_outcome_invalid';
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
  readonly reason: 'quarantine_clearance_invalid' | 'forged_review_channel' | 'same_model_family';
};
/** In-memory host gate. Restart-safe persistence is not provided by this primitive. */
export class HostQuarantineController {
  constructor(input: {
    readonly approverUserId: number;
    readonly reviewerUid: number;
    readonly reviewChannelDir: string;
    readonly reviewSubject: Readonly<Pick<ReviewBinding, 'generation' | 'tree_sha' | 'base_commit' | 'evidence_digests'>>;
  });
  get state(): QuarantineState;
  isLaneAllowed(lane: Lane): { readonly ok: true } |
    { readonly ok: false; readonly reason: 'host_quarantined'; readonly quarantine_id: string };
  recordCleanupOutcome(input: unknown): QuarantineState;
  expectedClearanceReview(input: QuarantineClearance): ReviewBinding;
  clearQuarantine(clearance: unknown): ClearanceResult;
}
