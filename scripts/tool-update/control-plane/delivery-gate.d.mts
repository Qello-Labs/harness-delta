import type { z } from "zod";
import type { ReviewBinding } from "./principals.mjs";
import type { Lane } from "./protocol.mjs";

export type PrType = "offline_proposal" | "cap_proposal" | "evidence_docs";
export type Proposal = {
	readonly lane: Lane;
	readonly generation: number;
	readonly head_sha: string;
	readonly base_sha: string;
	readonly diff_digest: string;
	readonly changed_files: readonly string[];
	readonly checks_passed: boolean;
	readonly branch_name: string;
	readonly pr_type: PrType;
};
export type PublicPrPayload = {
	readonly branch_name: string;
	readonly title: string;
	readonly body: string;
	readonly labels: readonly [] | readonly ["no native evidence"];
};

type Failure<Reason extends string> = { readonly ok: false; readonly reason: Reason };
type Success = { readonly ok: true };
type ScopeFailure = "invalid_delivery_scope" | "ci_sink_change_unauthorized" | "scope_file_not_allowlisted";
type CapFailure = "cap_card_required" | "cap_card_not_approved" | "cap_card_expired" | "cap_card_diff_mismatch" | "r3_evidence_required";
type PublicFailure = "public_pr_blocked_d11" | "post_p3_delivery_blocked" | "public_projection_rejected" | ScopeFailure | CapFailure;
type ReviewFailure = "review_invalidated" | "forged_review_channel" | "same_model_family" | "review_binding_mismatch";
type PushFailure = PublicFailure | ReviewFailure | "proposal_checks_not_passed" | "branch_delivery_busy" | "branch_push_refused" | "branch_push_unverified";
type OpenFailure = "public_projection_rejected" | "branch_not_pushed" | "superseded_branch_head" | "branch_delivery_busy";
/** Trusted Policy authorization; candidate data cannot set rollout decisions. */
export type ProposalAuthority = {
	readonly d11PublicPrsEnabled?: boolean;
	readonly postP3DeliveryEnabled?: boolean;
	readonly capAuthorization?: CapAuthorization;
};
export type PushProposalAuthority = ProposalAuthority & { readonly review?: PolicyAttestationSource };

export function checkDeliveryScope(input: { readonly prType: PrType; readonly changedFiles: readonly string[] }): Success | Failure<ScopeFailure>;
export function projectPublicProposalPr(
	input: unknown,
	authority?: ProposalAuthority,
): (Success & { readonly payload: PublicPrPayload }) | Failure<PublicFailure>;

export type VersionOutcome = "unchanged_proposed" | "changed_fixed" | "skipped_superseded" | "github_release_missing" | "unsupported";
export type CapCard = {
	readonly schema_version: 1;
	readonly kind: "cap_card";
	readonly card_id: string;
	readonly nonce: string;
	readonly lane: Lane;
	readonly generation: number;
	readonly approver_user_id: number;
	readonly repository_id: number;
	readonly issue_id: number;
	readonly not_after: string;
	readonly old_bound: string;
	readonly new_bound: string;
	readonly intervening_versions: readonly { readonly version: string; readonly outcome: VersionOutcome }[];
	readonly rule_revision: string;
	readonly evidence_mode: "r3_verified" | "d6_without_r3";
	readonly reviewed_diff_digest: string;
};
export type CapApproval = {
	readonly author: { readonly id: number; readonly type: string };
	readonly repository_id: number;
	readonly issue_id: number;
	readonly created_at: string;
	readonly updated_at: string;
	readonly body: string;
};
/** Trusted Policy destination/clock and authenticated, current remote approval. */
export type CapAuthorization = {
	readonly approver_user_id: number;
	readonly repository_id: number;
	readonly issue_id: number;
	readonly now: string;
	readonly d6CapWithoutR3Approved?: boolean;
	readonly card?: CapCard;
	readonly approval?: CapApproval;
};
export const capCardSchema: z.ZodType<CapCard>;
export function computeCapCardDigest(card: CapCard): string;
export function projectCapCardBytes(card: CapCard): string;
export function verifyCapAuthorization(pr: Pick<Proposal, "lane" | "generation" | "diff_digest">, input?: CapAuthorization): Success | Failure<CapFailure>;

