import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createFakeClock,
  createFakeGitHubSink,
  createFakePermit,
  createFakeRunLauncher,
  DeliveryExecutor,
  LauncherExecutor,
  type SyntheticComment
} from '../scripts/tool-update/control-plane/executors.mjs';
import { type ClaimRequest, type EffectEvidence, type Outcome, type PolicyOptions, PolicyStore } from '../scripts/tool-update/control-plane/policy-store.mjs';
import { computeScopeDigest, type Lane, parseHumanCommand, type PermitManifest, type PermitStep } from '../scripts/tool-update/control-plane/protocol.mjs';
import type { ReviewAttestation } from '../scripts/tool-update/control-plane/principals.mjs';

const destination = {
  repository_id: 11,
  issue_id: 12,
  approver_user_id: 13,
  anchor_author_id: 14
};
const candidate = {
  candidate_id: 'fixture-release',
  source_digest: 'a'.repeat(64),
  dependencies_digest: 'b'.repeat(64)
};
const minute = 60_000;
const limits = {
  max_requests: 1,
  max_tokens: 5,
  max_wall_ms: 1000,
  max_usd_micros: 100
};
const b0: PermitStep = {
  step_index: 0,
  kind: 'B0',
  count: 1,
  scenario_id: 'acquire',
  prerequisite_step_index: null,
  limits
};
const r2: PermitStep = { ...b0, kind: 'R2', scenario_id: 'denied-network' };
const r3: PermitStep = {
  ...b0,
  step_index: 1,
  kind: 'R3',
  scenario_id: 'fixture-run',
  prerequisite_step_index: 0
};
const evidence: EffectEvidence = {
  spent_micros: 42,
  result: 'passed',
  tree_sha: 'e'.repeat(40),
  evidence_digests: ['c'.repeat(64)],
  brief_digest: 'd'.repeat(64),
  implementer_model_family: 'openai',
  criteria_digest: 'a'.repeat(64),
  tested_tree_digest: 'a'.repeat(64)
};
let dir: string;
let clock: ReturnType<typeof createFakeClock>;
let sink: ReturnType<typeof createFakeGitHubSink>;
let runs: ReturnType<typeof createFakeRunLauncher>;
let options: PolicyOptions;
let policy: PolicyStore;

function good<T extends object>(result: Outcome<T>): { ok: true } & T {
  if (!result.ok) throw new Error(result.reason);
  return result;
}
function delivery() {
  return new DeliveryExecutor({
    policy,
    writeClient: sink.writeClient,
    advanceTime: clock.advanceMs
  });
}
function launcher() {
  return new LauncherExecutor({
    policy,
    delivery: delivery(),
    launch: runs.launch
  });
}
function restart() {
  policy.close();
  policy = new PolicyStore(options);
}
function at(offset = 0) {
  return new Date(clock.now() + offset).toISOString();
}
function comment(body: string, patch?: Partial<SyntheticComment>) {
  return policy.ingestComment(sink.addComment(body, patch));
}
function approve(card: PermitManifest) {
  return `/approve ${card.card_id} ${computeScopeDigest(card)} ${card.nonce}`;
}
function manifest(steps = [b0], ttl = 60 * minute) {
  return createFakePermit({
    destination,
    lane: 'codex',
    candidate,
    notAfter: at(ttl),
    steps
  });
}
function standingCard() {
  return {
    ...manifest(),
    standing_policy_id: 'fixture-policy',
    standing_policy_digest: 'f'.repeat(64)
  };
}
function ready(lane: Lane) {
  good(policy.supersedeCandidate(lane, candidate));
  good(policy.advanceLocal(lane, { kind: 'reconciled' }));
  good(policy.advanceLocal(lane, { kind: 'judged', judgment: 'unchanged' }));
  good(policy.advanceLocal(lane, { kind: 'local_gates_passed' }));
  good(delivery().publishPending());
}
function open(card: PermitManifest, approved = true) {
  good(policy.openCard(card));
  good(delivery().publishPending());
  if (approved) {
    expect(comment(approve(card))).toEqual({ ok: true });
    good(delivery().publishPending());
  }
  return card;
}
function request(card: PermitManifest, step_index = 0, offset = 5 * minute): ClaimRequest {
  return {
    card_id: card.card_id,
    scope_digest: computeScopeDigest(card),
    step_index,
    claimDeadlineMs: clock.now() + offset
  };
}
function redeem(id: string) {
  return launcher().redeem(id, {
    launchDeadlineMs: clock.now() + 3 * minute
  });
}
function reviewR2(card: PermitManifest) {
  const claim = good(policy.createClaim(request(card)));
  good(redeem(claim.claim_id));
  good(policy.completeClaim(claim.claim_id, evidence));
  const review = good(policy.gradeAndExecuteRequest('codex', 1, { kind: 'review' })).worker;
  if (!review) throw new Error('missing_review_claim');
  const attestation: ReviewAttestation = {
    schema_version: 1,
    kind: 'review_attestation',
    verdict: 'approve',
    reviewer_model_family: 'anthropic',
    recorded_at: at(),
    review_claim_id: review.claim_id,
    lane: 'codex',
    generation: 1,
    base_commit: card.base_commit,
    tree_sha: evidence.tree_sha,
    evidence_digests: evidence.evidence_digests,
    brief_digest: evidence.brief_digest,
    implementer_model_family: evidence.implementer_model_family
  };
  const filePath = join(dir, 'review', 'r2.json');
  writeFileSync(filePath, JSON.stringify(attestation));
  good(
    policy.submitReviewAttestation({
      lane: 'codex',
      reviewClaimId: review.claim_id,
      filePath
    })
  );
  good(delivery().publishPending());
}

