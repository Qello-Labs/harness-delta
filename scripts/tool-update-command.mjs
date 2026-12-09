import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const localFailureCodes = [
	"invalid_arguments",
	"invalid_record",
	"invalid_baseline",
	"record_too_large",
	"record_conflict",
	"record_read_failed",
	"record_write_failed",
	"unsafe_output",
	"source_snapshot_unavailable",
	"source_scope_changed",
	"source_drift",
	"internal_error",
];
const assessmentFailureCodes = [
	"baseline_ahead",
	"observation_mismatch",
	"discovery_incomplete",
	"invalid_review",
	"review_conflict",
	"review_commit_conflict",
	"difference_identity_mismatch",
	"difference_judgment_conflict",
];
const scheduledFailureCodes = [
	...localFailureCodes,
	"quota_exceeded",
	"concurrent_run_active",
	"anchor_integrity_failed",
	"anchor_pending",
];
const verifyFailureCodes = [
	"anchor_integrity_failed",
	"unsafe_output",
	"invalid_arguments",
	"internal_error",
];
const anchorCommand = (subcommand) =>
	subcommand === "transition-to-anchored" || subcommand === "sync-anchors";

function scheduledProjection(z, exit, id, heads) {
	const fields = {
		lane: z.enum(["codex", "claude_code"]),
		seq: z.int().positive(),
		event_hash: id,
		period_key: z.iso.date(),
		observation_id: id,
		heads,
		observations_pruned: z.int().nonnegative(),
	};
	const success = (event_kind, wake) =>
		exit(
			0,
			z.strictObject({
				...fields,
				status: z.literal("metadata_reconciled"),
				event_kind: z.literal(event_kind),
				wake: z.literal(wake),
				candidate_id: id,
			}),
		);
	return z.union([
		success("candidate_detected", true),
		success("discovery_deduplicated", false),
		exit(
			2,
			z.strictObject({
				...fields,
				status: z.enum([
					"release_mismatch",
					"discovery_incomplete",
					"metadata_conflict",
				]),
				event_kind: z.literal("discovery_failed"),
				wake: z.literal(false),
				candidate_id: z.null(),
			}),
		),
		exit(2, z.strictObject({ status: z.enum(scheduledFailureCodes) })),
	]);
}

async function projectOpsResult(subcommand, result, z, exit, id) {
	const { opsFailureCodes, opsIdSchema, opsTimestampSchema } = await import(
		"./tool-update/ops-notification.mjs"
	);
	const positiveId = z.int().positive();
	const destination = { repository_id: positiveId, issue_id: positiveId };
	const failure = exit(
		2,
		z.strictObject({ status: z.enum(opsFailureCodes) }),
	);
	if (subcommand === "notify-ops") {
		return z.union([
			exit(
				0,
				z.strictObject({
					...destination,
					status: z.literal("notification_delivered"),
					kind: z.enum(["discovery_notice", "delivery_test_task"]),
					target_id: opsIdSchema,
					comment_id: positiveId,
					body_sha256: id,
				}),
			),
			failure,
		]).parse(result);
	}
	const confirmation = {
		...destination,
		task_id: opsIdSchema,
		secret_incident_detected: z.boolean(),
	};
	return z.union([
		exit(
			0,
			z.strictObject({
				...confirmation,
				status: z.literal("delivery_confirmed"),
				comment_id: positiveId,
				confirmed_at: opsTimestampSchema,
			}),
		),
		exit(
			2,
			z.strictObject({
				...confirmation,
				status: z.literal("delivery_pending"),
				comment_id: z.null(),
				confirmed_at: z.null(),
			}),
		),
		failure,
	]).parse(result);
}

async function projectAnchorResult(subcommand, result, z, exit, id) {
	const { anchoredFailureCodes } = await import(
		"./tool-update/anchored-ops.mjs"
	);
	const head = z.strictObject({ seq: z.int().nonnegative(), head_hash: id });
	const positiveId = z.int().positive();
	const count = z.int().nonnegative();
	const lanes = z.strictObject({ codex: head, claude_code: head });
	const anchored = {
		anchoring_mode: z.literal("anchored"),
		repository_id: positiveId,
		issue_id: positiveId,
		anchor_author_id: positiveId,
		pending_count: count,
		lanes,
		secret_incident_detected: z.boolean(),
	};
	const failure = exit(
		2,
		z.strictObject({ status: z.enum(anchoredFailureCodes) }),
	);
	if (subcommand === "verify-event-log") {
		return z.union([
			failure,
			exit(
				0,
				z.strictObject({
					status: z.literal("event_log_verified"),
					anchoring_mode: z.literal("local"),
					lanes,
				}),
			),
			exit(
				0,
				z.strictObject({
					status: z.literal("event_log_verified"),
					...anchored,
					acknowledged_count: count,
				}),
			),
		]).parse(result);
	}
	const status = subcommand === "sync-anchors"
		? "anchors_synchronized"
		: "anchored_transition_complete";
	return z.union([
		failure,
		exit(
			0,
			z.strictObject({
				status: z.literal(status),
				...anchored,
				anchors_published: count,
				anchors_acknowledged: count,
			}),
		),
	]).parse(result);
}