export type PolicyAttestationSource = {
	readonly channelDir: string;
	readonly filePath: string;
	readonly expectedClaim: ReviewBinding;
	readonly diff_digest: string;
};
export type CheckRun = { readonly name: string; readonly status: string; readonly conclusion: string | null; readonly head_sha: string };
export type PrReview = {
	readonly state: string;
	readonly author: { readonly id: number; readonly type: string };
	readonly commit_id: string;
	readonly submitted_at: string;
	readonly updated_at: string;
};
type ProtectedMode = "branch_protection_strict" | "merge_queue";
/** Live protection config, with its authenticated repository and branch identity. */
export type ProtectionPolicy = {
	readonly mode: "none" | ProtectedMode;
	readonly repository_id: number;
	readonly branch: string;
	readonly required_checks: readonly string[];
	readonly require_up_to_date: boolean;
	readonly required_approving_review_count: number;
	readonly dismiss_stale_reviews: boolean;
	readonly config_digest: string;
};
/** Persisted by trusted Policy after observing a tested-base refusal. Never sourced from the merge adapter. */
export type D12RefusalProof = {
	readonly schema_version: 1;
	readonly repository_id: number;
	readonly branch: string;
	readonly protection_mode: ProtectedMode;
	readonly protection_config_digest: string;
	readonly refusal_evidence_digest: string;
	readonly observed_at: string;
};
type MergeGroup = { readonly sha: string; readonly head_sha: string; readonly base_sha: string };
type TestedMergeGroup = MergeGroup & { readonly check_runs: readonly CheckRun[] };
type RemoteCheckSnapshot = { readonly head_runs: readonly CheckRun[]; readonly tested_merge_group?: TestedMergeGroup };
export type D2AuthorityAmendment = {
	readonly amended_prior_authority: true;
	readonly clean_cycles_required: number;
	readonly observed_clean_cycles: number;
	readonly reset_criteria: readonly string[];
	readonly eligible_pr_types: readonly PrType[];
	readonly rollback_conditions: readonly string[];
};
/** Delivery consumes these facts from trusted Policy and authenticated remote reads, not from an agent payload. */
export type MergeIntent = {
	readonly pr: Proposal & { readonly pr_number: number };
	readonly tested_base_sha: string;
	readonly review?: PolicyAttestationSource;
	readonly requiredChecks?: readonly string[];
	readonly checkRuns?: readonly CheckRun[];
	readonly approver_user_id: number;
	readonly prReviews?: readonly PrReview[];
	readonly protectionPolicy?: ProtectionPolicy;
	readonly d12RefusalProof?: D12RefusalProof | undefined;
	readonly testedMergeGroup?: TestedMergeGroup;
	readonly mergeMode?: "human_merge" | "policy_d2a" | "policy_d2b";
	readonly d2AuthorityAmendment?: D2AuthorityAmendment;
	readonly capAuthorization?: CapAuthorization;
};
export type MergeRequest = { readonly pr_number: number; readonly expected_head_sha: string; readonly expected_base_sha: string };
type GateFailure = ScopeFailure | CapFailure | "invalid_merge_intent" | "review_invalidated" | "required_checks_not_green"
	| "approver_pr_approval_missing" | "delivery_blocked_d12" | "automatic_merge_forbidden";
export function evaluateMergePreconditions(input: MergeIntent):
	(Success & { readonly request: MergeRequest }) | Failure<GateFailure>;

type MergeSuccess = Success & { readonly merge_sha: string };
type ServerInvalidation = "base_advanced_server_refused" | "head_changed_server_refused";
type ServerRefusal = "pr_not_open" | "server_checks_not_green" | "server_approvals_insufficient" | "invalid_merge_intent";
type MergeServerResult = MergeSuccess | Failure<ServerInvalidation | ServerRefusal>;
type MergeOutcome = MergeSuccess | Failure<Exclude<GateFailure, "review_invalidated"> | ServerRefusal | "merge_queue_busy">
	| (Failure<ServerInvalidation | "review_invalidated"> & { readonly invalidated: true })
	| (Failure<"merge_outcome_unverified" | "post_merge_verification_failed"> & {
		readonly issue_stays_open: true; readonly escalate: true; readonly revert_requires_scoped_card: true;
	});
type Awaitable<T> = T | Promise<T>;
type OpenProposalResult = (Success & { readonly pr_number: number }) | Failure<OpenFailure>;
export interface DeliveryMergeMethods {
	pushProposalBranch(pr: Proposal): Awaitable<Success | Failure<string>>;
	openProposalPr(payload: PublicPrPayload): Awaitable<OpenProposalResult>;
	mergePullRequest(request: MergeRequest): Awaitable<MergeServerResult>;
	getBranchHead(): Awaitable<string>;
	getProtectionPolicy(): Awaitable<ProtectionPolicy>;
	listCheckRuns(input: { readonly pr_number: number; readonly head_sha: string }): Awaitable<RemoteCheckSnapshot>;
	listPrReviews(input: { readonly pr_number: number }): Awaitable<readonly PrReview[]>;
	verifyPostMerge(input: { readonly merge_sha: string }): Awaitable<boolean>;
}
declare const deliveryMergeBrand: unique symbol;
export interface DeliveryMergeClient extends Readonly<Omit<DeliveryMergeMethods, "pushProposalBranch" | "openProposalPr">> {
	readonly [deliveryMergeBrand]: never;
	pushProposalBranch(pr: unknown, authority?: PushProposalAuthority): Promise<Success | Failure<PushFailure>>;
	openProposalPr(payload: PublicPrPayload): Promise<OpenProposalResult>;
}
export function createDeliveryMergeClient(raw: DeliveryMergeMethods): DeliveryMergeClient;
export function assertDeliveryMergeClient(port: unknown): asserts port is DeliveryMergeClient;
export class DeliveryMergeExecutor {
	constructor(input: { readonly mergeClient: DeliveryMergeClient });
	merge(input: MergeIntent): Promise<MergeOutcome>;
}

export function createFakeGitHubMergeServer(options: {
	readonly mainHead: string;
	readonly repositoryId?: number;
	readonly mode?: ProtectionPolicy["mode"];
	readonly requiredChecks?: readonly string[];
	readonly requireUpToDate?: boolean;
	readonly requiredApprovingReviewCount?: number;
	readonly dismissStaleReviews?: boolean;
	readonly postMergeVerified?: boolean;
}): Readonly<{
	client: DeliveryMergeClient;
	advanceMain(head: string): void;
	setCheckRuns(head: string, runs: readonly CheckRun[]): void;
	setPrReviews(prNumber: number, reviews: readonly PrReview[]): void;
	setMergeGroup(prNumber: number, group: MergeGroup): void;
}>;
