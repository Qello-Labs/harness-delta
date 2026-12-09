import type { z } from "zod";

export type Lane = "codex" | "claude_code";
export type StepKind = "B0" | "R2" | "R3";
export type LaneState =
  | "idle" | "detected" | "reconciled" | "judged" | "fix_in_progress" | "fix_reviewed" | "local_gates_passed"
  | "awaiting_version_card" | "b0_acquired" | "r2_passed" | "r2_evidence_reviewed" | "r3_passed" | "r3_evidence_reviewed"
  | "closed_evidence_only" | "closed_branch_evidence" | "escalated" | "blocked" | "failed" | "quarantined" | "denied" | "expired";
export type DenyReason = "scope" | "cost" | "timing" | "evidence" | "other";
export type HumanCommand =
  | { kind: "approve"; args: [string, string, string] }
  | { kind: "deny"; args: [string, string, DenyReason] }
  | { kind: "hold" | "done"; args: [string, string] }
  | { kind: "mtd"; args: [string, string, string, number, string, string] }
  | { kind: "revoke-policy"; args: [string] }
  | { kind: "ignored"; secret_incident_detected: boolean };
export interface PermitStep {
  step_index: number;
  kind: StepKind;
  scenario_id: string;
  count: number;
  prerequisite_step_index: number | null;
  limits: { max_requests: number; max_tokens: number; max_wall_ms: number; max_usd_micros: number };
}
export interface PermitManifest {
  schema_version: 2;
  scope_version: "scope-v2";
  approver_user_id: number;
  repository_id: number;
  issue_id: number;
  card_id: string;
  nonce: string;
  product: Lane;
  generation: number;
  attempt: number;
  version: string;
  candidate_id: string;
  judgment_id: string;
  review_ids: string[];
  source_digest: string;
  base_commit: string;
  steps: PermitStep[];
  r2_acceptance_criteria_digest: string;
  tested_tree_digest: string;
  covered_inputs: string[];
  route: string;
  profile_id: string;
  operation: string;
  topology: string;
  platform: string;
  os_version: string;
  node_runtime: string;
  pins: { wrapper_sha256: string; runner_digest: string; gate_digest: string; instrumentation_digest: string };
  collection: { trial_project_id: string; task_id: string; scope_before_read: true };
  auth_mode: string;
  billing_principal_id: string;
  currency: string;
  permitted_endpoints: { b0: string[]; r3: string[] };
  model: string;
  effort: string;
  standing_policy_id: string | null;
  standing_policy_digest: string | null;
  not_after: string;
}
export interface ReleaseMetadata {
  kind: "untrusted_release_metadata";
  version: string;
  candidate_id: string;
  contract_counts: { unchanged: number; changed: number; unknown: number };
}
export interface ModelContext {
  projection: "model_context";
  lane: Lane;
  generation: number;
  state: LaneState;
  candidate_id: string | null;
  source_digest: string | null;
  pending: { kind: StepKind | "fix" | "review"; claim_id: string | null } | null;
  untrusted_release_metadata: ReleaseMetadata | null;
}
export interface OpsCardProjection {
  projection: "ops_card";
  bytes: string;
  card_id: string;
  scope_digest: string;
  nonce: string;
  product: Lane;
  generation: number;
  total_max_usd_micros: number;
  not_after: string;
}
export interface LocalPrivateProjection {
  projection: "local_private";
  lane: Lane;
  generation: number;
  tested_tree_digest: string;
  evidence_digests: string[];
  historical: boolean;
}
export interface PublicDeliveryProjection {
  projection: "public_delivery";
  lane: Lane;
  generation: number;
  tested_tree_digest: string;
  verdict: "local_proposal_only";
  checks_passed: number;
}
export const laneSchema: z.ZodType<Lane>;
export const stepKindSchema: z.ZodType<StepKind>;
export const laneStateSchema: z.ZodType<LaneState>;
export const opaqueId: z.ZodString;
export const numericId: z.ZodNumber;
export const digest: z.ZodString;
export const sha: z.ZodString;
export const nonce: z.ZodString;
export const utc: z.ZodType<string>;
export function sortedUnique<T extends string>(schema: z.ZodType<T>): z.ZodType<T[]>;
export const permitManifestSchema: z.ZodType<PermitManifest>;
export const modelContextSchema: z.ZodType<ModelContext>;
export const opsCardProjectionSchema: z.ZodType<OpsCardProjection>;
export const localPrivateProjectionSchema: z.ZodType<LocalPrivateProjection>;
export const publicDeliveryProjectionSchema: z.ZodType<PublicDeliveryProjection>;
export function canonicalJson(value: unknown): string;
export function hashRecord(value: unknown): string;
export function computeScopeDigest(manifest: unknown): string;
export function parseHumanCommand(body: unknown): HumanCommand;
export function sanitizeUntrustedReleaseText(input: unknown): ReleaseMetadata | null;
export function projectModelContext(input: Omit<ModelContext, "projection" | "untrusted_release_metadata"> & { release?: unknown }): ModelContext;
export function projectOpsCard(input: unknown): OpsCardProjection;
export function deriveImplChange(input: {
  tested_tree_digest: string; main_base_tree_digest: string; requested_state?: LaneState;
}): { ok: true; impl_change: boolean } | { ok: false; reason: "impl_change_requires_delivery"; impl_change: true };
