// allow: SIZE_OK — the offline delivery contract and its reference server share one scoped module.
import { z } from "zod";
import { readReviewAttestation, reviewBindingSchema } from "./principals.mjs";
import {
	digest,
	hashRecord,
	laneSchema,
	nonce,
	numericId,
	opaqueId,
	parseHumanCommand,
	permitManifestSchema,
	sha,
	sortedUnique,
	utc,
} from "./protocol.mjs";

const accepted = Object.freeze({ ok: true });
const denied = (reason) => ({ ok: false, reason });
const deliveryPorts = new WeakSet();
const publicProjections = new WeakMap();
const deliveryMethods = [
	"pushProposalBranch",
	"openProposalPr",
	"mergePullRequest",
	"getBranchHead",
	"getProtectionPolicy",
	"listCheckRuns",
	"listPrReviews",
	"verifyPostMerge",
];

class DeliveryCredentialError extends Error {
	constructor() {
		super("delivery_merge_credential_required");
		this.code = "delivery_merge_credential_required";
	}
}

export function createDeliveryMergeClient(raw) {
	if (
		!raw || typeof raw !== "object" ||
		![Object.prototype, null].includes(Object.getPrototypeOf(raw)) ||
		Reflect.ownKeys(raw).length !== deliveryMethods.length
	) {
		throw new DeliveryCredentialError();
	}
	const port = Object.create(null);
	for (const name of deliveryMethods) {
		const method = Object.getOwnPropertyDescriptor(raw, name)?.value;
		if (typeof method !== "function") throw new DeliveryCredentialError();
		port[name] = (...args) => method(...args);
	}
	Object.assign(port, proposalWriteMethods(port));
	Object.freeze(port);
	deliveryPorts.add(port);
	return port;
}

function proposalWriteMethods({ pushProposalBranch, openProposalPr }) {
	const pushed = new Map();
	const active = new Set();
	async function writeBranch(branch, write) {
		if (active.has(branch)) return denied("branch_delivery_busy");
		active.add(branch);
		try {
			return await write();
		} finally {
			active.delete(branch);
		}
	}
	return {
		async pushProposalBranch(input, authority = {}) {
			const proposal = proposalSchema.safeParse(input);
			if (!proposal.success) return denied("invalid_delivery_scope");
			const pr = proposal.data;
			const gate = authorizeProposal(pr, authority);
			if (!gate.ok) return gate;
			const review = checkExactReview(pr, authority?.review);
			if (!review.ok) return review;
			return writeBranch(pr.branch_name, async () => {
				const proposalHash = hashRecord(pr);
				// An uncertain push must not leave an old projection eligible for publication.
				const previous = pushed.get(pr.branch_name);
				pushed.delete(pr.branch_name);
				try {
					const result = await pushProposalBranch(pr);
					if (result?.ok === true) {
						pushed.set(pr.branch_name, proposalHash);
						return accepted;
					}
					if (result?.ok === false) {
						if (previous) pushed.set(pr.branch_name, previous);
						return denied("branch_push_refused");
					}
					return denied("branch_push_unverified");
				} catch {
					return denied("branch_push_unverified");
				}
			});
		},
		async openProposalPr(payload) {
			const projected = publicProjections.get(payload);
			if (!projected) return denied("public_projection_rejected");
			const branch = payload.branch_name;
			return writeBranch(branch, () => {
				if (!pushed.has(branch)) return denied("branch_not_pushed");
				if (pushed.get(branch) !== projected) {
					return denied("superseded_branch_head");
				}
				return openProposalPr(payload);
			});
		},
	};
}

export function assertDeliveryMergeClient(port) {
	if (!deliveryPorts.has(port)) throw new DeliveryCredentialError();
}

const prType = z.enum(["offline_proposal", "cap_proposal", "evidence_docs"]);
const safePath = z.string().max(256).regex(
	/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/u,
)
	.refine((value) =>
		value.split("/").every((segment) => {
			const name = segment.toLowerCase();
			return ![".", "..", ".git", ".harness-delta"].includes(name) &&
				!name.endsWith(".");
		})
	);