function readyR3() {
  const card = open(manifest([r2, r3]));
  reviewR2(card);
  expect(policy.createClaim(request(card, 1))).toEqual({
    ok: false,
    reason: 'mtd_required'
  });
  expect(comment(`/mtd ${card.card_id} ${card.nonce} synthetic-billing 0.000010 USD ${at()}`)).toEqual({ ok: true });
  good(delivery().publishPending());
  return card;
}

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'p2a-claims-'));
  mkdirSync(join(dir, 'review'));
  clock = createFakeClock('2026-01-31T12:00:00Z');
  sink = createFakeGitHubSink({ clock, destination });
  runs = createFakeRunLauncher(clock);
  options = {
    path: join(dir, 'synthetic.sqlite'),
    syntheticStoreMarker: 'p2a_isolated_synthetic',
    reviewChannelDir: join(dir, 'review'),
    clock,
    readClient: sink.readClient,
    destination,
    budgets: { total: 1000, codex: 500, claude_code: 500 },
    standingPolicies: [
      {
        policy_id: 'fixture-policy',
        policy_digest: 'f'.repeat(64),
        not_after: at(60 * minute),
        scope_digests: [computeScopeDigest(standingCard())]
      }
    ]
  };
  policy = new PolicyStore(options);
  ready('codex');
});
afterEach(() => {
  policy.close();
  rmSync(dir, { force: true, recursive: true });
});

