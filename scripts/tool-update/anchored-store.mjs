import { z } from "zod";
import { digest, fail } from "./manifest.mjs";

export const anchorStops = [
	"anchor_rollback",
	"anchor_divergence",
	"acknowledged_anchor_missing",
];
const id = z.int().positive();
const hash = z.string().regex(/^[a-f0-9]{64}(?![\s\S])/);
const identity = { repository_id: id, issue_id: id, anchor_author_id: id };
const metadata = z.strictObject({
	...identity,
	schema_version: z.literal(2),
	anchoring_mode: z.literal("anchored"),
	destination_digest: hash,
	transitioned_at: z.iso.datetime(),
	stopped_reason: z.enum(anchorStops).nullable(),
});

export const anchorFields = {
	lane: z.enum(["codex", "claude_code"]),
	seq: id,
	head_digest: hash,
	idempotency_key: hash,
};
const pendingSchema = z.strictObject({
	...anchorFields,
	anchor_id: hash,
	created_at: z.iso.datetime(),
});
const receiptSchema = z.strictObject({
	...anchorFields,
	remote_comment_id: id,
	anchor_author_id: id,
	acknowledged_at: z.iso.datetime(),
});

export const anchoredTableSchema = `
  CREATE TABLE store_meta (
    schema_version INTEGER PRIMARY KEY CHECK (schema_version = 2),
    anchoring_mode TEXT NOT NULL CHECK (anchoring_mode = 'anchored'),
    repository_id INTEGER NOT NULL,
    issue_id INTEGER NOT NULL,
    anchor_author_id INTEGER NOT NULL,
    destination_digest TEXT NOT NULL,
    transitioned_at TEXT NOT NULL,
    stopped_reason TEXT
  ) STRICT;
  CREATE TRIGGER store_meta_no_repin BEFORE UPDATE OF schema_version, anchoring_mode,
    repository_id, issue_id, anchor_author_id, destination_digest, transitioned_at ON store_meta
    BEGIN SELECT RAISE(ABORT, 'immutable_anchor_binding'); END;
  CREATE TRIGGER store_meta_no_delete BEFORE DELETE ON store_meta
    BEGIN SELECT RAISE(ABORT, 'immutable_anchor_binding'); END;
  CREATE TRIGGER store_meta_no_replace BEFORE INSERT ON store_meta WHEN EXISTS (SELECT 1 FROM store_meta)
    BEGIN SELECT RAISE(ABORT, 'immutable_anchor_binding'); END;
  CREATE TRIGGER store_meta_no_resume BEFORE UPDATE OF stopped_reason ON store_meta WHEN OLD.stopped_reason IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'immutable_anchor_stop'); END;
  CREATE TABLE pending_anchors (
    anchor_id TEXT PRIMARY KEY, lane TEXT NOT NULL, seq INTEGER NOT NULL, head_digest TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL,
    FOREIGN KEY (lane, seq) REFERENCES events(lane, seq), UNIQUE (lane, seq)
  ) STRICT;
  CREATE TABLE anchor_receipts (
    idempotency_key TEXT PRIMARY KEY, lane TEXT NOT NULL, seq INTEGER NOT NULL, head_digest TEXT NOT NULL,
    remote_comment_id INTEGER NOT NULL UNIQUE, anchor_author_id INTEGER NOT NULL, acknowledged_at TEXT NOT NULL,
    FOREIGN KEY (lane, seq) REFERENCES events(lane, seq), UNIQUE (lane, seq)
  ) STRICT;
`;

export function pinnedIdentity({ repository_id, issue_id, anchor_author_id }) {
	return { repository_id, issue_id, anchor_author_id };
}

export function anchorForEvent({ repository_id, issue_id }, event) {
	const fields = {
		lane: event.lane,
		seq: event.seq,
		head_digest: event.event_hash,
	};
	return {
		...fields,
		idempotency_key: digest({
			kind: "event_anchor",
			repository_id,
			issue_id,
			...fields,
		}),
	};
}

export function insertPendingAnchor(db, pin, event) {
	const anchor = anchorForEvent(pin, event);
	db.prepare(`INSERT INTO pending_anchors VALUES (@anchor_id, @lane, @seq,
		@head_digest, @idempotency_key, @created_at)`).run({
		...anchor,
		anchor_id: anchor.idempotency_key,
		created_at: event.occurred_at,
	});
}

