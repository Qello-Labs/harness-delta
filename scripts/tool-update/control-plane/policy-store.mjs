import { randomUUID } from "node:crypto";
import { closeSync, constants, openSync, readSync } from "node:fs";
import Database from "better-sqlite3";
import { z } from "zod";
import {
	canonicalJson,
	computeScopeDigest,
	deriveImplChange,
	digest,
	hashRecord,
	laneSchema,
	nonce,
	numericId,
	opaqueId,
	parseHumanCommand,
	permitManifestSchema,
	projectModelContext,
	projectOpsCard,
	sha,
	sortedUnique,
	utc,
} from "./protocol.mjs";
import {
	assertPolicyReadClient,
	d7ControlPlaneConfig,
	inspectLocalPath,
	pathsOverlap,
	readReviewAttestation,
	reviewBindingSchema,
} from "./principals.mjs";

const syntheticStoreMarker = "p2a_isolated_synthetic";
const appId = 0x48445032;
const zero = "0".repeat(64);
const minute = 60_000;
const micros = z.int().nonnegative().max(1_000_000_000_000_000);
const millis = z.int().nonnegative();
const iso = (ms) => new Date(ms).toISOString();
const generatedId = () => randomUUID();
const deny = (reason) => ({ ok: false, reason });
const ok = Object.freeze({ ok: true });
const policyDelivery = new WeakMap();

export function redeemPolicyDeliveryOrder(policy, order, kind, publish) {
	const redeem = policyDelivery.get(policy);
	if (!redeem) throw new Error("delivery_order_required");
	return redeem(order, kind, publish);
}
const activeClaims = "('claimed','intent_committed','dispatched','ambiguous')";
const blockingStates = new Set([
	"idle",
	"escalated",
	"blocked",
	"quarantined",
	"failed",
	"denied",
	"expired",
	"superseded",
	"closed_evidence_only",
	"closed_branch_evidence",
]);

const tables = `
CREATE TABLE store_meta (
 schema_version INTEGER PRIMARY KEY CHECK(schema_version = 1), anchoring_mode TEXT NOT NULL CHECK(anchoring_mode = 'anchored'),
 synthetic INTEGER NOT NULL CHECK(synthetic = 1), stopped_reason TEXT, config_digest TEXT NOT NULL, main_base_digest TEXT,
 supervisor_token_day TEXT, supervisor_tokens INTEGER NOT NULL DEFAULT 0, supervisor_turn_id TEXT, supervisor_turn_lane TEXT,
 supervisor_turn_max INTEGER
) STRICT;
CREATE TABLE lanes (
 lane TEXT PRIMARY KEY CHECK(lane IN ('codex','claude_code')), generation INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'idle',
 active_candidate_id TEXT, active_source_digest TEXT, dependencies_digest TEXT, parked_json TEXT, pending_review_json TEXT,
 r3_claimed INTEGER NOT NULL DEFAULT 0, paused_reason TEXT, wake_count_window_start INTEGER, wake_count_in_window INTEGER NOT NULL DEFAULT 0,
 tokens_used_today INTEGER NOT NULL DEFAULT 0, token_day TEXT
) STRICT;
INSERT INTO lanes (lane) VALUES ('codex'), ('claude_code');
CREATE TABLE events (
 lane TEXT NOT NULL REFERENCES lanes, seq INTEGER NOT NULL, generation INTEGER NOT NULL, authority_bearing INTEGER NOT NULL CHECK(authority_bearing IN (0,1)),
 event_kind TEXT NOT NULL, payload_json TEXT NOT NULL, occurred_at TEXT NOT NULL, prev_hash TEXT NOT NULL, event_hash TEXT NOT NULL,
 PRIMARY KEY (lane,seq)
) STRICT;
CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'append_only_event_log'); END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'append_only_event_log'); END;
CREATE TABLE pending_anchors (
 anchor_id TEXT PRIMARY KEY, lane TEXT NOT NULL, seq INTEGER NOT NULL, head_digest TEXT NOT NULL,
 idempotency_key TEXT NOT NULL UNIQUE, intent_id TEXT, created_at TEXT NOT NULL, FOREIGN KEY(lane,seq) REFERENCES events
) STRICT;
CREATE TABLE anchor_receipts (
 idempotency_key TEXT PRIMARY KEY, lane TEXT NOT NULL, seq INTEGER NOT NULL, head_digest TEXT NOT NULL,
 remote_comment_id INTEGER NOT NULL UNIQUE, anchor_author_id INTEGER NOT NULL, acknowledged_at TEXT NOT NULL,
 FOREIGN KEY(lane,seq) REFERENCES events
) STRICT;
CREATE TABLE consumed_comments (comment_id INTEGER PRIMARY KEY, lane TEXT NOT NULL REFERENCES lanes, command_kind TEXT NOT NULL, consumed_at TEXT NOT NULL) STRICT;
CREATE TABLE nonce_ledger (nonce TEXT PRIMARY KEY, target_id TEXT NOT NULL, issued_at INTEGER NOT NULL, consumed_at INTEGER) STRICT;
CREATE TABLE cards_and_nonces (
 card_id TEXT PRIMARY KEY, nonce TEXT NOT NULL UNIQUE REFERENCES nonce_ledger, lane TEXT NOT NULL REFERENCES lanes, generation INTEGER NOT NULL,
 scope_digest TEXT NOT NULL, manifest_json TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('open','approved','denied','held','expired','superseded','revoked')),
 not_after INTEGER NOT NULL, created_at INTEGER NOT NULL, published_comment_id INTEGER
) STRICT;
CREATE TABLE human_tasks (
 task_id TEXT PRIMARY KEY, nonce TEXT NOT NULL UNIQUE REFERENCES nonce_ledger, lane TEXT NOT NULL REFERENCES lanes, generation INTEGER NOT NULL,
 not_after INTEGER NOT NULL, completed INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE revoked_policies (policy_id TEXT PRIMARY KEY) STRICT;
CREATE TABLE mtd_observations (
 id INTEGER PRIMARY KEY, card_id TEXT NOT NULL REFERENCES cards_and_nonces, billing_principal_id TEXT NOT NULL, amount_micros INTEGER NOT NULL,
 currency TEXT NOT NULL, observed_at INTEGER NOT NULL, comment_created_at INTEGER NOT NULL, comment_id INTEGER NOT NULL UNIQUE REFERENCES consumed_comments
) STRICT;
CREATE TABLE claims (
 claim_id TEXT PRIMARY KEY, card_id TEXT NOT NULL REFERENCES cards_and_nonces, lane TEXT NOT NULL REFERENCES lanes, generation INTEGER NOT NULL,
 step_index INTEGER NOT NULL, step_kind TEXT NOT NULL, scope_digest TEXT NOT NULL, source_digest TEXT NOT NULL, dependencies_digest TEXT NOT NULL,
 reserved_micros INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('claimed','intent_committed','dispatched','completed','failed','ambiguous','expired','not_launched')),
 claim_deadline INTEGER NOT NULL, created_at INTEGER NOT NULL, tested_tree_digest TEXT,
 evidence_status TEXT NOT NULL DEFAULT 'current', evidence_reviewed INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE UNIQUE INDEX only_one_active_claim ON claims ((1)) WHERE state IN ${activeClaims};
CREATE TABLE dispatch_intents (
 intent_id TEXT PRIMARY KEY, claim_id TEXT NOT NULL UNIQUE REFERENCES claims, anchor_idempotency_key TEXT NOT NULL UNIQUE,
 launch_deadline INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending_anchor','ready','launched','not_launched','ambiguous')),
 receipt_id TEXT UNIQUE, dispatched_at INTEGER, launch_started_at INTEGER
) STRICT;
CREATE TABLE budget_ledger (
 claim_id TEXT PRIMARY KEY REFERENCES claims, period TEXT NOT NULL, lane TEXT NOT NULL REFERENCES lanes, total_cap_micros INTEGER NOT NULL,
 lane_cap_micros INTEGER NOT NULL, reserved_micros INTEGER NOT NULL, settled_micros INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE queues (
 queue_id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('live_run','merge')), lane TEXT NOT NULL REFERENCES lanes, generation INTEGER NOT NULL,
 card_id TEXT REFERENCES cards_and_nonces, step_index INTEGER, state TEXT NOT NULL CHECK(state IN ('queued','active','closed','revoked'))
) STRICT;
CREATE UNIQUE INDEX one_active_in_queue ON queues (kind) WHERE state = 'active';
CREATE TABLE worker_claims (
 claim_id TEXT PRIMARY KEY, lane TEXT NOT NULL REFERENCES lanes, generation INTEGER NOT NULL, step TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE,
 binding_json TEXT, state TEXT NOT NULL DEFAULT 'open'
) STRICT;`;

