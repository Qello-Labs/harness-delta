import type { HerdrDispatcher } from "./executors.mjs";
import type { PolicyStore, SupervisorBudget } from "./policy-store.mjs";
import type { Lane, ModelContext } from "./protocol.mjs";
import type { d7ControlPlaneConfig } from "./principals.mjs";

export type SupervisorResult =
  | { status: "lane_paused_budget" | "lane_stopped" | "supervisor_busy" | "supervisor_turn_expired" }
  | { status: "denied"; reason: string }
  | { status: "claim_created" | "dispatched" | "reused"; claim_id: string };
export function runSupervisorTurn(input: {
  policy: Pick<PolicyStore, "supervisorWake" | "modelContext" | "recordSupervisorUsage" | "gradeAndExecuteRequest">;
  lane: Lane;
  release?: unknown;
  budget: SupervisorBudget;
  herdr: HerdrDispatcher;
  runModel(context: ModelContext, pins: typeof d7ControlPlaneConfig.supervisor & { maxTokens: number }):
    { tokensUsed: number; request: unknown } | Promise<{ tokensUsed: number; request: unknown }>;
}): Promise<SupervisorResult>;
