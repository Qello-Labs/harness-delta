// allow: SIZE_OK — the notification trust boundary is kept in one scoped module.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { fail, ToolUpdateError } from "./manifest.mjs";

const origin = "https://api.github.com";
const recordLimit = 64 * 1024;
const cardLimit = 2048;
const responseLimit = 4 * 1024 * 1024;
const commentBudget = 16 * 1024 * 1024;
const pageLimit = 10;
const deadlineMs = 30_000;

function repositoryPath(destination) {
	return `/repos/${destination.repository_owner}/${destination.repository_name}`;
}

function issuePath(destination) {
	return `${repositoryPath(destination)}/issues/${destination.issue_number}`;
}

const equalName = (value, expected) =>
	typeof value === "string" && value.toLowerCase() === expected.toLowerCase();
const isRecord = (value) =>
	value !== null && typeof value === "object" && !Array.isArray(value);
const validId = (value) => positiveId.safeParse(value).success;

async function readDestination(request, destination) {
	const repoPath = repositoryPath(destination);
	const { value: repo } = await request(repoPath);
	if (
		!isRecord(repo) || repo.private !== true ||
		repo.visibility !== "private"
	) {
		fail("destination_not_private");
	}
	if (
		repo.id !== destination.repository_id ||
		!equalName(repo.full_name, repoPath.slice("/repos/".length)) ||
		repo.archived !== false
	) {
		fail("destination_drift");
	}
	const { value: issue } = await request(issuePath(destination));
	if (
		!isRecord(issue) || issue.id !== destination.issue_id ||
		issue.number !== destination.issue_number ||
		issue.state !== "open" || Object.hasOwn(issue, "pull_request") ||
		!equalName(issue.repository_url, `${origin}${repoPath}`)
	) {
		fail("destination_drift");
	}
	return issue;
}

function destinationIds(destination) {
	return {
		repository_id: destination.repository_id,
		issue_id: destination.issue_id,
	};
}

export async function verifyOpsDestination(input, options = {}) {
	const destination = parse(
		opsDestinationSchema,
		input,
		"invalid_destination",
	);
	return await withClient(options, async (request) => {
		await readDestination(request, destination);
		return destinationIds(destination);
	});
}

function matchesApprover(user, destination) {
	return user?.id === destination.approver_user_id &&
		equalName(user.login, destination.approver_login);
}

function findApprover(issue, destination) {
	if (!Array.isArray(issue?.assignees)) fail("destination_drift");
	let match = null;
	for (const user of issue.assignees) {
		if (
			user?.id === destination.approver_user_id ||
			equalName(user?.login, destination.approver_login)
		) {
			if (
				!matchesApprover(user, destination) ||
				(user.type !== undefined && user.type !== "User")
			) fail("destination_drift");
			match = user;
		}
	}
	return match;
}

async function verifyOrAssign(request, issue, destination, checkBytes) {
	const assignee = findApprover(issue, destination);
	if (assignee?.type === "User") return;
	const { value: user } = await request(
		`/users/${destination.approver_login}`,
	);
	if (
		user?.id !== destination.approver_user_id || user.type !== "User" ||
		(user.login !== undefined &&
			!equalName(user.login, destination.approver_login))
	) fail("destination_drift");
	if (assignee) return;
	checkBytes();
	const { value: assigned } = await request(
		`${issuePath(destination)}/assignees`,
		{ body: { assignees: [destination.approver_login] } },
	);
	if (
		!Array.isArray(assigned?.assignees) ||
		!assigned.assignees.some((user) =>
			user?.id === destination.approver_user_id &&
			(user.type === undefined || user.type === "User")
		)
	) fail("destination_drift");
	// Assignment created a write boundary; verify the destination again before posting.
	if (
		!findApprover(await readDestination(request, destination), destination)
	) fail("destination_drift");
}

async function closedResult(action) {
	try {
		return await action();
	} catch (error) {
		const status = error instanceof ToolUpdateError &&
				opsFailureCodes.includes(error.code)
			? error.code
			: "internal_error";
		return { exitCode: 2, output: { status } };
	}
}

