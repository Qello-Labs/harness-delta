import { lstat, readdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { validateBaselineForSource } from "./assessment.mjs";
import { candidateSchema, discover, observationSchema } from "./discovery.mjs";
import {
	checkLocalPath,
	localPathContains,
	validateOperationalEventPaths,
	withOperationalEventLog,
} from "./event-log.mjs";
import {
	baselineSchema,
	fail,
	loadRecord,
	parseBaseline,
	publishRecord,
	ToolUpdateError,
} from "./manifest.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const productSchema = z.enum(["codex", "claude_code"]);
const retention = z.int().min(1).max(3650).default(30);
const pathArg = z.string().min(1).refine((value) => !value.includes("\0"));
const stateArgs = { stateDb: pathArg, anchorFile: pathArg };
const eventLogArgs = z.strictObject(stateArgs);
const scheduledArgs = z.strictObject({
	...stateArgs,
	anchorFile: pathArg.optional(),
	product: productSchema,
	out: pathArg,
	baseline: pathArg.optional(),
	retainObservations: z.string().regex(/^(?:[1-9][0-9]{0,3})(?![\s\S])/)
		.transform(Number).optional().pipe(retention),
});
const flagNames = new Map([
	["--state-db", "stateDb"],
	["--anchor-file", "anchorFile"],
	["--product", "product"],
	["--out", "out"],
	["--baseline", "baseline"],
	["--retain-observations", "retainObservations"],
]);
const errors = new Set([
	"invalid_arguments",
	"unsafe_output",
	"invalid_baseline",
	"invalid_record",
	"record_too_large",
	"record_conflict",
	"record_read_failed",
	"record_write_failed",
	"source_snapshot_unavailable",
	"source_scope_changed",
	"source_drift",
	"anchor_integrity_failed",
	"anchor_pending",
	"concurrent_run_active",
	"quota_exceeded",
]);

function parseFlags(args, schema) {
	const values = new Map();
	for (let i = 0; i < args.length; i += 2) {
		const option = flagNames.get(args[i]);
		const value = args[i + 1];
		if (
			!option || values.has(option) || typeof value !== "string" ||
			value.startsWith("--")
		) fail("invalid_arguments");
		values.set(option, value);
	}
	const result = schema.safeParse(Object.fromEntries(values));
	if (!result.success) fail("invalid_arguments");
	return result.data;
}

export function parseEventLogArgs(args) {
	return parseFlags(args, eventLogArgs);
}

function validateOutputs(out, { stateDb, anchorFile }) {
	const states = [
		stateDb,
		`${stateDb}.lock`,
		`${stateDb}-wal`,
		`${stateDb}-shm`,
		`${stateDb}-journal`,
		...(anchorFile === undefined ? [] : [anchorFile]),
	];
	if (states.some((path) => localPathContains(path, out))) {
		fail("unsafe_output");
	}
	for (
		const directory of [
			out,
			join(out, "candidates"),
			join(out, "observations"),
		]
	) {
		checkLocalPath(directory, "directory");
		if (
			directory !== out &&
			states.some((path) => localPathContains(directory, path))
		) fail("unsafe_output");
	}
}

async function loadBaseline(path, sourceRoot) {
	let baseline;
	try {
		baseline = parseBaseline(await loadRecord(path, baselineSchema));
	} catch (error) {
		if (
			error instanceof ToolUpdateError && error.code === "invalid_record"
		) fail("invalid_baseline");
		throw error;
	}
	await validateBaselineForSource(baseline, sourceRoot);
	return baseline;
}

async function observationTime(path) {
	try {
		return (await loadRecord(path, observationSchema)).checked_at;
	} catch (error) {
		if (
			error instanceof ToolUpdateError &&
			[
				"invalid_record",
				"record_read_failed",
				"record_conflict",
				"record_too_large",
			].includes(error.code)
		) return null;
		throw error;
	}
}

async function pruneObservations(out, keep, protectedIds) {
	const directory = join(out, "observations");
	checkLocalPath(directory, "directory");
	const entries = await readdir(directory, { withFileTypes: true });
	const observations = [];
	for (const entry of entries) {
		if (
			!entry.isFile() || !/^[a-f0-9]{64}\.json(?![\s\S])/.test(entry.name)
		) continue;
		const checkedAt = await observationTime(join(directory, entry.name));
		if (checkedAt !== null) {
			observations.push({ ...entry, at: Date.parse(checkedAt) });
		}
	}
	observations.sort((a, b) =>
		b.at - a.at || b.name.localeCompare(a.name, "en")
	);
	let pruned = 0;
	for (const { name } of observations.slice(keep)) {
		if (protectedIds.has(name.slice(0, 64))) continue;
		const path = join(directory, name);
		checkLocalPath(directory, "directory");
		if (!(await lstat(path, { throwIfNoEntry: false }))?.isFile()) continue;
		await unlink(path);
		pruned++;
	}
	return pruned;
}

async function recordDiscovery(log, discovery, context) {
	const { out, product, occurredAt, periodKey, retainObservations } = context;
	const { candidate, observation } = discovery;
	const scope = {
		lane: product,
		period_key: periodKey,
		occurred_at: occurredAt,
	};
	let observationId = null;
	let candidateId = null;
	try {
		observationId = await publishRecord(
			out,
			observation,
			observationSchema,
		);
		if (candidate) {
			candidateId = await publishRecord(out, candidate, candidateSchema);
		}
	} catch (error) {
		log.append({
			...scope,
			event_kind: "discovery_failed",
			candidate_id: null,
			observation_id: observationId,
			result_status: observation.result === "metadata_reconciled"
				? "discovery_incomplete"
				: observation.result,
		});
		if (error instanceof ToolUpdateError) throw error;
		fail("record_write_failed");
	}
	const eventKind = !candidateId
		? "discovery_failed"
		: log.hasCandidate(product, candidateId)
		? "discovery_deduplicated"
		: "candidate_detected";
	const event = log.append({
		...scope,
		event_kind: eventKind,
		candidate_id: candidateId,
		observation_id: observationId,
		result_status: observation.result,
	});
	let pruned;
	try {
		const protectedIds = log.protectedObservations();
		protectedIds.add(observationId);
		pruned = await pruneObservations(out, retainObservations, protectedIds);
	} catch {
		// Retention must not hide the anchored result or consume its only wake.
		pruned = 0;
	}
	return {
		exitCode: candidate ? 0 : 2,
		output: {
			status: observation.result,
			event_kind: event.event_kind,
			wake: event.event_kind === "candidate_detected",
			lane: event.lane,
			seq: event.seq,
			event_hash: event.event_hash,
			period_key: event.period_key,
			candidate_id: event.candidate_id,
			observation_id: event.observation_id,
			heads: observation.heads,
			observations_pruned: pruned,
		},
	};
}

export async function runScheduledDiscovery(args, options = {}) {
	try {
		const flags = parseFlags(args, scheduledArgs);
		const paths = validateOperationalEventPaths(flags);
		const out = resolve(flags.out);
		validateOutputs(out, paths);
		const {
			now = () => new Date().toISOString(),
			fetchImpl,
			failAnchorWriteForTest,
		} = options;
		let baseline = null;
		return await withOperationalEventLog({
			...paths,
			async beforeVerify() {
				if (flags.baseline) {
					baseline = await loadBaseline(
						flags.baseline,
						options.root ?? root,
					);
				}
			},
		}, async (log) => {
			const occurredAt = z.iso.datetime().parse(now());
			const periodKey = occurredAt.slice(0, 10);
			if (log.hasPeriod(flags.product, periodKey)) fail("quota_exceeded");
			const discovery = await discover(flags.product, {
				fetchImpl,
				now,
				baseline,
			});
			return await recordDiscovery(log, discovery, {
				...flags,
				out,
				occurredAt,
				periodKey,
			});
		}, failAnchorWriteForTest);
	} catch (error) {
		return {
			exitCode: 2,
			output: {
				status:
					error instanceof ToolUpdateError && errors.has(error.code)
						? error.code
						: "internal_error",
			},
		};
	}
}

const xmlPath = pathArg.refine((value) =>
	isAbsolute(value) && !/[\p{Cc}\p{Cs}\u2028\u2029\uFFFE\uFFFF]/u.test(value)
);
const plistOptions = z.strictObject({
	label: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,254}(?![\s\S])/),
	product: productSchema,
	nodePath: xmlPath,
	repoRoot: xmlPath,
	outDir: xmlPath,
	stateDb: xmlPath,
	anchorFile: xmlPath.optional(),
	standardOutPath: xmlPath,
	standardErrorPath: xmlPath,
	baselinePath: xmlPath.optional(),
	hour: z.int().min(0).max(23).default(9),
	minute: z.int().min(0).max(59).default(0),
	retainObservations: retention,
});
const escapes = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&apos;",
};
const xmlString = (value) =>
	`<string>${value.replace(/[&<>"']/g, (char) => escapes[char])}</string>`;