describe('durable run redemption', () => {
  it('redeems once after the exact intent anchor, then persists the receipt separately', () => {
    const card = open(manifest());
    const id = good(policy.createClaim(request(card))).claim_id;
    const guarded = new LauncherExecutor({
      policy,
      delivery: delivery(),
      launch: order => {
        expect(policy.intent(order.intent_id)).toMatchObject({
          state: 'ready',
          receipt_id: null
        });
        expect(policy.anchorReceipts()).toContainEqual(
          expect.objectContaining({
            idempotency_key: policy.intent(order.intent_id)?.anchor_idempotency_key
          })
        );
        expect(policy.freshLaunchCheck(order.intent_id)).toEqual({
          ok: false,
          reason: 'intent_not_redeemable'
        });
        return runs.launch(order);
      }
    });
    const receipt = good(guarded.redeem(id, { launchDeadlineMs: clock.now() + minute }));
    restart();
    good(policy.recoverAfterRestart());
    expect(policy.claim(id)?.state).toBe('dispatched');
    expect(policy.intent(receipt.intent_id)).toMatchObject({
      state: 'launched',
      receipt_id: 'run-1'
    });
    expect(redeem(id)).toEqual({
      ok: false,
      reason: 'claim_not_redeemable'
    });
    expect(runs.launches()).toHaveLength(1);
  });

  it('burns a crashed launch and retains the reservation across monthly rollover until independent evidence', () => {
    const card = open(manifest());
    const id = good(policy.createClaim(request(card))).claim_id;
    expect(() =>
      launcher().redeem(id, {
        launchDeadlineMs: clock.now() + minute,
        failAfterLaunchBeforeReceipt: true
      })
    ).toThrow('synthetic_crash_after_launch_before_receipt');
    const intentId = runs.launches()[0]?.order.intent_id;
    if (!intentId) throw new Error('expected_one_launch');
    restart();
    good(policy.recoverAfterRestart());
    clock.advanceMs(24 * 60 * minute);
    expect(policy.claim(id)?.state).toBe('ambiguous');
    expect(policy.lane('codex').paused_reason).toBe('launch_ambiguous');
    expect(policy.budgetLedger()).toMatchObject([
      {
        reserved_micros: 100,
        settled_micros: 0,
        period: '2026-01'
      }
    ]);
    expect(redeem(id)).toEqual({
      ok: false,
      reason: 'claim_not_redeemable'
    });
    expect(policy.reconcileAmbiguousReceipt(intentId, () => undefined)).toEqual({ ok: false, reason: 'independent_receipt_required' });
    good(policy.reconcileAmbiguousReceipt(intentId, runs.readIndependentReceipt));
    good(policy.completeClaim(id, evidence));
    expect(policy.budgetLedger()).toMatchObject([
      {
        reserved_micros: 0,
        settled_micros: 42
      }
    ]);
    expect(runs.launches()).toHaveLength(1);
  });

  it('burns a prepublication intent on restart, even though the fake launcher saw nothing', () => {
    const id = good(policy.createClaim(request(open(manifest())))).claim_id;
    good(delivery().publishPending());
    const { intent_id } = good(
      policy.commitDispatchIntent(id, {
        launchDeadlineMs: clock.now() + minute
      })
    );
    restart();
    good(policy.recoverAfterRestart());
    good(delivery().publishPending());
    expect(policy.intent(intent_id)?.state).toBe('ambiguous');
    expect(policy.freshLaunchCheck(intent_id)).toEqual({
      ok: false,
      reason: 'intent_not_redeemable'
    });
    expect(runs.launches()).toEqual([]);
    expect(policy.budgetLedger()).toMatchObject([{ reserved_micros: 100 }]);
  });

  it('expires a claimed permit without an intent and releases only its unlaunched reservation', () => {
    const card = open(manifest());
    const id = good(policy.createClaim(request(card, 0, minute))).claim_id;
    clock.advanceMs(minute);
    restart();
    good(policy.recoverAfterRestart());
    good(delivery().publishPending());
    expect(policy.claim(id)?.state).toBe('expired');
    expect(policy.budgetLedger()).toMatchObject([{ reserved_micros: 0 }]);
    expect(policy.createClaim(request(card))).toEqual({
      ok: false,
      reason: 'permit_consumed'
    });
  });
});

describe('claim deadline sweep without restart', () => {
  it('expires an unredeemed claim, retains permit consumption, and releases the host slot after anchoring', () => {
    const codex = open(manifest());
    ready('claude_code');
    const claude = open(
      createFakePermit({
        destination,
        candidate,
        lane: 'claude_code',
        notAfter: at(10 * minute),
        steps: [b0],
        nonce: 'cd'.repeat(12)
      })
    );
    const { claim_id } = good(policy.createClaim(request(codex, 0, minute)));
    good(delivery().publishPending());
    expect(policy.expireStaleClaims()).toEqual({
      ok: true,
      expired_count: 0
    });
    expect(policy.createClaim(request(claude))).toEqual({
      ok: false,
      reason: 'live_run_busy'
    });

    clock.advanceMs(minute);
    expect(policy.expireStaleClaims()).toEqual({
      ok: true,
      expired_count: 1
    });
    expect(policy.claim(claim_id)?.state).toBe('expired');
    expect(policy.events('codex').at(-1)).toMatchObject({
      event_kind: 'claim_expired',
      authority_bearing: 1
    });
    expect(policy.budgetLedger().find(row => row.claim_id === claim_id)?.reserved_micros).toBe(0);
    expect(policy.createClaim(request(claude))).toEqual({
      ok: false,
      reason: 'anchor_pending'
    });
    good(delivery().publishPending());
    expect(policy.createClaim(request(codex))).toEqual({
      ok: false,
      reason: 'permit_consumed'
    });
    expect(policy.createClaim(request(claude)).ok).toBe(true);
  });

  it('does not burn an in-flight intent or release its reservation even after the original claim deadline', () => {
    const { claim_id } = good(policy.createClaim(request(open(manifest()), 0, minute)));
    good(delivery().publishPending());
    const { intent_id } = good(
      policy.commitDispatchIntent(claim_id, {
        launchDeadlineMs: clock.now() + minute
      })
    );
    good(delivery().publishPending());
    clock.advanceMs(minute);
    expect(policy.expireStaleClaims()).toEqual({
      ok: true,
      expired_count: 0
    });
    expect(policy.claim(claim_id)?.state).toBe('intent_committed');
    expect(policy.intent(intent_id)?.state).toBe('ready');
    expect(policy.budgetLedger()).toMatchObject([
      {
        claim_id,
        reserved_micros: 100
      }
    ]);
  });
});