const changedFiles = sortedUnique(safePath).refine((paths) => paths.length > 0);
const scopeSchema = z.strictObject({ prType, changedFiles });
const ciSinks = new Set([
	".github/workflows/ci.yml",
	"scripts/ci-phase.mjs",
	"scripts/ci-reporter.mjs",
]);
const capFiles = new Set([
	"src/core/tool-version-profiles.ts",
	"src/core/tool-version-promotion-result.json",
	"src/core/tool-version-promotions.json",
	"docs/supported-versions.md",
	"docs/supported-versions.ko.md",
]);
const offlineScript =
	/^scripts\/tool-update\/(?:assessment|discovery(?:-records|-transport)?|difference-(?:contracts|fixtures|judgment|records|source)|promotion(?:-execution-pins|-gates|-implementation|-records)?|manifest)\.(?:mjs|d\.mts)$/u;
const offlineExcludedTests = new Set([
	"tests/tool-update-event-log.test.ts",
	"tests/tool-update-ops-notification.test.ts",
	"tests/tool-update-scheduled-discovery.test.ts",
]);
const allowlisted = {
	offline_proposal: (file) =>
		offlineScript.test(file) ||
		/^docs\/development\/tool-update-[^/]+\.md$/u.test(file) ||
		!offlineExcludedTests.has(file) &&
			!/^tests\/tool-update-p\d+[a-z]?-[^/]+\.test\.ts$/u.test(file) &&
			/^tests\/tool-update-[^/]+\.test\.ts$/u.test(file),
	cap_proposal: (file) =>
		capFiles.has(file) ||
		/^tests\/(?:tool-version-[^/]+|source-compatibility[^/]*)\.test\.ts$/u
			.test(file),
	evidence_docs: (file) =>
		file === "README.md" || file === "README.ko.md" ||
		/^docs\/(?:[^/]+\/)*[^/]+\.md$/u.test(file),
};

export function checkDeliveryScope(input) {
	const scope = scopeSchema.safeParse(input);
	if (!scope.success) return denied("invalid_delivery_scope");
	const { prType: type, changedFiles: files } = scope.data;
	if (files.some((file) => ciSinks.has(file.toLowerCase()))) {
		return denied("ci_sink_change_unauthorized");
	}
	return files.every(allowlisted[type])
		? accepted
		: denied("scope_file_not_allowlisted");
}

const branchName = z.string().max(120).regex(
	/^(?:build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test)\/[a-z0-9]+(?:-[a-z0-9]+)*$/u,
);
const proposalShape = {
	lane: laneSchema,
	generation: numericId,
	head_sha: sha,
	base_sha: sha,
	diff_digest: digest,
	changed_files: changedFiles,
	checks_passed: z.boolean(),
	branch_name: branchName,
	pr_type: prType,
};
const proposalSchema = z.strictObject(proposalShape);
const mergePrSchema = proposalSchema.extend({ pr_number: numericId });
const proposalScope = (pr) =>
	checkDeliveryScope({ prType: pr.pr_type, changedFiles: pr.changed_files });
const disclosure =
	"offline-scoped proposal only; not a merge-ready live support or admission claim";
const proposalTemplates = {
	offline_proposal: {
		title: "Tool update: offline proposal (no native evidence)",
		body: `No native evidence is claimed: ${disclosure}.`,
		labels: ["no native evidence"],
	},
	cap_proposal: {
		title: "Tool update: cap proposal",
		body:
			"Proposed version cap change. This proposal does not grant admission or claim live support.",
		labels: [],
	},
	evidence_docs: {
		title: "Tool update: documentation proposal",
		body:
			"Proposed documentation update. This proposal does not change version caps or admission.",
		labels: [],
	},
};
const publicPayloadSchema = z.strictObject({
	branch_name: branchName,
	title: z.enum(Object.values(proposalTemplates).map(({ title }) => title)),
	body: z.enum(Object.values(proposalTemplates).map(({ body }) => body)),
	labels: z.array(z.literal("no native evidence")).max(1),
});
const privateMarker =
	/(?:\.harness-delta|\/(?:users|tmp)\/|(?:^|[/_-])(?:harness-delta-ops|ops-(?:repo|issue))(?=$|[./_-])|(?:^|[/_-])[a-z][a-z0-9_-]*[-_]20[0-9]{6}(?=$|[./_-]))/iu;
const extraSecretShape =
	/(?:^|[/._+-])(?:gh[oprsu]_|github_pat_|sk-[a-z0-9_-]{12,}|akia[a-z0-9]{16})(?=[a-z0-9_-]|$)/iu;