export async function deliverOpsNotification(input, options = {}) {
	return await closedResult(async () => {
		const destination = parse(
			opsDestinationSchema,
			input.destination,
			"invalid_destination",
		);
		const card = parse(
			opsNotificationCardSchema,
			input.card,
			"projection_rejected",
		);
		const bytes = renderOpsCardBytes(card, destination.approver_login);
		return await withClient(options, async (request, token) => {
			const checkBytes = () => {
				const body = validateOpsCardBytes(bytes, card.kind);
				if (body.includes(token)) fail("projection_rejected");
				return body;
			};
			checkBytes();
			await verifyOrAssign(
				request,
				await readDestination(request, destination),
				destination,
				checkBytes,
			);
			const body = checkBytes();
			const { value } = await request(
				`${issuePath(destination)}/comments`,
				{ body: { body } },
			);
			if (!validId(value?.id)) fail("delivery_failed");
			return {
				exitCode: 0,
				output: {
					status: "notification_delivered",
					kind: card.kind,
					target_id: card.kind === "discovery_notice"
						? card.card_id
						: card.task_id,
					...destinationIds(destination),
					comment_id: value.id,
					body_sha256: createHash("sha256").update(bytes).digest(
						"hex",
					),
				},
			};
		});
	});
}

export function nextCommentPage(link, path, destination) {
	if (link === null) return null;
	const targets = [];
	for (const entry of link.split(/,(?=\s*<)/)) {
		const match =
			/^\s*<([^<>]+)>\s*;\s*rel="(next|prev|first|last)"\s*(?![\s\S])/
				.exec(entry);
		if (!match) fail("delivery_failed");
		if (match[2] === "next") targets.push(match[1]);
	}
	if (targets.length === 0) return null;
	if (targets.length !== 1) fail("delivery_failed");
	const url = URL.parse(targets[0], origin);
	const numericPath =
		`/repositories/${destination.repository_id}/issues/${destination.issue_number}/comments`;
	if (
		!url || url.origin !== origin || url.username || url.password ||
		url.hash ||
		(!equalName(url.pathname, path) && url.pathname !== numericPath)
	) fail("delivery_failed");
	const page = url.searchParams.get("page");
	const perPage = url.searchParams.get("per_page");
	if (
		url.searchParams.size !== (perPage === null ? 1 : 2) ||
		(perPage !== null && perPage !== "100") ||
		!page || !/^[1-9]\d*(?![\s\S])/.test(page) || !validId(Number(page))
	) fail("delivery_failed");
	return page;
}

function matchDone(comment, destination, expected, issued) {
	if (
		typeof comment?.body !== "string" || !validId(comment.id) ||
		comment.user?.id !== destination.approver_user_id ||
		comment.user.type !== "User" ||
		comment.created_at !== comment.updated_at ||
		Object.hasOwn(comment, "lastEditedAt") ||
		Object.hasOwn(comment, "last_edited_at") ||
		!opsTimestampSchema.safeParse(comment.created_at).success ||
		Date.parse(comment.created_at) < issued
	) return null;
	if (
		comment.body !== expected && comment.body !== `${expected}\n` &&
		comment.body !== `${expected}\r\n`
	) return null;
	return { comment_id: comment.id, confirmed_at: comment.created_at };
}

async function scanComments(request, destination, card, token) {
	const path = `${issuePath(destination)}/comments`;
	const seen = new Set();
	const expected = doneCommand(card);
	const issued = Date.parse(card.issued_at);
	let match = null;
	let incident = false;
	let budget = commentBudget;
	let page = "1";
	while (page !== null) {
		if (seen.has(page) || seen.size >= pageLimit || budget <= 0) {
			fail("delivery_failed");
		}
		seen.add(page);
		const query = page === "1"
			? "per_page=100"
			: `per_page=100&page=${page}`;
		const { value, size, link } = await request(`${path}?${query}`, {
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
				typeof body === "string" &&
				(secretPattern.test(body) ||
					(token.length >= 16 && body.includes(token)))
			) incident = true;
			match ??= matchDone(comment, destination, expected, issued);
		}
		page = nextCommentPage(link, path, destination);
	}
	return { match, incident };
}