describe('launch freshness checks', () => {
  it('rejects K1 at 31 minutes after an observation was 29 minutes old at intent time', () => {
    const card = readyR3();
    clock.advanceMs(29 * minute);
    const { claim_id } = good(policy.createClaim(request(card, 1)));
    const parked = { ...candidate, candidate_id: 'next-release' };
    expect(good(policy.supersedeCandidate('codex', parked)).status).toBe('parked');
    const outcome = launcher().redeem(claim_id, {
      launchDeadlineMs: clock.now() + 3 * minute,
      ackDelayMs: 2 * minute
    });
    expect(outcome).toEqual({ ok: false, reason: 'mtd_stale' });
    expect(runs.launches().map(launch => launch.order.step_index)).toEqual([0]);
    expect(policy.claim(claim_id)?.state).toBe('not_launched');
    expect(policy.lane('codex')).toMatchObject({
      generation: 2,
      active_candidate_id: parked.candidate_id,
      r3_claimed: 0
    });
    expect(policy.budgetLedger().find(row => row.claim_id === claim_id)?.reserved_micros).toBe(100);
    expect(redeem(claim_id)).toEqual({
      ok: false,
      reason: 'claim_not_redeemable'
    });
  });

  it('retains both lanes in global escalation when an anchored R3 launch is refused', () => {
    const { claim_id } = good(policy.createClaim(request(readyR3(), 1)));
    good(delivery().publishPending());
    const { intent_id } = good(
      policy.commitDispatchIntent(claim_id, {
        launchDeadlineMs: clock.now() + minute
      })
    );
    good(delivery().publishPending());
    const receipt = policy.anchorReceipts().at(-1);
    if (!receipt) throw new Error('missing_anchor_receipt');
    sink.removeAnchor(receipt.remote_comment_id);
    expect(policy.freshLaunchCheck(intent_id)).toEqual({
      ok: false,
      reason: 'acknowledged_anchor_missing'
    });
    expect(policy.claim(claim_id)?.state).toBe('not_launched');
    expect(policy.lane('codex')).toMatchObject({
      state: 'escalated',
      r3_claimed: 0
    });
    expect(policy.lane('claude_code').state).toBe('escalated');
  });

  it('rechecks trusted time on claim, intent, and after acknowledgement', () => {
    const card = open(manifest());
    sink.setSkewMs(61_000);
    expect(policy.createClaim(request(card))).toEqual({
      ok: false,
      reason: 'clock_skew_blocked'
    });
    sink.setSkewMs(0);
    const { claim_id } = good(policy.createClaim(request(card)));
    good(delivery().publishPending());
    const deadline = { launchDeadlineMs: clock.now() + minute };
    sink.setSkewMs(-61_000);
    expect(policy.commitDispatchIntent(claim_id, deadline)).toEqual({
      ok: false,
      reason: 'clock_skew_blocked'
    });
    sink.setSkewMs(0);
    const { intent_id } = good(policy.commitDispatchIntent(claim_id, deadline));
    good(delivery().publishPending());
    sink.setSkewMs(61_000);
    expect(policy.freshLaunchCheck(intent_id)).toEqual({
      ok: false,
      reason: 'clock_skew_blocked'
    });
    expect(policy.intent(intent_id)?.state).toBe('not_launched');
  });
});