async function projectResult(subcommand, result) {
	const { z } = await import("zod");
	const id = z.string().length(64).regex(/^[a-f0-9]{64}$/);
	const version = z.string().max(29).regex(
		/^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})(?![\s\S])/,
	).nullable();
	const heads = z.strictObject({
		github: version,
		npm_latest: version,
		npm_stable: version,
	});
	const exit = (code, output) =>
		z.strictObject({ exitCode: z.literal(code), output });
	if (subcommand === "notify-ops" || subcommand === "confirm-ops-test") {
		return await projectOpsResult(subcommand, result, z, exit, id);
	}
	if (subcommand === "scheduled-discover") {
		return scheduledProjection(z, exit, id, heads).parse(result);
	}
	if (subcommand === "verify-event-log" || anchorCommand(subcommand)) {
		return await projectAnchorResult(subcommand, result, z, exit, id);
	}
	if (subcommand === "discover") {
		return z.union([
			exit(
				0,
				z.strictObject({
					status: z.literal("metadata_reconciled"),
					candidate_id: id,
					observation_id: id,
					heads,
				}),
			),
			exit(
				2,
				z.strictObject({
					status: z.enum([
						"release_mismatch",
						"discovery_incomplete",
						"metadata_conflict",
					]),
					candidate_id: z.null(),
					observation_id: id,
					heads,
				}),
			),
			exit(2, z.strictObject({ status: z.enum(localFailureCodes) })),
		]).parse(result);
	}
	return z.union([
		exit(
			0,
			z.strictObject({
				status: z.literal("assessment_created"),
				assessment_id: id,
			}),
		),
		exit(
			2,
			z.strictObject({
				status: z.enum([
					...localFailureCodes,
					...assessmentFailureCodes,
				]),
			}),
		),
	]).parse(result);
}

async function verifyCommand(args) {
	const { ToolUpdateError } = await import("./tool-update/manifest.mjs");
	const { parseEventLogArgs } = await import(
		"./tool-update/scheduled-discovery.mjs"
	);
	const { verifyLocalEventLog } = await import("./tool-update/event-log.mjs");
	try {
		const lanes = verifyLocalEventLog(parseEventLogArgs(args));
		return {
			exitCode: 0,
			output: {
				status: "event_log_verified",
				anchoring_mode: "local",
				lanes,
			},
		};
	} catch (error) {
		const status = error instanceof ToolUpdateError &&
				verifyFailureCodes.includes(error.code)
			? error.code
			: "internal_error";
		return { exitCode: 2, output: { status } };
	}
}

async function runAllowed(subcommand, args, options) {
	const { fetchImpl, now, root, token, toolUpdateRunner } = options;
	const runnerOptions = { fetchImpl, now, root };
	if (toolUpdateRunner) {
		return await toolUpdateRunner([subcommand, ...args], runnerOptions);
	}
	if (subcommand === "scheduled-discover") {
		const { runScheduledDiscovery } = await import(
			"./tool-update/scheduled-discovery.mjs"
		);
		return await runScheduledDiscovery(args, runnerOptions);
	}
	if (
		anchorCommand(subcommand) ||
		(subcommand === "verify-event-log" && args.includes("--destination"))
	) {
		const { runAnchoredCommand } = await import(
			"./tool-update/anchored-ops.mjs"
		);
		return await runAnchoredCommand(subcommand, args, options);
	}
	if (subcommand === "verify-event-log") return await verifyCommand(args);
	if (subcommand === "notify-ops" || subcommand === "confirm-ops-test") {
		const { runOpsCommand } = await import(
			"./tool-update/ops-notification.mjs"
		);
		return await runOpsCommand(subcommand, args, { fetchImpl, token });
	}
	const { runToolUpdate } = await import("./tool-update.mjs");
	return await runToolUpdate([subcommand, ...args], runnerOptions);
}

export async function runToolUpdateCommand(argv, options = {}) {
	try {
		const nodeMajor = options.nodeMajor ??
			Number(process.versions.node.split(".")[0]);
		if (nodeMajor !== 24 && nodeMajor !== 26) {
			return { exitCode: 2, output: { status: "unsupported_node" } };
		}
		const subcommand = argv[0];
		if (
			![
				"discover",
				"assess",
				"scheduled-discover",
				"verify-event-log",
				"notify-ops",
				"confirm-ops-test",
				"transition-to-anchored",
				"sync-anchors",
			]
				.includes(subcommand)
		) {
			return { exitCode: 2, output: { status: "invalid_arguments" } };
		}

		return await projectResult(
			subcommand,
			await runAllowed(subcommand, argv.slice(1), options),
		);
	} catch {
		return { exitCode: 2, output: { status: "internal_error" } };
	}
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
	const { exitCode, output } = await runToolUpdateCommand(
		process.argv.slice(2),
	);
	process.stdout.write(`${JSON.stringify(output)}\n`);
	process.exitCode = exitCode;
}
