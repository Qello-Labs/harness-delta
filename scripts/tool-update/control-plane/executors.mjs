import {
	assertDeliveryWriteClient,
	createDeliveryWriteClient,
	createPolicyReadClient,
} from "./principals.mjs";

const ok = Object.freeze({ ok: true });
const denied = (reason) => ({ ok: false, reason });

export class DeliveryExecutor {
	#policy;
	#write;
	#advanceTime;

	constructor({ policy, writeClient, advanceTime }) {
		assertDeliveryWriteClient(writeClient);
		this.#policy = policy;
		this.#write = writeClient;
		this.#advanceTime = advanceTime;
	}

	publishPending(
		{
			failBeforePublish = false,
			failAfterPublishBeforeAck = false,
			ackDelayMs = 0,
		} = {},
	) {
		const preflight = this.#policy.reconcileAnchors();
		if (!preflight.ok) return preflight;
		for (const row of this.#policy.pendingAnchors()) {
			// Reconcile before taking each order; a matching pinned comment satisfies it.
			const fresh = this.#policy.reconcileAnchors();
			if (!fresh.ok) return fresh;
			const order = this.#policy.anchorDeliveryOrder(row.anchor_id);
			if (!order) continue;
			if (failBeforePublish) {
				throw new Error("synthetic_crash_before_publish");
			}
			this.#write.publishAnchor(this.#policy, order);
			if (failAfterPublishBeforeAck) {
				throw new Error("synthetic_crash_before_anchor_ack");
			}
			if (ackDelayMs) this.#advanceTime(ackDelayMs);
			const ack = this.#policy.reconcileAnchors();
			if (!ack.ok) return ack;
			if (
				!this.#policy.anchorReceipts().some((receipt) =>
					receipt.idempotency_key === row.idempotency_key
				)
			) return denied("anchor_ack_missing");
		}
		return ok;
	}

	publishOpenCard(cardId, { failAfterPublishBeforeAck = false } = {}) {
		const preflight = this.publishPending();
		if (!preflight.ok) return preflight;
		const unpublished =
			this.#policy.card(cardId)?.published_comment_id === null;
		const order = this.#policy.openCardDeliveryOrder(cardId);
		if (!order) {
			const card = this.#policy.card(cardId);
			return unpublished && card?.state === "open" &&
					card.published_comment_id !== null
				? ok
				: denied("card_order_unavailable");
		}
		const commentId = this.#write.publishCard(this.#policy, order);
		if (failAfterPublishBeforeAck) {
			throw new Error("synthetic_crash_before_card_ack");
		}
		return this.#policy.acknowledgeCard(order, commentId);
	}
}

export class LauncherExecutor {
	#policy;
	#delivery;
	#launch;

	constructor({ policy, delivery, launch }) {
		this.#policy = policy;
		this.#delivery = delivery;
		this.#launch = launch;
	}

	redeem(
		claimId,
		{ launchDeadlineMs, ackDelayMs, failAfterLaunchBeforeReceipt = false },
	) {
		if (this.#policy.claim(claimId)?.state !== "claimed") {
			return denied("claim_not_redeemable");
		}
		const prior = this.#delivery.publishPending();
		if (!prior.ok) return prior;
		const intent = this.#policy.commitDispatchIntent(claimId, {
			launchDeadlineMs,
		});
		if (!intent.ok) return intent;
		const anchored = this.#delivery.publishPending({ ackDelayMs });
		if (!anchored.ok) return anchored;
		const order = this.#policy.freshLaunchCheck(intent.intent_id);
		if (!order.ok) return order;
		const receipt = this.#launch(order);
		if (failAfterLaunchBeforeReceipt) {
			throw new Error("synthetic_crash_after_launch_before_receipt");
		}
		const recorded = this.#policy.recordLaunchReceipt(
			intent.intent_id,
			receipt,
		);
		return recorded.ok
			? {
				ok: true,
				intent_id: intent.intent_id,
				receipt_id: receipt.receipt_id,
			}
			: recorded;
	}
}

export function createFakePermit(
	{
		destination,
		lane,
		generation = 1,
		candidate,
		notAfter,
		steps,
		cardId = `card-${lane}`,
		nonce = "ab".repeat(12),
	},
) {
	const testDigest = "a".repeat(64);
	return {
		schema_version: 2,
		scope_version: "scope-v2",
		approver_user_id: destination.approver_user_id,
		repository_id: destination.repository_id,
		issue_id: destination.issue_id,
		card_id: cardId,
		nonce,
		product: lane,
		generation,
		attempt: 1,
		version: "1.2.3",
		candidate_id: candidate.candidate_id,
		judgment_id: "synthetic-judgment",
		review_ids: [],
		source_digest: candidate.source_digest,
		base_commit: "b".repeat(40),
		steps,
		r2_acceptance_criteria_digest: testDigest,
		tested_tree_digest: testDigest,
		covered_inputs: ["src/example.ts"],
		route: "synthetic-route",
		profile_id: "synthetic-profile",
		operation: "read",
		topology: "root",
		platform: "darwin",
		os_version: "27.2",
		node_runtime: "24.0.0",
		pins: {
			wrapper_sha256: testDigest,
			runner_digest: testDigest,
			gate_digest: testDigest,
			instrumentation_digest: testDigest,
		},
		collection: {
			trial_project_id: "synthetic-project",
			task_id: "synthetic-task",
			scope_before_read: true,
		},
		auth_mode: "synthetic",
		billing_principal_id: "synthetic-billing",
		currency: "USD",
		permitted_endpoints: { b0: [], r3: [] },
		model: "synthetic-model",
		effort: "low",
		standing_policy_id: null,
		standing_policy_digest: null,
		not_after: notAfter,
	};
}