const destinationSchema = z.strictObject({
	repository_id: numericId,
	issue_id: numericId,
	approver_user_id: numericId,
	anchor_author_id: numericId,
});
const budgetsSchema = z.strictObject({
	total: micros,
	codex: micros,
	claude_code: micros,
});
const standingSchema = z.strictObject({
	policy_id: opaqueId,
	policy_digest: digest,
	not_after: utc,
	scope_digests: sortedUnique(digest),
});
const guardsSchema = z.strictObject({
	maxWakesPerLanePerHour: numericId,
	maxTokensPerDay: numericId,
});
const candidateSchema = z.strictObject({
	candidate_id: opaqueId,
	source_digest: digest,
	dependencies_digest: digest,
});
const claimRequestSchema = z.strictObject({
	card_id: opaqueId,
	step_index: z.int().nonnegative(),
	scope_digest: digest,
	claimDeadlineMs: numericId,
});
const claimReceiptSchema = z.strictObject({
	receipt_id: opaqueId,
	started_at: utc,
});
const implementerFamily = z.string().refine(
	(value) => value === d7ControlPlaneConfig.model_families.implementer,
);
const effectEvidenceSchema = z.strictObject({
	spent_micros: micros,
	result: z.enum(["passed", "failed"]),
	tree_sha: sha,
	tested_tree_digest: digest,
	evidence_digests: sortedUnique(digest).refine((values) =>
		values.length > 0
	),
	brief_digest: digest,
	implementer_model_family: implementerFamily,
	criteria_digest: digest,
});
const reviewWorkSchema = z.strictObject({
	tree_sha: sha,
	base_commit: sha,
	evidence_digests: sortedUnique(digest).refine((values) =>
		values.length > 0
	),
	brief_digest: digest,
	implementer_model_family: implementerFamily,
});
const anchorSchema = z.strictObject({
	lane: laneSchema,
	seq: numericId,
	head_digest: digest,
	idempotency_key: digest,
	remote_comment_id: numericId,
	anchor_author_id: numericId,
});
const commentSchema = z.object({
	id: numericId,
	repository_id: numericId,
	issue_id: numericId,
	author: z.object({ id: numericId, type: z.literal("User") }),
	body: z.string(),
	created_at: utc,
	updated_at: utc,
	lastEditedAt: z.null().optional(),
	last_edited_at: z.null().optional(),
});

function validateStorePath(path, operationalStorePath) {
	if (operationalStorePath && pathsOverlap(path, operationalStorePath)) {
		throw new Error("operational_store_overlap");
	}
	const existing = inspectLocalPath(path, "file", true);
	for (const suffix of ["-wal", "-shm", "-journal"]) {
		const sidecar = `${path}${suffix}`;
		if (
			operationalStorePath && pathsOverlap(sidecar, operationalStorePath)
		) throw new Error("operational_store_overlap");
		if (inspectLocalPath(sidecar, "file", true) && !existing) {
			throw new Error("synthetic_store_sidecar_without_database");
		}
	}
	// Inspect the header before SQLite opens a pre-existing file in writable mode.
	const fd = openSync(
		path,
		existing
			? constants.O_RDONLY | constants.O_NOFOLLOW
			: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
		0o600,
	);
	try {
		if (!existing) return false;
		const header = Buffer.alloc(72);
		if (
			readSync(fd, header) !== 72 ||
			header.toString("ascii", 0, 16) !== "SQLite format 3\0" ||
			header.readUInt32BE(68) !== appId
		) {
			throw new Error("synthetic_store_header_required");
		}
		return true;
	} finally {
		closeSync(fd);
	}
}

function initialize(db, existing, configDigest) {
	if (!existing) {
		db.transaction(() => {
			db.pragma(`application_id = ${appId}`);
			db.exec(tables);
			db.prepare(
				"INSERT INTO store_meta (schema_version,anchoring_mode,synthetic,config_digest) VALUES (1,'anchored',1,?)",
			).run(configDigest);
		}).immediate();
	}
	const meta = db.prepare("SELECT * FROM store_meta").get();
	if (
		meta?.synthetic !== 1 || meta.schema_version !== 1 ||
		meta.anchoring_mode !== "anchored" ||
		meta.config_digest !== configDigest
	) {
		throw new Error("synthetic_store_config_mismatch");
	}
	const journalMode = db.pragma("journal_mode = WAL", { simple: true });
	if (
		typeof journalMode !== "string" || journalMode.toLowerCase() !== "wal"
	) {
		throw new Error("synthetic_store_wal_required");
	}
	db.pragma("synchronous = FULL");
	db.pragma("foreign_keys = ON");
}

export function checkTrustedTime(now, dateHeader) {
	const remote = typeof dateHeader === "string"
		? Date.parse(dateHeader)
		: NaN;
	return Number.isFinite(remote) &&
			new Date(remote).toUTCString() === dateHeader &&
			Math.abs(now - remote) <= minute
		? ok
		: deny("clock_skew_blocked");
}

const anchorKey = (lane, seq, head_digest) =>
	hashRecord({ lane, seq, head_digest });
const eventHash = ({ event_hash: ignored, ...fields }) => {
	void ignored;
	return hashRecord(fields);
};

function matchesDestination(snapshot, pin) {
	return snapshot?.repository?.id === pin.repository_id &&
		snapshot.repository.private === true &&
		snapshot.repository.visibility === "private" &&
		snapshot.issue?.id === pin.issue_id && snapshot.issue.state === "open";
}

export class PolicyStore {
	#db;
	#now;
	#read;
	#pin;
	#budgets;
	#standing;
	#reviewDir;
	#issuedOrders = new WeakSet();