export async function verifyDeliveryTestDone(input, options = {}) {
	return await closedResult(async () => {
		const destination = parse(
			opsDestinationSchema,
			input.destination,
			"invalid_destination",
		);
		const card = parse(deliveryTestTask, input.task, "projection_rejected");
		return await withClient(options, async (request, token) => {
			if (
				card.task_id.includes(token) || card.task_nonce.includes(token)
			) fail("projection_rejected");
			await readDestination(request, destination);
			const { match, incident } = await scanComments(
				request,
				destination,
				card,
				token,
			);
			const fields = {
				task_id: card.task_id,
				...destinationIds(destination),
				secret_incident_detected: incident,
			};
			return match
				? {
					exitCode: 0,
					output: {
						status: "delivery_confirmed",
						...fields,
						...match,
					},
				}
				: {
					exitCode: 2,
					output: {
						status: "delivery_pending",
						...fields,
						comment_id: null,
						confirmed_at: null,
					},
				};
		});
	});
}

const pathArg = z.string().min(1).refine((value) => !value.includes("\0"));
const notifyArgs = z.strictObject({
	"--destination": pathArg,
	"--card": pathArg,
});
const confirmArgs = z.strictObject({
	"--destination": pathArg,
	"--task-id": z.string(),
	"--task-nonce": z.string(),
	"--issued-at": z.string(),
});

function parseArgs(argv, schema) {
	const flags = new Map();
	for (let i = 0; i < argv.length; i += 2) {
		const key = argv[i];
		const value = argv[i + 1];
		if (
			flags.has(key) || typeof value !== "string" ||
			value.startsWith("--")
		) fail("invalid_arguments");
		flags.set(key, value);
	}
	return parse(schema, Object.fromEntries(flags), "invalid_arguments");
}

export async function runOpsCommand(command, argv, options = {}) {
	return await closedResult(async () => {
		if (command === "notify-ops") {
			const args = parseArgs(argv, notifyArgs);
			const destination = await readInput(
				args["--destination"],
				opsDestinationSchema,
				"invalid_destination",
			);
			const card = await readInput(
				args["--card"],
				opsNotificationCardSchema,
				"projection_rejected",
			);
			return await deliverOpsNotification({ destination, card }, options);
		}
		if (command !== "confirm-ops-test") fail("invalid_arguments");
		const args = parseArgs(argv, confirmArgs);
		const destination = await readInput(
			args["--destination"],
			opsDestinationSchema,
			"invalid_destination",
		);
		return await verifyDeliveryTestDone({
			destination,
			task: {
				schema_version: 1,
				kind: "delivery_test_task",
				task_id: args["--task-id"],
				task_nonce: args["--task-nonce"],
				issued_at: args["--issued-at"],
			},
		}, options);
	});
}

function tokenFor(options) {
	return validateOpsToken(
		options.token ?? process.env.HARNESS_DELTA_OPS_GITHUB_TOKEN,
	);
}

export function validateOpsToken(token) {
	if (
		typeof token !== "string" || token.length > 512 ||
		!/^[A-Za-z0-9._~+/-]+=*(?![\s\S])/.test(token)
	) fail("auth_token_invalid");
	return token;
}

async function readResponse(response, budget) {
	const reader = response.body?.getReader();
	if (!reader) fail("delivery_failed");
	const bytes = [];
	let size = 0;
	let done = false;
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) {
				done = true;
				break;
			}
			size += chunk.value.byteLength;
			if (size > Math.min(responseLimit, budget)) fail("delivery_failed");
			bytes.push(chunk.value);
		}
	} finally {
		if (!done) void reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
	return {
		value: JSON.parse(
			new TextDecoder("utf-8", { fatal: true }).decode(
				Buffer.concat(bytes, size),
			),
		),
		size,
	};
}