describe('open card delivery', () => {
  it('redeems a previously issued order by recording a matching remote card, without reposting', () => {
    const card = open(manifest(), false);
    const first = policy.openCardDeliveryOrder(card.card_id);
    const second = policy.openCardDeliveryOrder(card.card_id);
    if (!first || !second) throw new Error('expected_card_orders');
    const id = sink.writeClient.publishCard(policy, first);
    expect(policy.card(card.card_id)?.published_comment_id).toBeNull();

    expect(sink.writeClient.publishCard(policy, second)).toBe(id);
    expect(sink.cards()).toHaveLength(1);
    expect(policy.card(card.card_id)?.published_comment_id).toBe(id);
  });

  it('acknowledges a remote card after restarting in the publish-to-ack crash window without reposting', () => {
    const card = manifest();
    good(policy.openCard(card));
    expect(() =>
      delivery().publishOpenCard(card.card_id, {
        failAfterPublishBeforeAck: true
      })
    ).toThrow('synthetic_crash_before_card_ack');
    const posted = sink.cards();
    expect(posted).toHaveLength(1);
    expect(policy.card(card.card_id)?.published_comment_id).toBeNull();
    restart();

    expect(delivery().publishOpenCard(card.card_id)).toEqual({ ok: true });
    expect(sink.cards()).toEqual(posted);
    expect(policy.card(card.card_id)?.published_comment_id).toBe(posted[0]?.remote_comment_id);
  });

  it('acknowledges an open card and lets the human approve using only the delivered bytes', () => {
    const card = manifest();
    good(policy.openCard(card));
    const pendingOrder = policy.openCardDeliveryOrder(card.card_id);
    if (!pendingOrder) throw new Error('expected_card_order');
    expect(() => sink.writeClient.publishCard(policy, pendingOrder)).toThrow('delivery_order_required');
    good(delivery().publishOpenCard(card.card_id));
    const remote = sink.cards()[0];
    if (!remote) throw new Error('missing_delivered_card');
    expect(policy.card(card.card_id)).toMatchObject({
      state: 'open',
      published_comment_id: remote.remote_comment_id
    });
    const command = remote.bytes.split('\n').find(line => line.startsWith('/approve '));
    if (!command) throw new Error('missing_approval_command');
    expect(comment(command)).toEqual({ ok: true });
    expect(policy.card(card.card_id)?.state).toBe('approved');
    expect(delivery().publishOpenCard(card.card_id)).toEqual({
      ok: false,
      reason: 'card_order_unavailable'
    });
    expect(sink.cards()).toHaveLength(1);
  });

  it.each(['approved', 'held', 'denied', 'expired', 'superseded', 'revoked'] as const)(
    'refuses to publish an unpublished %s card or redeem an order issued before the transition',
    state => {
      const card = open(state === 'revoked' ? standingCard() : manifest([b0], minute), false);
      const earlierOrder = policy.openCardDeliveryOrder(card.card_id);
      if (!earlierOrder) throw new Error('expected_card_order');
      switch (state) {
        case 'approved':
          expect(comment(approve(card))).toEqual({ ok: true });
          break;
        case 'held':
          expect(comment(`/hold ${card.card_id} ${card.nonce}`)).toEqual({ ok: true });
          break;
        case 'denied':
          expect(comment(`/deny ${card.card_id} ${card.nonce} scope`)).toEqual({ ok: true });
          break;
        case 'expired':
          clock.advanceMs(minute);
          expect(comment(`/hold ${card.card_id} ${card.nonce}`)).toEqual({ ok: false, reason: 'authority_expired' });
          break;
        case 'superseded':
          good(
            policy.supersedeCandidate('codex', {
              ...candidate,
              candidate_id: 'next-release'
            })
          );
          break;
        case 'revoked':
          expect(comment('/revoke-policy fixture-policy')).toEqual({
            ok: true
          });
          break;
      }
      expect(policy.card(card.card_id)).toMatchObject({
        state,
        published_comment_id: null
      });
      expect(delivery().publishOpenCard(card.card_id)).toEqual({
        ok: false,
        reason: 'card_order_unavailable'
      });
      expect(() => sink.writeClient.publishCard(policy, earlierOrder)).toThrow('delivery_order_required');
      expect(sink.cards()).toEqual([]);
    }
  );
});

