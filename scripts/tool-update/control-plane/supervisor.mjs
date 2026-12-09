import { d7ControlPlaneConfig } from "./principals.mjs";
import { modelContextSchema } from "./protocol.mjs";

export async function runSupervisorTurn(
	{ policy, lane, release, budget, runModel, herdr },
) {
	const wake = policy.supervisorWake(lane, budget);
	if (!wake.ok) return { status: wake.reason };
	let result;
	try {
		const context = modelContextSchema.parse(
			policy.modelContext(lane, release),
		);
		result = await runModel(context, {
			...d7ControlPlaneConfig.supervisor,
			maxTokens: wake.remaining_tokens,
		});
	} catch {
		policy.recordSupervisorUsage(lane, wake.turn_id, undefined);
		return { status: "denied", reason: "model_runner_failed" };
	}
	const usage = policy.recordSupervisorUsage(
		lane,
		wake.turn_id,
		result?.tokensUsed,
	);
	if (!usage.ok) return { status: usage.reason };
	const graded = policy.gradeAndExecuteRequest(
		lane,
		wake.generation,
		result.request,
	);
	if (!graded.ok) return { status: "denied", reason: graded.reason };
	if (!graded.worker) {
		return { status: "claim_created", claim_id: graded.claim_id };
	}
	const dispatched = await herdr.dispatch(graded.worker);
	return { status: dispatched.status, claim_id: graded.worker.claim_id };
}
