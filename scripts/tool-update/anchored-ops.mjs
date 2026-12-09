// allow: SIZE_OK — operational anchor transport and reconciliation share this trust boundary.
import { z } from "zod";
import {
	acknowledgeAnchors,
	anchorFields,
	anchorStops,
	pinnedIdentity,
	reconcileRemote,
} from "./anchored-store.mjs";
import {
	inspectAnchoredStore,
	inspectTransitionSource,
	readAnchoredStore,
	requireRunningStore,
	sealTransitionAnchor,
	upgradeEventLog,
	validateStateDbPath,
	validateTransitionPaths,
	withEventLogLock,
	withEventLogWriter,
} from "./event-log.mjs";
import { digest, fail, ToolUpdateError } from "./manifest.mjs";
import {
	nextCommentPage,
	opsDestinationSchema,
	opsFailureCodes,
	opsTimestampSchema,
	readInput,
	secretPattern,
	validateOpsToken,
	withOpsGitHubClient,
} from "./ops-notification.mjs";

export const anchoredOpsDestinationSchema = opsDestinationSchema.omit({
	kind: true,
	require_private: true,
}).extend({ anchor_author_id: z.int().positive() });
const anchorPayload = z.strictObject(anchorFields);
const anchorPattern =
	/^\[event anchor\] lane (codex|claude_code) \| seq ([1-9][0-9]*) \| head ([0-9a-f]{64}) \| key ([0-9a-f]{64})(?![\s\S])/;

export function parseEventAnchorComment(body) {
	if (
		typeof body !== "string" || body.length > 256 ||
		!/^[\x20-\x7e]+(?![\s\S])/.test(body)
	) return null;
	const match = anchorPattern.exec(body);
	if (!match) return null;
	const parsed = anchorPayload.safeParse({
		lane: match[1],
		seq: Number(match[2]),
		head_digest: match[3],
		idempotency_key: match[4],
	});
	return parsed.success ? parsed.data : null;
}

export function renderEventAnchorBytes(payload) {
	const parsed = anchorPayload.safeParse(payload);
	if (!parsed.success) fail("projection_rejected");
	const { lane, seq, head_digest, idempotency_key } = parsed.data;
	const bytes =
		`[event anchor] lane ${lane} | seq ${seq} | head ${head_digest} | key ${idempotency_key}`;
	if (!parseEventAnchorComment(bytes)) fail("projection_rejected");
	return bytes;
}

function parseDestination(value) {
	const checked = anchoredOpsDestinationSchema.safeParse(value);
	if (!checked.success) fail("invalid_destination");
	return checked.data;
}

function clock(options) {
	const now = options.now?.() ?? new Date().toISOString();
	if (!opsTimestampSchema.safeParse(now).success) fail("delivery_failed");
	return now;
}

function checkTrustedTime(header, now) {
	const date = new Date(header ?? "");
	if (!Number.isFinite(date.getTime()) || date.toUTCString() !== header) {
		fail("delivery_failed");
	}
	if (Math.abs(Date.parse(now) - date.getTime()) > 60_000) {
		fail("clock_skew_exceeded");
	}
}

function readTokenFor(options) {
	return validateOpsToken(
		options.readToken ?? process.env.HARNESS_DELTA_OPS_READ_TOKEN,
	);
}

function writeTokenFor(options, readToken) {
	const token = validateOpsToken(
		options.writeToken ?? process.env.HARNESS_DELTA_OPS_WRITE_TOKEN,
	);
	if (token === readToken) fail("auth_token_invalid");
	return token;
}

function pathsFor(destination) {
	const repo =
		`/repos/${destination.repository_owner}/${destination.repository_name}`;
	const issue = `${repo}/issues/${destination.issue_number}`;
	return { repo, issue, comments: `${issue}/comments` };
}

async function verifyDestination(get, paths, destination) {
	const { value: repo } = await get(paths.repo);
	if (repo?.private !== true || repo.visibility !== "private") {
		fail("destination_not_private");
	}
	if (
		repo.id !== destination.repository_id || repo.archived !== false ||
		repo.full_name !==
			`${destination.repository_owner}/${destination.repository_name}` ||
		(Object.hasOwn(repo, "owner") &&
			repo.owner?.login !== destination.repository_owner) ||
		(Object.hasOwn(repo, "name") &&
			repo.name !== destination.repository_name)
	) fail("destination_drift");
	const { value: issue } = await get(paths.issue);
	if (
		issue?.id !== destination.issue_id ||
		issue.number !== destination.issue_number ||
		issue.state !== "open" || Object.hasOwn(issue, "pull_request")
	) fail("destination_drift");
}