export const anchorPosition = (row) => `${row.lane}:${row.seq}`;
export const sameAnchor = (a, b) =>
	a.lane === b.lane && a.seq === b.seq && a.head_digest === b.head_digest &&
	a.idempotency_key === b.idempotency_key;

function coverage(events, meta) {
	const transitioned = new Set();
	const obligations = new Set();
	for (const [position, row] of events) {
		if (row.event_kind === "anchoring_transitioned") {
			if (
				transitioned.has(row.lane) ||
				row.occurred_at !== meta.transitioned_at
			) {
				fail("anchor_integrity_failed");
			}
			transitioned.add(row.lane);
		}
		if (transitioned.has(row.lane)) obligations.add(position);
	}
	if (transitioned.size !== 2) fail("anchor_integrity_failed");
	return obligations;
}

function consumeObligation(row, obligations, events, pin) {
	const position = anchorPosition(row);
	if (
		!obligations.delete(position) ||
		!sameAnchor(row, anchorForEvent(pin, events.get(position)))
	) {
		fail("anchor_integrity_failed");
	}
	return events.get(position);
}

export function checkAnchorLedger(db, chains, destination) {
	const [meta] = z.tuple([metadata]).parse(
		db.prepare("SELECT * FROM store_meta").all(),
	);
	const pin = pinnedIdentity(meta);
	if (digest(pin) !== meta.destination_digest) {
		fail("anchor_integrity_failed");
	}
	if (
		destination &&
		digest(pinnedIdentity(destination)) !== meta.destination_digest
	) fail("destination_drift");
	const { events } = chains;
	const obligations = coverage(events, meta);
	const pending = z.array(pendingSchema).parse(
		db.prepare("SELECT * FROM pending_anchors ORDER BY lane, seq").all(),
	);
	const receipts = z.array(receiptSchema).parse(
		db.prepare("SELECT * FROM anchor_receipts ORDER BY lane, seq").all(),
	);
	const remoteIds = new Set();
	for (const row of receipts) {
		consumeObligation(row, obligations, events, pin);
		if (
			row.anchor_author_id !== pin.anchor_author_id ||
			remoteIds.has(row.remote_comment_id)
		) fail("anchor_integrity_failed");
		remoteIds.add(row.remote_comment_id);
	}
	for (const row of pending) {
		const event = consumeObligation(row, obligations, events, pin);
		if (
			row.anchor_id !== row.idempotency_key ||
			row.created_at !== event.occurred_at ||
			row.seq !== chains.heads[row.lane].seq
		) fail("anchor_integrity_failed");
	}
	if (obligations.size) fail("anchor_integrity_failed");
	return { ...chains, meta, pin, pending, receipts };
}

export function reconcileRemote(store, pin, remote) {
	const byPosition = new Map();
	const byComment = new Map();
	for (const row of remote) {
		if (row.seq > store.heads[row.lane].seq) {
			return { stop: "anchor_rollback" };
		}
		const position = anchorPosition(row);
		const event = store.events.get(position);
		const prior = byComment.get(row.remote_comment_id);
		if (
			!event || !sameAnchor(row, anchorForEvent(pin, event)) ||
			(prior && !sameAnchor(prior, row))
		) {
			return { stop: "anchor_divergence" };
		}
		byComment.set(row.remote_comment_id, row);
		byPosition.set(position, row);
	}
	for (const row of store.receipts ?? []) {
		if (!byComment.has(row.remote_comment_id)) {
			return { stop: "acknowledged_anchor_missing" };
		}
		if (!sameAnchor(row, byComment.get(row.remote_comment_id))) {
			return { stop: "anchor_divergence" };
		}
	}
	const acknowledge = [];
	for (const row of store.pending ?? []) {
		const remoteRow = byPosition.get(anchorPosition(row));
		if (remoteRow) acknowledge.push(remoteRow);
	}
	return { acknowledge };
}

export function acknowledgeAnchors(db, anchors, pin, now) {
	const insert = db.prepare(
		`INSERT INTO anchor_receipts VALUES (@idempotency_key, @lane,
		@seq, @head_digest, @remote_comment_id, @anchor_author_id, @acknowledged_at)`,
	);
	const remove = db.prepare(
		"DELETE FROM pending_anchors WHERE idempotency_key = ?",
	);
	db.transaction(() => {
		for (const row of anchors) {
			insert.run({
				...row,
				anchor_author_id: pin.anchor_author_id,
				acknowledged_at: now,
			});
			if (remove.run(row.idempotency_key).changes !== 1) {
				fail("anchor_integrity_failed");
			}
		}
	}).immediate();
}
