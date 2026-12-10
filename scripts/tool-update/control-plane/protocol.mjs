import { createHash } from "node:crypto";
import { z } from "zod";

export const laneSchema = z.enum(["codex", "claude_code"]);
export const stepKindSchema = z.enum(["B0", "R2", "R3"]);
export const opaqueId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/u);
export const numericId = z.int().positive();
export const digest = z.string().regex(/^[0-9a-f]{64}$/u);
export const sha = z.string().regex(/^[0-9a-f]{40}$/u);
export const nonce = z.string().regex(/^[0-9a-f]{16,64}$/u);
export const utc = z.iso.datetime().refine((value) =>
	Number.isFinite(Date.parse(value))
);
const count = z.int().nonnegative().max(1_000_000_000);
const micros = z.int().nonnegative().max(1_000_000_000_000_000);
const part = "(?:0|[1-9][0-9]*)";
const pre = `(?:${part}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)`;
const version = z.string().max(96).regex(
	new RegExp(
		`^${part}\\.${part}\\.${part}(?:-${pre}(?:\\.${pre})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
		"u",
	),
);
const boundedSlug = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u);
const currency = z.string().regex(/^[A-Z]{3}$/u);
const path = z.string().max(256).regex(
	/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/u,
)
	.refine((value) =>
		!value.split("/").some((segment) =>
			[".", "..", ".git", ".harness-delta"].includes(segment)
		)
	);
const endpoint = z.url({ protocol: /^https$/u }).max(256)
	.refine((value) =>
		/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?(?:\/[A-Za-z0-9_.~/-]*)?$/u.test(
			value,
		)
	);

export const sortedUnique = (schema) =>
	z.array(schema).max(256).refine((values) =>
		values.every((value, i) => i === 0 || values[i - 1] < value)
	);
export const reviewBindingSchema = z.strictObject({
	review_claim_id: opaqueId,
	lane: laneSchema,
	generation: numericId,
	tree_sha: sha,
	base_commit: sha,
	evidence_digests: sortedUnique(digest).refine((values) =>
		values.length > 0
	),
	brief_digest: digest,
});
const limits = z.strictObject({
	max_requests: count,
	max_tokens: count,
	max_wall_ms: count.positive(),
	max_usd_micros: micros,
});
const permitStep = z.strictObject({
	step_index: count,
	kind: stepKindSchema,
	scenario_id: opaqueId,
	count: z.int().positive().max(100),
	prerequisite_step_index: count.nullable(),
	limits,
});

export const trialPreventiveLimitsSchema = z.strictObject({
	allowed_destinations: sortedUnique(
		z.string().regex(/^[a-z0-9.-]{1,253}:[1-9]\d{0,4}$/u)
			.refine((value) => Number(value.split(":")[1]) <= 65535),
	).refine((values) => values.length > 0),
	max_tunnels: count.positive(),
	tunnel_deadline_ms: count.positive(),
	max_wall_ms: count.positive(),
	model: boundedSlug,
	effort: boundedSlug,
	invocation_count: z.literal(1),
	max_in_flight_at_close: count,
	max_overlapping_per_tunnel: count.positive(),
});
export const trialNonDollarEnvelopeSchema = z.strictObject({
	subscription_account_id: opaqueId,
	max_scenarios_per_batch: count.positive(),
	max_wall_ms_per_batch: count.positive(),
	max_tokens_per_batch: count.positive(),
	max_batches_per_month: count.positive(),
});
const credentialedTrial = z.strictObject({
	vendor_project_id: opaqueId,
	card_approved_limit_micros: micros,
	non_dollar_envelope: trialNonDollarEnvelopeSchema.nullable(),
	reuses_keyless_evidence_from: opaqueId.optional(),
	steps: z.array(trialPreventiveLimitsSchema.extend({ step_index: count }))
		.min(1).max(62),
});

function trialMatchesManifest(manifest) {
	const trial = manifest.credentialed_trial;
	if (!trial) return true;
	const [b0, ...remaining] = manifest.steps;
	const r2s = remaining.filter((step) => step.kind === "R2");
	const r3s = remaining.filter((step) => step.kind === "R3");
	if (
		manifest.standing_policy_id !== null || manifest.currency !== "USD" ||
		b0.kind !== "B0" || b0.count !== 1 ||
		b0.prerequisite_step_index !== null || !r2s.length ||
		r2s.length + r3s.length !== remaining.length ||
		r2s.at(-1).step_index >= r3s[0]?.step_index ||
		r2s.some((step) =>
			step.count !== 1 || step.prerequisite_step_index !== b0.step_index
		) ||
		[b0, ...r2s].some((step) => step.limits.max_usd_micros !== 0) ||
		trial.steps.length !== r3s.length
	) return false;
	const endpointAuthorities = new Set(
		manifest.permitted_endpoints.r3.map((value) => {
			const url = new URL(value);
			return `${url.hostname}:${url.port || "443"}`;
		}),
	);
	return trial.steps.every((entry, i) => {
		const step = r3s[i];
		return entry.step_index === step.step_index &&
			entry.invocation_count === step.count &&
			entry.max_wall_ms === step.limits.max_wall_ms &&
			entry.model === manifest.model &&
			entry.effort === manifest.effort &&
			entry.allowed_destinations.every((target) =>
				endpointAuthorities.has(target)
			);
	});
}

function orderedSteps(steps) {
	return steps.every((step, index) => {
		const prior = steps.slice(0, index);
		const prerequisite = prior.find((entry) =>
			entry.step_index === step.prerequisite_step_index
		);
		return (index === 0 || prior.at(-1).step_index < step.step_index) &&
			(step.prerequisite_step_index === null ||
				prerequisite !== undefined) &&
			(step.kind !== "R3" || prerequisite?.kind === "R2");
	});
}

export const permitManifestSchema = z.strictObject({
	schema_version: z.literal(2),
	scope_version: z.literal("scope-v2"),
	approver_user_id: numericId,
	repository_id: numericId,
	issue_id: numericId,
	card_id: opaqueId,
	nonce,
	product: laneSchema,
	generation: numericId,
	attempt: numericId,
	version,
	candidate_id: opaqueId,
	judgment_id: opaqueId,
	review_ids: sortedUnique(opaqueId),
	source_digest: digest,
	base_commit: sha,
	steps: z.array(permitStep).min(1).max(64).refine(orderedSteps),
	r2_acceptance_criteria_digest: digest,
	tested_tree_digest: digest,
	covered_inputs: sortedUnique(path).refine((paths) => paths.length > 0),
	route: boundedSlug,
	profile_id: boundedSlug,
	operation: boundedSlug,
	topology: boundedSlug,
	platform: boundedSlug,
	os_version: boundedSlug,
	node_runtime: boundedSlug,
	pins: z.strictObject({
		wrapper_sha256: digest,
		runner_digest: digest,
		gate_digest: digest,
		instrumentation_digest: digest,
	}),
	collection: z.strictObject({
		trial_project_id: opaqueId,
		task_id: opaqueId,
		scope_before_read: z.literal(true),
	}),
	auth_mode: boundedSlug,
	billing_principal_id: opaqueId,
	currency,
	permitted_endpoints: z.strictObject({
		b0: sortedUnique(endpoint),
		r3: sortedUnique(endpoint),
	}),
	model: boundedSlug,
	effort: boundedSlug,
	standing_policy_id: opaqueId.nullable(),
	standing_policy_digest: digest.nullable(),
	not_after: utc,
	credentialed_trial: credentialedTrial.optional(),
}).refine((manifest) =>
	(manifest.standing_policy_id === null) ===
		(manifest.standing_policy_digest === null)
).refine(trialMatchesManifest);

export function canonicalJson(value) {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		return `{${
			Object.keys(value).sort().map((key) =>
				`${JSON.stringify(key)}:${canonicalJson(value[key])}`
			).join(",")
		}}`;
	}
	return JSON.stringify(value);
}

export const hashRecord = (value) =>
	createHash("sha256").update(`${canonicalJson(value)}\n`).digest("hex");
export const computeScopeDigest = (manifest) =>
	hashRecord(permitManifestSchema.parse(manifest));

const amount = z.string().regex(/^(?:0|[1-9][0-9]{0,9})(?:\.[0-9]{1,6})?$/u)
	.transform((value) => {
		const [dollars, fraction = ""] = value.split(".");
		return Number(`${dollars}${fraction.padEnd(6, "0")}`);
	}).pipe(micros);
const reason = z.enum(["scope", "cost", "timing", "evidence", "other"]);
const commandArgs = {
	approve: z.tuple([opaqueId, digest, nonce]),
	deny: z.tuple([opaqueId, nonce, reason]),
	hold: z.tuple([opaqueId, nonce]),
	done: z.tuple([opaqueId, nonce]),
	mtd: z.tuple([opaqueId, nonce, opaqueId, amount, currency, utc]),
	"revoke-policy": z.tuple([opaqueId]),
};
const secretShape =
	/(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{12,}|AKIA[A-Z0-9]{16})|\b(?:bearer[ \t]+\S{12,}|(?:api[_ -]?key|client[_ -]?secret|password|token)[ \t]*[:=][ \t]*\S{8,}))/iu;

export function parseHumanCommand(body) {
	const secret = typeof body === "string" && secretShape.test(body);
	const ignored = { kind: "ignored", secret_incident_detected: secret };
	if (
		typeof body !== "string" || secret || body.length > 512 ||
		/[^\x20-\x7e]/u.test(body)
	) return ignored;
	const [verb, ...words] = body.split(" ");
	if (!verb.startsWith("/")) return ignored;
	const kind = verb.slice(1);
	if (!Object.hasOwn(commandArgs, kind)) return ignored;
	const parsed = commandArgs[kind].safeParse(words);
	return parsed.success ? { kind, args: parsed.data } : ignored;
}

export const laneStateSchema = z.enum([
	"idle",
	"detected",
	"reconciled",
	"judged",
	"fix_in_progress",
	"fix_reviewed",
	"local_gates_passed",
	"awaiting_version_card",
	"b0_acquired",
	"r2_passed",
	"r2_evidence_reviewed",
	"r3_passed",
	"r3_evidence_reviewed",
	"closed_evidence_only",
	"closed_branch_evidence",
	"escalated",
	"blocked",
	"failed",
	"quarantined",
	"denied",
	"expired",
]);
const contractCounts = z.strictObject({
	unchanged: count,
	changed: count,
	unknown: count,
});
const releaseMetadata = z.strictObject({
	kind: z.literal("untrusted_release_metadata"),
	version,
	candidate_id: opaqueId,
	contract_counts: contractCounts,
});

export function sanitizeUntrustedReleaseText(input) {
	if (!input || typeof input !== "object") return null;
	const { version, candidate_id, contract_counts } = input;
	const parsed = releaseMetadata.safeParse({
		kind: "untrusted_release_metadata",
		version,
		candidate_id,
		contract_counts,
	});
	if (
		!parsed.success || secretShape.test(parsed.data.version) ||
		secretShape.test(parsed.data.candidate_id)
	) return null;
	return parsed.data;
}

export const modelContextSchema = z.strictObject({
	projection: z.literal("model_context"),
	lane: laneSchema,
	generation: numericId,
	state: laneStateSchema,
	candidate_id: opaqueId.nullable(),
	source_digest: digest.nullable(),
	pending: z.strictObject({
		kind: z.enum(["fix", "review", "B0", "R2", "R3"]),
		claim_id: opaqueId.nullable(),
	}).nullable(),
	untrusted_release_metadata: releaseMetadata.nullable(),
});

export function projectModelContext(
	{ lane, generation, state, candidate_id, source_digest, pending, release },
) {
	return modelContextSchema.parse({
		projection: "model_context",
		lane,
		generation,
		state,
		candidate_id,
		source_digest,
		pending,
		untrusted_release_metadata: sanitizeUntrustedReleaseText(release),
	});
}

const cardProjection = z.strictObject({
	card_id: opaqueId,
	scope_digest: digest,
	nonce,
	product: laneSchema,
	generation: numericId,
	total_max_usd_micros: micros,
	not_after: utc,
});
const renderCard = (c) =>
	`Permit ${c.card_id}\nLane ${c.product} generation ${c.generation}\nScope ${c.scope_digest}\nMaximum USD micros ${c.total_max_usd_micros}\nExpires ${c.not_after}\n/approve ${c.card_id} ${c.scope_digest} ${c.nonce}\n`;
export const opsCardProjectionSchema = cardProjection.extend({
	projection: z.literal("ops_card"),
	bytes: z.string().max(768).regex(/^[\x20-\x7e\n]+$/u),
}).refine((card) => card.bytes === renderCard(card));

export function projectOpsCard(input) {
	const manifest = permitManifestSchema.parse(input);
	const { card_id, nonce, product, generation, not_after, steps } = manifest;
	const card = cardProjection.parse({
		card_id,
		nonce,
		product,
		generation,
		not_after,
		scope_digest: computeScopeDigest(manifest),
		total_max_usd_micros:
			manifest.credentialed_trial?.card_approved_limit_micros ??
				steps.reduce(
					(sum, step) =>
						sum + step.count * step.limits.max_usd_micros,
					0,
				),
	});
	return opsCardProjectionSchema.parse({
		...card,
		projection: "ops_card",
		bytes: renderCard(card),
	});
}

export const localPrivateProjectionSchema = z.strictObject({
	projection: z.literal("local_private"),
	lane: laneSchema,
	generation: numericId,
	tested_tree_digest: digest,
	evidence_digests: sortedUnique(digest),
	historical: z.boolean(),
});
export const publicDeliveryProjectionSchema = z.strictObject({
	projection: z.literal("public_delivery"),
	lane: laneSchema,
	generation: numericId,
	tested_tree_digest: digest,
	verdict: z.literal("local_proposal_only"),
	checks_passed: count,
});

export function deriveImplChange(
	{ tested_tree_digest, main_base_tree_digest, requested_state },
) {
	const tested = digest.parse(tested_tree_digest);
	const main = digest.parse(main_base_tree_digest);
	const impl_change = tested !== main;
	if (requested_state === "closed_evidence_only" && impl_change) {
		return {
			ok: false,
			reason: "impl_change_requires_delivery",
			impl_change,
		};
	}
	return { ok: true, impl_change };
}