function forbiddenProjectionValue(value) {
	return privateMarker.test(value) || extraSecretShape.test(value) ||
		parseHumanCommand(value).secret_incident_detected;
}

const proposalContainsPrivateValue = (pr) =>
	[pr.branch_name, ...pr.changed_files].some(forbiddenProjectionValue);

function authorizeProposal(pr, authority) {
	if (pr.pr_type === "offline_proposal") {
		if (authority?.d11PublicPrsEnabled !== true) {
			return denied("public_pr_blocked_d11");
		}
	} else if (authority?.postP3DeliveryEnabled !== true) {
		return denied("post_p3_delivery_blocked");
	}
	if (!pr.checks_passed) return denied("proposal_checks_not_passed");
	if (proposalContainsPrivateValue(pr)) {
		return denied("public_projection_rejected");
	}
	const scope = proposalScope(pr);
	if (!scope.ok) return scope;
	return pr.pr_type === "cap_proposal"
		? verifyCapAuthorization(pr, authority?.capAuthorization)
		: accepted;
}

export function projectPublicProposalPr(input, authority) {
	const proposal = proposalSchema.safeParse(input);
	if (!proposal.success) return denied("public_projection_rejected");
	const pr = proposal.data;
	const gate = authorizeProposal(pr, authority);
	if (!gate.ok) {
		return gate.reason === "proposal_checks_not_passed"
			? denied("public_projection_rejected")
			: gate;
	}
	const payload = publicPayloadSchema.parse({
		branch_name: pr.branch_name,
		...proposalTemplates[pr.pr_type],
	});
	Object.freeze(payload.labels);
	Object.freeze(payload);
	publicProjections.set(payload, hashRecord(pr));
	return { ok: true, payload };
}

const version = permitManifestSchema.shape.version;
function semverParts(value) {
	const [precedence] = value.split("+", 1);
	const separator = precedence.indexOf("-");
	return separator === -1 ? { core: precedence.split("."), pre: [] } : {
		core: precedence.slice(0, separator).split("."),
		pre: precedence.slice(separator + 1).split("."),
	};
}

const compare = (a, b) => a === b ? 0 : a < b ? -1 : 1;
const numericPart = /^[0-9]+$/u;
function compareSemver(a, b) {
	const left = semverParts(a);
	const right = semverParts(b);
	for (const [i, part] of left.core.entries()) {
		const order = compare(BigInt(part), BigInt(right.core[i]));
		if (order !== 0) return order;
	}
	if (!left.pre.length || !right.pre.length) {
		return compare(!left.pre.length, !right.pre.length);
	}
	for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
		const l = left.pre[i];
		const r = right.pre[i];
		if (l === r) continue;
		const lNumeric = numericPart.test(l);
		const rNumeric = numericPart.test(r);
		if (lNumeric && rNumeric) return compare(BigInt(l), BigInt(r));
		if (lNumeric !== rNumeric) return lNumeric ? -1 : 1;
		return compare(l, r);
	}
	return compare(left.pre.length, right.pre.length);
}

function hasOrderedCapRange(card) {
	if (card.intervening_versions.at(-1)?.version !== card.new_bound) {
		return false;
	}
	if (!version.safeParse(card.old_bound).success) return false;
	let prior = card.old_bound;
	for (const { version: current } of card.intervening_versions) {
		if (
			!version.safeParse(current).success ||
			compareSemver(current, prior) <= 0
		) return false;
		prior = current;
	}
	return true;
}

const versionOutcome = z.enum([
	"unchanged_proposed",
	"changed_fixed",
	"skipped_superseded",
	"github_release_missing",
	"unsupported",
]);
export const capCardSchema = z.strictObject({
	schema_version: z.literal(1),
	kind: z.literal("cap_card"),
	card_id: opaqueId,
	nonce,
	lane: laneSchema,
	generation: numericId,
	approver_user_id: numericId,
	repository_id: numericId,
	issue_id: numericId,
	not_after: utc,
	old_bound: version,
	new_bound: version,
	intervening_versions: z.array(
		z.strictObject({ version, outcome: versionOutcome }),
	).min(1).max(256),
	rule_revision: opaqueId,
	evidence_mode: z.enum(["r3_verified", "d6_without_r3"]),
	reviewed_diff_digest: digest,
}).refine((card) =>
	hasOrderedCapRange(card) &&
	![
		card.card_id,
		card.rule_revision,
		card.old_bound,
		card.new_bound,
		...card.intervening_versions.map((entry) => entry.version),
	]
		.some(forbiddenProjectionValue)
);
export const computeCapCardDigest = (card) =>
	hashRecord(capCardSchema.parse(card));

