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

export async function runToolUpdateCommand(argv, options = {}) {
	try {
		const nodeMajor = options.nodeMajor ??
			Number(process.versions.node.split(".")[0]);
		if (nodeMajor !== 24 && nodeMajor !== 26) {
			return { exitCode: 2, output: { status: "unsupported_node" } };
		}
		const subcommand = argv[0];
		if (subcommand !== "discover" && subcommand !== "assess") {
			return { exitCode: 2, output: { status: "invalid_arguments" } };
		}

		const { fetchImpl, now, root, toolUpdateRunner } = options;
		const runner = toolUpdateRunner ??
			(await import("./tool-update.mjs")).runToolUpdate;
		return await projectResult(
			subcommand,
			await runner([subcommand, ...argv.slice(1)], {
				fetchImpl,
				now,
				root,
			}),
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
