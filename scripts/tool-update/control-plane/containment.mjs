// allow: SIZE_OK — containment primitives share a single file by rollout scope.
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	opendirSync,
	openSync,
	readSync,
} from "node:fs";
import { createServer } from "node:http";
import { connect, isIPv4 } from "node:net";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
	pathsOverlap,
	readReviewAttestation,
	reviewBindingSchema,
} from "./principals.mjs";
import {
	canonicalJson,
	digest,
	laneSchema,
	numericId,
	opaqueId,
	utc,
} from "./protocol.mjs";

const LOOPBACK = "127.0.0.1";
const MAX_TIMER = 2_147_483_647;
// XNU O_NOFOLLOW_ANY also protects ancestors and is mutually exclusive with O_NOFOLLOW.
const NO_FOLLOW = process.platform === "darwin"
	? 0x20000000
	: constants.O_NOFOLLOW;
const OPEN_READ = constants.O_RDONLY | constants.O_NONBLOCK | NO_FOLLOW;
const runnerUserSchema = z.enum(["hd-runner-codex", "hd-runner-claude"]);
const portSchema = z.int().min(1024).max(65535);
const canonicalPath = z.string().refine((path) =>
	isAbsolute(path) && !path.includes("\0") && resolve(path) === path
);
const nonRootPath = canonicalPath.refine((path) => path !== parse(path).root);
const runnerSchema = z.strictObject({
	runnerUser: runnerUserSchema,
	uid: numericId.max(2_147_483_647),
	gid: numericId.max(2_147_483_647),
	homeDir: nonRootPath,
	runRoot: nonRootPath,
	tmpDir: nonRootPath,
	proxyPort: portSchema,
});
const isolationSchema = z.strictObject({
	codex: runnerSchema.extend({ runnerUser: z.literal("hd-runner-codex") }),
	claude_code: runnerSchema.extend({
		runnerUser: z.literal("hd-runner-claude"),
	}),
}).refine(({ codex, claude_code }) => {
	const paths = [
		codex.homeDir,
		codex.runRoot,
		codex.tmpDir,
		claude_code.homeDir,
		claude_code.runRoot,
		claude_code.tmpDir,
	];
	return codex.uid !== claude_code.uid && codex.gid !== claude_code.gid &&
		codex.proxyPort !== claude_code.proxyPort &&
		paths.every((path, i) =>
			paths.slice(i + 1).every((other) => !pathsOverlap(path, other))
		);
});

function parseOrThrow(schema, value, reason) {
	const parsed = schema.safeParse(value);
	if (!parsed.success) throw new Error(reason);
	return parsed.data;
}

export function validateRunnerIsolation(input) {
	return parseOrThrow(isolationSchema, input, "runner_isolation_violation");
}

const credentialEnv =
	/^(?:HARNESS_DELTA_(?:TRIAL|ISSUER|USAGE)(?:_|$)|(?:OPENAI|ANTHROPIC|CLAUDE|CODEX|GITHUB|GH|AZURE_OPENAI|GOOGLE|GEMINI|AWS|CLOUDFLARE|R2)_.*(?:KEY|TOKEN|SECRET|CREDENTIAL|PASSWORD|AUTH)|(?:.*_)?(?:API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|CLIENT_SECRET|PRIVATE_KEY|CREDENTIALS)(?:_|$))/iu;
const keylessSchema = z.strictObject({
	env: z.record(z.string(), z.string().optional()),
	credentialDirs: z.array(nonRootPath).min(1).max(2000),
});

export function assertKeylessContainmentEnvironment(input) {
	const reason = "trial_credential_present_before_p3a";
	const { env, credentialDirs } = parseOrThrow(keylessSchema, input, reason);
	if (Object.keys(env).some((key) => credentialEnv.test(key))) {
		throw new Error(reason);
	}
	for (const path of credentialDirs) {
		try {
			const stat = inspectPath(path);
			if (
				stat.isDirectory() &&
				withInspectedDirectory(
					path,
					stat,
					(dir) => dir.readSync() === null,
				)
			) continue;
		} catch {
			// Missing, unsafe and unreadable directories cannot prove absence.
			throw new Error(reason);
		}
		throw new Error(reason);
	}
}

const pfInputSchema = runnerSchema.pick({ runnerUser: true, proxyPort: true });