export function projectCapCardBytes(input) {
	const card = capCardSchema.parse(input);
	return [
		`[cap card] ${card.lane} generation ${card.generation}`,
		`card: ${card.card_id}; approver: ${card.approver_user_id}; repository: ${card.repository_id}; issue: ${card.issue_id}`,
		`bounds: ${card.old_bound} -> ${card.new_bound}`,
		`versions: ${
			card.intervening_versions.map(({ version: v, outcome }) =>
				`${v}=${outcome}`
			).join(", ")
		}`,
		`rule: ${card.rule_revision}; evidence: ${card.evidence_mode}; expires: ${card.not_after}`,
		`reviewed diff: ${card.reviewed_diff_digest}`,
		`/approve ${card.card_id} ${hashRecord(card)} ${card.nonce}`,
	].join("\n");
}

const humanAuthor = z.strictObject({ id: numericId, type: z.literal("User") });
const capContextSchema = z.strictObject({
	approver_user_id: numericId,
	repository_id: numericId,
	issue_id: numericId,
	now: utc,
	d6CapWithoutR3Approved: z.boolean().default(false),
	card: z.unknown().optional(),
	approval: z.unknown().optional(),
});
const capSubjectSchema = z.object({
	lane: laneSchema,
	generation: numericId,
	diff_digest: digest,
});
const capApprovalSchema = z.strictObject({
	author: humanAuthor,
	repository_id: numericId,
	issue_id: numericId,
	created_at: utc,
	updated_at: utc,
	body: z.string().max(512),
});

function capApprovalMatches(card, approval, now) {
	const result = capApprovalSchema.safeParse(approval);
	if (!result.success) return false;
	const receipt = result.data;
	return receipt.author.id === card.approver_user_id &&
		receipt.repository_id === card.repository_id &&
		receipt.issue_id === card.issue_id &&
		receipt.created_at === receipt.updated_at &&
		Date.parse(receipt.created_at) <= now &&
		receipt.body ===
			`/approve ${card.card_id} ${hashRecord(card)} ${card.nonce}`;
}

export function verifyCapAuthorization(pr, input) {
	const context = capContextSchema.safeParse(input);
	const parsed = capCardSchema.safeParse(
		context.success ? context.data.card : undefined,
	);
	if (!parsed.success) return denied("cap_card_required");
	const trusted = context.data;
	const card = parsed.data;
	const subject = capSubjectSchema.safeParse(pr);
	if (
		!subject.success ||
		card.reviewed_diff_digest !== subject.data.diff_digest
	) return denied("cap_card_diff_mismatch");
	if (
		card.evidence_mode === "d6_without_r3" &&
		!trusted.d6CapWithoutR3Approved
	) return denied("r3_evidence_required");
	const now = Date.parse(trusted.now);
	if (now >= Date.parse(card.not_after)) return denied("cap_card_expired");
	if (
		card.lane !== subject.data.lane ||
		card.generation !== subject.data.generation ||
		card.approver_user_id !== trusted.approver_user_id ||
		card.repository_id !== trusted.repository_id ||
		card.issue_id !== trusted.issue_id ||
		!capApprovalMatches(card, trusted.approval, now)
	) {
		return denied("cap_card_not_approved");
	}
	return accepted;
}

