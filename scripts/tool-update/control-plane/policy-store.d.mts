import type { Lane, LaneState, ModelContext, PermitManifest, StepKind } from "./protocol.mjs";
import type { AnchorOrder, AnchorPayload, CardOrder, Destination, PolicyReadClient, RemoteAnchor } from "./principals.mjs";

export function redeemPolicyDeliveryOrder<K extends "anchor" | "card">(
  policy: object, order: Extract<AnchorOrder | CardOrder, { kind: K }>, kind: K,
  publish: (payload: Extract<AnchorOrder | CardOrder, { kind: K }>["payload"]) => number
): number | null;

export type Failure = { ok: false; reason: string; escalate?: true };
export type Outcome<T extends object = Record<never, never>> = { ok: true } & T | Failure;
export interface PolicyOptions {
  path: string;
  syntheticStoreMarker: "p2a_isolated_synthetic";
  operationalStorePath?: string;
  reviewChannelDir?: string;
  clock: { now(): number };
  readClient: PolicyReadClient;
  destination: Destination;
  budgets: Record<Lane | "total", number>;
  standingPolicies?: { policy_id: string; policy_digest: string; not_after: string; scope_digests: string[] }[];
}
export interface Candidate { candidate_id: string; source_digest: string; dependencies_digest: string }
export interface LaneRow {
  lane: Lane; generation: number; state: LaneState; active_candidate_id: string | null; active_source_digest: string | null;
  dependencies_digest: string | null; parked_json: string | null; pending_review_json: string | null;
  r3_claimed: 0 | 1; paused_reason: string | null; wake_count_window_start: number | null; wake_count_in_window: number;
  tokens_used_today: number; token_day: string | null;
}
export interface ClaimRequest { card_id: string; step_index: number; scope_digest: string; claimDeadlineMs: number }
export interface ClaimRow {
  claim_id: string; card_id: string; lane: Lane; generation: number; step_index: number; step_kind: StepKind; scope_digest: string;
  source_digest: string; dependencies_digest: string; reserved_micros: number; claim_deadline: number; created_at: number;
  state: "claimed" | "intent_committed" | "dispatched" | "completed" | "failed" | "ambiguous" | "expired" | "not_launched";
  tested_tree_digest: string | null; evidence_status: "current" | "historical"; evidence_reviewed: 0 | 1;
}
export interface IntentRow {
  intent_id: string; claim_id: string; anchor_idempotency_key: string; launch_deadline: number; receipt_id: string | null;
  state: "pending_anchor" | "ready" | "launched" | "not_launched" | "ambiguous";
  dispatched_at: number | null; launch_started_at: number | null;
}
export interface CardRow {
  card_id: string; lane: Lane; generation: number; nonce: string; scope_digest: string; manifest_json: string;
  state: "open" | "approved" | "denied" | "held" | "expired" | "superseded" | "revoked";
  not_after: number; created_at: number; published_comment_id: number | null;
}
export interface EventRow {
  lane: Lane; seq: number; generation: number; authority_bearing: 0 | 1; event_kind: string; payload_json: string;
  occurred_at: string; prev_hash: string; event_hash: string;
}
export interface BudgetRow {
  claim_id: string; period: string; lane: Lane; total_cap_micros: number; lane_cap_micros: number;
  reserved_micros: number; settled_micros: number;
}
export interface QueueRow {
  queue_id: string; kind: "live_run" | "merge"; lane: Lane; generation: number; card_id: string | null; step_index: number | null;
  state: "queued" | "active" | "closed" | "revoked";
}
export interface WorkerOrder { claim_id: string; lane: Lane; generation: number; step: "fix" | "review"; idempotency_key: string }
export interface WorkerRow extends WorkerOrder { state: "open" | "completed" | "stale"; binding_json: string | null }
export interface ReviewSubject {
  tree_sha: string; base_commit: string; evidence_digests: string[]; brief_digest: string; implementer_model_family: "openai";
}
export interface EffectEvidence extends Omit<ReviewSubject, "base_commit"> {
  spent_micros: number; result: "passed" | "failed"; criteria_digest: string; tested_tree_digest: string;
}
export interface LaunchOrder { ok: true; claim_id: string; intent_id: string; manifest: PermitManifest; step_index: number }
export interface LaunchReceipt { receipt_id: string; started_at: string }
export interface SupervisorBudget { maxWakesPerLanePerHour: number; maxTokensPerDay: number }
export type StepRequest = { kind: "fix" | "review" } | { kind: "run"; permit: ClaimRequest };
export type LocalTransition = { kind: "reconciled" | "local_gates_passed" } | { kind: "judged"; judgment: "unchanged" | "changed" | "unknown" };
export function checkTrustedTime(now: number, dateHeader: unknown): Outcome;
export class PolicyStore {
  constructor(options: PolicyOptions);
  close(): void;
  lane(lane: Lane): LaneRow;
  claim(id: string): ClaimRow | undefined;
  card(id: string): CardRow | undefined;
  intent(id: string): IntentRow | undefined;
  events(lane: Lane): EventRow[];
  pendingAnchors(): (AnchorPayload & { anchor_id: string; intent_id: string | null; created_at: string })[];
  anchorReceipts(): (RemoteAnchor & { acknowledged_at: string })[];
  budgetLedger(): BudgetRow[];
  queueEntries(): QueueRow[];
  workerClaims(): WorkerRow[];
  stoppedReason(): string | null;
  reconcileAnchors(): Outcome<{ lag: number }>;
  anchorDeliveryOrder(anchorId: string): AnchorOrder | null;
  openCardDeliveryOrder(cardId: string): CardOrder | null;
  acknowledgeCard(order: CardOrder, remoteCommentId: number): Outcome;
  ingestComment(commentId: number): Outcome | { kind: "ignored"; secret_incident_detected: boolean };
  openHumanTask(input: { task_id: string; lane: Lane; nonce: string; not_after: string }): Outcome;
  openCard(input: PermitManifest): Outcome<{ scope_digest: string }>;
  queueClaim(input: ClaimRequest): Outcome<{ queue_id: string }>;
  createClaim(input: ClaimRequest): Outcome<{ claim_id: string }>;
  commitDispatchIntent(claimId: string, input: { launchDeadlineMs: number }): Outcome<{ intent_id: string }>;
  freshLaunchCheck(intentId: string): LaunchOrder | Failure;
  recordLaunchReceipt(intentId: string, receipt: LaunchReceipt): Outcome;
  expireStaleClaims(): Outcome<{ expired_count: number }>;
  recoverAfterRestart(): Outcome;
  reconcileAmbiguousReceipt(intentId: string, readIndependentReceipt: (id: string) => unknown): Outcome;
  supersedeCandidate(lane: Lane, input: Candidate): Outcome<{ generation: number; status: "activated" | "parked" | "duplicate" }>;
  advanceLocal(lane: Lane, input: LocalTransition): Outcome;
  recordExternalMainDrift(newMainBaseDigest: string): Outcome;
  reserveMergeSlot(lane: Lane): Outcome<{ queue_id: string }>;
  recordSyntheticMerge(queueId: string, newMainBaseDigest: string): Outcome;
  closeEvidenceOnly(cardId: string): Outcome<{ impl_change: boolean }>;
  completeClaim(claimId: string, input: EffectEvidence): Outcome<{ historical: boolean }>;
  completeWorker(input: Pick<WorkerOrder, "claim_id" | "lane" | "generation"> & { review_subject: ReviewSubject }): Outcome;
  submitReviewAttestation(input: { lane: Lane; reviewClaimId: string; filePath: string }): Outcome;
  modelContext(lane: Lane, release?: unknown): ModelContext;
  supervisorWake(lane: Lane, budget: SupervisorBudget): Outcome<{ remaining_tokens: number; generation: number; turn_id: string }>;
  recordSupervisorUsage(lane: Lane, turnId: string, tokensUsed: unknown): Outcome;
  gradeAndExecuteRequest(lane: Lane, generation: number, request: unknown): Outcome<{ worker: WorkerOrder; claim_id?: never } | { worker?: never; claim_id: string }>;
}
