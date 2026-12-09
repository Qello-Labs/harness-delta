import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createFakeClock,
  createFakeGitHubSink,
  createFakeHerdrDispatcher,
  createFakePermit,
  createFakeRunLauncher,
  DeliveryExecutor,
  LauncherExecutor
} from '../scripts/tool-update/control-plane/executors.mjs';
import { type EffectEvidence, type Outcome, PolicyStore, type ReviewSubject } from '../scripts/tool-update/control-plane/policy-store.mjs';
import { computeScopeDigest, deriveImplChange, type Lane, type PermitManifest, type PermitStep } from '../scripts/tool-update/control-plane/protocol.mjs';
import type { ReviewAttestation } from '../scripts/tool-update/control-plane/principals.mjs';

const pin = {
  repository_id: 21,
  issue_id: 22,
  approver_user_id: 23,
  anchor_author_id: 24
};
const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
const first = {
  candidate_id: 'first-release',
  source_digest: A,
  dependencies_digest: B
};
const second = {
  candidate_id: 'new-release',
  source_digest: B,
  dependencies_digest: C
};
const b0: PermitStep = {
  step_index: 0,
  kind: 'B0',
  scenario_id: 'acquire',
  count: 1,
  prerequisite_step_index: null,
  limits: {
    max_requests: 1,
    max_tokens: 0,
    max_wall_ms: 100,
    max_usd_micros: 100
  }
};
const r2: PermitStep = { ...b0, kind: 'R2', scenario_id: 'blocked' };
const r3: PermitStep = {
  ...b0,
  kind: 'R3',
  step_index: 1,
  scenario_id: 'example-run',
  prerequisite_step_index: 0
};
const subject: ReviewSubject = {
  tree_sha: 'd'.repeat(40),
  base_commit: 'b'.repeat(40),
  evidence_digests: [B],
  brief_digest: C,
  implementer_model_family: 'openai'
};
const effect: EffectEvidence = {
  tree_sha: subject.tree_sha,
  evidence_digests: subject.evidence_digests,
  brief_digest: C,
  implementer_model_family: 'openai',
  spent_micros: 50,
  result: 'passed',
  criteria_digest: A,
  tested_tree_digest: A
};
let policy: PolicyStore;
let dir: string;
let clock: ReturnType<typeof createFakeClock>;
let sink: ReturnType<typeof createFakeGitHubSink>;
let delivery: DeliveryExecutor;
let launch: LauncherExecutor;
let runs: ReturnType<typeof createFakeRunLauncher>;

