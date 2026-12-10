import { createHash } from "node:crypto";
import { runContainedProcessGroup } from "./containment.mjs";
import { laneSchema, opaqueId } from "./protocol.mjs";

const deny = (reason) => ({ ok: false, reason });
const syntheticCredentials = {
	codex: /^sk-test-synthetic-[A-Za-z0-9_-]{12,200}$/u,
	claude_code: /^ya29\.synthetic-[A-Za-z0-9_-]{12,200}$/u,
};
const credentialsEnv = {
	codex: "OPENAI_API_KEY",
	claude_code: "HARNESS_DELTA_TRIAL_OAUTH",
};

export class TrialBatchBroker {
	#policy;
	#trialPolicy;
	#clock;
	#secrets = new Map();

	constructor(policy, trialPolicy, clock) {
		this.#policy = policy;
		this.#trialPolicy = trialPolicy;
		this.#clock = clock;
	}

	register(input, manifest) {
		const { lane, card_id, vendor_project_id, credential } = input;
		try {
			if (
				!laneSchema.safeParse(lane).success ||
				!opaqueId.safeParse(card_id).success
			) {
				return deny("trial_batch_invalid");
			}
			const trial = manifest?.credentialed_trial;
			if (!trial) return deny("trial_manifest_required");
			if (
				lane !== manifest.product ||
				vendor_project_id !== trial.vendor_project_id
			) {
				return deny("cross_lane_credential_rejected");
			}
			const notAfter = Date.parse(manifest.not_after);
			const ttl = notAfter - this.#clock.now();
			if (ttl <= 0) return deny("batch_ended_no_continuation");
			if (
				!(credential instanceof Uint8Array) || credential.length > 256
			) {
				return deny("invalid_synthetic_credential");
			}
			return this.#retain({ lane, card_id, credential, notAfter, ttl });
		} finally {
			if (credential instanceof Uint8Array) credential.fill(0);
		}
	}

	#retain({ lane, card_id, credential, notAfter, ttl }) {
		const secret = Buffer.from(credential);
		let retained = false;
		try {
			if (!syntheticCredentials[lane].test(secret.toString("utf8"))) {
				const other = lane === "codex" ? "claude_code" : "codex";
				return deny(
					syntheticCredentials[other].test(secret.toString("utf8"))
						? "cross_lane_credential_rejected"
						: "invalid_synthetic_credential",
				);
			}
			const hash = createHash("sha256").update(secret).digest("hex");
			const registered = this.#trialPolicy.registerTrialBatch({
				card_id,
				key_hash: hash,
			});
			if (!registered.ok) return registered;
			const timer = setTimeout(
				() => this.stop(card_id),
				Math.min(ttl, 2_147_483_647),
			);
			timer.unref();
			this.#secrets.set(card_id, {
				lane,
				secret,
				hash,
				notAfter,
				timer,
				cancellation: new AbortController(),
			});
			retained = true;
			return { ok: true };
		} finally {
			if (!retained) secret.fill(0);
		}
	}

	check(cardId, stepIndex) {
		const batch = this.#policy.trialBatch(cardId);
		const record = this.#secrets.get(cardId);
		if (record && this.#clock.now() >= record.notAfter) this.stop(cardId);
		if (!batch) return deny("trial_batch_required");
		if (batch.state !== "active" || !this.#secrets.has(cardId)) {
			return deny("batch_ended_no_continuation");
		}
		if (batch.next_step_index !== stepIndex) {
			return deny("batch_step_out_of_order");
		}
		return { ok: true, key_hash: record.hash };
	}

	launch(order, { env: inputEnv, ...options }) {
		const cardId = order.manifest.card_id;
		const record = this.#secrets.get(cardId);
		const claim = this.#policy.claim(order.claim_id);
		const intent = this.#policy.intent(order.intent_id);
		if (
			!record || record.releasedStep === order.step_index ||
			claim?.card_id !== cardId ||
			claim.step_index !== order.step_index ||
			claim.state !== "intent_committed" ||
			intent?.claim_id !== claim.claim_id || intent.state !== "ready" ||
			intent.launch_started_at === null ||
			!this.check(cardId, order.step_index).ok
		) throw new Error("trial_release_authority_required");
		record.releasedStep = order.step_index;
		const { secret, lane, cancellation } = record;
		const name = credentialsEnv[lane];
		const env = { ...inputEnv, [name]: secret.toString("utf8") };
		try {
			return runContainedProcessGroup({
				...options,
				command: process.execPath,
				env,
				signal: cancellation.signal,
			});
		} finally {
			delete env[name];
		}
	}

	drop(cardId) {
		const record = this.#secrets.get(cardId);
		if (record) {
			this.#secrets.delete(cardId);
			clearTimeout(record.timer);
			record.secret.fill(0);
			record.cancellation.abort();
		}
	}

	dropAll() {
		for (const id of this.#secrets.keys()) this.drop(id);
	}

	stop(cardId) {
		this.drop(cardId);
		return this.#trialPolicy.endTrialBatch(cardId);
	}

	snapshot() {
		return { active_batches: this.#secrets.size };
	}
}