function validateLaunchdLogPaths(options, entryPath) {
	const stdout = resolve(options.standardOutPath);
	const stderr = resolve(options.standardErrorPath);
	const reserved = [
		dirname(resolve(options.stateDb)),
		resolve(options.outDir),
		resolve(options.nodePath),
		entryPath,
	];
	if (options.anchorFile !== undefined) {
		reserved.push(resolve(options.anchorFile));
	}
	if (options.baselinePath) reserved.push(resolve(options.baselinePath));
	const overlaps = (a, b) =>
		localPathContains(a, b) || localPathContains(b, a);
	if (
		overlaps(stdout, stderr) ||
		reserved.some((path) =>
			overlaps(path, stdout) || overlaps(path, stderr)
		)
	) fail("invalid_arguments");
}

export function renderLaunchdPlist(options) {
	const result = plistOptions.safeParse(options);
	if (!result.success) fail("invalid_arguments");
	const {
		label,
		product,
		nodePath,
		repoRoot,
		outDir,
		stateDb,
		anchorFile,
		standardOutPath,
		standardErrorPath,
		baselinePath,
		hour,
		minute,
		retainObservations,
	} = result.data;
	const entryPath = join(repoRoot, "scripts/tool-update-command.mjs");
	validateLaunchdLogPaths(result.data, entryPath);
	const args = [
		nodePath,
		entryPath,
		"scheduled-discover",
		"--product",
		product,
		"--out",
		outDir,
		"--state-db",
		stateDb,
	];
	if (anchorFile !== undefined) args.push("--anchor-file", anchorFile);
	args.push("--retain-observations", String(retainObservations));
	if (baselinePath) args.push("--baseline", baselinePath);
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${xmlString(label)}
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    ${xmlString(arg)}`).join("\n")}
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>${hour}</integer>
    <key>Minute</key><integer>${minute}</integer>
  </dict>
  <key>RunAtLoad</key><false/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key>
  ${xmlString(standardOutPath)}
  <key>StandardErrorPath</key>
  ${xmlString(standardErrorPath)}
</dict>
</plist>
`;
}