function good<T extends object>(outcome: Outcome<T>): { ok: true } & T {
  if (!outcome.ok) throw new Error(outcome.reason);
  return outcome;
}
function when(offset = 0) {
  return new Date(clock.now() + offset).toISOString();
}
function ready(lane: Lane, judgment: 'changed' | 'unchanged' = 'unchanged') {
  good(policy.supersedeCandidate(lane, first));
  good(policy.advanceLocal(lane, { kind: 'reconciled' }));
  good(policy.advanceLocal(lane, { kind: 'judged', judgment }));
  if (judgment === 'unchanged') {
    good(policy.advanceLocal(lane, { kind: 'local_gates_passed' }));
  }
  good(delivery.publishPending());
}
function approved(lane: Lane, steps = [b0]) {
  const card = createFakePermit({
    destination: pin,
    lane,
    candidate: first,
    notAfter: when(120_000),
    steps,
    nonce: (lane === 'codex' ? 'ca' : 'af').repeat(12)
  });
  const { scope_digest } = good(policy.openCard(card));
  good(delivery.publishPending());
  expect(policy.ingestComment(sink.addComment(`/approve ${card.card_id} ${scope_digest} ${card.nonce}`))).toEqual({ ok: true });
  good(delivery.publishPending());
  return card;
}
function request(card: PermitManifest, step_index = 0) {
  return {
    card_id: card.card_id,
    scope_digest: computeScopeDigest(card),
    claimDeadlineMs: clock.now() + 60_000,
    step_index
  };
}
function redeem(id: string) {
  return good(launch.redeem(id, { launchDeadlineMs: clock.now() + 30_000 }));
}
function review(card: PermitManifest, verdict: ReviewAttestation['verdict'] = 'approve') {
  const worker = good(
    policy.gradeAndExecuteRequest(card.product, card.generation, {
      kind: 'review'
    })
  ).worker;
  if (!worker) throw new Error('no_review');
  const record: ReviewAttestation = {
    ...subject,
    kind: 'review_attestation',
    schema_version: 1,
    recorded_at: when(),
    reviewer_model_family: 'anthropic',
    verdict,
    review_claim_id: worker.claim_id,
    lane: card.product,
    generation: card.generation
  };
  const filePath = join(dir, 'review', `${worker.claim_id}.json`);
  writeFileSync(filePath, JSON.stringify(record));
  good(
    policy.submitReviewAttestation({
      lane: card.product,
      filePath,
      reviewClaimId: worker.claim_id
    })
  );
  good(delivery.publishPending());
}
function claimR3(steps = [r2, r3]) {
  ready('codex');
  const card = approved('codex', steps);
  const r2Claim = good(policy.createClaim(request(card))).claim_id;
  redeem(r2Claim);
  good(policy.completeClaim(r2Claim, effect));
  review(card);
  const mtd = `/mtd ${card.card_id} ${card.nonce} synthetic-billing 0 USD ${when()}`;
  expect(policy.ingestComment(sink.addComment(mtd))).toEqual({ ok: true });
  good(delivery.publishPending());
  return {
    card,
    claimId: good(policy.createClaim(request(card, 1))).claim_id
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'p2a-generations-'));
  const reviewChannelDir = join(dir, 'review');
  mkdirSync(reviewChannelDir);
  clock = createFakeClock('2026-03-02T12:00:00Z');
  sink = createFakeGitHubSink({ clock, destination: pin });
  policy = new PolicyStore({
    path: join(dir, 'synthetic.sqlite'),
    syntheticStoreMarker: 'p2a_isolated_synthetic',
    reviewChannelDir,
    clock,
    readClient: sink.readClient,
    destination: pin,
    budgets: { total: 1000, codex: 500, claude_code: 500 }
  });
  delivery = new DeliveryExecutor({
    policy,
    writeClient: sink.writeClient,
    advanceTime: clock.advanceMs
  });
  runs = createFakeRunLauncher(clock);
  launch = new LauncherExecutor({ policy, delivery, launch: runs.launch });
});
afterEach(() => {
  policy.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('generation fences', () => {
  it.each(['release first', 'claim first'] as const)('serializes simultaneous claim and supersede: %s', async ordering => {
    ready('codex');
    const card = approved('codex', [
      b0,
      {
        ...b0,
        step_index: 1,
        scenario_id: 'unclaimed'
      }
    ]);
    for (const step of [0, 1]) {
      good(policy.queueClaim(request(card, step)));
    }
    const take = () => policy.createClaim(request(card));
    const supersede = () => policy.supersedeCandidate('codex', second);
    const order = ordering === 'release first' ? [supersede, take] : [take, supersede];
    const results = await Promise.all(order.map(action => Promise.resolve().then(() => action())));
    good(delivery.publishPending());
    expect(policy.lane('codex')).toMatchObject({
      generation: 2,
      active_candidate_id: second.candidate_id,
      state: 'detected'
    });
    expect(policy.card(card.card_id)?.state).toBe('superseded');
    expect(policy.queueEntries().find(ticket => ticket.step_index === 1)?.state).toBe('revoked');
    expect(policy.createClaim(request(card, 1))).toEqual({
      ok: false,
      reason: 'card_not_approved'
    });
    if (ordering === 'release first') {
      expect(results[1]).toEqual({
        ok: false,
        reason: 'anchor_pending'
      });
      expect(policy.budgetLedger()).toEqual([]);
    } else {
      expect(policy.budgetLedger()).toMatchObject([
        {
          reserved_micros: 100
        }
      ]);
      const id = policy.budgetLedger()[0]?.claim_id ?? '';
      expect(launch.redeem(id, { launchDeadlineMs: clock.now() + 1000 })).toEqual({ ok: false, reason: 'dependency_drift' });
      expect(runs.launches()).toEqual([]);
    }
  });

  it('records a stale completion without letting it advance the new generation', async () => {
    ready('codex', 'changed');
    const worker = good(policy.gradeAndExecuteRequest('codex', 1, { kind: 'fix' })).worker;
    if (!worker) throw new Error('no_fix_claim');
    const herdr = createFakeHerdrDispatcher();
    await herdr.dispatch(worker);
    good(policy.supersedeCandidate('codex', second));
    expect(herdr.complete(policy, worker.idempotency_key, subject)).toEqual({ ok: false, reason: 'stale_worker_ignored' });
    expect(policy.events('codex').at(-1)?.event_kind).toBe('stale_worker_ignored');
    expect(policy.lane('codex')).toMatchObject({
      state: 'detected',
      generation: 2,
      pending_review_json: null
    });
  });

  it('parks a new candidate at the R3 claim freeze until completed evidence is independently reviewed', () => {
    const { card, claimId } = claimR3();
    expect(policy.supersedeCandidate('codex', second)).toEqual({
      ok: true,
      status: 'parked',
      generation: 1
    });
    redeem(claimId);
    good(policy.completeClaim(claimId, effect));
    expect(policy.lane('codex')).toMatchObject({
      state: 'r3_passed',
      generation: 1,
      r3_claimed: 1
    });
    review(card);
    expect(policy.lane('codex')).toMatchObject({
      state: 'detected',
      generation: 2,
      active_candidate_id: second.candidate_id,
      r3_claimed: 0
    });
  });
});

describe('main drift and host queues', () => {
  it('keeps a bound R3 review open if main changes after the run but before review', () => {
    const { card, claimId } = claimR3();
    redeem(claimId);
    good(policy.completeClaim(claimId, effect));
    good(policy.gradeAndExecuteRequest('codex', 1, { kind: 'review' }));
    good(policy.supersedeCandidate('codex', second));
    good(policy.recordExternalMainDrift(C));
    review(card);
    expect(policy.claim(claimId)).toMatchObject({
      evidence_status: 'historical',
      evidence_reviewed: 1
    });
    expect(policy.lane('codex')).toMatchObject({
      generation: 2,
      r3_claimed: 0
    });
  });
  it.each(['external push', 'cross-lane merge'] as const)('keeps immutable pinned work and spend during an R3 %s', origin => {
    ready('claude_code');
    const { card, claimId } = claimR3();
    redeem(claimId);
    if (origin === 'external push') {
      good(policy.recordExternalMainDrift(C));
    } else {
      good(policy.recordSyntheticMerge(good(policy.reserveMergeSlot('claude_code')).queue_id, C));
    }
    expect(policy.completeClaim(claimId, effect)).toEqual({
      ok: true,
      historical: true
    });
    const order = runs.launches().at(-1)?.order;
    expect(order?.manifest).toEqual(card);
    expect(policy.budgetLedger().find(row => row.claim_id === claimId)).toMatchObject({ settled_micros: 50, reserved_micros: 0 });
    review(card);
    expect(policy.claim(claimId)).toMatchObject({
      evidence_status: 'historical',
      evidence_reviewed: 1
    });
    expect(policy.createClaim(request(card, 1))).toEqual({
      ok: false,
      reason: 'card_not_approved'
    });
  });

  it('invalidates reviewed evidence and cannot close it as current after a rebase', () => {
    good(policy.recordExternalMainDrift(A));
    const { card, claimId } = claimR3();
    redeem(claimId);
    good(policy.completeClaim(claimId, effect));
    review(card);
    expect(policy.claim(claimId)?.evidence_status).toBe('current');
    good(policy.recordExternalMainDrift(C));
    expect(policy.claim(claimId)?.evidence_status).toBe('historical');
    expect(policy.closeEvidenceOnly(card.card_id)).toEqual({
      ok: false,
      reason: 'impl_change_requires_delivery',
      impl_change: true
    });
    expect(policy.card(card.card_id)?.state).toBe('superseded');
  });

  it('derives implementation change by digest even when a judgment says unchanged', () => {
    const unchangedJudgment = {
      judgment: 'unchanged',
      requested_state: 'closed_evidence_only'
    } as const;
    expect(
      deriveImplChange({
        ...unchangedJudgment,
        tested_tree_digest: A,
        main_base_tree_digest: B
      })
    ).toEqual({
      ok: false,
      reason: 'impl_change_requires_delivery',
      impl_change: true
    });
    expect(
      deriveImplChange({
        ...unchangedJudgment,
        tested_tree_digest: A,
        main_base_tree_digest: A
      })
    ).toEqual({ ok: true, impl_change: false });
  });

  it('permits at most one live-run claim and one merge slot across both lanes', () => {
    ready('codex');
    ready('claude_code');
    const codex = approved('codex');
    const claude = approved('claude_code');
    const merge = good(policy.reserveMergeSlot('codex'));
    expect(policy.reserveMergeSlot('claude_code')).toEqual({
      ok: false,
      reason: 'merge_busy'
    });
    good(delivery.publishPending());
    const live = good(policy.createClaim(request(codex)));
    good(delivery.publishPending());
    expect(policy.createClaim(request(claude))).toEqual({
      ok: false,
      reason: 'live_run_busy'
    });
    expect(
      policy
        .queueEntries()
        .filter(entry => entry.state === 'active')
        .map(entry => entry.queue_id)
        .sort()
    ).toEqual([live.claim_id, merge.queue_id].sort());
    redeem(live.claim_id);
    good(policy.completeClaim(live.claim_id, effect));
    good(delivery.publishPending());
    expect(policy.createClaim(request(claude)).ok).toBe(true);
  });
});

describe('unsuccessful R3 outcomes', () => {
  it('allows a new generation after an R3 claim expires before launch', () => {
    const { card, claimId } = claimR3();
    clock.advanceMs(60_000);
    expect(policy.expireStaleClaims()).toEqual({
      ok: true,
      expired_count: 1
    });
    expect(policy.claim(claimId)?.state).toBe('expired');
    expect(policy.budgetLedger().find(row => row.claim_id === claimId)?.reserved_micros).toBe(0);
    expect(policy.lane('codex')).toMatchObject({
      state: 'expired',
      r3_claimed: 0
    });
    good(policy.recordExternalMainDrift(C));
    expect(policy.lane('codex').state).toBe('expired');
    expect(policy.supersedeCandidate('codex', second)).toEqual({
      ok: true,
      status: 'activated',
      generation: 2
    });
    expect(policy.card(card.card_id)?.state).toBe('superseded');
  });

  it.each(['run failed', 'review requested changes'] as const)('releases the freeze and activates the parked candidate when %s', outcome => {
    const { card, claimId } = claimR3();
    expect(good(policy.supersedeCandidate('codex', second)).status).toBe('parked');
    redeem(claimId);
    good(
      policy.completeClaim(claimId, {
        ...effect,
        result: outcome === 'run failed' ? 'failed' : 'passed'
      })
    );
    if (outcome === 'review requested changes') {
      review(card, 'changes_requested');
    }
    expect(policy.lane('codex')).toMatchObject({
      state: 'detected',
      generation: 2,
      r3_claimed: 0,
      active_candidate_id: second.candidate_id
    });
    expect(policy.claim(claimId)?.evidence_reviewed).toBe(0);
    expect(policy.budgetLedger().find(row => row.claim_id === claimId)?.settled_micros).toBe(50);
  });
});

describe('evidence-only closure', () => {
  it('stores a mismatched actual run tree as historical and refuses closure even when the permit matches main', () => {
    good(policy.recordExternalMainDrift(A));
    const { card, claimId } = claimR3();
    redeem(claimId);
    expect(policy.completeClaim(claimId, { ...effect, tested_tree_digest: B })).toEqual({ ok: true, historical: true });
    expect(policy.claim(claimId)).toMatchObject({
      state: 'failed',
      tested_tree_digest: B,
      evidence_status: 'historical'
    });
    expect(policy.closeEvidenceOnly(card.card_id)).toEqual({
      ok: false,
      reason: 'evidence_not_current'
    });
    good(policy.recordExternalMainDrift(C));
    expect(policy.lane('codex').state).toBe('failed');
  });

  it('requires every permit run and review, closes on the verified main tree, then preserves closure after drift', () => {
    good(policy.recordExternalMainDrift(A));
    const { card, claimId } = claimR3([r2, { ...r3, count: 2 }]);
    redeem(claimId);
    good(policy.completeClaim(claimId, effect));
    review(card);
    expect(policy.closeEvidenceOnly(card.card_id)).toEqual({
      ok: false,
      reason: 'evidence_not_current'
    });

    const repeated = good(policy.createClaim(request(card, 1))).claim_id;
    redeem(repeated);
    good(policy.completeClaim(repeated, effect));
    review(card);
    expect(policy.claim(repeated)).toMatchObject({
      tested_tree_digest: A,
      evidence_reviewed: 1,
      evidence_status: 'current'
    });
    expect(policy.closeEvidenceOnly(card.card_id)).toEqual({
      ok: true,
      impl_change: false
    });
    good(policy.recordExternalMainDrift(C));
    expect(policy.lane('codex').state).toBe('closed_evidence_only');
  });
});