function pinnedAnchor(comment, destination) {
	if (
		comment?.user?.id !== destination.anchor_author_id ||
		comment.user.type !== "Bot" ||
		comment.created_at !== comment.updated_at ||
		!opsTimestampSchema.safeParse(comment.created_at).success ||
		Object.hasOwn(comment, "lastEditedAt") ||
		Object.hasOwn(comment, "last_edited_at") ||
		!Number.isSafeInteger(comment.id) || comment.id <= 0
	) return null;
	const anchor = parseEventAnchorComment(comment.body);
	return anchor && { ...anchor, remote_comment_id: comment.id };
}

async function scanAnchors(get, path, { destination, readToken }) {
	const anchors = [];
	const seen = new Set();
	let incident = false;
	let budget = 16 * 1024 * 1024;
	let page = "1";
	while (page !== null) {
		if (seen.has(page) || seen.size >= 10 || budget <= 0) {
			fail("delivery_failed");
		}
		seen.add(page);
		const query = page === "1"
			? "per_page=100"
			: `per_page=100&page=${page}`;
		const { value, size, link } = await get(`${path}?${query}`, {
			budget,
			readLink: true,
		});
		if (!Array.isArray(value) || value.length > 100) {
			fail("delivery_failed");
		}
		budget -= size;
		for (const comment of value) {
			const body = comment?.body;
			if (
				typeof body === "string" && (secretPattern.test(body) ||
					(readToken.length >= 16 && body.includes(readToken)))
			) incident = true;
			const anchor = pinnedAnchor(comment, destination);
			if (anchor) anchors.push(anchor);
		}
		page = nextCommentPage(link, path, destination);
	}
	return { anchors, incident };
}

function anchorPolicy(destination, options) {
	const readToken = readTokenFor(options);
	const paths = pathsFor(destination);
	return {
		snapshot: () =>
			withOpsGitHubClient(readToken, options, async (request) => {
				const get = async (path, { budget, readLink } = {}) => {
					const payload = await request(path, {
						budget,
						readLink,
						readDate: true,
					});
					checkTrustedTime(payload.date, clock(options));
					return payload;
				};
				await verifyDestination(get, paths, destination);
				return await scanAnchors(get, paths.comments, {
					destination,
					readToken,
				});
			}),
		delivery() {
			const token = writeTokenFor(options, readToken);
			return async ({ lane, seq, head_digest, idempotency_key }) => {
				const body = renderEventAnchorBytes({
					lane,
					seq,
					head_digest,
					idempotency_key,
				});
				if (body.includes(token) || body.includes(readToken)) {
					fail("projection_rejected");
				}
				await withOpsGitHubClient(
					token,
					options,
					(request) => request(paths.comments, { body: { body } }),
				);
			};
		},
	};
}

function anchoredFields(store, incident) {
	return {
		anchoring_mode: "anchored",
		...store.pin,
		pending_count: store.pending.length,
		lanes: store.heads,
		secret_incident_detected: incident,
	};
}

export async function verifyAnchoredEventLog(input, options = {}) {
	const paths = { stateDb: validateStateDbPath(input.stateDb) };
	const destination = parseDestination(input.destination);
	const store = inspectAnchoredStore(paths, destination);
	requireRunningStore(store, true);
	const { anchors, incident } = await anchorPolicy(destination, options)
		.snapshot();
	store.unchanged();
	const result = reconcileRemote(store, store.pin, anchors);
	if (result.stop) fail(result.stop);
	return {
		status: "event_log_verified",
		...anchoredFields(store, incident),
		acknowledged_count: store.receipts.length,
	};
}

function applyReconciliation(db, store, snapshot, options) {
	const result = reconcileRemote(store, store.pin, snapshot.anchors);
	if (result.stop) {
		db.prepare(
			"UPDATE store_meta SET stopped_reason = ? WHERE stopped_reason IS NULL",
		).run(result.stop);
		fail(result.stop);
	}
	if (result.acknowledge.length) {
		acknowledgeAnchors(db, result.acknowledge, store.pin, clock(options));
	}
	return readAnchoredStore(db, store.pin);
}

async function publishPending(db, input, options) {
	const { policy, publish, initial } = input;
	let incident = initial.incident;
	let store = applyReconciliation(db, input.store, initial, options);
	let published = 0;
	while (store.pending.length) {
		const before = await policy.snapshot();
		incident ||= before.incident;
		store = applyReconciliation(db, store, before, options);
		const next = store.pending[0];
		if (!next) break;
		if (options.failBeforePublish) fail("delivery_failed");
		await publish(next);
		published++;
		if (options.failAfterPublishBeforeAck) fail("delivery_failed");
		const after = await policy.snapshot();
		incident ||= after.incident;
		store = applyReconciliation(db, store, after, options);
		if (store.pending.some((row) => row.anchor_id === next.anchor_id)) {
			fail("delivery_failed");
		}
	}
	return {
		...anchoredFields(store, incident),
		anchors_published: published,
		anchors_acknowledged: store.receipts.length,
	};
}

