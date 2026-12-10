import type { Stats } from "node:fs";
import type { z } from "zod";
import type { Lane } from "./protocol.mjs";

export interface Destination {
  repository_id: number;
  issue_id: number;
  approver_user_id: number;
  anchor_author_id: number;
}
export interface AnchorPayload {
  lane: Lane;
  seq: number;
  head_digest: string;
  idempotency_key: string;
}
export interface CardPayload {
  card_id: string;
  bytes: string;
  idempotency_key: string;
}
export interface RemoteCommentRef { remote_comment_id: number; anchor_author_id: number }
export type RemoteAnchor = AnchorPayload & RemoteCommentRef;
export type RemoteCard = CardPayload & RemoteCommentRef;
export interface GitHubSnapshot {
  repository: { id: number; private: boolean; visibility: string };
  issue: { id: number; state: string };
  date: string;
  anchors: RemoteAnchor[];
  cards: RemoteCard[];
}
export interface ReadMethods {
  snapshot(): GitHubSnapshot;
  getComment(id: number): unknown;
}
export interface WriteMethods {
  publishAnchor(payload: AnchorPayload): number;
  publishCard(payload: CardPayload): number;
}
declare const readBrand: unique symbol;
declare const writeBrand: unique symbol;
export interface PolicyReadClient extends ReadMethods { readonly [readBrand]: never }
export interface DeliveryWriteClient {
  readonly [writeBrand]: never;
  publishAnchor(policy: object, order: AnchorOrder): number;
  publishCard(policy: object, order: CardOrder): number;
}
export interface AnchorOrder { kind: "anchor"; order_id: string; payload: Readonly<AnchorPayload> }
export interface CardOrder { kind: "card"; order_id: string; payload: Readonly<CardPayload> }
export type DeliveryOrder = AnchorOrder | CardOrder;
export interface ReviewBinding {
  review_claim_id: string;
  lane: Lane;
  generation: number;
  tree_sha: string;
  base_commit: string;
  evidence_digests: string[];
  brief_digest: string;
}
export type ModelFamily = "openai" | "anthropic" | "google";
export const modelFamilySchema: z.ZodType<ModelFamily>;
export interface ReviewAttestation extends ReviewBinding {
  schema_version: 1;
  kind: "review_attestation";
  implementer_model_family: ModelFamily;
  reviewer_model_family: ModelFamily;
  verdict: "approve" | "changes_requested";
  recorded_at: string;
}
export type ReviewFailure = "forged_review_channel" | "same_model_family" | "review_binding_mismatch";
export type ReviewResult = { ok: true; attestation: ReviewAttestation } | { ok: false; reason: ReviewFailure; escalate: true };
export const reviewBindingSchema: z.ZodType<ReviewBinding>;
export const reviewAttestationSchema: z.ZodType<ReviewAttestation>;
export const d7ControlPlaneConfig: Readonly<{
  host: "Mac16,10";
  platform: "darwin";
  arch: "arm64";
  model_families: Readonly<{ allowed: readonly ModelFamily[]; implementer: "openai"; reviewer: "anthropic" }>;
  supervisor: Readonly<{
    tool: "claude_code"; cli_version: "2.1.340"; model: "claude-opus-5-5"; auto_update_disabled: true; invocation_mode: "headless_print";
  }>;
  principals: Readonly<Record<"hd-policy" | "hd-delivery" | "hd-agent" | "hd-reviewer" | "hd-runner-codex" | "hd-runner-claude",
    Readonly<{ allowed: readonly string[]; forbidden: readonly string[] }>>>;
}>;
export function createPolicyReadClient(raw: ReadMethods): PolicyReadClient;
export function createDeliveryWriteClient(raw: WriteMethods): DeliveryWriteClient;
export function assertPolicyReadClient(port: unknown): asserts port is PolicyReadClient;
export function assertDeliveryWriteClient(port: unknown): asserts port is DeliveryWriteClient;
export function pathsOverlap(first: string, second: string): boolean;
export function inspectLocalPath(input: string, kind: "file" | "directory", missingFileAllowed?: boolean): Stats | null;
export function readReviewAttestation(input: {
  channelDir: string; filePath: string; expectedClaim: ReviewBinding; reviewerUid?: number;
}): ReviewResult;