export function createFakeClock(initial) {
	let now = typeof initial === "number" ? initial : Date.parse(initial);
	if (!Number.isSafeInteger(now) || now < 0) {
		throw new Error("invalid_fake_clock");
	}
	return Object.freeze({
		now: () => now,
		advanceMs: (elapsed) => {
			if (!Number.isSafeInteger(elapsed) || elapsed < 0) {
				throw new Error("invalid_fake_clock_advance");
			}
			now += elapsed;
			return now;
		},
	});
}

export function createFakeGitHubSink({ clock, destination }) {
	const comments = new Map();
	const anchors = [];
	const cards = [];
	let nextId = 100;
	let skewMs = 0;
	let reverseAnchors = false;
	let duplicateAnchors = false;
	let repository = {
		private: true,
		visibility: "private",
		id: destination.repository_id,
	};
	let issue = { id: destination.issue_id, state: "open" };
	const insert = (rows, payload) => {
		const remote_comment_id = nextId++;
		rows.push({
			...payload,
			anchor_author_id: destination.anchor_author_id,
			remote_comment_id,
		});
		return remote_comment_id;
	};
	const readClient = createPolicyReadClient({
		snapshot: () => {
			const ordered = reverseAnchors ? anchors.toReversed() : anchors;
			return structuredClone({
				repository,
				issue,
				cards,
				date: new Date(clock.now() + skewMs).toUTCString(),
				anchors: duplicateAnchors
					? ordered.flatMap((row) => [row, row])
					: ordered,
			});
		},
		getComment: (id) => structuredClone(comments.get(id)),
	});
	const writeClient = createDeliveryWriteClient({
		publishAnchor: (payload) => insert(anchors, payload),
		publishCard: (payload) => insert(cards, payload),
	});
	return {
		readClient,
		writeClient,
		anchors: () => structuredClone(anchors),
		cards: () => structuredClone(cards),
		injectAnchor: (anchor) => {
			anchors.push({
				remote_comment_id: nextId++,
				...structuredClone(anchor),
			});
		},
		removeAnchor: (id) => {
			const index = anchors.findIndex((row) =>
				row.remote_comment_id === id
			);
			if (index >= 0) anchors.splice(index, 1);
		},
		setSkewMs: (value) => {
			skewMs = value;
		},
		setDestination: (patch) => {
			repository = { ...repository, ...patch.repository };
			issue = { ...issue, ...patch.issue };
		},
		setAnchorDelivery: ({ reverse = false, duplicate = false }) => {
			reverseAnchors = reverse;
			duplicateAnchors = duplicate;
		},
		addComment: (body, options = {}) => {
			const timestamp = new Date(clock.now()).toISOString();
			const comment = {
				id: nextId++,
				repository_id: destination.repository_id,
				issue_id: destination.issue_id,
				author: { id: destination.approver_user_id, type: "User" },
				body,
				created_at: timestamp,
				updated_at: timestamp,
				...options,
			};
			comments.set(comment.id, structuredClone(comment));
			return comment.id;
		},
	};
}

export function createFakeHerdrDispatcher() {
	const work = new Map();
	return Object.freeze({
		dispatch: (order) => {
			if (work.has(order.idempotency_key)) return { status: "reused" };
			work.set(order.idempotency_key, Object.freeze({ ...order }));
			return { status: "dispatched" };
		},
		dispatches: () => [...work.values()],
		complete: (policy, key, review_subject) => {
			const claim = work.get(key);
			if (!claim) return denied("worker_claim_mismatch");
			const { lane, generation, claim_id } = claim;
			return policy.completeWorker({
				lane,
				generation,
				claim_id,
				review_subject,
			});
		},
	});
}

export function createFakeRunLauncher(clock) {
	const launches = new Map();
	return Object.freeze({
		launch: (order) => {
			if (launches.has(order.intent_id)) {
				throw new Error("synthetic_duplicate_launch");
			}
			const receipt = {
				receipt_id: `run-${launches.size + 1}`,
				started_at: new Date(clock.now()).toISOString(),
			};
			launches.set(order.intent_id, {
				order: structuredClone(order),
				receipt,
			});
			return { ...receipt };
		},
		launches: () => structuredClone([...launches.values()]),
		readIndependentReceipt: (intentId) =>
			structuredClone(launches.get(intentId)?.receipt),
	});
}