function clientFor(token, options, signal, deadline) {
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	return async (
		path,
		{ body, budget = responseLimit, readLink = false, readDate = false } =
			{},
	) => {
		const url = new URL(path, origin);
		if (
			url.origin !== origin || url.username || url.password || url.hash ||
			signal.aborted || performance.now() >= deadline
		) {
			fail("delivery_failed");
		}
		try {
			const response = await fetchImpl(url.href, {
				method: body === undefined ? "GET" : "POST",
				redirect: "manual",
				signal,
				headers: {
					authorization: `Bearer ${token}`,
					accept: "application/vnd.github+json",
					...(body === undefined
						? {}
						: { "content-type": "application/json" }),
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			});
			if (!(response.status >= 200 && response.status < 300)) {
				void response.body?.cancel().catch(() => undefined);
				fail("delivery_failed");
			}
			const payload = await readResponse(response, budget);
			return {
				...payload,
				link: readLink ? response.headers.get("link") : null,
				...(readDate ? { date: response.headers.get("date") } : {}),
			};
		} catch {
			return fail("delivery_failed");
		}
	};
}

async function withClient(options, use) {
	const token = tokenFor(options);
	return await withOpsGitHubClient(
		token,
		options,
		(request) => use(request, token),
	);
}

export async function withOpsGitHubClient(token, options, use) {
	const deadline = performance.now() + deadlineMs;
	const controller = new AbortController();
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(new ToolUpdateError("delivery_failed"));
		}, deadlineMs);
	});
	try {
		const result = await Promise.race([
			use(clientFor(token, options, controller.signal, deadline)),
			timeout,
		]);
		if (performance.now() >= deadline) fail("delivery_failed");
		return result;
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}
const positiveId = z.int().positive();
const login = z.string().regex(
	/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?![\s\S])/,
);
const digest = z.string().regex(/^[a-f0-9]{64}(?![\s\S])/);
export const secretPattern =
	/gh[pousr]_|github_pat_|(?<![a-z0-9])sk-|Bearer |-----BEGIN |AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35}|xox[baprs]-/i;
const prohibited =
	/\/(?:Users|home|tmp|var)\/|[A-Za-z]:\\|\.harness-delta|diff --git|@@ |\/(?:approve|deny|hold|mtd|revoke-policy)/i;
export const opsIdSchema = z.string().regex(
	/^[A-Za-z0-9][A-Za-z0-9_-]{3,63}(?![\s\S])/,
).refine((value) => !secretPattern.test(value));
export const opsTimestampSchema = z.iso.datetime({ offset: false }).refine(
	(value) => {
		if (
			!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z(?![\s\S])/.test(
				value,
			)
		) return false;
		const instant = new Date(value);
		return Number.isFinite(instant.getTime()) &&
			instant.toISOString() ===
				(value.length === 20 ? value.replace("Z", ".000Z") : value);
	},
);
export const opsFailureCodes = Object.freeze([
	"invalid_arguments",
	"invalid_destination",
	"unsafe_output",
	"record_read_failed",
	"projection_rejected",
	"auth_token_invalid",
	"destination_not_private",
	"destination_drift",
	"delivery_failed",
	"internal_error",
]);

export const opsDestinationSchema = z.strictObject({
	schema_version: z.literal(1),
	kind: z.literal("ops_notification_destination"),
	repository_owner: login,
	repository_name: z.string().regex(/^[A-Za-z0-9._-]{1,100}(?![\s\S])/)
		.refine((name) => name !== "." && name !== ".."),
	repository_id: positiveId,
	require_private: z.literal(true),
	issue_number: positiveId,
	issue_id: positiveId,
	approver_user_id: positiveId,
	approver_login: login,
});

const deliveryTestTask = z.strictObject({
	schema_version: z.literal(1),
	kind: z.literal("delivery_test_task"),
	task_id: opsIdSchema,
	task_nonce: z.string().regex(/^[a-f0-9]{16,64}(?![\s\S])/),
	issued_at: opsTimestampSchema,
});
export const opsNotificationCardSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		schema_version: z.literal(1),
		kind: z.literal("discovery_notice"),
		card_id: opsIdSchema,
		lane: z.enum(["codex", "claude_code"]),
		seq: positiveId,
		period_key: z.iso.date(),
		target: z.string().max(29).regex(
			/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?![\s\S])/,
		),
		candidate_id: digest,
		observation_id: digest,
		event_hash: digest,
	}),
	deliveryTestTask,
]);

function parse(schema, value, code) {
	const result = schema.safeParse(value);
	if (!result.success) fail(code);
	return result.data;
}

const templates = {
	discovery_notice: {
		title: "[discovery notice]",
		fields: [
			"lane",
			"target",
			"card_id",
			"seq",
			"period_key",
			"candidate_id",
			"observation_id",
			"event_hash",
		],
		footer: "notifications only | no authority granted | no run started",
	},
	delivery_test_task: {
		title: "[delivery test]",
		fields: ["task_id", "issued_at"],
		footer:
			"notifications only | /done confirms delivery only | no run authority",
	},
};
const doneCommand = (card) => `/done ${card.task_id} ${card.task_nonce}`;