export async function syncAnchors(input, options = {}) {
	const paths = { stateDb: validateStateDbPath(input.stateDb) };
	const destination = parseDestination(input.destination);
	const fields = await withEventLogLock(paths.stateDb, async () => {
		const store = inspectAnchoredStore(paths, destination);
		requireRunningStore(store, true);
		const policy = anchorPolicy(destination, options);
		const initial = await policy.snapshot();
		store.unchanged();
		const result = reconcileRemote(store, store.pin, initial.anchors);
		if (!store.pending.length && !result.stop) {
			return {
				...anchoredFields(store, initial.incident),
				anchors_published: 0,
				anchors_acknowledged: store.receipts.length,
			};
		}
		return await withEventLogWriter(paths.stateDb, async (db) => {
			const current = readAnchoredStore(db, destination);
			requireRunningStore(current, true);
			return await publishPending(db, {
				policy,
				publish: (row) => policy.delivery()(row),
				store: current,
				initial,
			}, options);
		});
	});
	return { status: "anchors_synchronized", ...fields };
}

export async function transitionToAnchoredMode(input, options = {}) {
	const paths = validateTransitionPaths(input);
	const destination = parseDestination(input.destination);
	const pin = pinnedIdentity(destination);
	const destinationDigest = digest(pin);
	const fields = await withEventLogLock(paths.stateDb, async () => {
		const local = inspectTransitionSource(paths, destinationDigest);
		const policy = anchorPolicy(destination, options);
		const initial = await policy.snapshot();
		const { stop } = reconcileRemote(local, pin, initial.anchors);
		if (stop) fail(stop);
		const publish = policy.delivery();
		const transitionedAt = clock(options);
		local.unchanged();
		sealTransitionAnchor(paths.anchorFile, {
			destinationDigest,
			transitionedAt,
			sealed: local.sealed,
		});
		if (options.failAfterSealBeforeUpgrade) fail("delivery_failed");
		return await withEventLogWriter(paths.stateDb, async (db) => {
			upgradeEventLog(db, paths.anchorFile, destination, transitionedAt);
			const store = readAnchoredStore(db, destination);
			// The pre-upgrade read can never acknowledge a transition event.
			return await publishPending(
				db,
				{ policy, publish, store, initial },
				options,
			);
		});
	});
	return { status: "anchored_transition_complete", ...fields };
}

export const anchoredFailureCodes = [
	...opsFailureCodes,
	"anchor_integrity_failed",
	"already_anchored",
	"concurrent_run_active",
	"clock_skew_exceeded",
	...anchorStops,
];
const path = z.string().min(1).refine((value) =>
	!value.includes("\0") && !value.startsWith("--")
);
const anchorArgs = { "--state-db": path, "--destination": path };
const commandSchemas = {
	"verify-event-log": z.strictObject(anchorArgs),
	"sync-anchors": z.strictObject(anchorArgs),
	"transition-to-anchored": z.strictObject({
		...anchorArgs,
		"--anchor-file": path,
	}),
};
const operations = {
	"verify-event-log": verifyAnchoredEventLog,
	"sync-anchors": syncAnchors,
	"transition-to-anchored": transitionToAnchoredMode,
};

export async function runAnchoredCommand(command, argv, options) {
	try {
		const values = new Map();
		for (let i = 0; i < argv.length; i += 2) {
			if (values.has(argv[i])) fail("invalid_arguments");
			values.set(argv[i], argv[i + 1]);
		}
		const parsed = commandSchemas[command].safeParse(
			Object.fromEntries(values),
		);
		if (!parsed.success) fail("invalid_arguments");
		const args = parsed.data;
		const destination = await readInput(
			args["--destination"],
			anchoredOpsDestinationSchema,
			"invalid_destination",
			{ singleLink: true },
		);
		const output = await operations[command]({
			destination,
			stateDb: args["--state-db"],
			anchorFile: args["--anchor-file"],
		}, options);
		return { exitCode: 0, output };
	} catch (error) {
		const status = error instanceof ToolUpdateError &&
				anchoredFailureCodes.includes(error.code)
			? error.code
			: "internal_error";
		return { exitCode: 2, output: { status } };
	}
}
