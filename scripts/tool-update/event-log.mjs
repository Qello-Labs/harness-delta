import Database from "better-sqlite3";
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, parse, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
	anchoredTableSchema,
	checkAnchorLedger,
	insertPendingAnchor,
	pinnedIdentity,
} from "./anchored-store.mjs";
import { canonical, digest, fail, ToolUpdateError } from "./manifest.mjs";

const genesis = "0".repeat(64);
const meta = { schema_version: 1, anchoring_mode: "local" };
const lane = z.enum(["codex", "claude_code"]);
const hash = z.string().length(64).regex(/^[a-f0-9]{64}$/);
const eventLink = {
	lane,
	seq: z.int().positive(),
	prev_hash: hash,
	event_hash: hash,
	occurred_at: z.iso.datetime(),
};
const anchorSchema = z.strictObject({
	schema_version: z.literal(1),
	mode: z.literal("local"),
	...eventLink,
});
const sealSchema = z.strictObject({
	schema_version: z.literal(1),
	kind: z.literal("anchoring_transitioned"),
	destination_digest: hash,
	sealed_at: z.iso.datetime(),
});
const anchorRecordSchema = z.union([anchorSchema, sealSchema]);
const eventSchema = z.strictObject({
	...eventLink,
	event_kind: z.enum([
		"candidate_detected",
		"discovery_deduplicated",
		"discovery_failed",
	]),
	period_key: z.iso.date(),
	candidate_id: hash.nullable(),
	observation_id: hash.nullable(),
	result_status: z.enum([
		"metadata_reconciled",
		"release_mismatch",
		"discovery_incomplete",
		"metadata_conflict",
	]),
}).refine((row) =>
	row.period_key === row.occurred_at.slice(0, 10) &&
	(row.event_kind === "discovery_failed") === (row.candidate_id === null) &&
	(row.event_kind === "discovery_failed") ===
		(row.result_status !== "metadata_reconciled")
);
const transitionSchema = z.strictObject({
	...eventLink,
	event_kind: z.literal("anchoring_transitioned"),
	period_key: z.iso.date(),
	candidate_id: z.null(),
	observation_id: z.null(),
	result_status: z.literal("anchoring_transitioned"),
}).refine((row) => row.period_key === row.occurred_at.slice(0, 10));

const hexCheck = (field) =>
	`length(${field}) = 64 AND ${field} NOT GLOB '*[^0-9a-f]*'`;
const eventsTable = (anchored) => `
  CREATE TABLE events (
    lane TEXT NOT NULL CHECK (lane IN ('codex', 'claude_code')),
    seq INTEGER NOT NULL CHECK (seq >= 1),
    event_kind TEXT NOT NULL CHECK (event_kind IN ('candidate_detected', 'discovery_deduplicated', 'discovery_failed'${
	anchored ? ", 'anchoring_transitioned'" : ""
})),
    period_key TEXT NOT NULL CHECK (length(period_key) = 10 AND date(period_key) IS period_key),
    occurred_at TEXT NOT NULL CHECK (substr(occurred_at, 1, 11) = period_key || 'T'
      AND substr(occurred_at, -1) = 'Z' AND datetime(occurred_at) IS NOT NULL),
    candidate_id TEXT CHECK (${hexCheck("candidate_id")}),
    observation_id TEXT CHECK (${hexCheck("observation_id")}),
    result_status TEXT NOT NULL CHECK (result_status IN ('metadata_reconciled', 'release_mismatch', 'discovery_incomplete', 'metadata_conflict'${
	anchored ? ", 'anchoring_transitioned'" : ""
})),
    prev_hash TEXT NOT NULL CHECK (${hexCheck("prev_hash")}),
    event_hash TEXT NOT NULL CHECK (${hexCheck("event_hash")}),
    ${
	anchored
		? `CHECK (event_kind <> 'anchoring_transitioned' OR
      (candidate_id IS NULL AND observation_id IS NULL AND result_status = 'anchoring_transitioned')),
    CHECK (event_kind = 'anchoring_transitioned' OR result_status <> 'anchoring_transitioned'),
    CHECK (event_kind = 'anchoring_transitioned' OR (event_kind = 'discovery_failed') = (candidate_id IS NULL)),
    CHECK (event_kind = 'anchoring_transitioned' OR (event_kind = 'discovery_failed') = (result_status <> 'metadata_reconciled')),`
		: `
    CHECK ((event_kind = 'discovery_failed') = (candidate_id IS NULL)),
    CHECK ((event_kind = 'discovery_failed') = (result_status <> 'metadata_reconciled')),`
}
    CHECK (seq <> 1 OR prev_hash = '${genesis}'),
    PRIMARY KEY (lane, seq)${anchored ? "" : ", UNIQUE (lane, period_key)"}
  ) STRICT;
  ${
	anchored
		? "CREATE UNIQUE INDEX events_discovery_period ON events (lane, period_key) WHERE event_kind <> 'anchoring_transitioned';"
		: ""
}
`;
const appendOnly = `
  CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'append_only_event_log'); END;
  CREATE TRIGGER events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'append_only_event_log'); END;
`;
const schema = `
  CREATE TABLE store_meta (
    schema_version INTEGER PRIMARY KEY CHECK (schema_version = 1),
    anchoring_mode TEXT NOT NULL CHECK (anchoring_mode = 'local')
  ) STRICT;
  INSERT INTO store_meta VALUES (1, 'local');
  ${eventsTable(false)}
  ${appendOnly}
`;

