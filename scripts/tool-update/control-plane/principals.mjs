import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
} from "node:fs";
import { dirname, isAbsolute, parse, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { redeemPolicyDeliveryOrder } from "./policy-store.mjs";
import { canonicalJson, reviewBindingSchema, utc } from "./protocol.mjs";

const principal = (allowed, forbidden) =>
	Object.freeze({
		allowed: Object.freeze(allowed),
		forbidden: Object.freeze(forbidden),
	});
export const modelFamilySchema = z.enum(["openai", "anthropic", "google"]);
export const d7ControlPlaneConfig = Object.freeze({
	host: "Mac16,10",
	platform: "darwin",
	arch: "arm64",
	model_families: Object.freeze({
		allowed: Object.freeze([...modelFamilySchema.options]),
		implementer: "openai",
		reviewer: "anthropic",
	}),
	supervisor: Object.freeze({
		tool: "claude_code",
		cli_version: "2.1.340",
		model: "claude-opus-5-5",
		auto_update_disabled: true,
		invocation_mode: "headless_print",
	}),
	principals: Object.freeze({
		"hd-policy": principal([
			"github_read",
			"policy_store_write",
			"review_channel_read",
			"redeem_run",
		], ["github_write", "run_agents", "review_channel_write"]),
		"hd-delivery": principal(["github_write_on_policy_order"], [
			"github_read_credential",
			"policy_store_write",
			"push",
			"merge",
		]),
		"hd-agent": principal([
			"model_login",
			"model_context_read",
			"step_request",
			"claimed_offline_dispatch",
		], [
			"policy_store_read",
			"policy_store_write",
			"github_write",
			"trial_keys",
			"review_channel_write",
		]),
		"hd-reviewer": principal([
			"model_login",
			"read_only_checkout",
			"review_channel_write",
		], [
			"worktree_write",
			"policy_store_write",
			"github_write",
			"trial_keys",
		]),
		"hd-runner-codex": principal(["claim_pinned_codex_run"], [
			"claude_trial_key",
			"key_at_rest",
			"github_write",
		]),
		"hd-runner-claude": principal(["claim_pinned_claude_run"], [
			"codex_trial_key",
			"key_at_rest",
			"github_write",
		]),
	}),
});

const readPorts = new WeakSet();
const writePorts = new WeakSet();

function exactMethods(raw, keys) {
	const own = Reflect.ownKeys(raw);
	if (
		own.length !== keys.length ||
		!keys.every((key) =>
			typeof Object.getOwnPropertyDescriptor(raw, key)?.value ===
				"function"
		) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(raw))
	) throw new Error("invalid_credential_port");
}

export function createPolicyReadClient(raw) {
	exactMethods(raw, ["snapshot", "getComment"]);
	const { snapshot, getComment } = raw;
	const port = Object.freeze({
		snapshot: () => snapshot(),
		getComment: (id) => getComment(id),
	});
	readPorts.add(port);
	return port;
}

export function createDeliveryWriteClient(raw) {
	exactMethods(raw, ["publishAnchor", "publishCard"]);
	const { publishAnchor, publishCard } = raw;
	const port = Object.freeze({
		publishAnchor: (policy, order) =>
			redeemDelivery(policy, order, "anchor", publishAnchor),
		publishCard: (policy, order) =>
			redeemDelivery(policy, order, "card", publishCard),
	});
	writePorts.add(port);
	return port;
}

export function assertPolicyReadClient(port) {
	if (!readPorts.has(port)) {
		throw new Error("policy_read_credential_required");
	}
}

export function assertDeliveryWriteClient(port) {
	if (!writePorts.has(port)) {
		throw new Error("delivery_write_credential_required");
	}
}

function redeemDelivery(policy, order, kind, publish) {
	const receipt = redeemPolicyDeliveryOrder(policy, order, kind, publish);
	if (receipt === null) throw new Error("delivery_order_required");
	return receipt;
}

