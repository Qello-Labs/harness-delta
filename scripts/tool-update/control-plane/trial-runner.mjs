// allow: SIZE_OK — this executor owns the one-shot claim-to-cleanup sequence.
import { randomUUID } from "node:crypto";
import {
	createContainmentConnectProxy,
	HostQuarantineController,
	runContainedProcessGroup,
	runR2BackendDeniedProbe,
} from "./containment.mjs";
import { DeliveryExecutor } from "./executors.mjs";
import { PolicyStore } from "./policy-store.mjs";
import {
	computeScopeDigest,
	digest,
	hashRecord,
	numericId,
	opaqueId,
	permitManifestSchema,
	sha,
} from "./protocol.mjs";
import { TrialBatchBroker } from "./trial-broker.mjs";
import { verifyReviewedMaximumExposure } from "./trial-exposure.mjs";
import {
	checkSyntheticWorkspace,
	createTrialSandbox,
	finishTrialSandbox,
} from "./trial-sandbox.mjs";

export {
	createDefaultP3bBudgetPolicy,
	validateMaximumExposureAnalysis,
	verifyReviewedMaximumExposure,
} from "./trial-exposure.mjs";

const deny = (reason) => ({ ok: false, reason });
const bindingRequests = new WeakMap();

export function claimTrialExecutorBinding(executor) {
	const binding = bindingRequests.get(executor);
	bindingRequests.delete(executor);
	return binding ?? null;
}

export const syntheticR2CriteriaDigest = hashRecord({
	kind: "synthetic_r2_backend_denied_v1",
	required: ["backend_denied", "proxy_closed", "teardown_verified"],
});

const authModes = { codex: "manual_api_key", claude_code: "oauth_human_task" };
function syntheticRoute(manifest) {
	return manifest.auth_mode === authModes[manifest.product] &&
		manifest.credentialed_trial.steps.every(({ allowed_destinations }) =>
			allowed_destinations.every((destination) =>
				/^127\.0\.0\.1:\d+$/u.test(destination)
			)
		);
}

export class CredentialedTrialRunner {
	#policy;
	#trialPolicy;
	#delivery;
	#quarantine;
	#clock;
	#broker;
	#pending = new Set();
	#config;
	#authorityFailure;

