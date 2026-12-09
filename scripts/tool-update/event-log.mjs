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

const hexCheck = (field) =>
	`length(${field}) = 64 AND ${field} NOT GLOB '*[^0-9a-f]*'`;
const schema = `
  CREATE TABLE store_meta (
    schema_version INTEGER PRIMARY KEY CHECK (schema_version = 1),
    anchoring_mode TEXT NOT NULL CHECK (anchoring_mode = 'local')
  ) STRICT;
  INSERT INTO store_meta VALUES (1, 'local');
  CREATE TABLE events (
    lane TEXT NOT NULL CHECK (lane IN ('codex', 'claude_code')),
    seq INTEGER NOT NULL CHECK (seq >= 1),
    event_kind TEXT NOT NULL CHECK (event_kind IN ('candidate_detected', 'discovery_deduplicated', 'discovery_failed')),
    period_key TEXT NOT NULL CHECK (length(period_key) = 10 AND date(period_key) IS period_key),
    occurred_at TEXT NOT NULL CHECK (substr(occurred_at, 1, 11) = period_key || 'T'
      AND substr(occurred_at, -1) = 'Z' AND datetime(occurred_at) IS NOT NULL),
    candidate_id TEXT CHECK (${hexCheck("candidate_id")}),
    observation_id TEXT CHECK (${hexCheck("observation_id")}),
    result_status TEXT NOT NULL CHECK (result_status IN ('metadata_reconciled', 'release_mismatch', 'discovery_incomplete', 'metadata_conflict')),
    prev_hash TEXT NOT NULL CHECK (${hexCheck("prev_hash")}),
    event_hash TEXT NOT NULL CHECK (${hexCheck("event_hash")}),
    CHECK ((event_kind = 'discovery_failed') = (candidate_id IS NULL)),
    CHECK ((event_kind = 'discovery_failed') = (result_status <> 'metadata_reconciled')),
    CHECK (seq <> 1 OR prev_hash = '${genesis}'),
    PRIMARY KEY (lane, seq),
    UNIQUE (lane, period_key)
  ) STRICT;
  CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'append_only_event_log'); END;
  CREATE TRIGGER events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'append_only_event_log'); END;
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

export function validateLocalEventPaths({ stateDb, anchorFile }) {
	if (
		[stateDb, anchorFile].some((path) =>
			typeof path !== "string" || path.length === 0 || path.includes("\0")
		)
	) fail("invalid_arguments");
	const db = resolve(stateDb);
	const anchor = resolve(anchorFile);
	if (
		db.trim() !== db || localPathContains(dirname(db), anchor) ||
		localPathContains(anchor, dirname(db))
	) fail("unsafe_output");
	for (
		const path of [db, `${db}-wal`, `${db}-shm`, `${db}-journal`, anchor]
	) checkLocalPath(path, "file");
	return { stateDb: db, anchorFile: anchor };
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
			const entry = anchorSchema.parse(JSON.parse(line));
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

function verifyChains(db, anchorFile) {
	const heads = newHeads();
	const expected = new Map();
	const key = (row) => `${row.lane}:${row.seq}`;
	if (db) {
		const metadata = db.prepare("SELECT * FROM store_meta").all();
		if (canonical(metadata) !== canonical([meta])) {
			fail("anchor_integrity_failed");
		}
		const periods = new Set();
		for (
			const raw of db.prepare("SELECT * FROM events ORDER BY lane, seq")
				.iterate()
		) {
			const { event_hash, ...event } = eventSchema.parse(raw);
			const head = heads[event.lane];
			const period = `${event.lane}:${event.period_key}`;
			if (
				event.seq !== head.seq + 1 ||
				event.prev_hash !== head.head_hash ||
				event_hash !== digest(event) || periods.has(period)
			) {
				fail("anchor_integrity_failed");
			}
			periods.add(period);
			heads[event.lane] = { seq: event.seq, head_hash: event_hash };
			expected.set(
				key(event),
				canonical(anchorEntry({ ...event, event_hash })),
			);
		}
	}
	const anchorHeads = newHeads();
	for (const { entry, encoded } of readAnchors(anchorFile)) {
		const head = anchorHeads[entry.lane];
		if (
			entry.seq !== head.seq + 1 || entry.prev_hash !== head.head_hash ||
			expected.get(key(entry)) !== encoded
		) fail("anchor_integrity_failed");
		anchorHeads[entry.lane] = {
			seq: entry.seq,
			head_hash: entry.event_hash,
		};
		expected.delete(key(entry));
	}
	if (expected.size) fail("anchor_integrity_failed");
	return heads;
}

function verificationSnapshot({ stateDb, anchorFile }) {
	const files = [stateDb, `${stateDb}-wal`, anchorFile].map((path) =>
		checkLocalPath(path, "file")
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

function verifyReadOnly(paths, allowNew = false) {
	try {
		const before = verificationSnapshot(paths);
		if (!before.dbExists && (!allowNew || before.hasWal)) {
			fail("anchor_integrity_failed");
		}
		let db;
		try {
			if (before.dbExists) {
				// The writer addon cannot pass SQLite URI options; a plain read-only open can create sidecars.
				// Immutable mode is only safe when there is no WAL content to read.
				const uri = `${pathToFileURL(paths.stateDb).href}?${
					before.hasWal ? "readonly_shm=1" : "immutable=1"
				}`;
				db = openReadOnly(uri);
			}
			const heads = verifyChains(db, paths.anchorFile);
			if (before.identity !== verificationSnapshot(paths).identity) {
				fail("anchor_integrity_failed");
			}
			return heads;
		} finally {
			db?.close();
		}
	} catch (error) {
		if (error instanceof ToolUpdateError) throw error;
		return fail("anchor_integrity_failed");
	}
}

export function verifyLocalEventLog(paths) {
	return verifyReadOnly(validateLocalEventPaths(paths));
}

function appendAnchor(anchorFile, row) {
	const created = !checkLocalPath(anchorFile, "file");
	const parent = dirname(anchorFile);
	if (created) mkdirSync(parent, { recursive: true, mode: 0o700 });
	const fd = openSync(
		anchorFile,
		constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY |
			constants.O_NOFOLLOW | constants.O_NONBLOCK,
		0o600,
	);
	try {
		if (!fstatSync(fd).isFile()) fail("anchor_integrity_failed");
		writeFileSync(fd, canonical(anchorEntry(row)));
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	if (created) {
		const dir = openSync(parent, safeRead | constants.O_DIRECTORY);
		try {
			fsyncSync(dir);
		} finally {
			closeSync(dir);
		}
	}
}

function writer(db, anchorFile, fault) {
	const commit = db.transaction((input) => {
		const { lane } = input;
		const previous = db.prepare(
			"SELECT seq, event_hash FROM events WHERE lane = ? ORDER BY seq DESC LIMIT 1",
		).get(lane);
		const event = {
			...input,
			seq: (previous?.seq ?? 0) + 1,
			prev_hash: previous?.event_hash ?? genesis,
		};
		const row = eventSchema.parse({ ...event, event_hash: digest(event) });
		db.prepare(
			`INSERT INTO events VALUES (@lane, @seq, @event_kind, @period_key, @occurred_at,
      @candidate_id, @observation_id, @result_status, @prev_hash, @event_hash)`,
		).run(row);
		return row;
	});
	return {
		hasPeriod: (lane, period) =>
			!!db.prepare(
				"SELECT 1 FROM events WHERE lane = ? AND period_key = ?",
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
			try {
				fault?.();
				appendAnchor(anchorFile, row);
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

export async function withLocalEventLog(input, use, fault) {
	const paths = validateLocalEventPaths(input);
	const lock = `${paths.stateDb}.lock`;
	const fd = acquireLock(lock);
	try {
		await input.beforeVerify?.();
		verifyReadOnly(paths, true);
		const exists = !!checkLocalPath(paths.stateDb, "file");
		const db = new Database(paths.stateDb, {
			fileMustExist: exists,
			timeout: 0,
		});
		try {
			if (db.pragma("journal_mode = WAL", { simple: true }) !== "wal") {
				fail("anchor_integrity_failed");
			}
			db.pragma("foreign_keys = ON");
			db.pragma("synchronous = FULL");
			if (!exists) db.transaction(() => db.exec(schema)).immediate();
			return await use(writer(db, paths.anchorFile, fault));
		} finally {
			db.close();
		}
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