export function pathsOverlap(first, second) {
	const contains = (parent, child) => {
		const tail = relative(parent, child);
		return tail !== ".." && !tail.startsWith(`..${sep}`) &&
			!isAbsolute(tail);
	};
	// Default macOS filesystems are case-insensitive.
	const a = resolve(first).normalize("NFD").toLowerCase();
	const b = resolve(second).normalize("NFD").toLowerCase();
	return contains(a, b) || contains(b, a);
}

export function inspectLocalPath(input, kind, missingFileAllowed = false) {
	if (!isAbsolute(input) || input !== resolve(input)) {
		throw new Error("unsafe_local_path");
	}
	const { root } = parse(input);
	const parts = input.slice(root.length).split(sep).filter(Boolean);
	let current = root;
	for (const [index, part] of parts.entries()) {
		current = resolve(current, part);
		const stat = lstatSync(current, { throwIfNoEntry: false });
		if (index === parts.length - 1 && kind === "file") {
			if (!stat && missingFileAllowed) return null;
			if (!stat?.isFile() || stat.nlink !== 1) {
				throw new Error("unsafe_local_path");
			}
			return stat;
		}
		if (!stat?.isDirectory()) throw new Error("unsafe_local_path");
	}
	return lstatSync(current);
}

export { reviewBindingSchema } from "./protocol.mjs";
export const reviewAttestationSchema = reviewBindingSchema.extend({
	schema_version: z.literal(1),
	kind: z.literal("review_attestation"),
	implementer_model_family: modelFamilySchema,
	reviewer_model_family: modelFamilySchema,
	verdict: z.enum(["approve", "changes_requested"]),
	recorded_at: utc,
});

const failedReview = (reason) => ({ ok: false, reason, escalate: true });
function reviewOwnerIsPinned(stat, reviewerUid) {
	return reviewerUid === undefined ||
		(stat.uid === reviewerUid && (stat.mode & 0o022) === 0);
}

function readDirectReview(channelDir, filePath, reviewerUid) {
	const dir = inspectLocalPath(channelDir, "directory");
	if (dirname(filePath) !== channelDir) throw new Error("unsafe_review_path");
	const original = inspectLocalPath(filePath, "file");
	if (
		!reviewOwnerIsPinned(dir, reviewerUid) ||
		!reviewOwnerIsPinned(original, reviewerUid)
	) {
		throw new Error("unsafe_review_path");
	}
	const fd = openSync(
		filePath,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const actual = fstatSync(fd);
		const stillDirectory = inspectLocalPath(channelDir, "directory");
		if (
			!actual.isFile() || actual.nlink !== 1 ||
			!reviewOwnerIsPinned(actual, reviewerUid) ||
			!reviewOwnerIsPinned(stillDirectory, reviewerUid) ||
			actual.ino !== original.ino || actual.dev !== original.dev ||
			actual.size > 32768 || stillDirectory.ino !== dir.ino ||
			stillDirectory.dev !== dir.dev
		) throw new Error("unsafe_review_path");
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

export function readReviewAttestation(
	{ channelDir, filePath, expectedClaim, reviewerUid },
) {
	let text;
	try {
		text = readDirectReview(channelDir, filePath, reviewerUid);
	} catch {
		return failedReview("forged_review_channel");
	}
	let attestation;
	try {
		attestation = reviewAttestationSchema.parse(JSON.parse(text));
	} catch {
		return failedReview("review_binding_mismatch");
	}
	if (
		attestation.reviewer_model_family ===
			attestation.implementer_model_family
	) {
		return failedReview("same_model_family");
	}
	const expected = reviewBindingSchema.parse(expectedClaim);
	if (
		attestation.implementer_model_family !==
			d7ControlPlaneConfig.model_families.implementer ||
		attestation.reviewer_model_family !==
			d7ControlPlaneConfig.model_families.reviewer ||
		Object.keys(expected).some((key) =>
			canonicalJson(attestation[key]) !== canonicalJson(expected[key])
		)
	) {
		return failedReview("review_binding_mismatch");
	}
	return { ok: true, attestation };
}