	constructor({
		policy,
		delivery,
		quarantine,
		clock,
		reviewChannelDir,
		reviewerUid,
		treeSha,
		briefDigest,
		workspace,
		workerSource,
		trustedBillingPrincipalIds,
		confirmedPriceBasisDigests,
		verifyRunnerTeardown,
		credentialIssuance = "manual",
		usageRead = "human_mtd",
	}) {
		if (
			!policy ||
			Object.getPrototypeOf(policy) !== PolicyStore.prototype ||
			!delivery ||
			Object.getPrototypeOf(delivery) !== DeliveryExecutor.prototype ||
			!quarantine ||
			Object.getPrototypeOf(quarantine) !==
				HostQuarantineController.prototype ||
			!quarantine.persistent ||
			!numericId.safeParse(reviewerUid).success ||
			!sha.safeParse(treeSha).success ||
			!digest.safeParse(briefDigest).success ||
			typeof workerSource !== "string" || workerSource.length === 0 ||
			workerSource.length > 8192
		) {
			throw new Error("invalid_synthetic_trial_configuration");
		}
		this.#policy = policy;
		this.#delivery = delivery;
		this.#quarantine = quarantine;
		this.#clock = clock;
		this.#authorityFailure = credentialIssuance !== "manual"
			? "automated_issuer_blocked"
			: usageRead !== "human_mtd"
			? "automated_usage_read_blocked"
			: null;
		this.#config = {
			channelDir: reviewChannelDir,
			reviewerUid,
			treeSha,
			briefDigest,
			workspace: checkSyntheticWorkspace(workspace),
			workerSource,
			workerDigest: hashRecord(workerSource),
			trustedBillingPrincipalIds: new Set(trustedBillingPrincipalIds),
			confirmedPriceBasisDigests: new Set(confirmedPriceBasisDigests),
			verifyRunnerTeardown,
		};
		bindingRequests.set(
			this,
			Object.freeze({
				reviewerUid,
				reviewChannelDir,
				onBatchEnded: (cardId) => this.#broker.drop(cardId),
				onStoreClosed: () => this.#broker.dropAll(),
			}),
		);
		try {
			this.#trialPolicy = PolicyStore.prototype
				.bindCredentialedTrialExecutor.call(policy, this);
		} finally {
			bindingRequests.delete(this);
		}
		this.#broker = new TrialBatchBroker(policy, this.#trialPolicy, clock);
	}

	#manifest(cardId) {
		if (!opaqueId.safeParse(cardId).success) return null;
		const card = this.#policy.card(cardId);
		if (!card) return null;
		const parsed = permitManifestSchema.safeParse(
			JSON.parse(card.manifest_json),
		);
		return parsed.success && parsed.data.credentialed_trial
			? parsed.data
			: null;
	}

	#pinned(manifest) {
		return syntheticRoute(manifest) &&
			manifest.pins.runner_digest === this.#config.workerDigest &&
			manifest.r2_acceptance_criteria_digest ===
				syntheticR2CriteriaDigest;
	}

	#trialStep(request, kind) {
		if (this.#authorityFailure) return deny(this.#authorityFailure);
		const manifest = this.#manifest(request.card_id);
		if (!manifest) return deny("trial_manifest_required");
		if (
			request.scope_digest !== computeScopeDigest(manifest) ||
			!this.#pinned(manifest)
		) {
			return deny("trial_manifest_binding_mismatch");
		}
		const step = manifest.steps.find(({ step_index }) =>
			step_index === request.step_index
		);
		if (!step || (step.kind === "R3") !== (kind === "R3")) {
			return deny("trial_step_mismatch");
		}
		if (kind === "R3") {
			const batch = this.#policy.trialBatch(manifest.card_id);
			if (batch && batch.state !== "active") {
				return deny("batch_ended_no_continuation");
			}
		}
		const host = this.#quarantine.isLaneAllowed(manifest.product);
		return host.ok ? { ok: true, manifest, step } : deny(host.reason);
	}

	registerBatch(input) {
		try {
			if (this.#authorityFailure) return deny(this.#authorityFailure);
			const manifest = this.#manifest(input.card_id);
			if (!manifest) return deny("trial_manifest_required");
			if (!this.#pinned(manifest)) {
				return deny("trial_manifest_binding_mismatch");
			}
			const host = this.#quarantine.isLaneAllowed(manifest.product);
			if (!host.ok) return deny(host.reason);
			return this.#broker.register(input, manifest);
		} finally {
			if (input.credential instanceof Uint8Array) {
				input.credential.fill(0);
			}
		}
	}

	stopBatch(cardId) {
		return opaqueId.safeParse(cardId).success
			? this.#broker.stop(cardId)
			: deny("trial_batch_invalid");
	}

	snapshot() {
		return this.#broker.snapshot();
	}

	openInvalidationTask(input) {
		return this.#pending.has(input.card_id)
			? deny("trial_run_busy")
			: this.#policy.openTrialInvalidationTask(input);
	}

	confirmVendorInvalidation(cardId) {
		return this.#pending.has(cardId)
			? deny("trial_run_busy")
			: this.#policy.confirmVendorInvalidation(cardId);
	}

	clearQuarantine(input) {
		return this.#quarantine.clearQuarantine(input, this.#policy);
	}

	openEvidenceReview(cardId) {
		const manifest = this.#manifest(cardId);
		if (!manifest) return deny("trial_manifest_required");
		const current = this.#policy.lane(manifest.product);
		if (
			current.generation !== manifest.generation ||
			!["r2_passed", "r3_passed"].includes(current.state)
		) return deny("trial_review_unavailable");
		return this.#policy.gradeAndExecuteRequest(
			manifest.product,
			manifest.generation,
			{ kind: "review" },
		);
	}

	submitEvidenceReview(cardId, input) {
		const manifest = this.#manifest(cardId);
		if (!manifest) return deny("trial_manifest_required");
		return this.#policy.submitReviewAttestation({
			lane: manifest.product,
			reviewClaimId: input.reviewClaimId,
			filePath: input.filePath,
		});
	}

	#intent(claimId, { launchDeadlineMs, ackDelayMs }) {
		const prior = this.#delivery.publishPending();
		if (!prior.ok) return prior;
		const intent = this.#trialPolicy.commitDispatchIntent(claimId, {
			launchDeadlineMs,
		});
		if (!intent.ok) return intent;
		const acknowledged = this.#delivery.publishPending({ ackDelayMs });
		return acknowledged.ok ? intent : acknowledged;
	}

	#recordLaunch(intentId) {
		return this.#trialPolicy.recordLaunchReceipt(intentId, {
			receipt_id: randomUUID(),
			started_at: new Date(this.#clock.now()).toISOString(),
		});
	}

	#evidence(manifest, passed, evidence) {
		return {
			result: passed ? "passed" : "failed",
			spent_micros: 0, // The only admitted connector is synthetic loopback.
			criteria_digest: manifest.r2_acceptance_criteria_digest,
			tested_tree_digest: manifest.tested_tree_digest,
			tree_sha: this.#config.treeSha,
			brief_digest: this.#config.briefDigest,
			implementer_model_family: "openai",
			evidence_digests: [hashRecord(evidence)],
		};
	}

	async runKeyless(request, timing) {
		const checked = this.#trialStep(request, "keyless");
		if (!checked.ok) return checked;
		const { manifest, step } = checked;
		const claimed = this.#trialPolicy.createKeylessClaim(request);
		if (!claimed.ok) return claimed;
		const intent = this.#intent(claimed.claim_id, timing);
		if (!intent.ok) return intent;
		const host = this.#quarantine.isLaneAllowed(manifest.product);
		if (!host.ok) {
			return this.#trialPolicy.refuseTrialLaunch(
				intent.intent_id,
				host.reason,
			);
		}
		const fresh = this.#trialPolicy.freshLaunchCheck(intent.intent_id);
		if (!fresh.ok) return fresh;
		const pending = step.kind === "B0"
			? runContainedProcessGroup({
				command: process.execPath,
				args: [
					"-e",
					"new Function(process.argv[1])",
					"--",
					this.#config.workerSource,
				],
				maxWallMs: step.limits.max_wall_ms,
			})
			: runR2BackendDeniedProbe({
				maxWallMs: step.limits.max_wall_ms,
				teardownCheck: this.#config.verifyRunnerTeardown,
			});
		const dispatched = this.#recordLaunch(intent.intent_id);
		let proof;
		try {
			proof = await pending;
		} catch {
			proof = {
				ok: false,
				teardown_verified: false,
				proxy_closed: false,
			};
		}
		const passed = proof.ok && proof.teardown_verified;
		if (!proof.teardown_verified || proof.proxy_closed === false) {
			this.#quarantine.recordCleanupOutcome({
				lane: manifest.product,
				run_id: claimed.claim_id,
				teardown_verified: proof.teardown_verified,
				proxy_closed: proof.proxy_closed !== false,
				residue_scan: {
					cleanup_certain: true,
					files_scanned: 0,
					matched_hash_count: 0,
					reason: null,
				},
			});
		}
		if (!dispatched.ok) return dispatched;
		const completed = this.#trialPolicy.completeKeylessClaim(
			claimed.claim_id,
			this.#evidence(manifest, passed, proof),
		);
		if (!completed.ok) return completed;
		return passed && !completed.historical
			? { ok: true, claim_id: claimed.claim_id }
			: deny("keyless_trial_failed");
	}

	async runR3(request, options) {
		const checked = this.#trialStep(request, "R3");
		if (!checked.ok) return checked;
		const { manifest, step } = checked;
		const batch = this.#broker.check(manifest.card_id, step.step_index);
		if (!batch.ok) return batch;
		const exposure = verifyReviewedMaximumExposure(options.analysis, {
			...this.#config,
			manifest,
			stepIndex: step.step_index,
			ledgerReservedMicros: step.limits.max_usd_micros,
			filePath: options.reviewFilePath,
			now: this.#clock.now(),
		});
		if (!exposure.ok) return exposure;
		const claim = this.#trialPolicy.createTrialClaim(request, {
			key_hash: batch.key_hash,
			max_exposure_micros: exposure.analysis.max_exposure_micros,
		});
		if (!claim.ok) return claim;
		this.#pending.add(manifest.card_id);
		try {
			const intent = this.#intent(
				claim.claim_id,
				options,
			);
			if (!intent.ok) {
				this.#broker.stop(manifest.card_id);
				return intent;
			}
			return await this.#runScenario({
				claimId: claim.claim_id,
				intentId: intent.intent_id,
				manifest,
				step,
				analysis: exposure.analysis,
				analysisDigest: exposure.analysisDigest,
				keyHash: batch.key_hash,
			});
		} finally {
			this.#pending.delete(manifest.card_id);
		}
	}

	async #runScenario(run) {
		const { manifest, intentId, step, analysis } = run;
		const limits = analysis.preventive_limits;
		let sandbox;
		let proxy;
		try {
			sandbox = createTrialSandbox(
				this.#config.workspace,
				manifest.product,
			);
			proxy = await createContainmentConnectProxy({
				allowedDestinations: limits.allowed_destinations,
				maxTunnels: limits.max_tunnels,
				tunnelDeadlineMs: limits.tunnel_deadline_ms,
			});
		} catch {
			const refused = this.#trialPolicy.refuseTrialLaunch(
				intentId,
				"r3_launcher_setup_failed",
			);
			this.#broker.stop(manifest.card_id);
			this.#recordCleanup(run, sandbox, true, true);
			return refused;
		}
		return this.#runWithProxy(run, sandbox, proxy, step);
	}

	async #runWithProxy(run, sandbox, proxy, step) {
		const { manifest, intentId } = run;
		let fresh;
		let outcome;
		let cleanupAuthority;
		try {
			const batch = this.#broker.check(manifest.card_id, step.step_index);
			const fence = batch.ok &&
				this.#quarantine.beginCredentialedCleanup({
					lane: manifest.product,
					run_id: run.claimId,
				});
			if (fence && fence.ok) cleanupAuthority = fence.authority;
			fresh = !batch.ok
				? this.#trialPolicy.refuseTrialLaunch(
					intentId,
					"batch_ended_no_continuation",
				)
				: !cleanupAuthority
				? this.#trialPolicy.refuseTrialLaunch(
					intentId,
					"host_quarantined",
				)
				: this.#trialPolicy.freshLaunchCheck(intentId);
			outcome = fresh.ok
				? await this.#runChild(run, sandbox, proxy, fresh)
				: null;
		} catch {
			outcome = {
				proof: { teardown_verified: false, ok: false },
				dispatched: deny("trial_launch_uncertain"),
			};
		}
		if (!fresh?.ok || !outcome?.proof.ok) {
			this.#broker.drop(manifest.card_id);
		}
		const proxyClosed = await proxy.close().then(() => true, () => false);
		const teardownVerified = outcome?.proof.teardown_verified ?? !fresh?.ok;
		const receipt = this.#recordCleanup(
			run,
			sandbox,
			teardownVerified,
			proxyClosed,
			cleanupAuthority,
		);
		if (!fresh?.ok) {
			this.#broker.stop(manifest.card_id);
			return fresh ?? deny("trial_launch_uncertain");
		}
		const passed = outcome.proof.ok && receipt.cleanup_verified;
		if (!passed) this.#broker.drop(manifest.card_id);
		if (!outcome.dispatched.ok) {
			this.#broker.stop(manifest.card_id);
			return { ...outcome.dispatched, receipt };
		}
		const evidence = this.#evidence(manifest, passed, {
			...receipt,
			analysis_digest: run.analysisDigest,
		});
		const completed = this.#trialPolicy.completeTrialClaim(
			run.claimId,
			evidence,
			receipt.cleanup_verified,
		);
		if (this.#policy.trialBatch(manifest.card_id)?.state !== "active") {
			this.#broker.drop(manifest.card_id);
		}
		if (!completed.ok) {
			this.#broker.stop(manifest.card_id);
			if (completed.reason === "claim_not_dispatched" && !passed) {
				return {
					...deny(
						receipt.cleanup_verified
							? "r3_trial_failed"
							: "host_quarantined",
					),
					receipt,
				};
			}
			return { ...completed, receipt };
		}
		return passed && !completed.historical ? { ok: true, receipt } : {
			...deny(
				receipt.cleanup_verified
					? "r3_trial_failed"
					: "host_quarantined",
			),
			receipt,
		};
	}

	async #runChild(
		{ manifest, step, analysis, intentId },
		sandbox,
		proxy,
		order,
	) {
		const env = {
			...sandbox.env,
			HTTPS_PROXY: `http://${proxy.host}:${proxy.port}`,
		};
		const limits = analysis.preventive_limits;
		const launched = this.#broker.launch(order, {
			args: [
				"-e",
				this.#config.workerSource,
				"--",
				step.scenario_id,
				limits.model,
				limits.effort,
				manifest.credentialed_trial.vendor_project_id,
			],
			cwd: sandbox.cwd,
			env,
			maxWallMs: limits.max_wall_ms,
			graceMs: 0,
			teardownCheck: this.#config.verifyRunnerTeardown,
		});
		let dispatched;
		try {
			dispatched = this.#recordLaunch(intentId);
		} catch {
			dispatched = deny("trial_launch_uncertain");
		}
		if (!dispatched.ok) this.#broker.drop(manifest.card_id);
		return { proof: await launched, dispatched };
	}

	#recordCleanup(
		run,
		sandbox,
		teardownVerified,
		proxyClosed,
		cleanupAuthority,
	) {
		const { manifest, claimId, step, keyHash } = run;
		const cleanup = finishTrialSandbox(sandbox, {
			teardownVerified,
			proxyClosed,
			keyHash,
		});
		const proof = {
			lane: manifest.product,
			run_id: claimId,
			teardown_verified: teardownVerified,
			proxy_closed: proxyClosed,
			...cleanup,
		};
		const host = cleanupAuthority
			? this.#quarantine.finishCredentialedCleanup(
				cleanupAuthority,
				proof,
			)
			: this.#quarantine.recordCredentialedCleanupOutcome(proof);
		const verified = !host.quarantined && cleanup.local_roots_cleaned &&
			cleanup.residue_scan.cleanup_certain;
		return {
			...proof,
			step_index: step.step_index,
			cleanup_verified: verified,
			local_cleanup_verified: verified,
		};
	}
}
