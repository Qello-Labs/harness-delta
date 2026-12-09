import type { DeliveryWriteClient, Destination, GitHubSnapshot, PolicyReadClient, RemoteAnchor, RemoteCard } from "./principals.mjs";
import type { Candidate, LaunchOrder, LaunchReceipt, Outcome, PolicyStore, ReviewSubject, WorkerOrder } from "./policy-store.mjs";
import type { Lane, PermitManifest, PermitStep } from "./protocol.mjs";

export function createFakePermit(input: {
  destination: Destination; lane: Lane; generation?: number; candidate: Candidate;
  notAfter: string; steps: PermitStep[]; cardId?: string; nonce?: string;
}): PermitManifest;

export interface FakeClock { now(this: void): number; advanceMs(this: void, milliseconds: number): number }
export function createFakeClock(initial: string | number): FakeClock;
export interface SyntheticComment {
  id: number; repository_id: number; issue_id: number; author: { id: number; type: string }; body: string;
  created_at: string; updated_at: string; lastEditedAt?: string | null; last_edited_at?: string | null;
}
export interface FakeGitHubSink {
  readClient: PolicyReadClient;
  writeClient: DeliveryWriteClient;
  anchors(): RemoteAnchor[];
  cards(): RemoteCard[];
  injectAnchor(anchor: Omit<RemoteAnchor, "remote_comment_id"> & { remote_comment_id?: number }): void;
  removeAnchor(id: number): void;
  setSkewMs(value: number): void;
  setDestination(patch: { repository?: Partial<GitHubSnapshot["repository"]>; issue?: Partial<GitHubSnapshot["issue"]> }): void;
  setAnchorDelivery(options: { reverse?: boolean; duplicate?: boolean }): void;
  addComment(body: string, options?: Partial<SyntheticComment>): number;
}
export interface HerdrDispatcher {
  dispatch(order: WorkerOrder): { status: "dispatched" | "reused" } | Promise<{ status: "dispatched" | "reused" }>;
}
export function createFakeGitHubSink(input: { clock: FakeClock; destination: Destination }): FakeGitHubSink;
export function createFakeHerdrDispatcher(): HerdrDispatcher & {
  dispatches(): Readonly<WorkerOrder>[];
  complete(policy: PolicyStore, key: string, reviewSubject: ReviewSubject): Outcome;
};
export function createFakeRunLauncher(clock: FakeClock): {
  launch(this: void, order: LaunchOrder): LaunchReceipt;
  launches(): { order: LaunchOrder; receipt: LaunchReceipt }[];
  readIndependentReceipt(this: void, intentId: string): LaunchReceipt | undefined;
};
export class DeliveryExecutor {
  constructor(options: { policy: PolicyStore; writeClient: DeliveryWriteClient; advanceTime: (ms: number) => unknown });
  publishPending(faults?: { failBeforePublish?: boolean; failAfterPublishBeforeAck?: boolean; ackDelayMs?: number }): Outcome;
  publishOpenCard(cardId: string, faults?: { failAfterPublishBeforeAck?: boolean }): Outcome;
}
export class LauncherExecutor {
  constructor(options: { policy: PolicyStore; delivery: DeliveryExecutor; launch: (order: LaunchOrder) => LaunchReceipt });
  redeem(claimId: string, options: {
    launchDeadlineMs: number; ackDelayMs?: number; failAfterLaunchBeforeReceipt?: boolean;
  }): Outcome<{ intent_id: string; receipt_id: string }>;
}