describe('exact authority comments', () => {
  it.each([
    ['edited timestamp', { updated_at: '2026-01-31T12:00:01Z' }],
    ['GraphQL edit history', { lastEditedAt: '2026-01-31T12:00:00Z' }],
    ['REST edit history', { last_edited_at: '2026-01-31T12:00:00Z' }],
    ['bot with pinned ID', { author: { id: 13, type: 'Bot' } }],
    ['foreign user', { author: { id: 99, type: 'User' } }],
    ['foreign repo', { repository_id: 99 }],
    ['foreign issue', { issue_id: 99 }]
  ])('rejects %s', (_, patch) => {
    const card = open(manifest(), false);
    expect(comment(approve(card), patch)).toEqual({
      ok: false,
      reason: 'comment_identity_or_edit'
    });
    expect(policy.card(card.card_id)?.state).toBe('open');
  });

  it('consumes IDs once and never lets a reordered approval override an ingested hold', () => {
    const card = open(manifest(), false);
    const earlier = sink.addComment(approve(card));
    clock.advanceMs(1000);
    const hold = sink.addComment(`/hold ${card.card_id} ${card.nonce}`);
    expect(policy.ingestComment(hold)).toEqual({ ok: true });
    expect(policy.ingestComment(hold)).toEqual({
      ok: false,
      reason: 'comment_consumed'
    });
    expect(policy.ingestComment(earlier)).toEqual({
      ok: false,
      reason: 'card_not_open'
    });
    expect(policy.card(card.card_id)?.state).toBe('held');
  });

  it('rejects stale done and an otherwise valid hold delivered at expiry', () => {
    const card = open(manifest([b0], 1000), false);
    good(
      policy.openHumanTask({
        task_id: 'test-task',
        lane: 'codex',
        nonce: 'ef'.repeat(12),
        not_after: at(1000)
      })
    );
    const done = sink.addComment(`/done test-task ${'ef'.repeat(12)}`);
    const hold = sink.addComment(`/hold ${card.card_id} ${card.nonce}`);
    clock.advanceMs(1000);
    expect(policy.ingestComment(done)).toEqual({
      ok: false,
      reason: 'authority_expired'
    });
    expect(policy.ingestComment(hold)).toEqual({
      ok: false,
      reason: 'authority_expired'
    });
    expect(policy.card(card.card_id)).toMatchObject({
      state: 'expired',
      not_after: clock.now()
    });
  });

  it('rejects a second /done comment ID after a task was already completed', () => {
    const nonce = 'ef'.repeat(12);
    good(
      policy.openHumanTask({
        task_id: 'test-task',
        lane: 'codex',
        nonce,
        not_after: at(minute)
      })
    );
    expect(comment(`/done test-task ${nonce}`)).toEqual({ ok: true });
    expect(comment(`/done test-task ${nonce}`)).toEqual({
      ok: false,
      reason: 'stale_task'
    });
    expect(policy.events('codex').filter(event => event.event_kind === 'human_task_done')).toHaveLength(1);
  });

  it('rejects a well-shaped but wrong scope digest or nonce', () => {
    const card = open(manifest(), false);
    expect(comment(`/approve ${card.card_id} ${computeScopeDigest(card)} ${'00'.repeat(12)}`)).toEqual({ ok: false, reason: 'wrong_nonce' });
    expect(comment(`/approve ${card.card_id} ${'0'.repeat(64)} ${card.nonce}`)).toEqual({ ok: false, reason: 'scope_mismatch' });
    expect(policy.card(card.card_id)?.state).toBe('open');
  });

  it('allows no surrounding text, free-text reason, trailing LF or CRLF in any authority command', () => {
    const card = manifest();
    const commands = [
      approve(card),
      `/deny ${card.card_id} ${card.nonce} cost`,
      `/hold ${card.card_id} ${card.nonce}`,
      `/done test-task ${card.nonce}`,
      `/mtd ${card.card_id} ${card.nonce} synthetic-billing 0 USD ${at()}`,
      '/revoke-policy policy-v1'
    ];
    for (const line of commands) {
      expect(parseHumanCommand(line).kind).not.toBe('ignored');
      for (const bad of [` ${line}`, `${line} `, `${line}\n`, `${line}\r\n`, `comment: ${line}`]) {
        expect(parseHumanCommand(bad)).toEqual({
          kind: 'ignored',
          secret_incident_detected: false
        });
      }
    }
    expect(parseHumanCommand(`/deny ${card.card_id} ${card.nonce} arbitrary-text`)).toMatchObject({ kind: 'ignored' });
  });

  it('flags a secret-shaped comment locally without writing another event or remote comment', () => {
    const anchors = sink.anchors();
    const events = policy.events('codex');
    expect(comment(`token: ${'x'.repeat(24)}`)).toEqual({
      kind: 'ignored',
      secret_incident_detected: true
    });
    expect(policy.events('codex')).toEqual(events);
    expect(sink.anchors()).toEqual(anchors);
    expect(sink.cards()).toEqual([]);
  });
});
