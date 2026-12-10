import { z } from "zod";
import { readReviewAttestation } from "./principals.mjs";
import {
	canonicalJson,
	computeScopeDigest,
	digest,
	hashRecord,
	laneSchema,
	numericId,
	opaqueId,
	permitManifestSchema,
	sha,
	trialNonDollarEnvelopeSchema,
	trialPreventiveLimitsSchema,
	utc,
} from "./protocol.mjs";

const count = z.int().nonnegative();
const maximumExposure = z.strictObject({
	schema_version: z.literal(1),
	kind: z.literal("maximum_exposure_analysis"),
	lane: laneSchema,
	route_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u),
	card_id: opaqueId,
	step_index: count,
	scope_digest: digest,
	manifest_digest: digest,
	preventive_limits: trialPreventiveLimitsSchema,
	preventive_basis: z.strictObject({
		kind: z.literal("route_hard_limits"),
		evidence_digest: digest,
		max_request_starts_per_slot: numericId,
		max_tokens_per_request: numericId,
	}),
	max_requests: numericId,
	max_tokens: numericId,
	max_exposure_micros: count,
	billing_principal_id: opaqueId,
	non_dollar_envelope: trialNonDollarEnvelopeSchema.nullable(),
	price_basis_digest: digest.nullable(),
	price_confirmed: z.boolean(),
	enforceable_vendor_limit: z.boolean(),
	price_unit: z.strictObject({
		micros_per_unit: numericId,
		tokens_per_unit: numericId,
	}).nullable(),
});

const failed = (reason) => ({ ok: false, reason });
export function validateMaximumExposureAnalysis(raw) {
	if (raw == null) return failed("maximum_exposure_missing");
	const parsed = maximumExposure.safeParse(raw);
	if (!parsed.success) return failed("maximum_exposure_invalid");
	const analysis = parsed.data;
	const {
		preventive_limits: limits,
		preventive_basis: basis,
		price_unit: unit,
	} = analysis;
	if (analysis.lane === "codex") {
		if (
			!analysis.price_confirmed || !analysis.price_basis_digest || !unit
		) return failed("price_unconfirmed");
		if (!analysis.enforceable_vendor_limit) {
			return failed("vendor_limit_unenforceable");
		}
		if (analysis.non_dollar_envelope !== null) {
			return failed("non_dollar_envelope_invalid");
		}
	} else if (
		!analysis.non_dollar_envelope || analysis.price_confirmed ||
		analysis.price_basis_digest !== null || unit !== null ||
		analysis.enforceable_vendor_limit || analysis.max_exposure_micros !== 0
	) return failed("non_dollar_envelope_invalid");

	// Review must establish an external hard bound on starts per overlapping
	// slot over the entire permitted route lifetime (including retries and
	// reused/multiplexed tunnels), and on all billable tokens per request.
	// Neither concurrency alone nor opaque CONNECT traffic proves that bound.
	// Count close-tail work again rather than assume it has already settled.
	const slots = BigInt(limits.invocation_count) * BigInt(limits.max_tunnels) *
		BigInt(limits.max_overlapping_per_tunnel);
	const perRequest = BigInt(basis.max_tokens_per_request);
	const requests = slots * BigInt(basis.max_request_starts_per_slot) +
		BigInt(limits.max_in_flight_at_close);
	const tokens = requests * perRequest;
	// The reviewed rate must upper-bound every billable token class and any
	// other charges on the route; round up separately for each request.
	const cost = unit === null ? 0n : requests * (
		(perRequest * BigInt(unit.micros_per_unit) +
			BigInt(unit.tokens_per_unit) - 1n) /
		BigInt(unit.tokens_per_unit)
	);
	if (
		BigInt(limits.max_in_flight_at_close) > slots ||
		requests !== BigInt(analysis.max_requests) ||
		tokens !== BigInt(analysis.max_tokens) ||
		cost !== BigInt(analysis.max_exposure_micros)
	) return failed("maximum_exposure_derivation_mismatch");
	return { ok: true, analysis, analysisDigest: hashRecord(analysis) };
}

const reviewSubject = z.strictObject({
	treeSha: sha,
	baseCommit: sha,
	generation: numericId,
	briefDigest: digest,
});

function expectedBinding({ analysis, analysisDigest }, subject) {
	const binding = {
		lane: analysis.lane,
		generation: subject.generation,
		tree_sha: subject.treeSha,
		base_commit: subject.baseCommit,
		evidence_digests: [
			...new Set([analysisDigest, analysis.manifest_digest]),
		].sort(),
		brief_digest: subject.briefDigest,
	};
	return {
		review_claim_id: `max-exposure-${hashRecord(binding)}`,
		...binding,
	};
}