function renderProjected(card, approver) {
	const { title, fields, footer } = templates[card.kind];
	const lines = [
		title,
		`@${approver}`,
		...fields.map((key) => `${key}: ${card[key]}`),
	];
	if (card.kind === "delivery_test_task") {
		lines.push(
			`To confirm GitHub Mobile receipt, reply exactly: ${
				doneCommand(card)
			}`,
		);
	}
	return Buffer.from([...lines, footer, ""].join("\n"), "utf8");
}

export function validateOpsCardBytes(bytes, expectedKind) {
	if (
		expectedKind !== "discovery_notice" &&
		expectedKind !== "delivery_test_task"
	) fail("projection_rejected");
	if (typeof bytes === "string" && Buffer.byteLength(bytes) <= cardLimit) {
		bytes = Buffer.from(bytes, "utf8");
	}
	if (
		!Buffer.isBuffer(bytes) || bytes.length === 0 ||
		bytes.length > cardLimit ||
		bytes.some((byte) => byte !== 10 && (byte < 32 || byte > 126))
	) fail("projection_rejected");
	const body = bytes.toString("utf8");
	if (prohibited.test(body) || secretPattern.test(body)) {
		fail("projection_rejected");
	}
	const lines = body.split("\n");
	const approver = parse(login, lines[1]?.slice(1), "projection_rejected");
	const { fields } = templates[expectedKind];
	const value = Object.fromEntries(
		fields.map((
			key,
			index,
		) => [key, lines[index + 2]?.slice(key.length + 2)]),
	);
	if (expectedKind === "discovery_notice") value.seq = Number(value.seq);
	else value.task_nonce = lines[fields.length + 2]?.split(" ").at(-1);
	const card = parse(opsNotificationCardSchema, {
		schema_version: 1,
		kind: expectedKind,
		...value,
	}, "projection_rejected");
	if (!bytes.equals(renderProjected(card, approver))) {
		fail("projection_rejected");
	}
	return body;
}

export function renderOpsCardBytes(card, approverLogin) {
	const projected = parse(
		opsNotificationCardSchema,
		card,
		"projection_rejected",
	);
	const bytes = renderProjected(
		projected,
		parse(login, approverLogin, "projection_rejected"),
	);
	validateOpsCardBytes(bytes, projected.kind);
	return bytes;
}

async function checkParents(directory) {
	if (directory === dirname(directory)) return;
	await checkParents(dirname(directory));
	const stat = await lstat(directory);
	if (!stat.isDirectory() || stat.isSymbolicLink()) fail("unsafe_output");
}

function unchanged(before, after) {
	return before.dev === after.dev && before.ino === after.ino &&
		before.size === after.size &&
		before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

export async function readInput(
	path,
	schema,
	invalid,
	{ singleLink = false } = {},
) {
	try {
		const absolute = resolve(path);
		await checkParents(dirname(absolute));
		const entry = await lstat(absolute);
		if (entry.isSymbolicLink() || (singleLink && entry.nlink !== 1)) {
			fail("unsafe_output");
		}
		if (!entry.isFile() || entry.size > recordLimit) fail(invalid);
		const file = await open(
			absolute,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			if (!unchanged(entry, await file.stat())) fail("unsafe_output");
			const buffer = Buffer.alloc(recordLimit + 1);
			let length = 0;
			while (length < buffer.length) {
				const { bytesRead } = await file.read(
					buffer,
					length,
					buffer.length - length,
					null,
				);
				if (bytesRead === 0) break;
				length += bytesRead;
			}
			if (length > recordLimit) fail(invalid);
			await checkParents(dirname(absolute));
			if (
				!unchanged(entry, await file.stat()) ||
				!unchanged(entry, await lstat(absolute))
			) fail("unsafe_output");
			try {
				const json = new TextDecoder("utf-8", { fatal: true }).decode(
					buffer.subarray(0, length),
				);
				return parse(schema, JSON.parse(json), invalid);
			} catch {
				return fail(invalid);
			}
		} finally {
			await file.close();
		}
	} catch (error) {
		if (error instanceof ToolUpdateError) throw error;
		return fail("record_read_failed");
	}
}