const checkName = z.string().min(1).max(128).regex(/^[ -~]+$/u);
const requiredCheckNames = z.array(checkName).min(1).max(256).refine((names) =>
	new Set(names).size === names.length
);
const checkRunSchema = z.object({
	name: checkName,
	status: z.string(),
	conclusion: z.string().nullable(),
	head_sha: sha,
});
const prReviewSchema = z.object({
	state: z.string(),
	author: z.object({ id: numericId, type: z.string() }),
	commit_id: sha,
	submitted_at: utc,
	updated_at: utc,
});
const checkRunsSchema = z.array(checkRunSchema);
const prReviewsSchema = z.array(prReviewSchema);
const mergeGroupSchema = z.strictObject({ sha, head_sha: sha, base_sha: sha });
const testedMergeGroupSchema = mergeGroupSchema.extend({
	check_runs: checkRunsSchema,
});
const checkSnapshotSchema = z.strictObject({
	head_runs: checkRunsSchema,
	tested_merge_group: testedMergeGroupSchema.optional(),
});
const amendmentSchema = z.strictObject({
	amended_prior_authority: z.literal(true),
	clean_cycles_required: numericId,
	observed_clean_cycles: z.int().nonnegative(),
	reset_criteria: z.array(opaqueId).min(1),
	eligible_pr_types: z.array(prType).min(1),
	rollback_conditions: z.array(opaqueId).min(1),
});
const mergeModeSchema = z.enum(["human_merge", "policy_d2a", "policy_d2b"]);
const protectedMode = z.enum(["branch_protection_strict", "merge_queue"]);
const protectionMode = z.enum(["none", ...protectedMode.options]);
const targetBranch = z.literal("main");
const protectionSchema = z.strictObject({
	repository_id: numericId,
	branch: targetBranch,
	mode: protectionMode,
	required_checks: z.array(checkName).max(256),
	require_up_to_date: z.boolean(),
	required_approving_review_count: z.int().nonnegative(),
	dismiss_stale_reviews: z.boolean(),
	config_digest: digest,
});
const d12RefusalProofSchema = z.strictObject({
	schema_version: z.literal(1),
	repository_id: numericId,
	branch: targetBranch,
	protection_mode: protectedMode,
	protection_config_digest: digest,
	refusal_evidence_digest: digest,
	observed_at: utc,
});
const reviewSourceSchema = z.strictObject({
	channelDir: z.string().min(1),
	filePath: z.string().min(1),
	expectedClaim: reviewBindingSchema,
	diff_digest: digest,
});
const intentSchema = z.strictObject({
	pr: z.unknown(),
	tested_base_sha: sha,
	review: z.unknown().optional(),
	requiredChecks: z.unknown().optional(),
	checkRuns: z.unknown().optional(),
	approver_user_id: numericId,
	prReviews: z.unknown().optional(),
	protectionPolicy: z.unknown().optional(),
	d12RefusalProof: z.unknown().optional(),
	testedMergeGroup: z.unknown().optional(),
	mergeMode: mergeModeSchema.default("human_merge"),
	d2AuthorityAmendment: z.unknown().optional(),
	capAuthorization: z.unknown().optional(),
});

function checkExactReview(pr, input) {
	const source = reviewSourceSchema.safeParse(input);
	if (!source.success) return denied("review_invalidated");
	const { diff_digest: reviewedDiff, ...channel } = source.data;
	const { expectedClaim } = channel;
	// The authenticated P2a attestation must include the exact diff as evidence, not just a caller-supplied digest.
	if (
		reviewedDiff !== pr.diff_digest ||
		!expectedClaim.evidence_digests.includes(reviewedDiff) ||
		expectedClaim.tree_sha !== pr.head_sha ||
		expectedClaim.base_commit !== pr.base_sha ||
		expectedClaim.generation !== pr.generation ||
		expectedClaim.lane !== pr.lane
	) return denied("review_invalidated");
	const result = readReviewAttestation(channel);
	if (!result.ok) return denied(result.reason);
	return result.attestation.verdict === "approve"
		? accepted
		: denied("review_invalidated");
}

function checksAreGreen(names, runs, head) {
	return names.every((name) => {
		const matching = runs.filter((run) =>
			run.name === name && run.head_sha === head
		);
		return matching.length > 0 &&
			matching.every((run) =>
				run.status === "completed" && run.conclusion === "success"
			);
	});
}

const decisions = new Set(["APPROVED", "DISMISSED", "CHANGES_REQUESTED"]);
function hasPrApproval(reviews, approver, head) {
	const matching = reviews.filter((entry) =>
		entry.author.id === approver && entry.author.type === "User" &&
		decisions.has(entry.state)
	);
	if (!matching.length) return false;
	const latest = matching.reduce(
		(latest, entry) => Math.max(latest, Date.parse(entry.submitted_at)),
		-Infinity,
	);
	return matching.filter((entry) => Date.parse(entry.submitted_at) === latest)
		.every((entry) =>
			entry.state === "APPROVED" && entry.commit_id === head &&
			entry.submitted_at === entry.updated_at
		);
}