const safeRead = constants.O_RDONLY | constants.O_NOFOLLOW |
	constants.O_NONBLOCK;
const ioCode = (error, code) =>
	error instanceof Error && "code" in error && error.code === code;
const stat = (path) => lstatSync(path, { throwIfNoEntry: false, bigint: true });

export function checkLocalPath(path, kind) {
	const { root } = parse(path);
	const parts = path.slice(root.length).split(sep).filter(Boolean);
	let current = root;
	for (const [index, part] of parts.entries()) {
		current = resolve(current, part);
		const info = stat(current);
		if (!info) return undefined;
		if (index === parts.length - 1 && kind === "file") {
			if (!info.isFile() || info.nlink !== 1n) fail("unsafe_output");
			return info;
		}
		if (!info.isDirectory()) fail("unsafe_output");
	}
	return stat(path);
}

export function localPathContains(parent, child) {
	// Default macOS volumes may alias paths differing only by case or Unicode composition.
	const fold = (path) => path.normalize("NFD").toLowerCase();
	const path = relative(fold(parent), fold(child));
	return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

const validPath = (path) =>
	typeof path === "string" && path.length > 0 && !path.includes("\0");

export function validateStateDbPath(stateDb) {
	if (!validPath(stateDb)) fail("invalid_arguments");
	const db = resolve(stateDb);
	if (db.trim() !== db) fail("unsafe_output");
	for (const path of [db, `${db}-wal`, `${db}-shm`, `${db}-journal`]) {
		checkLocalPath(path, "file");
	}
	return db;
}

export function validateLocalEventPaths({ stateDb, anchorFile }) {
	if (!validPath(anchorFile)) fail("invalid_arguments");
	const db = validateStateDbPath(stateDb);
	const anchor = resolve(anchorFile);
	if (
		localPathContains(dirname(db), anchor) ||
		localPathContains(anchor, dirname(db))
	) fail("unsafe_output");
	checkLocalPath(anchor, "file");
	return { stateDb: db, anchorFile: anchor };
}

export function validateTransitionPaths(input) {
	const paths = validateLocalEventPaths(input);
	if (localPathContains(dirname(paths.anchorFile), dirname(paths.stateDb))) {
		fail("unsafe_output");
	}
	return paths;
}

function newHeads() {
	return {
		codex: { seq: 0, head_hash: genesis },
		claude_code: { seq: 0, head_hash: genesis },
	};
}

function anchorEntry({ lane, seq, prev_hash, event_hash, occurred_at }) {
	return {
		schema_version: 1,
		mode: "local",
		lane,
		seq,
		prev_hash,
		event_hash,
		occurred_at,
	};
}

function readAnchors(anchorFile) {
	let fd;
	try {
		fd = openSync(anchorFile, safeRead);
		if (!fstatSync(fd).isFile()) fail("anchor_integrity_failed");
		const content = new TextDecoder("utf-8", {
			fatal: true,
			ignoreBOM: true,
		}).decode(readFileSync(fd));
		if (content === "") return [];
		if (!content.endsWith("\n")) fail("anchor_integrity_failed");
		return content.slice(0, -1).split("\n").map((line) => {
			const entry = anchorRecordSchema.parse(JSON.parse(line));
			const encoded = canonical(entry);
			if (encoded !== `${line}\n`) fail("anchor_integrity_failed");
			return { entry, encoded };
		});
	} catch (error) {
		if (fd === undefined && ioCode(error, "ENOENT")) return [];
		throw error;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function readEventChains(db, anchored) {
	const heads = newHeads();
	const events = new Map();
	const periods = new Set();
	for (
		const row of db?.prepare("SELECT * FROM events ORDER BY lane, seq")
			.iterate() ?? []
	) {
		const transition = anchored &&
			row.event_kind === "anchoring_transitioned";
		const { event_hash, ...event } =
			(transition ? transitionSchema : eventSchema).parse(row);
		const head = heads[event.lane];
		const period = `${event.lane}:${event.period_key}`;
		if (
			event.seq !== head.seq + 1 || event.prev_hash !== head.head_hash ||
			event_hash !== digest(event) || (!transition && periods.has(period))
		) fail("anchor_integrity_failed");
		if (!transition) periods.add(period);
		heads[event.lane] = { seq: event.seq, head_hash: event_hash };
		events.set(`${event.lane}:${event.seq}`, row);
	}
	return { heads, events };
}

function readLocalChains(db, anchorFile, transitionDigest) {
	if (
		db &&
		canonical(db.prepare("SELECT * FROM store_meta").all()) !==
			canonical([meta])
	) {
		fail("anchor_integrity_failed");
	}
	const { heads, events } = readEventChains(db, false);
	const unverified = new Set(events.keys());
	const anchorHeads = newHeads();
	const records = readAnchors(anchorFile);
	let sealed = false;
	for (const [index, { entry, encoded }] of records.entries()) {
		if ("kind" in entry) {
			if (
				entry.destination_digest !== transitionDigest ||
				index !== records.length - 1
			) {
				fail("anchor_integrity_failed");
			}
			sealed = true;
			continue;
		}
		const head = anchorHeads[entry.lane];
		const key = `${entry.lane}:${entry.seq}`;
		const event = events.get(key);
		if (
			entry.seq !== head.seq + 1 || entry.prev_hash !== head.head_hash ||
			!event || canonical(anchorEntry(event)) !== encoded
		) fail("anchor_integrity_failed");
		anchorHeads[entry.lane] = {
			seq: entry.seq,
			head_hash: entry.event_hash,
		};
		unverified.delete(key);
	}
	if (unverified.size) fail("anchor_integrity_failed");
	return { heads, events, sealed };
}

function verificationSnapshot({ stateDb, anchorFile }) {
	const files = [stateDb, `${stateDb}-wal`, anchorFile].map((path) =>
		path === undefined ? undefined : checkLocalPath(path, "file")
	);
	return {
		dbExists: files[0] !== undefined,
		hasWal: (files[1]?.size ?? 0n) > 0n,
		identity: files.map((info) =>
			info &&
			`${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
		).join("|"),
	};
}

function openReadOnly(uri) {
	// Early Node 24 emits an import-time SQLite notice. Preserve the CLI's empty stderr contract.
	const emitWarning = process.emitWarning;
	process.emitWarning = function (warning, ...options) {
		if (
			warning ===
				"SQLite is an experimental feature and might change at any time" &&
			options[0] === "ExperimentalWarning"
		) return;
		return emitWarning.call(this, warning, ...options);
	};
	try {
		const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
		return new DatabaseSync(uri, { readOnly: true });
	} finally {
		process.emitWarning = emitWarning;
	}
}

function inspectReadOnly(
	paths,
	inspect,
	{ allowNew = false, requireShm = false } = {},
) {
	try {
		const before = verificationSnapshot(paths);
		if (!before.dbExists && (!allowNew || before.hasWal)) {
			fail("anchor_integrity_failed");
		}
		let db;
		try {
			if (before.dbExists) {
				if (
					requireShm && before.hasWal &&
					!checkLocalPath(`${paths.stateDb}-shm`, "file")
				) {
					fail("anchor_integrity_failed");
				}
				// The writer addon cannot pass SQLite URI options; a plain read-only open can create sidecars.
				// Immutable mode is only safe when there is no WAL content to read.
				const uri = `${pathToFileURL(paths.stateDb).href}?${
					before.hasWal ? "readonly_shm=1" : "immutable=1"
				}`;
				db = openReadOnly(uri);
			}
			const unchanged = () => {
				if (before.identity !== verificationSnapshot(paths).identity) {
					fail("anchor_integrity_failed");
				}
			};
			const result = inspect(db, unchanged);
			unchanged();
			return result;
		} finally {
			db?.close();
		}
	} catch (error) {
		if (error instanceof ToolUpdateError) throw error;
		return fail("anchor_integrity_failed");
	}
}

export function verifyLocalEventLog(paths) {
	const safe = validateLocalEventPaths(paths);
	return inspectReadOnly(
		safe,
		(db) => readLocalChains(db, safe.anchorFile).heads,
	);
}

function persistAnchorRecord(anchorFile, record, { resync = false } = {}) {
	const created = !checkLocalPath(anchorFile, "file");
	if (resync && created) fail("anchor_integrity_failed");
	const parent = dirname(anchorFile);
	if (created) mkdirSync(parent, { recursive: true, mode: 0o700 });
	const fd = openSync(
		anchorFile,
		(resync ? 0 : constants.O_CREAT) | constants.O_APPEND |
			constants.O_WRONLY |
			constants.O_NOFOLLOW | constants.O_NONBLOCK,
		0o600,
	);
	try {
		const info = fstatSync(fd);
		if (!info.isFile() || info.nlink !== 1) fail("anchor_integrity_failed");
		if (!resync) writeFileSync(fd, canonical(record));
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	if (created || "kind" in record) {
		const dir = openSync(parent, safeRead | constants.O_DIRECTORY);
		try {
			fsyncSync(dir);
		} finally {
			closeSync(dir);
		}
	}
}

export function sealTransitionAnchor(
	anchorFile,
	{ destinationDigest, transitionedAt, sealed },
) {
	const record = sealSchema.parse({
		schema_version: 1,
		kind: "anchoring_transitioned",
		destination_digest: destinationDigest,
		sealed_at: transitionedAt,
	});
	try {
		// A visible seal may have survived a process crash before its fsync.
		persistAnchorRecord(anchorFile, record, { resync: sealed });
	} catch {
		fail("anchor_integrity_failed");
	}
}

function insertEvent(db, input, shape) {
	const { lane } = input;
	const previous = db.prepare(
		"SELECT seq, event_hash FROM events WHERE lane = ? ORDER BY seq DESC LIMIT 1",
	).get(lane);
	const event = {
		...input,
		seq: (previous?.seq ?? 0) + 1,
		prev_hash: previous?.event_hash ?? genesis,
	};
	const row = shape.parse({ ...event, event_hash: digest(event) });
	db.prepare(
		`INSERT INTO events VALUES (@lane, @seq, @event_kind, @period_key, @occurred_at,
      @candidate_id, @observation_id, @result_status, @prev_hash, @event_hash)`,
	).run(row);
	return row;
}

function writer(db, { anchorFile, fault, pin }) {
	const commit = db.transaction((input) => {
		const row = insertEvent(db, input, eventSchema);
		if (pin) insertPendingAnchor(db, pin, row);
		return row;
	});
	return {
		hasPeriod: (lane, period) =>
			!!db.prepare(
				"SELECT 1 FROM events WHERE lane = ? AND period_key = ? AND event_kind <> 'anchoring_transitioned'",
			).get(lane, period),
		hasCandidate: (lane, id) =>
			!!db.prepare(
				"SELECT 1 FROM events WHERE lane = ? AND candidate_id = ?",
			).get(lane, id),
		protectedObservations: () =>
			new Set(
				db.prepare(
					"SELECT observation_id FROM events WHERE event_kind = 'candidate_detected' AND observation_id IS NOT NULL",
				)
					.pluck().all(),
			),
		append(input) {
			const row = commit.immediate(input);
			if (pin) return row;
			try {
				fault?.();
				persistAnchorRecord(anchorFile, anchorEntry(row));
			} catch {
				fail("anchor_integrity_failed");
			}
			return row;
		},
	};
}

function acquireLock(path) {
	checkLocalPath(path, "file");
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	try {
		return openSync(
			path,
			constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW |
				constants.O_WRONLY,
			0o600,
		);
	} catch (error) {
		if (ioCode(error, "EEXIST")) {
			checkLocalPath(path, "file");
			fail("concurrent_run_active");
		}
		throw error;
	}
}

export async function withEventLogLock(stateDb, use, { create = false } = {}) {
	if (!create && !checkLocalPath(stateDb, "file")) {
		fail("anchor_integrity_failed");
	}
	const lock = `${stateDb}.lock`;
	const fd = acquireLock(lock);
	try {
		return await use();
	} finally {
		try {
			const owned = fstatSync(fd, { bigint: true });
			const current = stat(lock);
			if (current?.ino === owned.ino && current.dev === owned.dev) {
				unlinkSync(lock);
			}
		} finally {
			closeSync(fd);
		}
	}
}

export async function withEventLogWriter(
	stateDb,
	use,
	{ create = false } = {},
) {
	const exists = !!checkLocalPath(stateDb, "file");
	const db = new Database(stateDb, {
		fileMustExist: exists || !create,
		timeout: 0,
	});
	try {
		if (db.pragma("journal_mode = WAL", { simple: true }) !== "wal") {
			fail("anchor_integrity_failed");
		}
		db.pragma("foreign_keys = ON");
		db.pragma("synchronous = FULL");
		if (!exists) db.transaction(() => db.exec(schema)).immediate();
		return await use(db);
	} finally {
		db.close();
	}
}

export async function withLocalEventLog(input, use, fault) {
	const paths = validateLocalEventPaths(input);
	return await withEventLogLock(paths.stateDb, async () => {
		await input.beforeVerify?.();
		inspectReadOnly(paths, (db) => readLocalChains(db, paths.anchorFile), {
			allowNew: true,
		});
		return await withEventLogWriter(
			paths.stateDb,
			(db) => use(writer(db, { anchorFile: paths.anchorFile, fault })),
			{ create: true },
		);
	}, { create: true });
}

function mode(db) {
	return db?.prepare("SELECT anchoring_mode FROM store_meta").get()
		?.anchoring_mode ?? "local";
}

export function inspectTransitionSource(paths, destinationDigest) {
	return inspectReadOnly(paths, (db, unchanged) => {
		if (mode(db) === "anchored") fail("already_anchored");
		return {
			...readLocalChains(db, paths.anchorFile, destinationDigest),
			unchanged,
		};
	}, { requireShm: true });
}

export function readAnchoredStore(db, destination) {
	try {
		return checkAnchorLedger(db, readEventChains(db, true), destination);
	} catch (error) {
		if (error instanceof ToolUpdateError) throw error;
		return fail("anchor_integrity_failed");
	}
}

export function requireRunningStore(store, knownStop = false) {
	if (store.meta.stopped_reason !== null) {
		fail(knownStop ? store.meta.stopped_reason : "anchor_integrity_failed");
	}
}

export function inspectAnchoredStore(paths, destination) {
	return inspectReadOnly(
		paths,
		(db, unchanged) => ({
			...readAnchoredStore(db, destination),
			unchanged,
		}),
		{
			requireShm: true,
		},
	);
}

export function upgradeEventLog(db, anchorFile, destination, transitionedAt) {
	const identity = pinnedIdentity(destination);
	const destinationDigest = digest(identity);
	db.transaction(() => {
		if (!readLocalChains(db, anchorFile, destinationDigest).sealed) {
			fail("anchor_integrity_failed");
		}
		db.exec(`ALTER TABLE events RENAME TO local_events;
			${eventsTable(true)}
			INSERT INTO events SELECT * FROM local_events;
			DROP TABLE local_events;
			${appendOnly}
			DROP TABLE store_meta;
			${anchoredTableSchema}`);
		db.prepare(
			`INSERT INTO store_meta VALUES (2, 'anchored', @repository_id, @issue_id,
			@anchor_author_id, @destination_digest, @transitioned_at, NULL)`,
		).run({
			...identity,
			destination_digest: destinationDigest,
			transitioned_at: transitionedAt,
		});
		for (const product of lane.options) {
			const row = insertEvent(db, {
				lane: product,
				event_kind: "anchoring_transitioned",
				period_key: transitionedAt.slice(0, 10),
				occurred_at: transitionedAt,
				candidate_id: null,
				observation_id: null,
				result_status: "anchoring_transitioned",
			}, transitionSchema);
			insertPendingAnchor(db, identity, row);
		}
		readAnchoredStore(db, destination);
	}).immediate();
}

export function validateOperationalEventPaths(input) {
	if (input.anchorFile !== undefined) return validateLocalEventPaths(input);
	return { stateDb: validateStateDbPath(input.stateDb) };
}

export async function withOperationalEventLog(input, use, fault) {
	const paths = validateOperationalEventPaths(input);
	return await withEventLogLock(paths.stateDb, async () => {
		await input.beforeVerify?.();
		const pin = inspectReadOnly(paths, (db) => {
			if (mode(db) === "anchored") {
				const store = readAnchoredStore(db);
				requireRunningStore(store);
				if (store.pending.length) fail("anchor_pending");
				return store.pin;
			}
			if (paths.anchorFile === undefined) fail("invalid_arguments");
			readLocalChains(db, paths.anchorFile);
			return undefined;
		}, { allowNew: true });
		return await withEventLogWriter(
			paths.stateDb,
			(db) => use(writer(db, { ...paths, pin, fault })),
			{ create: !pin },
		);
	}, { create: paths.anchorFile !== undefined });
}
