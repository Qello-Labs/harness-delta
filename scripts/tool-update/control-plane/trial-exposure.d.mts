import type { ReviewBinding, ReviewFailure } from "./principals.mjs";
import type { Lane, PermitManifest, TrialNonDollarEnvelope, TrialPreventiveLimits } from "./protocol.mjs";

export interface MaximumExposureAnalysis {
  readonly schema_version: 1;
  readonly kind: "maximum_exposure_analysis";
  readonly lane: Lane;
  readonly route_id: string;
  readonly card_id: string;
  readonly step_index: number;
  readonly scope_digest: string;
  readonly manifest_digest: string;
  readonly preventive_limits: TrialPreventiveLimits;
  readonly preventive_basis: {
    readonly kind: "route_hard_limits";
    readonly evidence_digest: string;
    readonly max_request_starts_per_slot: number;
    readonly max_tokens_per_request: number;
  };
  readonly max_requests: number;
  readonly max_tokens: number;
  readonly max_exposure_micros: number;
  readonly billing_principal_id: string;
  readonly non_dollar_envelope: TrialNonDollarEnvelope | null;
  readonly price_basis_digest: string | null;
  readonly price_confirmed: boolean;
  readonly enforceable_vendor_limit: boolean;
  readonly price_unit: { readonly micros_per_unit: number; readonly tokens_per_unit: number } | null;
}

interface MonthlyBudget {
  readonly maxMonthlyUsdMicros: number;
  readonly maxMonthlyBatches: number;
}
export interface P3bBudgetPolicy extends MonthlyBudget {
  readonly credentialIssuance: "manual";
  readonly claudeAuth: "oauth_human_task";
  readonly usageRead: "human_mtd";
  readonly lanes: Readonly<Record<Lane, MonthlyBudget>>;
  readonly maxWakesPerLanePerHour: number;
  readonly maxTokensPerDay: number;
  readonly maxTurnsPerDay: number;
  readonly claudeNonDollarEnvelope: TrialNonDollarEnvelope;
}

export interface MaximumExposureReviewSubject {
  readonly treeSha: string;
  readonly baseCommit: string;
  readonly generation: number;
  readonly briefDigest: string;
}
export interface MaximumExposureContext extends Pick<MaximumExposureReviewSubject, "treeSha" | "briefDigest"> {
  readonly manifest: PermitManifest;
  readonly stepIndex: number;
  readonly ledgerReservedMicros: number;
  readonly now: string | number;
  readonly channelDir: string;
  readonly filePath: string;
  readonly reviewerUid: number;
  readonly trustedBillingPrincipalIds: ReadonlySet<string>;
  readonly confirmedPriceBasisDigests: ReadonlySet<string>;
  readonly budgetPolicy?: P3bBudgetPolicy;
}

export type MaximumExposureAnalysisFailure =
  | "maximum_exposure_missing"
  | "maximum_exposure_invalid"
  | "maximum_exposure_derivation_mismatch"
  | "non_dollar_envelope_invalid"
  | "price_unconfirmed"
  | "vendor_limit_unenforceable";
export type ReviewedMaximumExposureFailure =
  | MaximumExposureAnalysisFailure
  | ReviewFailure
  | "maximum_exposure_manifest_mismatch"
  | "maximum_exposure_context_invalid"
  | "maximum_exposure_review_future"
  | "maximum_exposure_review_not_approved"
  | "billing_principal_unknown"
  | "p3b_budget_policy_invalid"
  | "p3b_budget_exceeded"
  | "exposure_exceeds_ledger_reservation"
  | "exposure_exceeds_step_limit"
  | "exposure_exceeds_card_limit";

interface ParsedAnalysis {
  readonly ok: true;
  readonly analysis: MaximumExposureAnalysis;
  readonly analysisDigest: string;
}
export type MaximumExposureAnalysisResult = ParsedAnalysis | { readonly ok: false; readonly reason: MaximumExposureAnalysisFailure };
export type ReviewedMaximumExposureResult =
  | (ParsedAnalysis & { readonly expectedClaim: ReviewBinding })
  | { readonly ok: false; readonly reason: ReviewedMaximumExposureFailure };

export function validateMaximumExposureAnalysis(raw: unknown): MaximumExposureAnalysisResult;
export function expectedMaximumExposureReviewBinding(raw: unknown, subject: MaximumExposureReviewSubject): ReviewBinding | null;
export function verifyReviewedMaximumExposure(raw: unknown, context: MaximumExposureContext): ReviewedMaximumExposureResult;
export function createDefaultP3bBudgetPolicy(): P3bBudgetPolicy;
export function validateP3bBudgetPolicy(raw: unknown): { readonly ok: true; readonly policy: P3bBudgetPolicy } | {
  readonly ok: false; readonly reason: "p3b_budget_policy_invalid";
};