function hasAutomaticAuthority(mode, type, input) {
	if (mode === "human_merge") return true;
	const amendment = amendmentSchema.safeParse(input);
	return amendment.success &&
		amendment.data.observed_clean_cycles >=
			amendment.data.clean_cycles_required &&
		amendment.data.eligible_pr_types.includes(type) &&
		(mode === "policy_d2a"
			? type === "evidence_docs"
			: type === "cap_proposal");
}

function hasTestedMergeGroup(input, pr, required) {
	const result = testedMergeGroupSchema.safeParse(input);
	return result.success && result.data.head_sha === pr.head_sha &&
		result.data.base_sha === pr.base_sha &&
		checksAreGreen(required, result.data.check_runs, result.data.sha);
}

function enforceTestedBase(intent, required, pr) {
	const protection = protectionSchema.safeParse(intent.protectionPolicy);
	const evidence = d12RefusalProofSchema.safeParse(intent.d12RefusalProof);
	if (!protection.success || !evidence.success) return false;
	const rule = protection.data;
	const proof = evidence.data;
	if (
		proof.repository_id !== rule.repository_id ||
		proof.branch !== rule.branch ||
		proof.protection_mode !== rule.mode ||
		proof.protection_config_digest !== rule.config_digest ||
		rule.required_approving_review_count < 1 ||
		!rule.dismiss_stale_reviews ||
		required.length !== rule.required_checks.length ||
		!required.every((name) => rule.required_checks.includes(name))
	) return false;
	return rule.mode === "branch_protection_strict"
		? rule.require_up_to_date
		: hasTestedMergeGroup(intent.testedMergeGroup, pr, required);
}

export function evaluateMergePreconditions(input) {
	const result = intentSchema.safeParse(input);
	if (!result.success) return denied("invalid_merge_intent");
	const intent = result.data;
	const proposal = mergePrSchema.safeParse(intent.pr);
	if (!proposal.success) return denied("invalid_merge_intent");
	const pr = proposal.data;
	if (
		!hasAutomaticAuthority(
			intent.mergeMode,
			pr.pr_type,
			intent.d2AuthorityAmendment,
		)
	) return denied("automatic_merge_forbidden");
	if (
		pr.base_sha !== intent.tested_base_sha ||
		!checkExactReview(pr, intent.review).ok
	) return denied("review_invalidated");
	const scope = proposalScope(pr);
	if (!scope.ok) return scope;
	if (pr.pr_type === "cap_proposal") {
		const cap = verifyCapAuthorization(pr, intent.capAuthorization);
		if (!cap.ok) return cap;
		if (
			intent.approver_user_id !== intent.capAuthorization.approver_user_id
		) return denied("cap_card_not_approved");
	}
	const names = requiredCheckNames.safeParse(intent.requiredChecks);
	const runs = checkRunsSchema.safeParse(intent.checkRuns);
	if (
		!names.success || !runs.success ||
		!checksAreGreen(names.data, runs.data, pr.head_sha)
	) return denied("required_checks_not_green");
	const reviews = prReviewsSchema.safeParse(intent.prReviews);
	if (
		!reviews.success ||
		!hasPrApproval(reviews.data, intent.approver_user_id, pr.head_sha)
	) {
		return denied("approver_pr_approval_missing");
	}
	if (!enforceTestedBase(intent, names.data, pr)) {
		return denied("delivery_blocked_d12");
	}
	return {
		ok: true,
		request: {
			pr_number: pr.pr_number,
			expected_head_sha: pr.head_sha,
			expected_base_sha: intent.tested_base_sha,
		},
	};
}

const mergeRequestSchema = z.strictObject({
	pr_number: numericId,
	expected_head_sha: sha,
	expected_base_sha: sha,
});
const mergeSuccessSchema = z.strictObject({
	ok: z.literal(true),
	merge_sha: sha,
});
const mergeRefusalSchema = z.strictObject({
	ok: z.literal(false),
	reason: z.enum([
		"base_advanced_server_refused",
		"head_changed_server_refused",
		"pr_not_open",
		"server_checks_not_green",
		"server_approvals_insufficient",
		"invalid_merge_intent",
	]),
});
const uncertainMerge = (reason) => ({
	ok: false,
	reason,
	issue_stays_open: true,
	escalate: true,
	revert_requires_scoped_card: true,
});
let mergeActive = false;