export function expectedMaximumExposureReviewBinding(raw, subject) {
	const analysis = validateMaximumExposureAnalysis(raw);
	const parsed = reviewSubject.safeParse(subject);
	return analysis.ok && parsed.success
		? expectedBinding(analysis, parsed.data)
		: null;
}

export function createDefaultP3bBudgetPolicy() {
	return {
		credentialIssuance: "manual",
		claudeAuth: "oauth_human_task",
		usageRead: "human_mtd",
		maxMonthlyUsdMicros: 10_000_000,
		maxMonthlyBatches: 8,
		lanes: {
			codex: { maxMonthlyUsdMicros: 10_000_000, maxMonthlyBatches: 4 },
			claude_code: { maxMonthlyUsdMicros: 0, maxMonthlyBatches: 4 },
		},
		maxWakesPerLanePerHour: 6,
		maxTokensPerDay: 200_000,
		maxTurnsPerDay: 20,
		claudeNonDollarEnvelope: {
			subscription_account_id: "user-claude-oauth-primary",
			max_scenarios_per_batch: 2,
			max_wall_ms_per_batch: 600_000,
			max_tokens_per_batch: 50_000,
			max_batches_per_month: 4,
		},
	};
}

const defaultBudget = createDefaultP3bBudgetPolicy();
const laneBudget = (cap) =>
	z.strictObject({
		maxMonthlyUsdMicros: count.max(cap.maxMonthlyUsdMicros),
		maxMonthlyBatches: count.max(cap.maxMonthlyBatches),
	});
const envelopeCaps = [
	"max_scenarios_per_batch",
	"max_wall_ms_per_batch",
	"max_tokens_per_batch",
	"max_batches_per_month",
];
const envelopeFits = (envelope, cap) =>
	envelopeCaps.every((key) => envelope[key] <= cap[key]);
const budgetSchema = z.strictObject({
	credentialIssuance: z.literal("manual"),
	claudeAuth: z.literal("oauth_human_task"),
	usageRead: z.literal("human_mtd"),
	...laneBudget(defaultBudget).shape,
	lanes: z.strictObject({
		codex: laneBudget(defaultBudget.lanes.codex),
		claude_code: laneBudget(defaultBudget.lanes.claude_code),
	}),
	maxWakesPerLanePerHour: count.max(defaultBudget.maxWakesPerLanePerHour),
	maxTokensPerDay: count.max(defaultBudget.maxTokensPerDay),
	maxTurnsPerDay: count.max(defaultBudget.maxTurnsPerDay),
	claudeNonDollarEnvelope: trialNonDollarEnvelopeSchema.refine((e) =>
		envelopeFits(e, defaultBudget.claudeNonDollarEnvelope)
	),
});

export function validateP3bBudgetPolicy(raw) {
	const parsed = budgetSchema.safeParse(raw);
	return parsed.success
		? { ok: true, policy: parsed.data }
		: failed("p3b_budget_policy_invalid");
}

const same = (first, second) => canonicalJson(first) === canonicalJson(second);

function checkBatchLimits(
	{ analysis, manifest, ledgerReservedMicros, budget, step },
) {
	const trial = manifest.credentialed_trial;
	const laneBudget = budget.lanes[analysis.lane];
	if (laneBudget.maxMonthlyBatches === 0 || budget.maxMonthlyBatches === 0) {
		return "p3b_budget_exceeded";
	}
	const r3 = manifest.steps.filter((entry) => entry.kind === "R3");
	const sum = (key) =>
		r3.reduce((total, entry) => total + BigInt(entry.limits[key]), 0n);
	if (analysis.max_exposure_micros > ledgerReservedMicros) {
		return "exposure_exceeds_ledger_reservation";
	}
	if (analysis.max_exposure_micros > step.limits.max_usd_micros) {
		return "exposure_exceeds_step_limit";
	}
	const cardLimit = trial.card_approved_limit_micros;
	if (
		analysis.max_exposure_micros > cardLimit ||
		sum("max_usd_micros") > BigInt(cardLimit)
	) {
		return "exposure_exceeds_card_limit";
	}
	if (
		cardLimit >
			Math.min(laneBudget.maxMonthlyUsdMicros, budget.maxMonthlyUsdMicros)
	) return "p3b_budget_exceeded";
	if (analysis.lane === "codex") {
		if (trial.non_dollar_envelope !== null) {
			return "non_dollar_envelope_invalid";
		}
		return null;
	}
	const envelope = trial.non_dollar_envelope;
	if (
		!envelope || !same(envelope, analysis.non_dollar_envelope) ||
		envelope.subscription_account_id !== manifest.billing_principal_id ||
		envelope.subscription_account_id !==
			budget.claudeNonDollarEnvelope.subscription_account_id ||
		!envelopeFits(envelope, budget.claudeNonDollarEnvelope) ||
		envelope.max_batches_per_month >
			Math.min(laneBudget.maxMonthlyBatches, budget.maxMonthlyBatches) ||
		r3.length > envelope.max_scenarios_per_batch ||
		sum("max_wall_ms") > BigInt(envelope.max_wall_ms_per_batch) ||
		sum("max_tokens") > BigInt(envelope.max_tokens_per_batch) ||
		analysis.max_tokens > step.limits.max_tokens
	) return "non_dollar_envelope_invalid";
	return null;
}