	constructor(options) {
		if (options.syntheticStoreMarker !== syntheticStoreMarker) {
			throw new Error("synthetic_store_marker_required");
		}
		assertPolicyReadClient(options.readClient);
		this.#now = () => millis.parse(options.clock.now());
		this.#read = options.readClient;
		this.#pin = destinationSchema.parse(options.destination);
		this.#budgets = budgetsSchema.parse(options.budgets);
		this.#standing = z.array(standingSchema).parse(
			options.standingPolicies ?? [],
		);
		this.#reviewDir = options.reviewChannelDir;
		if (this.#reviewDir !== undefined) {
			inspectLocalPath(this.#reviewDir, "directory");
		}
		const existing = validateStorePath(
			options.path,
			options.operationalStorePath,
		);
		this.#db = new Database(options.path, { fileMustExist: true });
		try {
			initialize(
				this.#db,
				existing,
				hashRecord({
					pin: this.#pin,
					budgets: this.#budgets,
					standing: this.#standing,
					review: this.#reviewDir ?? null,
				}),
			);
			policyDelivery.set(
				this,
				(order, kind, publish) =>
					this.#atomic(() => {
						if (
							!this.#issuedOrders.has(order) ||
							order.kind !== kind
						) {
							return null;
						}
						const validated = this.#validateDelivery(order);
						return validated === true
							? publish(order.payload)
							: validated;
					}),
			);
		} catch (error) {
			this.#db.close();
			throw error;
		}
	}

	close() {
		policyDelivery.delete(this);
		this.#db.close();
	}
	#get(sql, ...args) {
		return this.#db.prepare(sql).get(...args);
	}
	#all(sql, ...args) {
		return this.#db.prepare(sql).all(...args);
	}
	#run(sql, ...args) {
		return this.#db.prepare(sql).run(...args);
	}
	#atomic(operation) {
		return this.#db.transaction(operation).immediate();
	}
	#meta() {
		return this.#get("SELECT * FROM store_meta");
	}
	lane(lane) {
		return this.#get(
			"SELECT * FROM lanes WHERE lane = ?",
			laneSchema.parse(lane),
		);
	}
	claim(id) {
		return this.#get("SELECT * FROM claims WHERE claim_id = ?", id);
	}
	card(id) {
		return this.#get(
			"SELECT * FROM cards_and_nonces WHERE card_id = ?",
			id,
		);
	}
	intent(id) {
		return this.#get(
			"SELECT * FROM dispatch_intents WHERE intent_id = ?",
			id,
		);
	}
	events(lane) {
		return this.#all(
			"SELECT * FROM events WHERE lane = ? ORDER BY seq",
			laneSchema.parse(lane),
		);
	}
	pendingAnchors() {
		return this.#all("SELECT * FROM pending_anchors ORDER BY lane,seq");
	}
	anchorReceipts() {
		return this.#all("SELECT * FROM anchor_receipts ORDER BY lane,seq");
	}
	budgetLedger() {
		return this.#all("SELECT * FROM budget_ledger ORDER BY claim_id");
	}
	queueEntries() {
		return this.#all("SELECT * FROM queues ORDER BY queue_id");
	}
	workerClaims() {
		return this.#all(
			"SELECT * FROM worker_claims ORDER BY idempotency_key",
		);
	}
	stoppedReason() {
		return this.#meta().stopped_reason;
	}

	#append(
		lane,
		event_kind,
		payload,
		{ authority = false, intentId = null } = {},
	) {
		const prior = this.#get(
			"SELECT seq,event_hash FROM events WHERE lane = ? ORDER BY seq DESC LIMIT 1",
			lane,
		);
		const event = {
			lane,
			seq: (prior?.seq ?? 0) + 1,
			generation: this.lane(lane).generation,
			authority_bearing: Number(authority),
			event_kind,
			payload_json: canonicalJson(payload),
			occurred_at: iso(this.#now()),
			prev_hash: prior?.event_hash ?? zero,
		};
		const head = eventHash(event);
		this.#run(
			"INSERT INTO events VALUES (@lane,@seq,@generation,@authority_bearing,@event_kind,@payload_json,@occurred_at,@prev_hash,@event_hash)",
			{ ...event, event_hash: head },
		);
		if (!authority) return null;
		const key = anchorKey(lane, event.seq, head);
		this.#run(
			"INSERT INTO pending_anchors VALUES (?,?,?,?,?,?,?)",
			generatedId(),
			lane,
			event.seq,
			head,
			key,
			intentId,
			event.occurred_at,
		);
		return key;
	}

	#stop(reason) {
		this.#run(
			"UPDATE store_meta SET stopped_reason = COALESCE(stopped_reason,?)",
			reason,
		);
		this.#run(
			"UPDATE lanes SET state = 'escalated', paused_reason = ?",
			reason,
		);
		return { ...deny(reason), escalate: true };
	}

	#verifyEvents() {
		const anchors = new Map();
		for (const lane of laneSchema.options) {
			let seq = 0;
			let previous = zero;
			for (const event of this.events(lane)) {
				if (
					event.seq !== ++seq || event.prev_hash !== previous ||
					eventHash(event) !== event.event_hash
				) return null;
				previous = event.event_hash;
				if (event.authority_bearing) {
					anchors.set(`${lane}:${seq}`, event.event_hash);
				}
			}
		}
		return anchors;
	}

	#localAnchors(heads) {
		const local = new Map();
		for (
			const row of [...this.pendingAnchors(), ...this.anchorReceipts()]
		) {
			const position = `${row.lane}:${row.seq}`;
			if (
				heads.get(position) !== row.head_digest ||
				row.idempotency_key !==
					anchorKey(row.lane, row.seq, row.head_digest) ||
				local.has(position)
			) return null;
			local.set(position, row);
		}
		return local.size === heads.size ? local : null;
	}

	#checkRemote(remote, heads, local) {
		const remoteByPosition = new Map();
		const remoteIds = new Set();
		for (const input of remote) {
			if (input?.anchor_author_id !== this.#pin.anchor_author_id) {
				continue;
			}
			const parsed = anchorSchema.safeParse(input);
			if (!parsed.success) return deny("anchor_divergence");
			const anchor = parsed.data;
			const position = `${anchor.lane}:${anchor.seq}`;
			const head = heads.get(position);
			if (!head) {
				const event = this.#get(
					"SELECT 1 AS present FROM events WHERE lane = ? AND seq >= ? LIMIT 1",
					anchor.lane,
					anchor.seq,
				);
				return deny(event ? "anchor_divergence" : "anchor_rollback");
			}
			if (
				head !== anchor.head_digest ||
				anchor.idempotency_key !== local.get(position).idempotency_key
			) return deny("anchor_divergence");
			const existing = remoteByPosition.get(position);
			if (existing?.remote_comment_id === anchor.remote_comment_id) {
				continue; // Duplicate delivery of one record.
			}
			if (existing || remoteIds.has(anchor.remote_comment_id)) {
				return deny("anchor_divergence");
			}
			remoteByPosition.set(position, anchor);
			remoteIds.add(anchor.remote_comment_id);
		}
		return { ok: true, remoteByPosition };
	}

	#reconcile(remote) {
		if (this.stoppedReason()) return deny(this.stoppedReason());
		const heads = this.#verifyEvents();
		const local = heads && this.#localAnchors(heads);
		if (!local) return this.#stop("local_log_loss");
		const checked = this.#checkRemote(remote, heads, local);
		if (!checked.ok) return this.#stop(checked.reason);
		for (const [position, row] of local) {
			const remoteRow = checked.remoteByPosition.get(position);
			if (
				"remote_comment_id" in row &&
				remoteRow?.remote_comment_id !== row.remote_comment_id
			) return this.#stop("acknowledged_anchor_missing");
		}
		for (const [position, remoteRow] of checked.remoteByPosition) {
			const row = local.get(position);
			if ("remote_comment_id" in row) continue;
			this.#run(
				"INSERT INTO anchor_receipts VALUES (?,?,?,?,?,?,?)",
				row.idempotency_key,
				row.lane,
				row.seq,
				row.head_digest,
				remoteRow.remote_comment_id,
				remoteRow.anchor_author_id,
				iso(this.#now()),
			);
			this.#run(
				"DELETE FROM pending_anchors WHERE anchor_id = ?",
				row.anchor_id,
			);
			if (row.intent_id) {
				this.#run(
					"UPDATE dispatch_intents SET state = 'ready' WHERE intent_id = ? AND state = 'pending_anchor'",
					row.intent_id,
				);
			}
		}
		return { ok: true, lag: this.pendingAnchors().length };
	}

	reconcileAnchors() {
		return this.#atomic(() => this.#synchronize(false));
	}

	#synchronize(requireTime, requireClear = false, snapshot = undefined) {
		if (this.stoppedReason()) return deny(this.stoppedReason());
		snapshot ??= this.#read.snapshot();
		if (
			!matchesDestination(snapshot, this.#pin) ||
			!Array.isArray(snapshot.anchors)
		) return deny("wrong_destination");
		const reconcile = this.#reconcile(snapshot.anchors);
		if (!reconcile.ok) return reconcile;
		if (requireClear && reconcile.lag) return deny("anchor_pending");
		return requireTime
			? checkTrustedTime(this.#now(), snapshot.date)
			: reconcile;
	}

	anchorDeliveryOrder(anchorId) {
		const row = this.#get(
			"SELECT * FROM pending_anchors WHERE anchor_id = ?",
			anchorId,
		);
		if (!row || this.stoppedReason()) return null;
		const { lane, seq, head_digest, idempotency_key } = row;
		return this.#issueOrder({
			kind: "anchor",
			order_id: anchorId,
			payload: { lane, seq, head_digest, idempotency_key },
		});
	}

	#issueOrder(order) {
		Object.freeze(order.payload);
		Object.freeze(order);
		this.#issuedOrders.add(order);
		return order;
	}

	#cardForDelivery(cardId) {
		const card = this.card(cardId);
		if (
			card?.state !== "open" || card.published_comment_id ||
			this.stoppedReason() || !this.#cardValidity(card).ok
		) return null;
		return card;
	}

	openCardDeliveryOrder(cardId) {
		return this.#atomic(() => {
			const row = this.#cardForDelivery(cardId);
			if (!row) return null;
			const snapshot = this.#read.snapshot();
			if (!matchesDestination(snapshot, this.#pin)) return null;
			const { bytes } = projectOpsCard(JSON.parse(row.manifest_json));
			const payload = {
				card_id: cardId,
				idempotency_key: hashRecord({ cardId, bytes }),
				bytes,
			};
			if (this.#reconcileCard(snapshot, payload) !== null) return null;
			return this.#issueOrder({
				kind: "card",
				order_id: cardId,
				payload,
			});
		});
	}

	#remoteCard(snapshot, payload, remoteId) {
		return snapshot.cards?.find((remote) =>
			numericId.safeParse(remote?.remote_comment_id).success &&
			(remoteId === undefined || remote.remote_comment_id === remoteId) &&
			remote.anchor_author_id === this.#pin.anchor_author_id &&
			remote.card_id === payload.card_id &&
			remote.idempotency_key === payload.idempotency_key &&
			remote.bytes === payload.bytes
		)?.remote_comment_id ?? null;
	}

	#recordCardReceipt(cardId, remoteId) {
		this.#run(
			"UPDATE cards_and_nonces SET published_comment_id = COALESCE(published_comment_id,?) WHERE card_id = ?",
			remoteId,
			cardId,
		);
	}

	#reconcileCard(snapshot, payload) {
		const id = this.#remoteCard(snapshot, payload);
		if (id !== null) this.#recordCardReceipt(payload.card_id, id);
		return id;
	}

	#validateDelivery(order) {
		const snapshot = this.#read.snapshot();
		const checked = this.#synchronize(true, false, snapshot);
		if (!checked.ok) return null;
		if (order.kind === "anchor") {
			return this.pendingAnchors().some((row) =>
					row.anchor_id === order.order_id
				)
				? true
				: null;
		}
		const card = this.#cardForDelivery(order.order_id);
		if (
			!card || this.pendingAnchors().length ||
			order.payload.bytes !==
				projectOpsCard(JSON.parse(card.manifest_json)).bytes
		) return null;
		return this.#reconcileCard(snapshot, order.payload) ?? true;
	}

	#principalComment(input, id) {
		const snapshot = this.#read.snapshot();
		if (!matchesDestination(snapshot, this.#pin)) return null;
		const parsed = commentSchema.safeParse(input);
		if (!parsed.success) return null;
		const c = parsed.data;
		return c.id === id && c.author.id === this.#pin.approver_user_id &&
				c.repository_id === this.#pin.repository_id &&
				c.issue_id === this.#pin.issue_id &&
				c.created_at === c.updated_at &&
				Date.parse(c.created_at) <= this.#now()
			? c
			: null;
	}

	ingestComment(commentId) {
		numericId.parse(commentId);
		const input = this.#read.getComment(commentId);
		const cmd = parseHumanCommand(input?.body);
		if (cmd.kind === "ignored") return cmd;
		const comment = this.#principalComment(input, commentId);
		if (!comment) return deny("comment_identity_or_edit");
		return this.#atomic(() => this.#applyComment(comment, cmd));
	}

	#applyComment(comment, cmd) {
		if (
			this.#get(
				"SELECT 1 FROM consumed_comments WHERE comment_id = ?",
				comment.id,
			)
		) return deny("comment_consumed");
		if (cmd.kind === "revoke-policy") {
			return this.#revokePolicy(comment, cmd.args[0]);
		}
		const [id] = cmd.args;
		const task = cmd.kind === "done";
		const target = task
			? this.#get("SELECT * FROM human_tasks WHERE task_id = ?", id)
			: this.card(id);
		if (!target) return deny("unknown_comment_target");
		this.#consumeComment(comment, target.lane, cmd.kind);
		const created = Date.parse(comment.created_at);
		const nonceRow = this.#get(
			"SELECT * FROM nonce_ledger WHERE nonce = ?",
			target.nonce,
		);
		const word = cmd.args[cmd.kind === "approve" ? 2 : 1];
		if (word !== target.nonce) return deny("wrong_nonce");
		if (
			created < nonceRow.issued_at ||
			target.generation !== this.lane(target.lane).generation
		) return deny("stale_comment");
		if (target.not_after <= this.#now()) {
			if (!task) {
				this.#run(
					"UPDATE cards_and_nonces SET state = 'expired' WHERE card_id = ? AND state IN ('open','approved','held')",
					id,
				);
			}
			return deny("authority_expired");
		}
		if (task) return this.#done(target, nonceRow);
		if (cmd.kind === "hold" || cmd.kind === "deny") {
			return this.#reduceCard(target, cmd);
		}
		if (cmd.kind === "mtd") {
			return this.#recordMtd(target, comment, cmd.args);
		}
		if (this.stoppedReason()) return deny(this.stoppedReason());
		if (target.state !== "open" || nonceRow.consumed_at !== null) {
			return deny("card_not_open");
		}
		if (target.scope_digest !== cmd.args[1]) return deny("scope_mismatch");
		const synchronized = this.#synchronize(true, true);
		if (!synchronized.ok) return synchronized;
		const checked = this.#cardValidity(target);
		if (!checked.ok) return checked;
		this.#burnNonce(target.nonce);
		this.#run(
			"UPDATE cards_and_nonces SET state = 'approved' WHERE card_id = ?",
			id,
		);
		this.#append(target.lane, "card_approved", {
			card_id: id,
			scope_digest: target.scope_digest,
		}, { authority: true });
		return ok;
	}

	#consumeComment(comment, lane, kind) {
		this.#run(
			"INSERT INTO consumed_comments VALUES (?,?,?,?)",
			comment.id,
			lane,
			kind,
			iso(this.#now()),
		);
	}

	#burnNonce(value) {
		this.#run(
			"UPDATE nonce_ledger SET consumed_at = COALESCE(consumed_at,?) WHERE nonce = ?",
			this.#now(),
			value,
		);
	}

	#done(task, nonceRow) {
		if (task.completed || nonceRow.consumed_at !== null) {
			return deny("stale_task");
		}
		this.#burnNonce(task.nonce);
		this.#run(
			"UPDATE human_tasks SET completed = 1 WHERE task_id = ?",
			task.task_id,
		);
		this.#append(task.lane, "human_task_done", { task_id: task.task_id });
		return ok;
	}

	#reduceCard(card, cmd) {
		if (
			!["open", "approved"].includes(card.state) &&
			!(card.state === "held" && cmd.kind === "deny")
		) return deny("card_not_open");
		this.#burnNonce(card.nonce);
		this.#run(
			"UPDATE cards_and_nonces SET state = ? WHERE card_id = ?",
			cmd.kind === "hold" ? "held" : "denied",
			card.card_id,
		);
		this.#run(
			"UPDATE queues SET state = 'revoked' WHERE card_id = ? AND state = 'queued'",
			card.card_id,
		);
		this.#append(card.lane, `card_${cmd.kind}`, {
			card_id: card.card_id,
			reason: cmd.args[2] ?? null,
		}, { authority: true });
		return ok;
	}

	#revokePolicy(comment, id) {
		if (!this.#standing.some((policy) => policy.policy_id === id)) {
			return deny("unknown_policy");
		}
		this.#consumeComment(comment, "codex", "revoke-policy");
		if (
			!this.#run("INSERT OR IGNORE INTO revoked_policies VALUES (?)", id)
				.changes
		) return deny("policy_revoked");
		for (const lane of laneSchema.options) {
			this.#run(
				`UPDATE cards_and_nonces SET state = 'revoked'
        WHERE lane = ? AND json_extract(manifest_json,'$.standing_policy_id') = ? AND state IN ('open','approved','held')`,
				lane,
				id,
			);
			this.#append(lane, "policy_revoked", { policy_id: id }, {
				authority: true,
			});
		}
		return ok;
	}

	#recordMtd(card, comment, [, , principal, value, currency, timestamp]) {
		const manifest = permitManifestSchema.parse(
			JSON.parse(card.manifest_json),
		);
		const observed = Date.parse(timestamp);
		if (card.state !== "approved") return deny("card_not_approved");
		if (
			manifest.billing_principal_id !== principal ||
			manifest.currency !== currency ||
			observed > Date.parse(comment.created_at) ||
			observed < card.created_at
		) return deny("mtd_binding_mismatch");
		const prior = this.#latestMtd(card.card_id);
		if (prior && observed <= prior.observed_at) {
			return deny("mtd_reordered");
		}
		this.#run(
			`INSERT INTO mtd_observations (card_id,billing_principal_id,amount_micros,currency,observed_at,comment_created_at,comment_id)
      VALUES (?,?,?,?,?,?,?)`,
			card.card_id,
			principal,
			value,
			currency,
			observed,
			Date.parse(comment.created_at),
			comment.id,
		);
		this.#append(card.lane, "mtd_observed", {
			card_id: card.card_id,
			observed_at: timestamp,
		}, { authority: true });
		return ok;
	}

	#latestMtd(card) {
		return this.#get(
			"SELECT * FROM mtd_observations WHERE card_id = ? ORDER BY observed_at DESC,comment_id DESC LIMIT 1",
			card,
		);
	}

	openHumanTask(input) {
		const task = z.strictObject({
			task_id: opaqueId,
			lane: laneSchema,
			nonce,
			not_after: utc,
		}).parse(input);
		return this.#atomic(() => {
			const lane = this.lane(task.lane);
			const deadline = Date.parse(task.not_after);
			const now = this.#now();
			if (
				this.stoppedReason() || blockingStates.has(lane.state) ||
				now >= deadline
			) return deny("task_unavailable");
			if (
				!this.#run(
					"INSERT OR IGNORE INTO nonce_ledger VALUES (?,?,?,NULL)",
					task.nonce,
					task.task_id,
					now,
				).changes
			) return deny("nonce_already_issued");
			this.#run(
				"INSERT INTO human_tasks (task_id,nonce,lane,generation,not_after) VALUES (?,?,?,?,?)",
				task.task_id,
				task.nonce,
				task.lane,
				lane.generation,
				deadline,
			);
			return ok;
		});
	}

	#standingValidity(manifest, scope) {
		if (!manifest.standing_policy_id) return ok;
		const policy = this.#standing.find((entry) =>
			entry.policy_id === manifest.standing_policy_id
		);
		if (
			!policy ||
			policy.policy_digest !== manifest.standing_policy_digest ||
			Date.parse(policy.not_after) <= this.#now() ||
			!policy.scope_digests.includes(scope)
		) return deny("standing_policy_invalid");
		if (
			this.#get(
				"SELECT 1 FROM revoked_policies WHERE policy_id = ?",
				policy.policy_id,
			)
		) return deny("policy_revoked");
		return ok;
	}

	#cardValidity(card, claim) {
		const lane = this.lane(card.lane);
		const manifest = permitManifestSchema.parse(
			JSON.parse(card.manifest_json),
		);
		if (card.not_after <= this.#now()) return deny("authority_expired");
		if (
			card.generation !== lane.generation ||
			manifest.candidate_id !== lane.active_candidate_id
		) return deny("generation_fenced");
		if (blockingStates.has(lane.state) || lane.paused_reason) {
			return deny("lane_stopped");
		}
		if (computeScopeDigest(manifest) !== card.scope_digest) {
			return deny("scope_mismatch");
		}
		if (
			manifest.source_digest !== lane.active_source_digest ||
			(claim && claim.dependencies_digest !== lane.dependencies_digest)
		) {
			return deny("dependency_drift");
		}
		return this.#standingValidity(manifest, card.scope_digest);
	}

	openCard(input) {
		const manifest = permitManifestSchema.parse(input);
		const { product: lane, card_id: id, generation } = manifest;
		const scope = computeScopeDigest(manifest);
		const card = {
			lane,
			generation,
			scope_digest: scope,
			manifest_json: canonicalJson(manifest),
			not_after: Date.parse(manifest.not_after),
		};
		return this.#atomic(() => {
			const ready = this.#synchronize(true, true);
			if (!ready.ok) return ready;
			const state = this.lane(lane).state;
			if (
				![
					"local_gates_passed",
					"awaiting_version_card",
					"b0_acquired",
					"r2_evidence_reviewed",
				].includes(state)
			) return deny("card_stage_unavailable");
			if (
				manifest.approver_user_id !== this.#pin.approver_user_id ||
				manifest.issue_id !== this.#pin.issue_id ||
				manifest.repository_id !== this.#pin.repository_id
			) return deny("wrong_destination");
			const checked = this.#cardValidity(card);
			if (!checked.ok) return checked;
			if (this.card(id)) return deny("card_already_issued");
			if (
				!this.#run(
					"INSERT OR IGNORE INTO nonce_ledger VALUES (?,?,?,NULL)",
					manifest.nonce,
					id,
					this.#now(),
				).changes
			) return deny("nonce_already_issued");
			this.#run(
				`INSERT INTO cards_and_nonces (card_id,nonce,lane,generation,scope_digest,manifest_json,state,not_after,created_at)
        VALUES (?,?,?,?,?,?,'open',?,?)`,
				id,
				manifest.nonce,
				lane,
				generation,
				scope,
				card.manifest_json,
				card.not_after,
				this.#now(),
			);
			if (state === "local_gates_passed") {
				this.#setState(lane, "awaiting_version_card");
			}
			this.#append(lane, "card_opened", {
				card_id: id,
				scope_digest: scope,
			}, { authority: true });
			return { ok: true, scope_digest: scope };
		});
	}

	#budget(lane, principal, currency) {
		const period = iso(this.#now()).slice(0, 7);
		const totals = this.#get(
			`SELECT
      COALESCE(SUM(b.reserved_micros),0) reserved, COALESCE(SUM(CASE WHEN period = @period THEN settled_micros ELSE 0 END),0) settled,
      COALESCE(SUM(CASE WHEN b.lane = @lane THEN b.reserved_micros ELSE 0 END),0) lane_reserved,
      COALESCE(SUM(CASE WHEN b.lane = @lane AND period = @period THEN settled_micros ELSE 0 END),0) lane_settled,
      COALESCE(SUM(CASE WHEN json_extract(c.manifest_json,'$.billing_principal_id') = @principal
        AND json_extract(c.manifest_json,'$.currency') = @currency AND period = @period THEN settled_micros ELSE 0 END),0) principal_settled
      FROM budget_ledger b JOIN claims USING(claim_id) JOIN cards_and_nonces c USING(card_id)`,
			{ period, lane, principal, currency },
		);
		return { period, ...totals };
	}

	#checkHeadroom(card, step, value, alreadyReserved = 0) {
		const manifest = permitManifestSchema.parse(
			JSON.parse(card.manifest_json),
		);
		const { billing_principal_id: principal, currency } = manifest;
		const totals = this.#budget(card.lane, principal, currency);
		const incremental = value - alreadyReserved;
		if (
			totals.reserved + totals.settled + incremental >
				this.#budgets.total ||
			totals.lane_reserved + totals.lane_settled + incremental >
				this.#budgets[card.lane]
		) return deny("budget_headroom");
		if (step.kind !== "R3") return ok;
		const mtd = this.#latestMtd(card.card_id);
		if (
			!mtd || mtd.billing_principal_id !== principal ||
			mtd.currency !== currency
		) return deny("mtd_required");
		const now = this.#now();
		if (
			mtd.observed_at > now || now - mtd.observed_at > 30 * minute ||
			iso(mtd.observed_at).slice(0, 7) !== totals.period
		) return deny("mtd_stale");
		const accounted = totals.settled +
			Math.max(0, mtd.amount_micros - totals.principal_settled);
		if (accounted + totals.reserved + incremental > this.#budgets.total) {
			return deny("mtd_headroom");
		}
		return ok;
	}

	#stepEligibility(card, step) {
		const all = this.#all(
			"SELECT * FROM claims WHERE card_id = ?",
			card.card_id,
		);
		const attempted = all.filter((claim) =>
			claim.step_index === step.step_index
		);
		if (
			attempted.length >= step.count ||
			attempted.some((claim) =>
				claim.state !== "completed" ||
				claim.evidence_status !== "current"
			)
		) {
			return deny("permit_consumed");
		}
		if (step.prerequisite_step_index !== null) {
			const manifest = JSON.parse(card.manifest_json);
			const prerequisite = manifest.steps.find((entry) =>
				entry.step_index === step.prerequisite_step_index
			);
			const complete = all.filter((claim) =>
				claim.step_index === prerequisite.step_index &&
				claim.state === "completed" &&
				claim.evidence_status === "current" &&
				(step.kind !== "R3" || claim.evidence_reviewed)
			);
			if (complete.length !== prerequisite.count) {
				return deny("prerequisite_incomplete");
			}
		}
		const state = this.lane(card.lane).state;
		const validStages = {
			B0: ["awaiting_version_card", "b0_acquired"],
			R2: [
				"awaiting_version_card",
				"b0_acquired",
				"r2_evidence_reviewed",
			],
			R3: ["r2_evidence_reviewed", "r3_evidence_reviewed"],
		};
		return validStages[step.kind].includes(state)
			? ok
			: deny("step_stage_unavailable");
	}

	#claimInput(request) {
		const card = this.card(request.card_id);
		if (card?.state !== "approved") return deny("card_not_approved");
		if (request.scope_digest !== card.scope_digest) {
			return deny("scope_mismatch");
		}
		const checked = this.#cardValidity(card);
		if (!checked.ok) return checked;
		const step = JSON.parse(card.manifest_json).steps.find((entry) =>
			entry.step_index === request.step_index
		);
		if (!step) return deny("unknown_permit_step");
		const eligibility = this.#stepEligibility(card, step);
		return eligibility.ok ? { ok: true, card, step } : eligibility;
	}

	queueClaim(input) {
		const request = claimRequestSchema.parse(input);
		return this.#atomic(() => {
			if (this.stoppedReason()) return deny(this.stoppedReason());
			const checked = this.#claimInput(request);
			if (!checked.ok) return checked;
			const { card, step } = checked;
			const ticket = this.#get(
				"SELECT queue_id FROM queues WHERE card_id = ? AND step_index = ? AND state = 'queued'",
				card.card_id,
				step.step_index,
			);
			if (ticket) return { ok: true, queue_id: ticket.queue_id };
			const queue_id = generatedId();
			this.#run(
				"INSERT INTO queues VALUES (?,'live_run',?,?,?,?,'queued')",
				queue_id,
				card.lane,
				card.generation,
				card.card_id,
				step.step_index,
			);
			return { ok: true, queue_id };
		});
	}

	createClaim(input) {
		const request = claimRequestSchema.parse(input);
		return this.#atomic(() => this.#createClaim(request));
	}

	#createClaim(request) {
		const synchronized = this.#synchronize(true, true);
		if (!synchronized.ok) return synchronized;
		const checked = this.#claimInput(request);
		if (!checked.ok) return checked;
		if (this.#get(`SELECT 1 FROM claims WHERE state IN ${activeClaims}`)) {
			return deny("live_run_busy");
		}
		const { card, step } = checked;
		const now = this.#now();
		if (
			request.claimDeadlineMs <= now ||
			request.claimDeadlineMs > card.not_after
		) return deny("claim_deadline_invalid");
		const reserved = step.limits.max_usd_micros;
		const headroom = this.#checkHeadroom(card, step, reserved);
		if (!headroom.ok) return headroom;
		const lane = this.lane(card.lane);
		const id = generatedId();
		this.#run(
			`INSERT INTO claims (claim_id,card_id,lane,generation,step_index,step_kind,scope_digest,source_digest,dependencies_digest,reserved_micros,state,claim_deadline,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,'claimed',?,?)`,
			id,
			card.card_id,
			card.lane,
			card.generation,
			step.step_index,
			step.kind,
			card.scope_digest,
			lane.active_source_digest,
			lane.dependencies_digest,
			reserved,
			request.claimDeadlineMs,
			now,
		);
		this.#run(
			"INSERT INTO budget_ledger VALUES (?,?,?,?,?,?,0)",
			id,
			iso(now).slice(0, 7),
			card.lane,
			this.#budgets.total,
			this.#budgets[card.lane],
			reserved,
		);
		this.#run(
			"UPDATE queues SET state = 'closed' WHERE card_id = ? AND step_index = ? AND state = 'queued'",
			card.card_id,
			step.step_index,
		);
		this.#run(
			"INSERT INTO queues VALUES (?,'live_run',?,?,?,?,'active')",
			id,
			card.lane,
			card.generation,
			card.card_id,
			step.step_index,
		);
		if (step.kind === "R3") {
			this.#run(
				"UPDATE lanes SET r3_claimed = 1 WHERE lane = ?",
				card.lane,
			);
		}
		this.#append(card.lane, "claim_created", {
			claim_id: id,
			card_id: card.card_id,
			step_index: step.step_index,
			reserved_micros: reserved,
		}, { authority: true });
		return { ok: true, claim_id: id };
	}

	#recheckClaim(claim) {
		const card = this.card(claim.card_id);
		if (claim.evidence_status !== "current") {
			return deny("dependency_drift");
		}
		if (card.state !== "approved") return deny("card_not_approved");
		if (
			card.scope_digest !== claim.scope_digest ||
			claim.source_digest !== this.lane(claim.lane).active_source_digest
		) return deny("scope_mismatch");
		if (claim.claim_deadline <= this.#now()) return deny("claim_expired");
		return this.#cardValidity(card, claim);
	}

	commitDispatchIntent(claimId, { launchDeadlineMs }) {
		numericId.parse(launchDeadlineMs);
		return this.#atomic(() => {
			const claim = this.claim(claimId);
			if (claim?.state !== "claimed") return deny("claim_not_redeemable");
			const synced = this.#synchronize(true, true);
			if (!synced.ok) return synced;
			const checked = this.#recheckClaim(claim);
			if (!checked.ok) return checked;
			if (
				this.#now() >= launchDeadlineMs ||
				launchDeadlineMs > claim.claim_deadline
			) return deny("launch_deadline_invalid");
			const id = generatedId();
			const key = this.#append(claim.lane, "dispatch_intent_committed", {
				intent_id: id,
				claim_id: claimId,
				launch_deadline: launchDeadlineMs,
			}, { authority: true, intentId: id });
			this.#run(
				"INSERT INTO dispatch_intents (intent_id,claim_id,anchor_idempotency_key,launch_deadline,state) VALUES (?,?,?,?,'pending_anchor')",
				id,
				claimId,
				key,
				launchDeadlineMs,
			);
			this.#run(
				"UPDATE claims SET state = 'intent_committed' WHERE claim_id = ?",
				claimId,
			);
			return { ok: true, intent_id: id };
		});
	}

	#endUnlaunched(intent, claim, reason) {
		this.#run(
			"UPDATE dispatch_intents SET state = 'not_launched' WHERE intent_id = ?",
			intent.intent_id,
		);
		this.#run(
			"UPDATE claims SET state = 'not_launched' WHERE claim_id = ?",
			claim.claim_id,
		);
		this.#closeQueue(claim.claim_id);
		this.#append(claim.lane, "dispatch_not_launched", {
			claim_id: claim.claim_id,
			reason,
		}, { authority: true });
		if (claim.step_kind === "R3") {
			this.#releaseR3Freeze(claim.lane, claim.generation, "blocked");
		}
		return deny(reason);
	}

	freshLaunchCheck(intentId) {
		return this.#atomic(() => {
			const synced = this.#synchronize(true);
			const intent = this.intent(intentId);
			if (
				!intent ||
				!["pending_anchor", "ready"].includes(intent.state) ||
				intent.launch_started_at !== null
			) return deny("intent_not_redeemable");
			const claim = this.claim(intent.claim_id);
			if (!synced.ok) {
				return this.#endUnlaunched(intent, claim, synced.reason);
			}
			if (
				intent.state !== "ready" ||
				!this.#get(
					"SELECT 1 FROM anchor_receipts WHERE idempotency_key = ?",
					intent.anchor_idempotency_key,
				)
			) {
				return this.#endUnlaunched(
					intent,
					claim,
					"intent_anchor_pending",
				);
			}
			const checked = this.#freshEligibility(intent, claim);
			if (!checked.ok) {
				return this.#endUnlaunched(intent, claim, checked.reason);
			}
			const manifest = permitManifestSchema.parse(
				JSON.parse(this.card(claim.card_id).manifest_json),
			);
			this.#run(
				"UPDATE dispatch_intents SET launch_started_at = ? WHERE intent_id = ?",
				this.#now(),
				intentId,
			);
			return {
				ok: true,
				claim_id: claim.claim_id,
				intent_id: intentId,
				manifest,
				step_index: claim.step_index,
			};
		});
	}

	#freshEligibility(intent, claim) {
		if (intent.launch_deadline <= this.#now()) {
			return deny("launch_deadline_expired");
		}
		const checked = this.#recheckClaim(claim);
		if (!checked.ok) return checked;
		const card = this.card(claim.card_id);
		return this.#checkHeadroom(
			card,
			{ kind: claim.step_kind },
			claim.reserved_micros,
			claim.reserved_micros,
		);
	}

	recordLaunchReceipt(intentId, receiptInput) {
		const receipt = claimReceiptSchema.parse(receiptInput);
		return this.#atomic(() => {
			const intent = this.intent(intentId);
			if (
				intent?.state !== "ready" || intent.launch_started_at === null
			) return deny("launch_receipt_unexpected");
			const startedAt = Date.parse(receipt.started_at);
			if (
				startedAt < intent.launch_started_at ||
				startedAt >= intent.launch_deadline || startedAt > this.#now()
			) return deny("launch_receipt_time_invalid");
			this.#markReceived(intent, receipt);
			return ok;
		});
	}

	#markReceived(intent, receipt) {
		const claim = this.claim(intent.claim_id);
		this.#run(
			"UPDATE dispatch_intents SET state = 'launched',receipt_id = ?,dispatched_at = ? WHERE intent_id = ?",
			receipt.receipt_id,
			Date.parse(receipt.started_at),
			intent.intent_id,
		);
		this.#run(
			"UPDATE claims SET state = 'dispatched' WHERE claim_id = ?",
			claim.claim_id,
		);
		this.#append(claim.lane, "launch_received", {
			claim_id: claim.claim_id,
			receipt_id: receipt.receipt_id,
		}, { authority: true });
	}

	expireStaleClaims() {
		return this.#atomic(() => {
			const synced = this.#synchronize(true);
			if (!synced.ok) return synced;
			return { ok: true, expired_count: this.#expireDueClaims() };
		});
	}

	#expireDueClaims() {
		const expired = this.#all(
			"SELECT * FROM claims WHERE state = 'claimed' AND claim_deadline <= ?",
			this.#now(),
		);
		for (const claim of expired) this.#expireClaim(claim);
		return expired.length;
	}

	recoverAfterRestart() {
		return this.#atomic(() => {
			const synced = this.#synchronize(false);
			if (!synced.ok) return synced;
			this.#expireDueClaims();
			for (
				const claim of this.#all(
					"SELECT * FROM claims WHERE state = 'intent_committed'",
				)
			) {
				this.#markAmbiguous(claim);
			}
			return ok;
		});
	}

	#expireClaim(claim) {
		this.#run(
			"UPDATE claims SET state = 'expired' WHERE claim_id = ?",
			claim.claim_id,
		);
		this.#run(
			"UPDATE budget_ledger SET reserved_micros = 0 WHERE claim_id = ?",
			claim.claim_id,
		);
		this.#closeQueue(claim.claim_id);
		this.#append(
			claim.lane,
			"claim_expired",
			{ claim_id: claim.claim_id },
			{ authority: true },
		);
		if (claim.step_kind === "R3") {
			this.#releaseR3Freeze(claim.lane, claim.generation, "expired");
		}
	}

	#markAmbiguous(claim) {
		this.#run(
			"UPDATE dispatch_intents SET state = 'ambiguous' WHERE claim_id = ?",
			claim.claim_id,
		);
		this.#run(
			"UPDATE claims SET state = 'ambiguous' WHERE claim_id = ?",
			claim.claim_id,
		);
		this.#run(
			"UPDATE lanes SET state = 'blocked',paused_reason = 'launch_ambiguous' WHERE lane = ?",
			claim.lane,
		);
		this.#append(claim.lane, "launch_ambiguous", {
			claim_id: claim.claim_id,
		}, { authority: true });
	}

	reconcileAmbiguousReceipt(intentId, readIndependentReceipt) {
		return this.#atomic(() => {
			if (this.stoppedReason()) return deny(this.stoppedReason());
			const intent = this.intent(intentId);
			if (
				intent?.state !== "ambiguous" ||
				intent.launch_started_at === null
			) return deny("launch_not_ambiguous");
			const receipt = claimReceiptSchema.safeParse(
				readIndependentReceipt(intentId),
			);
			if (!receipt.success) return deny("independent_receipt_required");
			const started = Date.parse(receipt.data.started_at);
			if (
				started < intent.launch_started_at ||
				started >= intent.launch_deadline || started > this.#now()
			) return deny("launch_receipt_time_invalid");
			this.#markReceived(intent, receipt.data);
			const { lane } = this.claim(intent.claim_id);
			this.#run(
				"UPDATE lanes SET paused_reason = NULL WHERE lane = ? AND paused_reason = 'launch_ambiguous'",
				lane,
			);
			return ok;
		});
	}

	#setState(lane, state) {
		this.#run("UPDATE lanes SET state = ? WHERE lane = ?", state, lane);
	}

	#closeQueue(id) {
		this.#run(
			"UPDATE queues SET state = 'closed' WHERE queue_id = ? AND state = 'active'",
			id,
		);
	}

	#revokeGeneration(lane, generation) {
		this.#run(
			`UPDATE queues SET state = 'revoked' WHERE lane = ? AND generation = ?
			 AND (state = 'queued' OR (kind = 'merge' AND state = 'active'))`,
			lane,
			generation,
		);
		this.#run(
			`UPDATE cards_and_nonces SET state = 'superseded' WHERE lane = ? AND generation = ? AND state IN ('open','approved','held')`,
			lane,
			generation,
		);
	}

	supersedeCandidate(lane, input) {
		const candidate = candidateSchema.parse(input);
		return this.#atomic(() => {
			const synced = this.#synchronize(false);
			if (!synced.ok) return synced;
			const current = this.lane(lane);
			if (current.active_candidate_id === candidate.candidate_id) {
				return {
					ok: true,
					status: "duplicate",
					generation: current.generation,
				};
			}
			if (
				current.paused_reason ||
				["escalated", "quarantined"].includes(current.state)
			) return deny("lane_stopped");
			if (current.r3_claimed) {
				this.#run(
					"UPDATE lanes SET parked_json = ? WHERE lane = ?",
					canonicalJson(candidate),
					lane,
				);
				this.#append(lane, "candidate_parked", candidate);
				return {
					ok: true,
					status: "parked",
					generation: current.generation,
				};
			}
			return this.#activate(current, candidate);
		});
	}

	#activate(current, candidate) {
		const { lane, generation } = current;
		const next = current.active_candidate_id ? generation + 1 : generation;
		this.#revokeGeneration(lane, generation);
		this.#run(
			`UPDATE claims SET evidence_status = 'historical' WHERE lane = ? AND generation = ?`,
			lane,
			generation,
		);
		this.#run(
			`UPDATE lanes SET generation = ?, state = 'detected', active_candidate_id = ?, active_source_digest = ?,
      dependencies_digest = ?, r3_claimed = 0, parked_json = NULL, pending_review_json = NULL WHERE lane = ?`,
			next,
			candidate.candidate_id,
			candidate.source_digest,
			candidate.dependencies_digest,
			lane,
		);
		this.#append(
			lane,
			current.active_candidate_id
				? "candidate_superseded"
				: "candidate_detected",
			candidate,
			{ authority: true },
		);
		return { ok: true, status: "activated", generation: next };
	}

	#releaseR3Freeze(lane, generation, state) {
		const current = this.lane(lane);
		if (current.generation !== generation) return;
		this.#run("UPDATE lanes SET r3_claimed = 0 WHERE lane = ?", lane);
		if (
			this.stoppedReason() || current.paused_reason ||
			["escalated", "quarantined"].includes(current.state)
		) return;
		this.#setState(lane, state);
		if (current.parked_json) {
			this.#activate(
				current,
				candidateSchema.parse(JSON.parse(current.parked_json)),
			);
		}
	}

	advanceLocal(lane, input) {
		const transition = z.discriminatedUnion("kind", [
			z.strictObject({ kind: z.literal("reconciled") }),
			z.strictObject({
				kind: z.literal("judged"),
				judgment: z.enum(["unchanged", "changed", "unknown"]),
			}),
			z.strictObject({ kind: z.literal("local_gates_passed") }),
		]).parse(input);
		return this.#atomic(() => {
			const current = this.lane(lane);
			if (this.stoppedReason() || current.paused_reason) {
				return deny("lane_stopped");
			}
			const transitions = {
				reconciled: ["detected"],
				judged: ["reconciled"],
				local_gates_passed: ["fix_reviewed", "judged"],
			};
			if (!transitions[transition.kind].includes(current.state)) {
				return deny("invalid_lane_transition");
			}
			if (
				current.state === "judged" &&
				transition.kind === "local_gates_passed"
			) {
				const judgment = this.#get(
					"SELECT payload_json FROM events WHERE lane = ? AND generation = ? AND event_kind = 'judged' ORDER BY seq DESC LIMIT 1",
					lane,
					current.generation,
				);
				if (
					JSON.parse(judgment.payload_json).judgment !== "unchanged"
				) return deny("fix_review_required");
			}
			const state = transition.judgment === "unknown"
				? "escalated"
				: transition.kind;
			this.#setState(lane, state);
			this.#append(lane, state, transition, { authority: true });
			return ok;
		});
	}

	#drift(baseDigest, origin) {
		if (this.#meta().main_base_digest === baseDigest) return;
		this.#run("UPDATE store_meta SET main_base_digest = ?", baseDigest);
		for (const lane of laneSchema.options) {
			const current = this.lane(lane);
			if (current.state === "idle") continue;
			const dependencies = hashRecord({
				previous: current.dependencies_digest,
				main_base_digest: baseDigest,
			});
			const keepR3Review = current.state === "r3_passed" &&
				current.r3_claimed === 1;
			this.#run(
				"UPDATE lanes SET dependencies_digest = ?, pending_review_json = ? WHERE lane = ?",
				dependencies,
				keepR3Review ? current.pending_review_json : null,
				lane,
			);
			this.#run(
				"UPDATE claims SET evidence_status = 'historical' WHERE lane = ? AND generation = ?",
				lane,
				current.generation,
			);
			if (!keepR3Review) {
				this.#run(
					"UPDATE worker_claims SET state = 'stale' WHERE lane = ? AND generation = ? AND state = 'open'",
					lane,
					current.generation,
				);
			}
			this.#revokeGeneration(lane, current.generation);
			// A launched R3 still needs an independent review of its pinned historical evidence.
			if (!blockingStates.has(current.state) && !current.r3_claimed) {
				this.#setState(lane, "detected");
			}
			this.#append(lane, "main_drift", {
				main_base_digest: baseDigest,
				origin,
			}, { authority: true });
		}
	}

	recordExternalMainDrift(newMainBaseDigest) {
		digest.parse(newMainBaseDigest);
		return this.#atomic(() => {
			if (this.stoppedReason()) return deny(this.stoppedReason());
			this.#drift(newMainBaseDigest, "external");
			return ok;
		});
	}

	reserveMergeSlot(lane) {
		return this.#atomic(() => {
			const current = this.lane(lane);
			if (
				this.stoppedReason() || current.paused_reason ||
				blockingStates.has(current.state)
			) return deny("lane_stopped");
			if (
				this.#get(
					"SELECT 1 FROM queues WHERE kind = 'merge' AND state = 'active'",
				)
			) return deny("merge_busy");
			const queue_id = generatedId();
			this.#run(
				"INSERT INTO queues VALUES (?,'merge',?,?,NULL,NULL,'active')",
				queue_id,
				lane,
				current.generation,
			);
			this.#append(lane, "merge_slot_reserved", { queue_id }, {
				authority: true,
			});
			return { ok: true, queue_id };
		});
	}

	recordSyntheticMerge(queueId, newMainBaseDigest) {
		digest.parse(newMainBaseDigest);
		return this.#atomic(() => {
			if (this.stoppedReason()) return deny(this.stoppedReason());
			const ticket = this.#get(
				"SELECT * FROM queues WHERE queue_id = ? AND kind = 'merge' AND state = 'active'",
				queueId,
			);
			if (
				!ticket ||
				this.lane(ticket.lane).generation !== ticket.generation
			) return deny("merge_slot_invalid");
			this.#closeQueue(queueId);
			this.#drift(newMainBaseDigest, "cross_lane_merge");
			return ok;
		});
	}

	closeEvidenceOnly(cardId) {
		return this.#atomic(() => {
			const card = this.card(cardId);
			if (!card) return deny("unknown_comment_target");
			const manifest = JSON.parse(card.manifest_json);
			const main = this.#meta().main_base_digest;
			if (!main) return deny("main_tree_unknown");
			const change = deriveImplChange({
				...manifest,
				main_base_tree_digest: main,
				requested_state: "closed_evidence_only",
			});
			if (!change.ok) return change;
			if (
				this.stoppedReason() ||
				card.generation !== this.lane(card.lane).generation ||
				card.state !== "approved" ||
				this.lane(card.lane).state !== "r3_evidence_reviewed" ||
				!this.#hasCurrentCardEvidence(card, manifest, main)
			) return deny("evidence_not_current");
			this.#setState(card.lane, "closed_evidence_only");
			this.#append(
				card.lane,
				"closed_evidence_only",
				{ card_id: cardId },
				{ authority: true },
			);
			return change;
		});
	}

	#hasCurrentCardEvidence(card, manifest, main) {
		const claims = this.#all(
			"SELECT * FROM claims WHERE card_id = ?",
			card.card_id,
		);
		return manifest.steps.some((step) => step.kind === "R3") &&
			claims.every((claim) =>
				claim.state === "completed" &&
				claim.evidence_status === "current" &&
				claim.tested_tree_digest === main &&
				(claim.step_kind === "B0" || claim.evidence_reviewed === 1)
			) &&
			manifest.steps.every((step) =>
				claims.filter((claim) => claim.step_index === step.step_index)
					.length === step.count
			);
	}

	completeClaim(claimId, input) {
		const evidence = effectEvidenceSchema.parse(input);
		return this.#atomic(() => {
			const claim = this.claim(claimId);
			if (claim?.state !== "dispatched") {
				return deny("claim_not_dispatched");
			}
			if (evidence.spent_micros > claim.reserved_micros) {
				return deny("spend_exceeds_reservation");
			}
			const manifest = JSON.parse(this.card(claim.card_id).manifest_json);
			const matchedTree =
				evidence.tested_tree_digest === manifest.tested_tree_digest;
			const historical = !matchedTree ||
				claim.evidence_status === "historical";
			const passed = matchedTree && evidence.result === "passed" &&
				(claim.step_kind !== "R2" ||
					evidence.criteria_digest ===
						manifest.r2_acceptance_criteria_digest);
			this.#run(
				"UPDATE claims SET state = ?, tested_tree_digest = ?, evidence_status = ? WHERE claim_id = ?",
				passed ? "completed" : "failed",
				evidence.tested_tree_digest,
				historical ? "historical" : "current",
				claimId,
			);
			this.#run(
				"UPDATE budget_ledger SET reserved_micros = 0,settled_micros = ? WHERE claim_id = ?",
				evidence.spent_micros,
				claimId,
			);
			this.#closeQueue(claimId);
			this.#append(claim.lane, "claim_completed", {
				claim_id: claimId,
				passed,
				historical,
				tested_tree_digest: evidence.tested_tree_digest,
			}, { authority: true });
			this.#advanceRunEvidence(claim, evidence, manifest, passed);
			return { ok: true, historical };
		});
	}

	#advanceRunEvidence(claim, evidence, manifest, passed) {
		const current = this.lane(claim.lane);
		const cannotAdvance = this.stoppedReason() ||
			current.generation !== claim.generation ||
			current.paused_reason ||
			current.state === "escalated" ||
			current.state === "quarantined";
		if (claim.step_kind === "R3" && (!passed || cannotAdvance)) {
			this.#releaseR3Freeze(claim.lane, claim.generation, "failed");
			return;
		}
		if (
			cannotAdvance ||
			(claim.evidence_status === "historical" && claim.step_kind !== "R3")
		) return;
		if (!passed) {
			this.#setState(claim.lane, "failed");
			return;
		}
		if (claim.step_kind === "B0") {
			this.#setState(claim.lane, "b0_acquired");
			return;
		}
		const {
			tree_sha,
			evidence_digests,
			brief_digest,
			implementer_model_family,
		} = evidence;
		this.#setReviewSubject(
			claim.lane,
			{
				tree_sha,
				evidence_digests,
				brief_digest,
				implementer_model_family,
				base_commit: manifest.base_commit,
			},
			claim.step_kind === "R2" ? "r2_passed" : "r3_passed",
			claim.claim_id,
		);
	}

	#setReviewSubject(lane, subject, stage, runClaim = null) {
		this.#run(
			"UPDATE lanes SET state = ?,pending_review_json = ? WHERE lane = ?",
			stage,
			canonicalJson({
				subject,
				runClaim,
				stage,
				revision: this.events(lane).at(-1)?.seq ?? 0,
			}),
			lane,
		);
	}

	#openWorker(current, step, { revision, binding = null }) {
		const { lane, generation } = current;
		const key = `${lane}:${generation}:${step}:${revision}`;
		const prior = this.#get(
			"SELECT * FROM worker_claims WHERE idempotency_key = ?",
			key,
		);
		if (prior) {
			return prior.state === "open"
				? this.#workerOrder(prior)
				: deny("worker_closed");
		}
		const id = generatedId();
		this.#run(
			"INSERT INTO worker_claims (claim_id,lane,generation,step,idempotency_key,binding_json) VALUES (?,?,?,?,?,?)",
			id,
			lane,
			generation,
			step,
			key,
			binding ? canonicalJson(binding) : null,
		);
		if (step === "fix") this.#setState(lane, "fix_in_progress");
		this.#append(lane, "offline_worker_claimed", { claim_id: id, step });
		return this.#workerOrder({
			claim_id: id,
			lane,
			generation,
			step,
			idempotency_key: key,
		});
	}

	#workerOrder({ claim_id, lane, generation, step, idempotency_key }) {
		return {
			ok: true,
			worker: { claim_id, lane, generation, step, idempotency_key },
		};
	}

	completeWorker(input) {
		const result = z.strictObject({
			claim_id: opaqueId,
			lane: laneSchema,
			generation: numericId,
			review_subject: reviewWorkSchema,
		}).parse(input);
		return this.#atomic(() => {
			const current = this.lane(result.lane);
			if (result.generation < current.generation) {
				this.#append(result.lane, "stale_worker_ignored", {
					claim_id: result.claim_id,
					generation: result.generation,
				});
				return deny("stale_worker_ignored");
			}
			const worker = this.#get(
				"SELECT * FROM worker_claims WHERE claim_id = ?",
				result.claim_id,
			);
			if (
				this.stoppedReason() || current.paused_reason ||
				current.state !== "fix_in_progress" || !worker ||
				worker.lane !== result.lane ||
				worker.generation !== result.generation ||
				result.generation !== current.generation ||
				worker.step !== "fix" || worker.state !== "open"
			) {
				return deny("worker_claim_mismatch");
			}
			this.#run(
				"UPDATE worker_claims SET state = 'completed' WHERE claim_id = ?",
				worker.claim_id,
			);
			this.#append(result.lane, "fix_completed", {
				claim_id: result.claim_id,
			});
			this.#setReviewSubject(
				result.lane,
				result.review_subject,
				"fix_in_progress",
			);
			return ok;
		});
	}

	#escalateReview(lane, reason) {
		this.#run(
			"UPDATE lanes SET state = 'escalated',paused_reason = ? WHERE lane = ?",
			reason,
			lane,
		);
		this.#append(lane, "review_rejected", { reason });
		return { ...deny(reason), escalate: true };
	}

	submitReviewAttestation({ lane, reviewClaimId, filePath }) {
		laneSchema.parse(lane);
		return this.#atomic(() => {
			if (this.stoppedReason()) return deny(this.stoppedReason());
			const claim = this.#get(
				"SELECT * FROM worker_claims WHERE claim_id = ?",
				reviewClaimId,
			);
			const current = this.lane(lane);
			if (
				!this.#reviewDir || !claim || claim.lane !== lane ||
				claim.step !== "review"
			) return this.#escalateReview(lane, "forged_review_channel");
			const { subject, runClaim, stage } = JSON.parse(claim.binding_json);
			const { implementer_model_family, ...binding } = subject;
			const expectedClaim = reviewBindingSchema.parse({
				...binding,
				review_claim_id: reviewClaimId,
				lane,
				generation: claim.generation,
			});
			const checked = readReviewAttestation({
				channelDir: this.#reviewDir,
				filePath,
				expectedClaim,
			});
			if (!checked.ok) return this.#escalateReview(lane, checked.reason);
			if (
				claim.state !== "open" ||
				claim.generation !== current.generation ||
				claim.binding_json !== current.pending_review_json ||
				current.paused_reason
			) return deny("review_claim_closed");
			const recorded = Date.parse(checked.attestation.recorded_at);
			if (
				recorded > this.#now() ||
				!implementerFamily.safeParse(implementer_model_family).success
			) {
				return this.#escalateReview(lane, "review_binding_mismatch");
			}
			return this.#acceptReview(lane, claim, {
				runClaim,
				stage,
				verdict: checked.attestation.verdict,
			});
		});
	}

	#acceptReview(lane, worker, { runClaim, stage, verdict }) {
		this.#run(
			"UPDATE worker_claims SET state = 'completed' WHERE claim_id = ?",
			worker.claim_id,
		);
		this.#run(
			"UPDATE lanes SET pending_review_json = NULL WHERE lane = ?",
			lane,
		);
		this.#append(lane, "independent_review_recorded", {
			claim_id: worker.claim_id,
			verdict,
		}, { authority: true });
		if (verdict === "changes_requested") {
			if (stage === "r3_passed") {
				this.#releaseR3Freeze(lane, worker.generation, "failed");
			} else this.#setState(lane, "escalated");
			return ok;
		}
		if (runClaim) {
			this.#run(
				"UPDATE claims SET evidence_reviewed = 1 WHERE claim_id = ?",
				runClaim,
			);
		}
		const next = {
			fix_in_progress: "fix_reviewed",
			r2_passed: "r2_evidence_reviewed",
			r3_passed: "r3_evidence_reviewed",
		};
		if (stage === "r3_passed") {
			this.#releaseR3Freeze(lane, worker.generation, next[stage]);
		} else this.#setState(lane, next[stage]);
		return ok;
	}

	modelContext(lane, release) {
		const {
			generation,
			state,
			active_candidate_id: candidate_id,
			active_source_digest: source_digest,
			pending_review_json,
		} = this.lane(lane);
		const active = this.#get(
			`SELECT claim_id,step_kind AS kind FROM claims WHERE lane = ? AND generation = ? AND state IN ${activeClaims}`,
			lane,
			generation,
		);
		const pending = active ??
			(pending_review_json ? { kind: "review", claim_id: null } : null);
		return projectModelContext({
			lane,
			generation,
			state,
			candidate_id,
			source_digest,
			pending,
			release,
		});
	}

	supervisorWake(lane, budget) {
		const caps = guardsSchema.parse(budget);
		return this.#atomic(() => {
			const current = this.lane(lane);
			if (current.paused_reason === "supervisor_budget") {
				return deny("lane_paused_budget");
			}
			if (
				this.stoppedReason() || current.paused_reason ||
				blockingStates.has(current.state)
			) return deny("lane_stopped");
			const now = this.#now();
			const day = iso(now).slice(0, 10);
			const meta = this.#meta();
			const tokens = meta.supervisor_token_day === day
				? meta.supervisor_tokens
				: 0;
			if (meta.supervisor_token_day === day && meta.supervisor_turn_id) {
				return deny("supervisor_busy");
			}
			const windowStart = current.wake_count_window_start;
			const sameWindow = windowStart !== null &&
				now - windowStart < 60 * minute;
			const wakes = sameWindow ? current.wake_count_in_window : 0;
			if (
				wakes >= caps.maxWakesPerLanePerHour ||
				tokens >= caps.maxTokensPerDay
			) return this.#pauseSupervisor(lane);
			this.#run(
				"UPDATE lanes SET wake_count_window_start = ?,wake_count_in_window = ? WHERE lane = ?",
				sameWindow ? windowStart : now,
				wakes + 1,
				lane,
			);
			const turn_id = generatedId();
			const remaining_tokens = caps.maxTokensPerDay - tokens;
			// One in-flight grant per host. On a crash, its maximum stays charged until the next UTC day.
			this.#run(
				`UPDATE store_meta SET supervisor_token_day = ?, supervisor_tokens = ?,
				supervisor_turn_id = ?, supervisor_turn_lane = ?, supervisor_turn_max = ?`,
				day,
				caps.maxTokensPerDay,
				turn_id,
				lane,
				remaining_tokens,
			);
			return {
				ok: true,
				remaining_tokens,
				turn_id,
				generation: current.generation,
			};
		});
	}

	#pauseSupervisor(lane) {
		this.#run(
			"UPDATE lanes SET paused_reason = 'supervisor_budget' WHERE lane = ?",
			lane,
		);
		this.#append(lane, "supervisor_budget_paused", {});
		return deny("lane_paused_budget");
	}

	recordSupervisorUsage(lane, turnId, tokensUsed) {
		const tokens = millis.safeParse(tokensUsed);
		return this.#atomic(() => {
			const current = this.lane(lane);
			const day = iso(this.#now()).slice(0, 10);
			const meta = this.#meta();
			if (
				meta.supervisor_turn_id !== turnId ||
				meta.supervisor_turn_lane !== lane
			) return deny("supervisor_turn_expired");
			const granted = meta.supervisor_turn_max;
			const billable = tokens.success
				? Math.min(tokens.data, granted)
				: granted;
			this.#run(
				`UPDATE store_meta SET supervisor_tokens = supervisor_tokens - ?,
				supervisor_turn_id = NULL, supervisor_turn_lane = NULL, supervisor_turn_max = NULL`,
				granted - billable,
			);
			if (meta.supervisor_token_day !== day) {
				return deny("supervisor_turn_expired");
			}
			const laneUsed = current.token_day === day
				? current.tokens_used_today
				: 0;
			this.#run(
				"UPDATE lanes SET token_day = ?, tokens_used_today = ? WHERE lane = ?",
				day,
				laneUsed + billable,
				lane,
			);
			if (!tokens.success || tokens.data > billable) {
				return this.#pauseSupervisor(lane);
			}
			return ok;
		});
	}

	gradeAndExecuteRequest(lane, generation, request) {
		const current = this.lane(lane);
		if (
			this.stoppedReason() || current.paused_reason ||
			blockingStates.has(current.state)
		) return deny("lane_stopped");
		if (current.generation !== generation) return deny("generation_fenced");
		if (
			request?.kind === "submit_review" ||
			request?.kind === "review_attestation" ||
			Object.hasOwn(request ?? {}, "verdict")
		) {
			return this.#atomic(() =>
				this.#escalateReview(lane, "forged_review_channel")
			);
		}
		const parsed = z.discriminatedUnion("kind", [
			z.strictObject({ kind: z.literal("fix") }),
			z.strictObject({ kind: z.literal("review") }),
			z.strictObject({
				kind: z.literal("run"),
				permit: claimRequestSchema,
			}),
		]).safeParse(request);
		if (!parsed.success) return deny("request_not_authorized");
		if (parsed.data.kind === "run") {
			const card = this.card(parsed.data.permit.card_id);
			if (card?.lane !== lane) return deny("card_not_approved");
			return this.createClaim(parsed.data.permit);
		}
		const step = parsed.data.kind;
		return this.#atomic(() => this.#gradeWorker(lane, generation, step));
	}

	#gradeWorker(lane, generation, step) {
		const current = this.lane(lane);
		if (current.generation !== generation) return deny("generation_fenced");
		if (step === "review") {
			if (!current.pending_review_json) return deny("no_review_subject");
			const binding = JSON.parse(current.pending_review_json);
			return this.#openWorker(current, step, {
				revision: binding.revision,
				binding,
			});
		}
		if (
			current.state !== "judged" &&
			(current.state !== "fix_in_progress" || current.pending_review_json)
		) return deny("fix_not_eligible");
		const row = this.#get(
			"SELECT seq,payload_json FROM events WHERE lane = ? AND generation = ? AND event_kind = 'judged' ORDER BY seq DESC LIMIT 1",
			lane,
			generation,
		);
		return JSON.parse(row.payload_json).judgment === "changed"
			? this.#openWorker(current, step, { revision: row.seq })
			: deny("fix_not_eligible");
	}

	acknowledgeCard(order, remoteCommentId) {
		if (!this.#issuedOrders.has(order) || order.kind !== "card") {
			return deny("delivery_order_required");
		}
		numericId.parse(remoteCommentId);
		const card = this.card(order.order_id);
		const snapshot = this.#read.snapshot();
		if (!matchesDestination(snapshot, this.#pin)) {
			return deny("wrong_destination");
		}
		const found = this.#remoteCard(
			snapshot,
			order.payload,
			remoteCommentId,
		);
		if (
			!card || !found ||
			projectOpsCard(JSON.parse(card.manifest_json)).bytes !==
				order.payload.bytes
		) return deny("card_receipt_mismatch");
		this.#recordCardReceipt(card.card_id, remoteCommentId);
		return ok;
	}
}