export class DeliveryMergeExecutor {
	#client;

	constructor({ mergeClient }) {
		assertDeliveryMergeClient(mergeClient);
		this.#client = mergeClient;
	}

	async merge(input) {
		if (mergeActive) return denied("merge_queue_busy");
		mergeActive = true;
		try {
			return await this.#merge(input);
		} finally {
			mergeActive = false;
		}
	}

	async #merge(input) {
		const parsed = intentSchema.safeParse(input);
		if (!parsed.success) return denied("invalid_merge_intent");
		let intent;
		try {
			intent = structuredClone({
				...parsed.data,
				protectionPolicy: undefined,
				checkRuns: undefined,
				prReviews: undefined,
				testedMergeGroup: undefined,
			});
		} catch (error) {
			if (
				error instanceof DOMException && error.name === "DataCloneError"
			) return denied("invalid_merge_intent");
			throw error;
		}
		const pr = mergePrSchema.safeParse(intent.pr);
		if (!pr.success) return denied("invalid_merge_intent");
		let protectionPolicy, branchHead;
		try {
			protectionPolicy = await this.#client.getProtectionPolicy();
			branchHead = await this.#client.getBranchHead();
		} catch {
			return denied("delivery_blocked_d12");
		}
		if (branchHead !== intent.tested_base_sha) {
			return { ...denied("review_invalidated"), invalidated: true };
		}
		let checkSnapshot;
		try {
			checkSnapshot = checkSnapshotSchema.safeParse(
				await this.#client.listCheckRuns({
					pr_number: pr.data.pr_number,
					head_sha: pr.data.head_sha,
				}),
			);
		} catch {
			return denied("required_checks_not_green");
		}
		if (!checkSnapshot.success) return denied("required_checks_not_green");
		let prReviews;
		try {
			prReviews = await this.#client.listPrReviews({
				pr_number: pr.data.pr_number,
			});
		} catch {
			return denied("approver_pr_approval_missing");
		}
		const fresh = evaluateMergePreconditions({
			...intent,
			protectionPolicy,
			checkRuns: checkSnapshot.data.head_runs,
			testedMergeGroup: checkSnapshot.data.tested_merge_group,
			prReviews,
		});
		if (!fresh.ok) {
			return fresh.reason === "review_invalidated"
				? { ...fresh, invalidated: true }
				: fresh;
		}
		let result;
		try {
			result = await this.#client.mergePullRequest(fresh.request);
		} catch {
			return uncertainMerge("merge_outcome_unverified");
		}
		const refused = mergeRefusalSchema.safeParse(result);
		if (refused.success) {
			return [
					"base_advanced_server_refused",
					"head_changed_server_refused",
				].includes(refused.data.reason)
				? { ...refused.data, invalidated: true }
				: refused.data;
		}
		const merged = mergeSuccessSchema.safeParse(result);
		if (!merged.success) return uncertainMerge("merge_outcome_unverified");
		try {
			if (
				await this.#client.verifyPostMerge({
					merge_sha: merged.data.merge_sha,
				}) === true
			) return merged.data;
		} catch {
			return uncertainMerge("post_merge_verification_failed");
		}
		return uncertainMerge("post_merge_verification_failed");
	}
}

const fakeOptionsSchema = z.strictObject({
	mainHead: sha,
	repositoryId: numericId.default(100),
	mode: protectionMode.default("none"),
	requiredChecks: requiredCheckNames.optional(),
	requireUpToDate: z.boolean().optional(),
	requiredApprovingReviewCount: z.int().nonnegative().default(1),
	dismissStaleReviews: z.boolean().default(true),
	postMergeVerified: z.boolean().default(true),
});

function fakeProtection(options) {
	const config = {
		repository_id: options.repositoryId,
		branch: "main",
		mode: options.mode,
		required_checks: options.requiredChecks ?? [],
		require_up_to_date: options.requireUpToDate ??
			options.mode === "branch_protection_strict",
		required_approving_review_count: options.requiredApprovingReviewCount,
		dismiss_stale_reviews: options.dismissStaleReviews,
	};
	return { ...config, config_digest: hashRecord(config) };
}

