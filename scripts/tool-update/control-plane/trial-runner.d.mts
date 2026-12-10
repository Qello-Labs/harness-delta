import type { ClearanceResult, HostQuarantineController, QuarantineClearance, ResidueScan } from './containment.mjs';
import type { DeliveryExecutor } from './executors.mjs';
import type { ClaimRequest, Outcome, PolicyStore, WorkerOrder } from './policy-store.mjs';
import type { Lane } from './protocol.mjs';

export { createDefaultP3bBudgetPolicy, validateMaximumExposureAnalysis, verifyReviewedMaximumExposure } from './trial-exposure.mjs';
export const syntheticR2CriteriaDigest: string;

export interface CredentialedTrialRunnerOptions {
  readonly policy: PolicyStore;
  readonly delivery: DeliveryExecutor;
  readonly quarantine: HostQuarantineController;
  readonly clock: { now(): number };
  readonly reviewChannelDir: string;
  readonly reviewerUid: number;
  readonly treeSha: string;
  readonly briefDigest: string;
  /** Owned directory under the canonical temporary directory. */
  readonly workspace: string;
  /** Trusted synthetic Node script, pinned by the approved manifest's runner digest. */
  readonly workerSource: string;
  readonly trustedBillingPrincipalIds: ReadonlySet<string>;
  readonly confirmedPriceBasisDigests: ReadonlySet<string>;
  /** Optional independent local veto; cannot override the process-group proof. */
  readonly verifyRunnerTeardown?: (pgid: number) => boolean;
  readonly credentialIssuance?: 'manual' | 'automated';
  readonly usageRead?: 'human_mtd' | 'automated';
}

export interface TrialLaunchTiming {
  readonly launchDeadlineMs: number;
  readonly ackDelayMs?: number;
}
export interface TrialScenarioReceipt {
  readonly lane: Lane;
  readonly run_id: string;
  readonly step_index: number;
  readonly teardown_verified: boolean;
  readonly proxy_closed: boolean;
  readonly local_roots_cleaned: boolean;
  readonly residue_scan: ResidueScan;
  readonly cleanup_verified: boolean;
  readonly local_cleanup_verified: boolean;
}
export type TrialScenarioOutcome =
  | { readonly ok: true; readonly receipt: TrialScenarioReceipt }
  | { readonly ok: false; readonly reason: string; readonly escalate?: true; readonly receipt?: TrialScenarioReceipt };

/** Offline-only launcher. It has no vendor command, login, authority to issue credentials, or cap/merge effect. */
export class CredentialedTrialRunner {
  constructor(input: CredentialedTrialRunnerOptions);
  /** Consumes and zeroes the supplied mutable buffer on success or refusal. */
  registerBatch(input: {
    readonly lane: Lane;
    readonly card_id: string;
    readonly vendor_project_id: string;
    readonly credential: Uint8Array;
  }): Outcome;
  stopBatch(cardId: string): Outcome;
  snapshot(): { readonly active_batches: number };
  openInvalidationTask(input: {
    readonly card_id: string;
    readonly task_id: string;
    readonly nonce: string;
    readonly not_after: string;
  }): Outcome;
  confirmVendorInvalidation(cardId: string): Outcome;
  clearQuarantine(input: QuarantineClearance): ClearanceResult;
  openEvidenceReview(cardId: string): Outcome<{ worker: WorkerOrder }>;
  submitEvidenceReview(cardId: string, input: { readonly reviewClaimId: string; readonly filePath: string }): Outcome;
  runKeyless(request: ClaimRequest, timing: TrialLaunchTiming): Promise<Outcome<{ claim_id: string }>>;
  runR3(
    request: ClaimRequest,
    options: TrialLaunchTiming & { readonly analysis?: unknown; readonly reviewFilePath?: string },
  ): Promise<TrialScenarioOutcome>;
}