function matchManifestStep(analysis, manifest, stepIndex) {
	const { credentialed_trial: trial } = manifest;
	const pin = trial.steps.find((entry) => entry.step_index === stepIndex);
	const step = manifest.steps.find((entry) =>
		entry.step_index === stepIndex && entry.kind === "R3"
	);
	const manifestDigest = computeScopeDigest(manifest);
	const authMode = analysis.lane === "codex"
		? "manual_api_key"
		: "oauth_human_task";
	if (
		!pin || !step || analysis.step_index !== stepIndex ||
		analysis.lane !== manifest.product ||
		analysis.card_id !== manifest.card_id ||
		analysis.route_id !== manifest.route ||
		analysis.scope_digest !== manifestDigest ||
		analysis.manifest_digest !== manifestDigest ||
		manifest.auth_mode !== authMode || manifest.currency !== "USD" ||
		trial.vendor_project_id !== manifest.collection.trial_project_id ||
		analysis.billing_principal_id !== manifest.billing_principal_id
	) return null;
	return same(pin, { ...analysis.preventive_limits, step_index: stepIndex })
		? step
		: null;
}

export function verifyReviewedMaximumExposure(raw, context) {
	const checked = validateMaximumExposureAnalysis(raw);
	if (!checked.ok) return checked;
	const { analysis } = checked;
	const parsed = permitManifestSchema.safeParse(context?.manifest);
	if (!parsed.success || !parsed.data.credentialed_trial) {
		return failed("maximum_exposure_manifest_mismatch");
	}
	const manifest = parsed.data;
	const {
		stepIndex,
		ledgerReservedMicros,
		treeSha,
		briefDigest,
		channelDir,
		filePath,
		reviewerUid,
	} = context;
	const subject = reviewSubject.safeParse({
		treeSha,
		baseCommit: manifest.base_commit,
		generation: manifest.generation,
		briefDigest,
	});
	const now = utc.safeParse(context.now).success
		? Date.parse(context.now)
		: context.now;
	if (
		!subject.success || !count.safeParse(stepIndex).success ||
		!count.safeParse(ledgerReservedMicros).success ||
		!count.safeParse(reviewerUid).success || !count.safeParse(now).success
	) return failed("maximum_exposure_context_invalid");
	const step = matchManifestStep(analysis, manifest, stepIndex);
	if (!step) return failed("maximum_exposure_manifest_mismatch");

	if (analysis.lane === "codex") {
		if (
			typeof context.trustedBillingPrincipalIds?.has !== "function" ||
			!context.trustedBillingPrincipalIds?.has(
				analysis.billing_principal_id,
			)
		) return failed("billing_principal_unknown");
		if (
			typeof context.confirmedPriceBasisDigests?.has !== "function" ||
			!context.confirmedPriceBasisDigests?.has(
				analysis.price_basis_digest,
			)
		) return failed("price_unconfirmed");
	}
	const budget = validateP3bBudgetPolicy(
		context.budgetPolicy === undefined
			? defaultBudget
			: context.budgetPolicy,
	);
	if (!budget.ok) return budget;
	const limitFailure = checkBatchLimits({
		analysis,
		manifest,
		ledgerReservedMicros,
		budget: budget.policy,
		step,
	});
	if (limitFailure) return failed(limitFailure);

	const expectedClaim = expectedBinding(checked, subject.data);
	const review = readReviewAttestation({
		channelDir,
		filePath,
		expectedClaim,
		reviewerUid,
	});
	if (!review.ok) return failed(review.reason);
	if (Date.parse(review.attestation.recorded_at) > now) {
		return failed("maximum_exposure_review_future");
	}
	if (review.attestation.verdict !== "approve") {
		return failed("maximum_exposure_review_not_approved");
	}
	return { ...checked, expectedClaim };
}