function fakeRemoteEvidence() {
	const checkRuns = new Map();
	const mergeGroups = new Map();
	const prReviews = new Map();
	return {
		listCheckRuns({ pr_number, head_sha }) {
			const result = { head_runs: checkRuns.get(head_sha) ?? [] };
			const group = mergeGroups.get(pr_number);
			if (group) {
				result.tested_merge_group = {
					...group,
					check_runs: checkRuns.get(group.sha) ?? [],
				};
			}
			return structuredClone(result);
		},
		listPrReviews({ pr_number }) {
			return structuredClone(prReviews.get(pr_number) ?? []);
		},
		setCheckRuns(head, runs) {
			checkRuns.set(sha.parse(head), checkRunsSchema.parse(runs));
		},
		setPrReviews(number, reviews) {
			prReviews.set(
				numericId.parse(number),
				prReviewsSchema.parse(reviews),
			);
		},
		setMergeGroup(number, group) {
			mergeGroups.set(
				numericId.parse(number),
				mergeGroupSchema.parse(group),
			);
		},
	};
}

function fakeMergeAuthorization(policy, snapshot, reviews, pr) {
	const required = policy.required_checks;
	if (!checksAreGreen(required, snapshot.head_runs, pr.head_sha)) {
		return denied("server_checks_not_green");
	}
	const approvers = new Set(
		reviews.filter(({ author }) =>
			hasPrApproval(reviews, author.id, pr.head_sha)
		).map(({ author }) => author.id),
	);
	if (approvers.size < policy.required_approving_review_count) {
		return denied("server_approvals_insufficient");
	}
	if (
		policy.mode === "merge_queue" &&
		!hasTestedMergeGroup(snapshot.tested_merge_group, pr, required)
	) {
		return denied("server_checks_not_green");
	}
	return accepted;
}

export function createFakeGitHubMergeServer(input) {
	const options = fakeOptionsSchema.parse(input);
	const policy = fakeProtection(options);
	const { listCheckRuns, listPrReviews, ...evidenceControls } =
		fakeRemoteEvidence();
	let main = options.mainHead;
	let nextPr = 1;
	const branches = new Map();
	const openPrs = new Map();
	const merged = new Set();

	function pushProposalBranch(pr) {
		branches.set(pr.branch_name, pr);
		return accepted;
	}

	function openProposalPr(input) {
		const payload = publicPayloadSchema.safeParse(input);
		if (!payload.success) return denied("public_projection_rejected");
		const pr = branches.get(payload.data.branch_name);
		if (!pr || publicProjections.get(input) !== hashRecord(pr)) {
			return denied("public_projection_rejected");
		}
		const pr_number = nextPr++;
		openPrs.set(pr_number, pr.branch_name);
		return { ok: true, pr_number };
	}

	function mergePullRequest(input) {
		const result = mergeRequestSchema.safeParse(input);
		if (!result.success) return denied("invalid_merge_intent");
		const { pr_number, expected_head_sha, expected_base_sha } = result.data;
		const pr = branches.get(openPrs.get(pr_number));
		if (!pr) return denied("pr_not_open");
		if (expected_head_sha !== pr.head_sha) {
			return denied("head_changed_server_refused");
		}
		if (
			options.mode !== "none" &&
			(main !== pr.base_sha || expected_base_sha !== pr.base_sha)
		) {
			return denied("base_advanced_server_refused");
		}
		const snapshot = listCheckRuns({ pr_number, head_sha: pr.head_sha });
		if (policy.mode !== "none") {
			const gate = fakeMergeAuthorization(
				policy,
				snapshot,
				listPrReviews({ pr_number }),
				pr,
			);
			if (!gate.ok) return gate;
		}
		main = policy.mode === "merge_queue"
			? snapshot.tested_merge_group.sha
			: hashRecord({ base: main, head: pr.head_sha, pr_number }).slice(
				0,
				40,
			);
		merged.add(main);
		openPrs.delete(pr_number);
		return { ok: true, merge_sha: main };
	}

	return Object.freeze({
		client: createDeliveryMergeClient({
			pushProposalBranch,
			openProposalPr,
			mergePullRequest,
			getProtectionPolicy: () => structuredClone(policy),
			getBranchHead: () => main,
			listCheckRuns,
			listPrReviews,
			verifyPostMerge: ({ merge_sha }) =>
				options.postMergeVerified && merged.has(merge_sha) &&
				main === merge_sha,
		}),
		advanceMain: (head) => {
			main = sha.parse(head);
		},
		...evidenceControls,
	});
}