function pfLines({ runnerUser, proxyPort }) {
	// PF has no UID attribution for ICMP. Do not silently install a host-wide drop.
	return [
		`pass out quick on lo0 inet proto tcp from any to ${LOOPBACK} port ${proxyPort} user ${runnerUser} keep state`,
		`block drop out quick proto { tcp, udp } all user ${runnerUser}`,
	];
}

export function renderPfContainmentRules(input) {
	return `${
		pfLines(parseOrThrow(pfInputSchema, input, "pf_rule_violation")).join(
			"\n",
		)
	}\n`;
}

export function validatePfContainmentRules(rulesText, input) {
	const reason = "pf_rule_violation";
	const expected = pfLines(parseOrThrow(pfInputSchema, input, reason));
	if (
		typeof rulesText !== "string" || rulesText.length > 8192 ||
		/[\\\0]/u.test(rulesText)
	) throw new Error(reason);
	const lines = rulesText.split(/\r?\n/u)
		.map((line) => line.replace(/^[ \t]+|[ \t]+$/gu, ""))
		.filter((line) => line && !line.startsWith("#"))
		.map((line) => line.replace(/[ \t]+/gu, " "));
	if (
		lines.length !== expected.length ||
		lines.some((line, i) => line !== expected[i])
	) throw new Error(reason);
	return true;
}

function connectAuthority(raw) {
	const match = /^([a-z0-9.-]{1,253}):([1-9]\d{0,4})$/u.exec(raw);
	if (!match || Number(match[2]) > 65535) return null;
	const [, host, port] = match;
	if (
		!isIPv4(host) && (!/[a-z]/u.test(host) ||
			!host.split(".").every((label) =>
				/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)
			))
	) return null;
	return { host, port: Number(port), target: raw };
}

const timerMs = z.int().positive().max(MAX_TIMER);
const proxySchema = z.strictObject({
	port: z.union([z.literal(0), portSchema]).default(0),
	allowedDestinations: z.array(
		z.string().refine((value) => connectAuthority(value) !== null),
	),
	maxTunnels: z.int().nonnegative(),
	tunnelDeadlineMs: timerMs,
});
const rejectSocket = (socket, status) =>
	socket.end(
		`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
	);

async function proveProxyClosed(closed) {
	let timer;
	try {
		await Promise.race([
			closed,
			new Promise((_, reject) => {
				timer = setTimeout(
					() =>
						reject(
							new Error("containment_proxy_cleanup_unverified"),
						),
					1500,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

function openTunnel(
	client,
	head,
	{ host, port, target },
	{ deadlineMs, counters, active, report },
) {
	// Reserve a slot before dialing, even if the upstream later refuses the connection.
	client.pause();
	const upstream = connect({ host, port });
	const deadline = performance.now() + deadlineMs;
	const expire = () => {
		counters.tunnels_deadline_closed++;
		stop();
		report("tunnel_deadline_exceeded", target);
	};
	const timer = setTimeout(expire, deadlineMs);
	function stop() {
		clearTimeout(timer);
		client.destroy();
		upstream.destroy();
	}
	let finish;
	const finished = new Promise((resolveClose) => {
		finish = resolveClose;
	});
	active.set(stop, finished);
	counters.active_tunnels++;
	let closed = 0;
	const closedSocket = () => {
		stop();
		if (++closed === 2) {
			active.delete(stop);
			counters.active_tunnels--;
			finish();
		}
	};
	client.once("close", closedSocket);
	upstream.once("close", closedSocket);
	client.on("error", stop);
	upstream.on("error", stop);
	upstream.once("connect", () => {
		if (client.destroyed) return stop();
		if (performance.now() >= deadline) return expire();
		counters.tunnels_opened++;
		client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
		if (head.length !== 0) upstream.write(head);
		upstream.pipe(client);
		client.pipe(upstream);
	});
}

export async function createContainmentConnectProxy({ onEvent, ...input }) {
	const { port, allowedDestinations, maxTunnels, tunnelDeadlineMs } =
		parseOrThrow(proxySchema, input, "invalid_containment_proxy");
	if (onEvent !== undefined && typeof onEvent !== "function") {
		throw new Error("invalid_containment_proxy");
	}
	const allowed = new Set(allowedDestinations);
	const counters = {
		tunnels_opened: 0,
		tunnels_denied: 0,
		tunnels_deadline_closed: 0,
		active_tunnels: 0,
	};
	const clients = new Set();
	const active = new Map();
	let stopping;
	let admitted = 0;
	function report(reason, target) {
		try {
			onEvent?.({ reason, target });
		} catch {
			// A telemetry consumer must not affect the network decision.
			return;
		}
	}
	function deny(reason, target) {
		counters.tunnels_denied++;
		report(reason, target);
	}
	const server = createServer((request, response) => {
		response.writeHead(405, {
			Allow: "CONNECT",
			Connection: "close",
			"Content-Length": 0,
		}).end();
		deny("method_not_allowed", null);
		request.resume();
	});
	server.on("connection", (socket) => {
		clients.add(socket);
		socket.on("error", () => socket.destroy());
		socket.once("close", () => clients.delete(socket));
	});
	server.on("upgrade", (_request, socket) => {
		rejectSocket(socket, "405 Method Not Allowed");
		deny("method_not_allowed", null);
	});
	server.on("connect", (request, socket, head) => {
		const authority = connectAuthority(request.url);
		if (!authority || !allowed.has(authority.target)) {
			rejectSocket(socket, "403 Forbidden");
			deny("destination_not_allowed", authority?.target ?? null);
		} else if (stopping || admitted >= maxTunnels) {
			rejectSocket(socket, "429 Too Many Requests");
			deny("tunnel_limit_exceeded", authority.target);
		} else {
			admitted++;
			openTunnel(socket, head, authority, {
				deadlineMs: tunnelDeadlineMs,
				counters,
				active,
				report,
			});
		}
	});
	await new Promise((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(port, LOOPBACK, () => {
			server.off("error", rejectListen);
			resolveListen();
		});
	});
	return Object.freeze({
		host: LOOPBACK,
		port: server.address().port,
		telemetry: () => ({ ...counters }),
		close: () => {
			stopping ??= (async () => {
				// server.close does not wait for upgraded CONNECT sockets.
				const closed = new Promise((done, fail) =>
					server.close((error) => error ? fail(error) : done())
				);
				// Socket destruction and 'close' delivery are separate.
				const tunnelsClosed = Promise.all(active.values());
				for (const stop of active.keys()) stop();
				for (const socket of clients) socket.destroy();
				await proveProxyClosed(Promise.all([closed, tunnelsClosed]));
				if (counters.active_tunnels !== 0) {
					throw new Error("containment_proxy_cleanup_unverified");
				}
			})();
			return stopping;
		},
	});
}

function signalGroup(pgid, signal) {
	try {
		process.kill(-pgid, signal);
		return "present";
	} catch (error) {
		return error.code === "ESRCH" ? "absent" : "unknown";
	}
}

function listGroup(pgid, timeout) {
	return new Promise((resolveList) => {
		execFile("/bin/ps", ["-o", "pid=,pgid=", "-g", String(pgid)], {
			env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
			timeout,
			killSignal: "SIGKILL",
			maxBuffer: 64 * 1024,
		}, (error, stdout, stderr) => {
			// ps exits 1 with no diagnostic when the selector has no matches.
			if (
				stderr || (error && (error.code !== 1 || stdout.trim() !== ""))
			) return resolveList(null);
			const rows = stdout.trim()
				? stdout.trim().split("\n").map((row) =>
					/^\s*([1-9]\d*)\s+([1-9]\d*)\s*$/u.exec(row)
				)
				: [];
			resolveList(
				rows.some((row) => row === null)
					? null
					: rows.map((row) => Number(row[1])),
			);
		});
	});
}

export async function verifyProcessTreeTeardown(
	pgid,
	{ timeoutMs = 1500 } = {},
) {
	if (!numericId.max(2_147_483_647).safeParse(pgid).success || pgid < 2) {
		throw new Error("invalid_containment_pgid");
	}
	parseOrThrow(timerMs, timeoutMs, "invalid_containment_timeout");
	const deadline = performance.now() + timeoutMs;
	let survivingPids = [];
	do {
		const pids = await listGroup(
			pgid,
			Math.max(1, Math.min(250, Math.ceil(deadline - performance.now()))),
		);
		if (pids !== null) survivingPids = pids;
		if (pids?.length === 0 && signalGroup(pgid, 0) === "absent") {
			return { teardown_verified: true, surviving_pids: [] };
		}
		const remaining = deadline - performance.now();
		if (remaining <= 0) break;
		await delay(Math.min(25, remaining));
	} while (performance.now() < deadline);
	return { teardown_verified: false, surviving_pids: survivingPids };
}

const processSchema = z.strictObject({
	command: z.string().min(1),
	args: z.array(z.string()).default([]),
	cwd: canonicalPath.optional(),
	env: z.strictObject({
		HOME: nonRootPath.optional(),
		TMPDIR: nonRootPath.optional(),
	}).default({}),
	maxWallMs: timerMs,
	graceMs: z.int().nonnegative().max(5000).default(200),
});

function observeProcess(child, maxWallMs, abort) {
	const bytes = { stdout_bytes: 0, stderr_bytes: 0 };
	child.stdout.on("data", (chunk) => {
		bytes.stdout_bytes = Math.min(16384, bytes.stdout_bytes + chunk.length);
	});
	child.stderr.on("data", (chunk) => {
		bytes.stderr_bytes = Math.min(16384, bytes.stderr_bytes + chunk.length);
	});
	let exitCode = null;
	let signal = null;
	let timedOut = false;
	let aborted = false;
	let requestAbort;
	let timer;
	const done = new Promise((finish) => {
		child.once("exit", (code, endSignal) => {
			exitCode = code;
			signal = endSignal;
			finish();
		});
		child.once("error", () => finish());
		requestAbort = () => {
			aborted = true;
			finish();
		};
		timer = setTimeout(() => {
			timedOut = true;
			finish();
		}, maxWallMs);
		if (abort?.aborted) requestAbort();
		else abort?.addEventListener("abort", requestAbort, { once: true });
	}).finally(() => {
		clearTimeout(timer);
		abort?.removeEventListener("abort", requestAbort);
	});
	return {
		done,
		outcome: () => ({ ...bytes, exitCode, signal, timedOut, aborted }),
	};
}

export async function runContainedProcessGroup(
	{ signal: abort, teardownCheck, ...input },
) {
	const { command, args, cwd, env, maxWallMs, graceMs } = parseOrThrow(
		processSchema,
		input,
		"invalid_contained_process",
	);
	const noProcess = {
		ok: false,
		timedOut: false,
		exitCode: null,
		signal: null,
		pgid: null,
		teardown_verified: false,
		surviving_pids: [],
		stdout_bytes: 0,
		stderr_bytes: 0,
	};
	if (abort?.aborted) return noProcess;
	const child = spawn(command, args, {
		cwd,
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
		env: { PATH: "/usr/bin:/bin", LC_ALL: "C", ...env },
	});
	const observed = observeProcess(child, maxWallMs, abort);
	const pgid = child.pid;
	await observed.done;
	let proof = { teardown_verified: false, surviving_pids: [] };
	try {
		if (pgid) {
			if (signalGroup(pgid, "SIGTERM") !== "absent") {
				await delay(graceMs);
				signalGroup(pgid, "SIGKILL");
			}
			proof = await verifyProcessTreeTeardown(pgid);
			if (teardownCheck) {
				try {
					if (teardownCheck(pgid) !== true) {
						proof.teardown_verified = false;
					}
				} catch {
					proof.teardown_verified = false;
				}
			}
		}
	} finally {
		child.stdout.destroy();
		child.stderr.destroy();
	}
	const { aborted, ...outcome } = observed.outcome();
	return {
		ok: !aborted && !outcome.timedOut && outcome.exitCode === 0 &&
			proof.teardown_verified,
		pgid: pgid ?? null,
		...outcome,
		...proof,
	};
}

const deniedProbeScript = `
const http = require('node:http');
const request = http.request({ host: '${LOOPBACK}', port: Number(process.argv[1]), method: 'CONNECT', path: '${LOOPBACK}:1' });
request.on('connect', (response, socket) => {
  socket.destroy();
  process.exitCode = response.statusCode === 403 ? 0 : 1;
});
request.on('error', () => { process.exitCode = 1; });
request.end();
`;

export async function runR2BackendDeniedProbe() {
	const proxy = await createContainmentConnectProxy({
		allowedDestinations: [],
		maxTunnels: 0,
		tunnelDeadlineMs: 500,
	});
	try {
		const result = await runContainedProcessGroup({
			command: process.execPath,
			args: ["-e", deniedProbeScript, String(proxy.port)],
			maxWallMs: 2000,
		});
		const { tunnels_opened, tunnels_denied } = proxy.telemetry();
		if (!result.ok || tunnels_opened !== 0 || tunnels_denied < 1) {
			throw new Error("r2_backend_denial_unverified");
		}
	} finally {
		await proxy.close();
	}
	return {
		ok: true,
		backend_denied: true,
		teardown_verified: true,
		proxy_closed: true,
	};
}

function unchanged(first, second) {
	return first.dev === second.dev && first.ino === second.ino &&
		first.mode === second.mode &&
		first.ctimeMs === second.ctimeMs && first.mtimeMs === second.mtimeMs &&
		first.size === second.size;
}

function inspectPath(path, checkAncestor = () => {}) {
	const { root } = parse(path);
	let current = root;
	let stat = lstatSync(current);
	for (
		const component of path.slice(root.length).split(sep).filter(Boolean)
	) {
		if (!stat.isDirectory()) throw new Error("scan_incomplete_unreadable");
		checkAncestor(stat);
		current = join(current, component);
		stat = lstatSync(current);
		if (stat.isSymbolicLink()) throw new Error("unsafe_symlink_residue");
	}
	return stat;
}

function withInspectedDirectory(path, stat, read) {
	const fd = openSync(path, OPEN_READ | constants.O_DIRECTORY);
	try {
		if (!unchanged(stat, fstatSync(fd))) {
			throw new Error("scan_incomplete_unreadable");
		}
		const dir = opendirSync(path);
		try {
			if (!unchanged(stat, inspectPath(path))) {
				throw new Error("scan_incomplete_unreadable");
			}
			const result = read(dir);
			if (
				!unchanged(stat, inspectPath(path)) ||
				!unchanged(stat, fstatSync(fd))
			) throw new Error("scan_incomplete_unreadable");
			return result;
		} finally {
			dir.closeSync();
		}
	} finally {
		closeSync(fd);
	}
}

function recordHashes(bytes, expected, matched) {
	const text = bytes.toString("utf8");
	const patterns = [
		/(?<![\w-])(?:sk-(?:proj-|live-|test-|ant-api\d+-)?[\w-]{12,}|AKIA[A-Z0-9]{16}|AIza[\w-]{30,}|(?:gh[pousr]_|github_pat_)[\w-]{16,})(?![\w-])/gu,
		/\bBearer[ \t]+([A-Za-z0-9._~+/-]{8,}=*)/giu,
		/(?:\b(?:oauth(?:_access|_refresh)?_token|access_token|refresh_token|api[_-]?key|client_secret)\b["']?[ \t]*[:=][ \t]*["']?)([\w.~+/-]{8,}=*)|\b(ya29\.[\w-]{10,})/giu,
		/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----\r?\n[A-Za-z0-9+/=\r\n]+-----END \1-----/gu,
		/(?<![\w-])[a-f0-9]{32,}(?![\w-])/giu,
	];
	for (const [index, pattern] of patterns.entries()) {
		for (const match of text.matchAll(pattern)) {
			const candidate = index === 3
				? match[0]
				: (match[1] ?? match[2] ?? match[0]);
			const hash = createHash("sha256").update(candidate).digest("hex");
			if (expected.has(hash)) matched.add(hash);
		}
	}
}

function readResidueFile(path, original, limit) {
	if (!original.isFile() || original.nlink !== 1) {
		throw new Error("scan_incomplete_unreadable");
	}
	if (original.size > limit) throw new Error("scan_budget_exceeded");
	const bytes = Buffer.alloc(original.size + 1);
	const fd = openSync(path, OPEN_READ);
	try {
		if (
			!unchanged(original, fstatSync(fd)) ||
			!unchanged(original, inspectPath(path))
		) throw new Error("scan_incomplete_unreadable");
		let offset = 0;
		while (offset < bytes.length) {
			const count = readSync(
				fd,
				bytes,
				offset,
				bytes.length - offset,
				null,
			);
			if (count === 0) break;
			offset += count;
		}
		if (offset > limit) throw new Error("scan_budget_exceeded");
		if (
			offset !== original.size || !unchanged(original, fstatSync(fd)) ||
			!unchanged(original, inspectPath(path))
		) {
			throw new Error("scan_incomplete_unreadable");
		}
		return bytes.subarray(0, offset);
	} catch (error) {
		bytes.fill(0);
		throw error;
	} finally {
		closeSync(fd);
	}
}

const residueSchema = z.strictObject({
	roots: z.array(nonRootPath).min(1).max(2000),
	releasedKeyHashes: z.array(digest),
	maxFiles: z.int().nonnegative().max(100_000).default(2000),
	maxBytesPerFile: z.int().nonnegative().max(16 * 1024 * 1024).default(
		256 * 1024,
	),
	maxDepth: z.int().nonnegative().max(64).default(12),
});

export function scanCredentialResidue(input) {
	const parsed = residueSchema.safeParse(input);
	if (!parsed.success) {
		return {
			cleanup_certain: false,
			files_scanned: 0,
			matched_hash_count: 0,
			reason: "scan_incomplete_unreadable",
		};
	}
	const { roots, releasedKeyHashes, maxFiles, maxBytesPerFile, maxDepth } =
		parsed.data;
	const expected = new Set(releasedKeyHashes);
	const matched = new Set();
	let files = 0;
	let entries = 0;
	// Directory-only trees also need a traversal bound.
	const maxEntries = maxFiles + Math.max(2000, maxFiles);
	function visit(path, depth) {
		if (depth > maxDepth || ++entries > maxEntries) {
			throw new Error("scan_budget_exceeded");
		}
		const stat = inspectPath(path);
		if (!stat.isDirectory()) {
			if (files >= maxFiles) throw new Error("scan_budget_exceeded");
			const bytes = readResidueFile(path, stat, maxBytesPerFile);
			try {
				recordHashes(bytes, expected, matched);
				files++;
			} finally {
				bytes.fill(0);
			}
			return;
		}
		// Node's directory reader is path-based; only scan quiescent roots after teardown.
		withInspectedDirectory(path, stat, (dir) => {
			for (
				let entry = dir.readSync();
				entry !== null;
				entry = dir.readSync()
			) visit(join(path, entry.name), depth + 1);
		});
	}
	let reason = null;
	try {
		for (const root of roots) visit(root, 0);
	} catch (error) {
		reason = ["scan_budget_exceeded", "unsafe_symlink_residue"].includes(
				error.message,
			)
			? error.message
			: "scan_incomplete_unreadable";
	}
	reason = matched.size ? "credential_residue_match" : reason;
	return {
		cleanup_certain: reason === null,
		files_scanned: files,
		matched_hash_count: matched.size,
		reason,
	};
}

const residueReasons = z.enum([
	"scan_incomplete_unreadable",
	"unsafe_symlink_residue",
	"scan_budget_exceeded",
	"credential_residue_match",
]);
const cleanupSchema = z.strictObject({
	lane: laneSchema,
	run_id: opaqueId,
	teardown_verified: z.boolean(),
	proxy_closed: z.boolean(),
	residue_scan: z.strictObject({
		cleanup_certain: z.boolean(),
		files_scanned: z.int().nonnegative(),
		matched_hash_count: z.int().nonnegative(),
		reason: residueReasons.nullable(),
	}),
});

function cleanupTrigger(outcome) {
	if (!outcome.teardown_verified) return "teardown_unverified";
	if (!outcome.proxy_closed) return "proxy_cleanup_unverified";
	const { cleanup_certain, reason, matched_hash_count } =
		outcome.residue_scan;
	if (!cleanup_certain || reason !== null || matched_hash_count > 0) {
		return reason ?? "residue_cleanup_uncertain";
	}
	return null;
}

const reviewSubjectSchema = reviewBindingSchema.pick({
	generation: true,
	tree_sha: true,
	base_commit: true,
	evidence_digests: true,
});
const quarantineConfigSchema = z.strictObject({
	approverUserId: numericId,
	reviewerUid: numericId,
	reviewChannelDir: nonRootPath,
	reviewSubject: reviewSubjectSchema,
});
const clearanceSchema = z.strictObject({
	quarantine_id: opaqueId,
	approver_user_id: numericId,
	affected_keys_revoked: z.literal(true),
	host_remediated: z.literal(true),
	cleared_at: utc,
});
const invalidClearance = { ok: false, reason: "quarantine_clearance_invalid" };

function clearanceChannelSnapshot({ channelDir, filePath, reviewerUid }) {
	const dir = inspectPath(channelDir, (stat) => {
		const trustedOwner = stat.uid === 0 || stat.uid === reviewerUid;
		const safeRights = (stat.mode & 0o022) === 0 ||
			(stat.uid === 0 && (stat.mode & 0o1000) !== 0);
		if (!trustedOwner || !safeRights) {
			throw new Error("forged_review_channel");
		}
	});
	const file = inspectPath(filePath);
	if (
		!dir.isDirectory() || !file.isFile() || file.nlink !== 1 ||
		[dir, file].some((stat) =>
			stat.uid !== reviewerUid || (stat.mode & 0o022) !== 0
		)
	) {
		throw new Error("forged_review_channel");
	}
	return [dir, file];
}

export class HostQuarantineController {
	#state = Object.freeze({ quarantined: false });
	#config;

	constructor(input) {
		this.#config = parseOrThrow(
			quarantineConfigSchema,
			input,
			"invalid_quarantine_configuration",
		);
	}

	get state() {
		return this.#state;
	}

	isLaneAllowed(lane) {
		parseOrThrow(laneSchema, lane, "invalid_containment_lane");
		return this.#state.quarantined
			? {
				ok: false,
				reason: "host_quarantined",
				quarantine_id: this.#state.quarantine_id,
			}
			: { ok: true };
	}

	recordCleanupOutcome(input) {
		const outcome = cleanupSchema.safeParse(input);
		const trigger = outcome.success
			? cleanupTrigger(outcome.data)
			: "cleanup_outcome_invalid";
		if (trigger) {
			const lane = laneSchema.safeParse(input?.lane);
			const run = opaqueId.safeParse(input?.run_id);
			const prior = this.#state;
			const first = prior.quarantined
				? prior.first_trigger ?? Object.freeze({
					quarantine_id: prior.quarantine_id,
					trigger_lane: prior.trigger_lane,
					trigger_reason: prior.trigger_reason,
					run_id: prior.run_id,
				})
				: null;
			this.#state = Object.freeze({
				quarantined: true,
				quarantine_id: randomUUID(),
				trigger_lane: lane.success ? lane.data : null,
				trigger_reason: trigger,
				run_id: run.success ? run.data : null,
				first_trigger: first,
			});
		}
		return this.#state;
	}

	expectedClearanceReview(input) {
		const clearance = parseOrThrow(
			clearanceSchema,
			input,
			invalidClearance.reason,
		);
		const state = this.#state;
		if (
			!state.quarantined ||
			state.quarantine_id !== clearance.quarantine_id ||
			this.#config.approverUserId !== clearance.approver_user_id
		) throw new Error(invalidClearance.reason);
		return {
			...this.#config.reviewSubject,
			evidence_digests: [...this.#config.reviewSubject.evidence_digests],
			review_claim_id: state.quarantine_id,
			// The shared review protocol needs a lane even for an unattributed host incident.
			lane: state.trigger_lane ?? "codex",
			brief_digest: createHash("sha256").update(
				canonicalJson({
					kind: "quarantine_clearance",
					clearance,
					state,
				}),
			).digest("hex"),
		};
	}

	clearQuarantine(clearance) {
		let expectedClaim;
		try {
			expectedClaim = this.expectedClearanceReview(clearance);
		} catch {
			return { ...invalidClearance };
		}
		const { reviewChannelDir: channelDir, reviewerUid } = this.#config;
		const filePath = join(
			channelDir,
			`${expectedClaim.review_claim_id}.json`,
		);
		const channel = { channelDir, filePath, reviewerUid };
		let review;
		try {
			const before = clearanceChannelSnapshot(channel);
			review = readReviewAttestation({
				channelDir,
				filePath,
				expectedClaim,
			});
			const after = clearanceChannelSnapshot(channel);
			if (before.some((stat, index) => !unchanged(stat, after[index]))) {
				return { ok: false, reason: "forged_review_channel" };
			}
		} catch {
			return { ok: false, reason: "forged_review_channel" };
		}
		if (!review.ok) {
			return review.reason === "review_binding_mismatch"
				? { ...invalidClearance }
				: { ok: false, reason: review.reason };
		}
		if (review.attestation.verdict !== "approve") {
			return { ...invalidClearance };
		}
		this.#state = Object.freeze({ quarantined: false });
		return { ok: true };
	}
}
