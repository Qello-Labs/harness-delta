// allow: SIZE_OK — §5 acceptance cases share one scenario suite and one fixture.
import { chmodSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { HostQuarantineController, initializeQuarantineStateFile } from '../scripts/tool-update/control-plane/containment.mjs';
import { createFakeRunLauncher, LauncherExecutor } from '../scripts/tool-update/control-plane/executors.mjs';
import { reviewBindingSchema } from '../scripts/tool-update/control-plane/principals.mjs';
import { hashRecord, opaqueId, type PermitManifest } from '../scripts/tool-update/control-plane/protocol.mjs';
import { CredentialedTrialRunner } from '../scripts/tool-update/control-plane/trial-runner.mjs';
import {
  disposers,
  draftCard,
  envelope,
  exposure,
  exposureFile,
  type Fixture,
  fixture,
  good,
  hash,
  minute,
  openCard,
  publishCard,
  sentinel,
  treeSha,
  witness
} from './tool-update-p3b-trial-fixture.js';

afterEach(async () => {
  vi.unstubAllEnvs();
  const errors: unknown[] = [];
  for (const dispose of disposers.splice(0).reverse()) {
    try {
      await dispose();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) {
    throw new AggregateError(errors, 'Could not dispose synthetic trial fixture');
  }
});

const denied = (reason: string) => ({ ok: false, reason });

function evidenceReviewFile(f: Fixture, card: PermitManifest, claimId: string, variant?: Parameters<Fixture['reviewFile']>[1]) {
  const bindingJson = f.policy.workerClaims().find(row => row.claim_id === claimId)?.binding_json;
  if (!bindingJson) throw new Error('Missing review claim binding');
  const record: unknown = JSON.parse(bindingJson);
  if (typeof record !== 'object' || record === null || !('subject' in record)) throw new Error('Missing review subject');
  const subject = record.subject;
  if (typeof subject !== 'object' || subject === null) {
    throw new Error('Invalid review subject');
  }
  const { implementer_model_family, ...reviewSubject } = Object.fromEntries(Object.entries(subject));
  expect(implementer_model_family).toBe('openai');
  const binding = reviewBindingSchema.parse({
    ...reviewSubject,
    review_claim_id: claimId,
    lane: card.product,
    generation: card.generation
  });
  return f.reviewFile(binding, variant);
}

function review(f: Fixture, card: PermitManifest, variant?: Parameters<Fixture['reviewFile']>[1]) {
  const { worker } = good(f.runner.openEvidenceReview(card.card_id));
  const filePath = evidenceReviewFile(f, card, worker.claim_id, variant);
  const result = f.runner.submitEvidenceReview(card.card_id, {
    reviewClaimId: worker.claim_id,
    filePath
  });
  f.publish();
  return result;
}

async function keyless(f: Fixture, card: PermitManifest) {
  good(await f.runner.runKeyless(f.claim(card, 0), f.launch()));
  f.publish();
  good(await f.runner.runKeyless(f.claim(card, 1), f.launch()));
  f.publish();
  expect(f.policy.lane(card.product).state).toBe('r2_passed');
}

function mtd(
  f: Fixture,
  card: PermitManifest,
  fields: Partial<{
    principal: string;
    currency: string;
    observed: string;
    cardId: string;
    nonce: string;
  }> = {}
) {
  return f.comment(
    `/mtd ${fields.cardId ?? card.card_id} ${fields.nonce ?? card.nonce} ${
      fields.principal ?? card.billing_principal_id
    } 0.000000 ${fields.currency ?? 'USD'} ${fields.observed ?? f.at()}`
  );
}

async function ready(f: Fixture, card: PermitManifest, observe = card.product === 'codex') {
  await keyless(f, card);
  good(review(f, card));
  if (observe) {
    expect(mtd(f, card)).toEqual({ ok: true });
    f.publish();
  }
}

function optionsFor(f: Fixture, card: PermitManifest, step = 2, analysis: unknown = exposure(card, step)) {
  return {
    ...f.launch(),
    analysis,
    reviewFilePath: exposureFile(f, card, analysis)
  };
}

function run(f: Fixture, card: PermitManifest, step = 2) {
  f.publish();
  return f.runner.runR3(f.claim(card, step), optionsFor(f, card, step));
}

function intentIdFor(f: Fixture, card: PermitManifest, claimId: string) {
  for (const event of f.policy.events(card.product)) {
    if (event.event_kind !== 'dispatch_intent_committed') continue;
    const payload: unknown = JSON.parse(event.payload_json);
    if (typeof payload === 'object' && payload !== null && 'claim_id' in payload && payload.claim_id === claimId && 'intent_id' in payload) {
      return opaqueId.parse(payload.intent_id);
    }
  }
  throw new Error('Missing dispatch intent');
}

function effect(card: PermitManifest, result: 'passed' | 'failed') {
  return {
    result,
    spent_micros: 0,
    tree_sha: treeSha,
    brief_digest: hashRecord('fixture-brief'),
    evidence_digests: [hashRecord('fixture-effect')],
    implementer_model_family: 'openai' as const,
    criteria_digest: card.r2_acceptance_criteria_digest,
    tested_tree_digest: card.tested_tree_digest
  };
}

it.each([
  [0, 'B0'],
  [1, 'R2']
] as const)('seals keyless step %i (%s) against generic dispatch during quarantine', async (index, kind) => {
  const f = await fixture();
  const card = openCard(f);
  if (index === 1) {
    good(await f.runner.runKeyless(f.claim(card, 0), f.launch()));
    f.publish();
  }
  const request = f.claim(card, index);
  const blocked = denied('credentialed_trial_executor_required');
  expect(f.policy.queueClaim(request)).toEqual(blocked);
  expect(f.policy.createClaim(request)).toEqual(blocked);
  const launches = createFakeRunLauncher(f.clock);
  const delivery = f.options.delivery;
  const launcher = new LauncherExecutor({
    policy: f.policy,
    delivery,
    launch: launches.launch
  });
  const publish = delivery.publishPending.bind(delivery);
  const priorClaims = new Set(f.policy.budgetLedger().map(row => row.claim_id));
  const witnessed: { claimId: string; intentId: string }[] = [];
  const intercepted = vi.spyOn(delivery, 'publishPending').mockImplementationOnce(faults => {
    const row = f.policy.budgetLedger().find(entry => !priorClaims.has(entry.claim_id));
    if (!row) {
      throw new Error("Expected the runner's keyless claim");
    }
    const claimId = row.claim_id;
    expect(f.policy.claim(claimId)).toMatchObject({
      state: 'claimed',
      step_kind: kind
    });
    expect(f.policy.commitDispatchIntent(claimId, f.launch())).toEqual(blocked);
    intercepted.mockImplementationOnce(publish);
    expect(launcher.redeem(claimId, f.launch())).toEqual(blocked);
    intercepted.mockImplementationOnce(ack => {
      const anchored = publish(ack);
      const intentId = intentIdFor(f, card, claimId);
      expect(f.policy.intent(intentId)).toMatchObject({
        state: 'ready',
        launch_started_at: null,
        receipt_id: null
      });
      f.quarantine.recordCleanupOutcome({
        lane: card.product,
        run_id: 'synthetic-host-incident',
        teardown_verified: false,
        proxy_closed: true,
        residue_scan: {
          cleanup_certain: true,
          files_scanned: 0,
          matched_hash_count: 0,
          reason: null
        }
      });
      const reopened = new HostQuarantineController(f.quarantineOptions);
      expect(reopened.isLaneAllowed(card.product)).toMatchObject(denied('host_quarantined'));
      expect(launcher.redeem(claimId, f.launch())).toEqual(denied('claim_not_redeemable'));
      expect(f.policy.freshLaunchCheck(intentId)).toEqual(blocked);
      expect(
        f.policy.recordLaunchReceipt(intentId, {
          receipt_id: 'fabricated',
          started_at: f.at()
        })
      ).toEqual(blocked);
      expect(f.policy.completeClaim(claimId, effect(card, 'passed'))).toEqual(blocked);
      witnessed.push({ claimId, intentId });
      return anchored;
    });
    return publish(faults);
  });
  try {
    expect(await f.runner.runKeyless(request, f.launch())).toEqual(denied('host_quarantined'));
  } finally {
    intercepted.mockRestore();
  }
  const [owned] = witnessed;
  if (!owned) throw new Error('The keyless intent was not observed');
  expect(f.policy.intent(owned.intentId)).toMatchObject({
    state: 'not_launched',
    launch_started_at: null,
    receipt_id: null
  });
  expect(f.policy.claim(owned.claimId)).toMatchObject({
    state: 'not_launched',
    evidence_reviewed: 0
  });
  expect(launches.launches()).toEqual([]);
  expect(f.seen).toEqual([]);
});

it('keeps reviewed R3 authority private to the bound runner, not the generic store or launcher', async () => {
  const f = await fixture();
  const card = openCard(f, { rounds: 1 });
  await ready(f, card);
  const runner = f.runner;
  expect(() =>
    f.policy.bindCredentialedTrialExecutor({
      reviewerUid: f.options.reviewerUid
    })
  ).toThrow('credentialed_trial_executor_untrusted');
  expect(() => f.policy.bindCredentialedTrialExecutor(runner)).toThrow('credentialed_trial_executor_untrusted');
  const blocked = denied('credentialed_trial_executor_required');
  expect(
    f.policy.registerTrialBatch({
      card_id: card.card_id,
      key_hash: hash(sentinel('codex', card.generation))
    })
  ).toEqual(blocked);
  good(f.register(card));
  expect(f.policy.endTrialBatch(card.card_id)).toEqual(blocked);
  expect(f.policy.trialBatch(card.card_id)?.state).toBe('active');
  f.publish();
  const request = f.claim(card, 2);
  expect(f.policy.createClaim(request)).toEqual(blocked);
  expect(
    f.policy.createTrialClaim(request, {
      key_hash: hash(sentinel('codex', card.generation)),
      max_exposure_micros: 0
    })
  ).toEqual(blocked);
  expect(f.policy.trialClaims(card.card_id)).toEqual([]);
  const launches = createFakeRunLauncher(f.clock);
  const delivery = f.options.delivery;
  const launcher = new LauncherExecutor({
    policy: f.policy,
    delivery,
    launch: launches.launch
  });
  const publish = delivery.publishPending.bind(delivery);
  const checkpoints: string[] = [];
  const intercepted = vi.spyOn(delivery, 'publishPending').mockImplementationOnce(faults => {
    const [claim] = f.policy.trialClaims(card.card_id);
    if (!claim) {
      throw new Error('Expected a claim before dispatch anchoring');
    }
    expect(claim).toMatchObject({
      state: 'claimed',
      reserved_micros: 16
    });
    checkpoints.push('claimed');
    expect(f.policy.commitDispatchIntent(claim.claim_id, f.launch())).toEqual(blocked);
    intercepted.mockImplementationOnce(publish);
    expect(launcher.redeem(claim.claim_id, f.launch())).toEqual(blocked);
    expect(f.policy.claim(claim.claim_id)?.state).toBe('claimed');
    intercepted.mockImplementationOnce(ack => {
      const anchored = publish(ack);
      const intentId = intentIdFor(f, card, claim.claim_id);
      expect(f.policy.intent(intentId)).toMatchObject({
        state: 'ready',
        launch_started_at: null,
        receipt_id: null
      });
      checkpoints.push('anchored');
      expect(f.policy.freshLaunchCheck(intentId)).toEqual(blocked);
      expect(
        f.policy.recordLaunchReceipt(intentId, {
          receipt_id: 'fabricated',
          started_at: f.at()
        })
      ).toEqual(blocked);
      expect(f.policy.completeTrialClaim(claim.claim_id, effect(card, 'passed'), true)).toEqual(blocked);
      expect(f.policy.intent(intentId)).toMatchObject({
        state: 'ready',
        launch_started_at: null,
        receipt_id: null
      });
      return anchored;
    });
    return publish(faults);
  });
  try {
    expect(await runner.runR3(request, optionsFor(f, card))).toMatchObject(localProof);
    expect(checkpoints).toEqual(['claimed', 'anchored']);
  } finally {
    intercepted.mockRestore();
  }
  expect(launches.launches()).toEqual([]);
  expect(f.seen).toEqual([witness(card, 'normal')]);
});

it('requires a configured reviewer for credentialed work but retains legacy keyless review', async () => {
  const f = await fixture('success', { storeReviewer: 'unpinned' });
  const card = draftCard(f);
  expect(() => new CredentialedTrialRunner(f.options)).toThrow('credentialed_trial_reviewer_mismatch');
  expect(f.policy.openCard(card)).toEqual(denied('credentialed_trial_reviewer_required'));
  const { credentialed_trial, ...legacy } = card;
  if (!credentialed_trial) throw new Error('Missing trial manifest');
  publishCard(f, legacy);
  const launcher = new LauncherExecutor({
    policy: f.policy,
    delivery: f.options.delivery,
    launch: createFakeRunLauncher(f.clock).launch
  });
  for (const index of [0, 1]) {
    const { claim_id } = good(f.policy.createClaim(f.claim(legacy, index)));
    good(launcher.redeem(claim_id, f.launch()));
    good(f.policy.completeClaim(claim_id, effect(legacy, 'passed')));
    f.publish();
  }
  const { worker } = good(
    f.policy.gradeAndExecuteRequest(legacy.product, legacy.generation, {
      kind: 'review'
    })
  );
  if (!worker) throw new Error('Expected an R2 review worker');
  const filePath = evidenceReviewFile(f, legacy, worker.claim_id);
  expect(
    f.policy.submitReviewAttestation({
      lane: legacy.product,
      reviewClaimId: worker.claim_id,
      filePath
    })
  ).toEqual({ ok: true });
  expect(f.policy.lane(legacy.product).state).toBe('r2_evidence_reviewed');
});

it('does not let a different reviewer UID reopen the store or bind a runner to real R2 evidence', async () => {
  const f = await fixture();
  const card = openCard(f);
  await keyless(f, card);
  const { worker } = good(f.runner.openEvidenceReview(card.card_id));
  const filePath = evidenceReviewFile(f, card, worker.claim_id);
  expect(
    () =>
      new CredentialedTrialRunner({
        ...f.options,
        reviewerUid: f.options.reviewerUid + 1
      })
  ).toThrow('credentialed_trial_reviewer_mismatch');
  expect(f.mismatchedPolicy).toThrow('synthetic_store_config_mismatch');
  expect(f.policy.lane(card.product).state).toBe('r2_passed');
  expect(
    f.runner.submitEvidenceReview(card.card_id, {
      reviewClaimId: worker.claim_id,
      filePath
    })
  ).toEqual({ ok: true });
  expect(f.policy.lane(card.product).state).toBe('r2_evidence_reviewed');
});

it('grants separate daily supervisor budgets while allowing only one host turn in flight', async () => {
  const f = await fixture();
  openCard(f);
  openCard(f, { lane: 'claude_code' });
  const budget = { maxWakesPerLanePerHour: 6, maxTokensPerDay: 200_000 };
  const codex = good(f.policy.supervisorWake('codex', budget));
  expect(codex.remaining_tokens).toBe(200_000);
  expect(f.policy.supervisorWake('claude_code', budget)).toEqual(denied('supervisor_busy'));
  good(f.policy.recordSupervisorUsage('codex', codex.turn_id, 200_000));
  const claude = good(f.policy.supervisorWake('claude_code', budget));
  expect(claude.remaining_tokens).toBe(200_000);
  expect(f.policy.supervisorWake('codex', budget)).toEqual(denied('supervisor_busy'));
  good(f.policy.recordSupervisorUsage('claude_code', claude.turn_id, 200_000));
  expect(f.policy.supervisorWake('codex', budget)).toEqual(denied('lane_paused_budget'));
  expect(f.policy.supervisorWake('claude_code', budget)).toEqual(denied('lane_paused_budget'));
});

function invalidate(f: Fixture, card: PermitManifest) {
  const task_id = `invalidate-${card.card_id}`;
  const nonce = hashRecord(task_id).slice(0, 24);
  good(
    f.runner.openInvalidationTask({
      card_id: card.card_id,
      task_id,
      nonce,
      not_after: f.at(20 * minute)
    })
  );
  f.publish();
  expect(f.runner.confirmVendorInvalidation(card.card_id)).toEqual(denied('vendor_invalidation_confirmation_required'));
  f.comment(`/done ${task_id} ${nonce}`, {
    author: { id: card.approver_user_id, type: 'Bot' }
  });
  expect(f.runner.confirmVendorInvalidation(card.card_id)).toEqual(denied('vendor_invalidation_confirmation_required'));
  expect(f.comment(`/done ${task_id} ${nonce}`)).toEqual({ ok: true });
  f.publish();
  good(f.runner.confirmVendorInvalidation(card.card_id));
  f.publish();
}

const localProof = {
  ok: true,
  receipt: {
    cleanup_verified: true,
    local_cleanup_verified: true,
    local_roots_cleaned: true,
    teardown_verified: true,
    proxy_closed: true,
    residue_scan: {
      cleanup_certain: true,
      matched_hash_count: 0,
      reason: null
    }
  }
};

it.each(['codex', 'claude_code'] as const)('runs the approved %s batch in order and requires separate vendor invalidation', async lane => {
  vi.stubEnv('P3B_AMBIENT_SENTINEL', 'not-for-child');
  const f = await fixture();
  good(f.policy.recordExternalMainDrift('a'.repeat(64)));
  f.publish();
  const card = openCard(f, { lane });
  await ready(f, card);
  good(f.register(card));
  expect(await run(f, card, 3)).toEqual(denied('batch_step_out_of_order'));
  expect(f.seen).toEqual([]);
  const first = await run(f, card);
  expect(first).toMatchObject(localProof);
  expect(readdirSync(f.workspace)).toEqual([]);
  expect(f.seen).toEqual([witness(card, 'normal')]);
  const second = await run(f, card, 3);
  expect(second).toMatchObject(localProof);
  expect(readdirSync(f.workspace)).toEqual([]);
  expect(f.seen).toEqual([witness(card, 'normal'), witness(card, 'cache_repeat')]);
  expect(f.runner.snapshot()).toEqual({ active_batches: 0 });
  good(review(f, card));
  expect(f.policy.lane(lane).state).toBe('r3_evidence_reviewed');
  good(f.policy.closeEvidenceOnly(card.card_id));
  f.publish();
  const next = openCard(f, { lane });
  await ready(f, next);
  const pending = f.register(next);
  expect(pending).toEqual(denied('vendor_invalidation_pending'));
  invalidate(f, card);
  good(f.register(next));
  good(f.runner.stopBatch(next.card_id));
  expectNoSecrets(f, [sentinel(lane), sentinel(lane, 2)], first, second, pending);
});

it('refuses a mismatched B0 runner pin before creating a claim', async () => {
  const f = await fixture();
  const card = openCard(f, { runnerDigest: hashRecord('other-worker') });
  expect(await f.runner.runKeyless(f.claim(card, 0), f.launch())).toEqual(denied('trial_manifest_binding_mismatch'));
  expect(f.policy.budgetLedger()).toEqual([]);
});

it.each([
  ['missing analysis', 'maximum_exposure_missing'],
  ['unreviewed', 'forged_review_channel'],
  ['forged', 'forged_review_channel'],
  ['same', 'same_model_family'],
  ['wrong binding', 'maximum_exposure_manifest_mismatch'],
  ['observational', 'maximum_exposure_invalid'],
  ['unconfirmed', 'price_unconfirmed'],
  ['untrusted price basis', 'price_unconfirmed'],
  ['unknown billing', 'billing_principal_unknown'],
  ['unenforceable', 'vendor_limit_unenforceable'],
  ['ledger reservation', 'exposure_exceeds_ledger_reservation'],
  ['approved card limit', 'exposure_exceeds_card_limit']
] as const)('rejects %s maximum exposure before reserving or launching', async (variant, reason) => {
  const f = await fixture();
  const card = openCard(
    f,
    variant === 'ledger reservation'
      ? { reserved: 10 }
      : variant === 'approved card limit'
        ? { cardLimit: 15 }
        : variant === 'unknown billing'
          ? { billingPrincipal: 'other-account' }
          : {}
  );
  await ready(f, card);
  good(f.register(card));
  f.publish();
  const baseline = exposure(card);
  const analysis = (() => {
    switch (variant) {
      case 'missing analysis':
        return undefined;
      case 'wrong binding':
        return {
          ...baseline,
          manifest_digest: hashRecord('different-manifest')
        };
      case 'observational':
        return {
          ...baseline,
          preventive_basis: {
            ...baseline.preventive_basis,
            kind: 'observed_usage'
          }
        };
      case 'unconfirmed':
        return { ...baseline, price_confirmed: false };
      case 'untrusted price basis':
        return {
          ...baseline,
          price_basis_digest: hashRecord('untrusted-price')
        };
      case 'unenforceable':
        return { ...baseline, enforceable_vendor_limit: false };
      default:
        return baseline;
    }
  })();
  const result = await f.runner.runR3(f.claim(card, 2), {
    ...f.launch(),
    analysis,
    ...(variant === 'unreviewed'
      ? {}
      : {
          reviewFilePath: exposureFile(f, card, analysis, variant === 'same' || variant === 'forged' ? variant : undefined)
        })
  });
  expect(result).toMatchObject(denied(reason));
  expect(f.policy.trialClaims(card.card_id)).toEqual([]);
  expect(f.seen).toEqual([]);
  good(f.runner.stopBatch(card.card_id));
});

it.each([
  ['missing', null, 'mtd_required'],
  ['principal', 'mtd_binding_mismatch', 'mtd_required'],
  ['card', 'unknown_comment_target', 'mtd_required'],
  ['currency', 'mtd_binding_mismatch', 'mtd_required'],
  ['future', 'mtd_binding_mismatch', 'mtd_required'],
  ['stale at claim', null, 'mtd_stale_recheck_required']
] as const)('refuses Codex R3 with %s human usage observation', async (variant, commentRefusal, runRefusal) => {
  const f = await fixture();
  const card = openCard(f);
  await ready(f, card, false);
  if (variant !== 'missing') {
    const observed = mtd(
      f,
      card,
      variant === 'principal'
        ? { principal: 'wrong-account' }
        : variant === 'card'
          ? { cardId: 'unknown-card' }
          : variant === 'currency'
            ? { currency: 'EUR' }
            : variant === 'future'
              ? { observed: f.at(1) }
              : {}
    );
    expect(observed).toEqual(commentRefusal ? denied(commentRefusal) : { ok: true });
    f.publish();
  }
  if (variant === 'stale at claim') f.clock.advanceMs(31 * minute);
  good(f.register(card));
  expect(await run(f, card)).toEqual(denied(runRefusal));
  expect(f.policy.trialClaims(card.card_id)).toEqual([]);
  expect(f.seen).toEqual([]);
  good(f.runner.stopBatch(card.card_id));
});

it('rechecks usage after anchor acknowledgement and permits only a separately approved R3 successor', async () => {
  const f = await fixture();
  const card = openCard(f);
  await ready(f, card);
  good(f.register(card));
  f.publish();
  const before = f.policy.budgetLedger();
  f.clock.advanceMs(29 * minute);
  expect(
    await f.runner.runR3(f.claim(card, 2), {
      ...optionsFor(f, card),
      ackDelayMs: 2 * minute
    })
  ).toEqual(denied('mtd_stale_recheck_required'));
  expect(f.policy.trialClaims(card.card_id)).toMatchObject([
    {
      state: 'not_launched'
    }
  ]);
  expect(f.policy.lane('codex').state).toBe('r2_evidence_reviewed');
  const ledger = f.policy.budgetLedger();
  expect(ledger).toHaveLength(before.length + 1);
  expect(ledger.filter(row => before.some(prior => row.claim_id === prior.claim_id))).toEqual(before);
  expect(ledger.find(row => row.claim_id === f.policy.trialClaims(card.card_id)[0]?.claim_id)).toMatchObject({ reserved_micros: 16, settled_micros: 0 });
  expect(f.runner.snapshot()).toEqual({ active_batches: 0 });
  expect(f.seen).toEqual([]);
  expect(mtd(f, card)).toEqual({ ok: true });
  expect(await run(f, card)).toEqual(denied('batch_ended_no_continuation'));
  f.publish();
  expect(f.policy.trialClaims(card.card_id)).toHaveLength(1);
  expect(f.seen).toEqual([]);
  const [spent] = f.policy.trialClaims(card.card_id);
  if (!spent || !card.credentialed_trial) {
    throw new Error('Missing consumed trial authority');
  }
  const oldIntent = intentIdFor(f, card, spent.claim_id);
  const successor: PermitManifest = {
    ...card,
    card_id: `${card.card_id}-successor`,
    nonce: hashRecord('successor-nonce').slice(0, 24),
    attempt: card.attempt + 1,
    not_after: f.at(90 * minute),
    credentialed_trial: {
      ...card.credentialed_trial,
      reuses_keyless_evidence_from: card.card_id
    }
  };
  expect(f.policy.openCard(successor)).toEqual(denied('trial_successor_predecessor_unavailable'));
  invalidate(f, card);
  publishCard(f, successor);
  const newCredential = sentinel('codex', card.generation + 1);
  good(f.register(successor, newCredential));
  f.publish();
  for (const index of [0, 1]) {
    expect(await f.runner.runKeyless(f.claim(successor, index), f.launch())).toEqual(denied('trial_successor_keyless_replay_denied'));
  }
  expect(await run(f, successor)).toEqual(denied('mtd_required'));
  expect(mtd(f, successor)).toEqual({ ok: true });
  expect(await run(f, successor)).toMatchObject(localProof);
  expect(f.seen).toEqual([witness(successor, 'normal', card.generation + 1)]);
  expect(
    f.policy
      .queueEntries()
      .filter(row => row.card_id === successor.card_id)
      .map(row => row.step_index)
  ).toEqual([2]);
  expect(f.policy.budgetLedger().filter(row => before.some(prior => prior.claim_id === row.claim_id))).toEqual(before);
  expect(f.policy.intent(oldIntent)).toMatchObject({
    state: 'not_launched',
    launch_started_at: null,
    receipt_id: null
  });
  good(f.runner.stopBatch(successor.card_id));
  expectNoSecrets(f, [newCredential, sentinel('codex', card.generation)]);
});

it.each(['codex', 'claude_code'] as const)('rejects a credential from the other lane for %s', async lane => {
  const f = await fixture();
  const card = openCard(f, { lane });
  await ready(f, card);
  const wrong = sentinel(lane === 'codex' ? 'claude_code' : 'codex');
  const rejected = f.register(card, wrong);
  expect(rejected).toEqual(denied('cross_lane_credential_rejected'));
  expect(f.runner.snapshot()).toEqual({ active_batches: 0 });
  expectNoSecrets(f, [wrong], rejected);
  good(f.register(card));
  good(f.runner.stopBatch(card.card_id));
});

it.each([
  ['missing', null],
  ['scenario limit', { ...envelope, max_scenarios_per_batch: 1 }],
  ['wall limit', { ...envelope, max_wall_ms_per_batch: 5000 }],
  [
    'monthly limit above policy',
    {
      ...envelope,
      max_batches_per_month: 5
    }
  ]
] as const)('refuses a Claude batch with %s non-dollar envelope', async (_variant, nonDollar) => {
  const f = await fixture();
  const card = openCard(f, { lane: 'claude_code', nonDollar });
  await ready(f, card);
  expect(f.register(card)).toEqual(denied('trial_non_dollar_envelope_required'));
  expect(await run(f, card)).toEqual(denied('trial_batch_required'));
  expect(f.seen).toEqual([]);
});

it.each([
  [{ credentialIssuance: 'automated' }, 'automated_issuer_blocked'],
  [{ usageRead: 'automated' }, 'automated_usage_read_blocked']
] as const)('refuses automated authority: %j', async (overrides, reason) => {
  const f = await fixture();
  const card = openCard(f);
  await ready(f, card);
  const runner = new CredentialedTrialRunner({ ...f.options, ...overrides });
  const credential = new TextEncoder().encode(sentinel('codex'));
  const rejected = runner.registerBatch({
    lane: 'codex',
    card_id: card.card_id,
    vendor_project_id: card.collection.trial_project_id,
    credential
  });
  expect(rejected).toEqual(denied(reason));
  expect(Buffer.from(credential)).toEqual(Buffer.alloc(credential.length));
  expect(await runner.runR3(f.claim(card, 2), f.launch())).toEqual(denied(reason));
  expect(f.policy.trialClaims(card.card_id)).toEqual([]);
});

it('rejects a Codex batch whose approved bound exceeds the monthly USD cap', async () => {
  const f = await fixture();
  const card = openCard(f, { rounds: 1, reserved: 10_000_001 });
  await ready(f, card);
  good(f.register(card));
  expect(await run(f, card)).toEqual(denied('p3b_budget_exceeded'));
  expect(f.policy.trialClaims(card.card_id)).toEqual([]);
  expect(f.seen).toEqual([]);
  good(f.runner.stopBatch(card.card_id));
});

it.each([
  ['codex', 4],
  ['claude_code', 1]
] as const)('enforces the %s monthly batch count despite clean, invalidated previous batches', async (lane, cap) => {
  const f = await fixture();
  good(f.policy.recordExternalMainDrift('a'.repeat(64)));
  f.publish();
  const cardOptions = {
    lane,
    rounds: 1,
    nonDollar: lane === 'claude_code' ? { ...envelope, max_batches_per_month: cap } : null
  };
  const expected = [];
  for (let index = 0; index < cap; index++) {
    const card = openCard(f, cardOptions);
    await ready(f, card);
    good(f.register(card));
    expect(await run(f, card)).toMatchObject(localProof);
    expected.push(witness(card, 'normal'));
    good(review(f, card));
    good(f.policy.closeEvidenceOnly(card.card_id));
    f.publish();
    invalidate(f, card);
  }
  const excess = openCard(f, cardOptions);
  await ready(f, excess);
  good(f.register(excess));
  expect(await run(f, excess)).toEqual(denied('trial_monthly_run_limit'));
  expect(f.policy.trialClaims(excess.card_id)).toEqual([]);
  expect(f.seen).toEqual(expected);
  good(f.runner.stopBatch(excess.card_id));
});

it('carries an uncertain worst-case reservation across the month until independent settlement review', async () => {
  const f = await fixture('fail');
  const card = openCard(f, { rounds: 1 });
  await ready(f, card);
  good(f.register(card));
  expect(await run(f, card)).toMatchObject(denied('r3_trial_failed'));
  const [claim] = f.policy.trialClaims(card.card_id);
  if (!claim) throw new Error('No uncertain trial claim');
  const ledger = () => f.policy.budgetLedger().find(entry => entry.claim_id === claim.claim_id);
  expect(ledger()).toMatchObject({
    period: '2026-01',
    reserved_micros: 16,
    settled_micros: 0
  });
  f.clock.advanceMs(61 * minute);
  expect(f.at()).toBe('2026-02-01T00:01:00.000Z');
  invalidate(f, card);
  expect(ledger()).toMatchObject({
    period: '2026-01',
    reserved_micros: 16,
    settled_micros: 0
  });
  const settlement = {
    card_id: card.card_id,
    claim_id: claim.claim_id,
    spent_micros: 3,
    evidence_digest: hashRecord('independent-synthetic-usage')
  };
  const binding = f.policy.trialSettlementReviewBinding(settlement);
  if (!binding) throw new Error('No settlement review binding');
  expect(f.policy.reconcileTrialSettlement(settlement, f.reviewFile(binding, 'same'))).toMatchObject(denied('same_model_family'));
  expect(ledger()).toMatchObject({ reserved_micros: 16, settled_micros: 0 });
  good(f.policy.reconcileTrialSettlement(settlement, f.reviewFile(binding)));
  expect(ledger()).toMatchObject({
    period: '2026-02',
    reserved_micros: 0,
    settled_micros: 3
  });
});

it('rejects a third Codex batch when prior batches have reserved its monthly USD headroom', async () => {
  const f = await fixture('fail');
  const cardOptions = { rounds: 1, reserved: 4_000_000 };
  const admitted = new Map<string, string>();
  for (let index = 0; index < 2; index++) {
    const card = openCard(f, cardOptions);
    await ready(f, card);
    good(f.register(card));
    f.publish();
    const bound = exposure(card, 2, 1_333_333);
    expect(bound.max_exposure_micros).toBe(4_000_000);
    expect(await f.runner.runR3(f.claim(card, 2), optionsFor(f, card, 2, bound))).toMatchObject(denied('r3_trial_failed'));
    const [claim] = f.policy.trialClaims(card.card_id);
    if (!claim) throw new Error('Missing failed trial claim');
    admitted.set(claim.claim_id, witness(card, 'normal'));
    invalidate(f, card);
  }
  expect(admitted.size).toBe(2);
  expect(f.policy.budgetLedger().filter(entry => admitted.has(entry.claim_id))).toEqual([
    expect.objectContaining({
      period: '2026-01',
      reserved_micros: 4_000_000,
      settled_micros: 0
    }),
    expect.objectContaining({
      period: '2026-01',
      reserved_micros: 4_000_000,
      settled_micros: 0
    })
  ]);

  const excess = openCard(f, cardOptions);
  await ready(f, excess);
  good(f.register(excess));
  f.publish();
  const bound = exposure(excess, 2, 1_333_333);
  expect(await f.runner.runR3(f.claim(excess, 2), optionsFor(f, excess, 2, bound))).toEqual(denied('budget_headroom'));
  expect(f.policy.trialClaims(excess.card_id)).toEqual([]);
  expect(f.seen).toEqual([...admitted.values()]);
  good(f.runner.stopBatch(excess.card_id));
});

it.each(['missing', 'forged', 'same'] as const)('refuses credential registration and R3 with %s R2 evidence', async variant => {
  const f = await fixture();
  const card = openCard(f);
  await keyless(f, card);
  if (variant !== 'missing') {
    expect(review(f, card, variant)).toMatchObject(denied(variant === 'forged' ? 'forged_review_channel' : 'same_model_family'));
  }
  expect(f.register(card)).toEqual(denied(variant === 'missing' ? 'prerequisite_incomplete' : 'lane_stopped'));
  expect(await run(f, card)).toEqual(denied('trial_batch_required'));
  expect(f.seen).toEqual([]);
});

it('blocks R3 and stops the lane when the real keyless R2 cleanup proof is vetoed', async () => {
  let allowTeardown = true;
  const veto = vi.fn(() => allowTeardown);
  const f = await fixture('success', { verifyRunnerTeardown: veto });
  const card = openCard(f);
  good(await f.runner.runKeyless(f.claim(card, 0), f.launch()));
  f.publish();
  veto.mockClear();
  allowTeardown = false;
  expect(await f.runner.runKeyless(f.claim(card, 1), f.launch())).toEqual(denied('keyless_trial_failed'));
  expect(veto).toHaveBeenCalledTimes(1);
  expect(f.policy.lane('codex').state).toBe('failed');
  expect(f.runner.openEvidenceReview(card.card_id)).toEqual(denied('trial_review_unavailable'));
  expect(f.register(card)).toEqual(denied('host_quarantined'));
  expect(await run(f, card)).toEqual(denied('host_quarantined'));
  expect(f.seen).toEqual([]);
});

it('drops the active credential and cancels the child when the approver holds the card', async () => {
  const f = await fixture('hold');
  const card = openCard(f);
  await ready(f, card);
  good(f.register(card));
  const started = performance.now();
  const running = run(f, card);
  try {
    const first = await Promise.race([running, f.requested]);
    expect(first).toBeUndefined();
    expect(f.seen).toEqual([witness(card, 'normal')]);
    expect(f.comment(`/hold ${card.card_id} ${card.nonce}`)).toEqual({
      ok: true
    });
    expect(f.policy.card(card.card_id)?.state).toBe('held');
    expect(f.runner.snapshot()).toEqual({ active_batches: 0 });
    expect(await running).toMatchObject({
      ...localProof,
      ...denied('r3_trial_failed')
    });
    expect(performance.now() - started).toBeLessThan(4000);
  } finally {
    f.runner.stopBatch(card.card_id);
    await running;
  }
  const refused = await run(f, card, 3);
  expect(refused).toEqual(denied('batch_ended_no_continuation'));
  expectNoSecrets(f, [sentinel('codex', card.generation)], refused, await running);
  expect(f.seen).toEqual([witness(card, 'normal')]);
});

it('drops the credential between scenarios when the approver denies the card', async () => {
  const f = await fixture();
  const card = openCard(f);
  await ready(f, card);
  good(f.register(card));
  expect(await run(f, card)).toMatchObject(localProof);
  expect(f.runner.snapshot()).toEqual({ active_batches: 1 });
  expect(f.comment(`/deny ${card.card_id} ${card.nonce} evidence`)).toEqual({
    ok: true
  });
  expect(f.runner.snapshot()).toEqual({ active_batches: 0 });
  expect(await run(f, card, 3)).toEqual(denied('batch_ended_no_continuation'));
  expect(f.seen).toEqual([witness(card, 'normal')]);
});

function expectNoSecrets(f: Fixture, secrets: readonly string[], ...outputs: readonly unknown[]) {
  const result = JSON.stringify([f.runner.snapshot(), ...outputs]);
  const files = f.files();
  for (const secret of secrets) {
    expect(result.includes(secret)).toBe(false);
    expect(files.some(bytes => bytes.includes(secret))).toBe(false);
  }
}

it('requires explicit one-time 0600 quarantine state provisioning and refuses an existing lock or state', async () => {
  const f = await fixture();
  const stateFile = join(dirname(f.stateFile), 'unprovisioned.json');
  const options = { ...f.quarantineOptions, stateFile };
  const lockFile = `${stateFile}.lock`;
  expect(new HostQuarantineController(options).state).toMatchObject({
    quarantined: true,
    trigger_reason: 'quarantine_state_corrupt'
  });

  writeFileSync(lockFile, 'synthetic existing lock', { mode: 0o600 });
  expect(() => initializeQuarantineStateFile(stateFile)).toThrow();
  expect(readFileSync(lockFile, 'utf8')).toBe('synthetic existing lock');
  expect(() => statSync(stateFile)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  unlinkSync(lockFile);

  initializeQuarantineStateFile(stateFile);
  expect(statSync(stateFile).mode & 0o777).toBe(0o600);
  const controller = new HostQuarantineController(options);
  expect(controller.state).toEqual({ quarantined: false });
  good(
    controller.beginCredentialedCleanup({
      lane: 'codex',
      run_id: 'synthetic-provisioned'
    })
  );
  expect(() => initializeQuarantineStateFile(stateFile)).toThrow();
  expect(new HostQuarantineController(options).state).toMatchObject({
    quarantined: true,
    run_id: 'synthetic-provisioned'
  });
});

it.each([
  ['deleted state', (f: Fixture) => unlinkSync(f.stateFile)],
  ['state file mode 0644', (f: Fixture) => chmodSync(f.stateFile, 0o644)],
  ['group-writable parent', (f: Fixture) => chmodSync(dirname(f.stateFile), 0o775)],
  ['other-writable parent', (f: Fixture) => chmodSync(dirname(f.stateFile), 0o707)]
] as const)('fails closed on %s for both live and restarted persistent controllers', async (_label, tamper) => {
  const f = await fixture();
  expect(f.quarantine.state).toEqual({ quarantined: false });
  if (_label === 'deleted state') {
    good(
      f.quarantine.beginCredentialedCleanup({
        lane: 'codex',
        run_id: 'synthetic-deleted'
      })
    );
  }
  tamper(f);
  for (const controller of [f.quarantine, new HostQuarantineController(f.quarantineOptions)]) {
    expect(controller.state).toMatchObject({
      quarantined: true,
      trigger_reason: 'quarantine_state_corrupt'
    });
    for (const lane of ['codex', 'claude_code'] as const) {
      expect(controller.isLaneAllowed(lane)).toMatchObject(denied('host_quarantined'));
    }
  }
});

it.each([
  ['residue', 'credential_residue_match'],
  ['symlink', 'unsafe_symlink_residue'],
  ['success', 'teardown_unverified']
] as const)('persists both-lane quarantine after %s and requires reviewer clearance plus Policy-confirmed human revocation', async (mode, trigger) => {
  let allowTeardown = true;
  const veto = vi.fn((pgid: number) => {
    expect(pgid).toBeGreaterThan(1);
    return allowTeardown;
  });
  const f = await fixture(mode, mode === 'success' ? { verifyRunnerTeardown: veto } : {});
  const card = openCard(f, { rounds: 1 });
  await ready(f, card);
  good(f.register(card));
  veto.mockClear();
  allowTeardown = false;
  const result = await run(f, card);
  expect(result).toMatchObject({
    ...denied('host_quarantined'),
    receipt: {
      cleanup_verified: false,
      local_cleanup_verified: false,
      teardown_verified: mode !== 'success',
      local_roots_cleaned: mode !== 'success',
      proxy_closed: true,
      residue_scan: {
        cleanup_certain: false,
        matched_hash_count: mode === 'residue' ? 1 : 0,
        reason: mode === 'success' ? 'scan_incomplete_unreadable' : trigger
      }
    }
  });
  expect(f.seen).toEqual([witness(card, 'normal')]);
  if (mode === 'success') {
    expect(veto.mock.calls).toEqual([[expect.any(Number)]]);
  }
  const restarted = new HostQuarantineController(f.quarantineOptions);
  const state = restarted.state;
  if (!state.quarantined) throw new Error('Quarantine was not persisted');
  const [claim] = f.policy.trialClaims(card.card_id);
  if (!claim) throw new Error('Missing credentialed incident claim');
  expect(state).toMatchObject({
    trigger_lane: 'codex',
    trigger_reason: trigger,
    run_id: claim.claim_id
  });
  if (mode !== 'success') {
    expect(readdirSync(f.workspace)).toEqual([]);
  }
  const other = openCard(f, { lane: 'claude_code' });
  const restartedRunner = new CredentialedTrialRunner({
    ...f.options,
    quarantine: restarted
  });
  expect(await restartedRunner.runKeyless(f.claim(other, 0), f.launch())).toEqual(denied('host_quarantined'));
  expect(await restartedRunner.runKeyless(f.claim(card, 0), f.launch())).toEqual(denied('host_quarantined'));
  const clearance = {
    quarantine_id: state.quarantine_id,
    approver_user_id: card.approver_user_id,
    affected_keys_revoked: true,
    host_remediated: true,
    cleared_at: f.at()
  } as const;
  expect(restarted.clearQuarantine(clearance)).toEqual(denied('forged_review_channel'));
  f.reviewFile(restarted.expectedClearanceReview(clearance), 'same');
  expect(restarted.clearQuarantine(clearance)).toEqual(denied('same_model_family'));
  f.reviewFile(restarted.expectedClearanceReview(clearance));
  expect(
    restarted.clearQuarantine({
      ...clearance,
      affected_keys_revoked: false
    })
  ).toEqual(denied('quarantine_clearance_invalid'));
  expect(restarted.clearQuarantine(clearance)).toEqual(denied('affected_key_revocation_unconfirmed'));
  expect(restartedRunner.clearQuarantine(clearance)).toEqual(denied('affected_key_revocation_unconfirmed'));
  expect(await restartedRunner.runKeyless(f.claim(other, 0), f.launch())).toEqual(denied('host_quarantined'));

  const task_id = `invalidate-${card.card_id}`;
  const nonce = hashRecord(task_id).slice(0, 24);
  good(
    restartedRunner.openInvalidationTask({
      card_id: card.card_id,
      task_id,
      nonce,
      not_after: f.at(20 * minute)
    })
  );
  f.publish();
  expect(restartedRunner.confirmVendorInvalidation(card.card_id)).toEqual(denied('vendor_invalidation_confirmation_required'));
  expect(f.comment(`/done ${task_id} ${nonce}`)).toEqual({ ok: true });
  f.publish();
  expect(f.policy.trialBatch(card.card_id)?.state).toBe('vendor_invalidation_pending');
  expect(restartedRunner.clearQuarantine(clearance)).toEqual(denied('affected_key_revocation_unconfirmed'));
  expect(await restartedRunner.runKeyless(f.claim(other, 0), f.launch())).toEqual(denied('host_quarantined'));

  good(restartedRunner.confirmVendorInvalidation(card.card_id));
  f.publish();
  expect(f.policy.trialBatch(card.card_id)?.state).toBe('invalidated');
  expect(restarted.clearQuarantine(clearance)).toEqual(denied('affected_key_revocation_unconfirmed'));
  const clearedResult = restartedRunner.clearQuarantine(clearance);
  good(clearedResult);
  const cleared = new HostQuarantineController(f.quarantineOptions);
  for (const lane of ['codex', 'claude_code'] as const) {
    expect(cleared.isLaneAllowed(lane)).toEqual({ ok: true });
  }
  const claude = await restartedRunner.runKeyless(f.claim(other, 0), f.launch());
  good(claude);
  expectNoSecrets(f, [sentinel('codex')], result, state, f.seen, clearedResult, claude);
  writeFileSync(f.stateFile, '{invalid');
  const corrupt = new HostQuarantineController(f.quarantineOptions);
  expect(corrupt.state).toMatchObject({
    quarantined: true,
    trigger_reason: 'quarantine_state_corrupt'
  });
  for (const lane of ['codex', 'claude_code'] as const) {
    expect(corrupt.isLaneAllowed(lane)).toMatchObject(denied('host_quarantined'));
  }
});

it('requires Policy-confirmed revocation to clear a pre-marker R3 sandbox setup failure', async () => {
  const f = await fixture();
  const card = openCard(f, { rounds: 1 });
  await ready(f, card);
  good(f.register(card));
  expect(readdirSync(f.workspace)).toEqual([]);
  const movedWorkspace = `${f.workspace}-before-r3`;
  renameSync(f.workspace, movedWorkspace);
  const failed = await run(f, card);
  renameSync(movedWorkspace, f.workspace);
  expect(failed).toEqual(denied('r3_launcher_setup_failed'));
  expect(f.seen).toEqual([]);

  const restarted = new HostQuarantineController(f.quarantineOptions);
  const state = restarted.state;
  const [claim] = f.policy.trialClaims(card.card_id);
  if (!state.quarantined || !claim) {
    throw new Error('Missing durable credentialed setup incident');
  }
  expect(state).toMatchObject({
    trigger_lane: 'codex',
    trigger_reason: 'local_roots_cleanup_unverified',
    run_id: claim.claim_id
  });
  const clearance = {
    quarantine_id: state.quarantine_id,
    approver_user_id: card.approver_user_id,
    affected_keys_revoked: true,
    host_remediated: true,
    cleared_at: f.at()
  } as const;
  f.reviewFile(restarted.expectedClearanceReview(clearance));
  const runner = new CredentialedTrialRunner({
    ...f.options,
    quarantine: restarted
  });
  expect(runner.clearQuarantine(clearance)).toEqual(denied('affected_key_revocation_unconfirmed'));

  const other = openCard(f, { lane: 'claude_code' });
  const task_id = `invalidate-${card.card_id}`;
  const nonce = hashRecord(task_id).slice(0, 24);
  good(
    runner.openInvalidationTask({
      card_id: card.card_id,
      task_id,
      nonce,
      not_after: f.at(20 * minute)
    })
  );
  f.publish();
  expect(runner.confirmVendorInvalidation(card.card_id)).toEqual(denied('vendor_invalidation_confirmation_required'));
  expect(f.comment(`/done ${task_id} ${nonce}`)).toEqual({ ok: true });
  f.publish();
  expect(runner.clearQuarantine(clearance)).toEqual(denied('affected_key_revocation_unconfirmed'));
  for (const blockedCard of [card, other]) {
    expect(await runner.runKeyless(f.claim(blockedCard, 0), f.launch())).toEqual(denied('host_quarantined'));
  }

  good(runner.confirmVendorInvalidation(card.card_id));
  f.publish();
  const cleared = runner.clearQuarantine(clearance);
  good(cleared);
  for (const lane of ['codex', 'claude_code'] as const) {
    expect(restarted.isLaneAllowed(lane)).toEqual({ ok: true });
  }
  good(await runner.runKeyless(f.claim(other, 0), f.launch()));
  expect(f.seen).toEqual([]);
  expectNoSecrets(f, [sentinel('codex')], failed, state, cleared);
});

it('durably fences both lanes during credentialed cleanup and only accepts matching proof', async () => {
  const f = await fixture();
  const run = { lane: 'codex', run_id: 'synthetic-pending' } as const;
  const marker = good(f.quarantine.beginCredentialedCleanup(run));
  const reopened = new HostQuarantineController(f.quarantineOptions);
  const state = reopened.state;
  if (!state.quarantined) {
    throw new Error('Pending cleanup did not survive reopening');
  }
  expect(state).toMatchObject({
    trigger_reason: 'credentialed_cleanup_pending',
    trigger_lane: 'codex',
    run_id: run.run_id
  });
  for (const lane of ['codex', 'claude_code'] as const) {
    expect(reopened.isLaneAllowed(lane)).toMatchObject(denied('host_quarantined'));
  }
  expect(
    reopened.beginCredentialedCleanup({
      lane: 'claude_code',
      run_id: 'concurrent'
    })
  ).toEqual(denied('host_quarantined'));
  expect(
    reopened.clearQuarantine({
      quarantine_id: state.quarantine_id,
      approver_user_id: f.quarantineOptions.approverUserId,
      affected_keys_revoked: true,
      host_remediated: true,
      cleared_at: f.at()
    })
  ).toEqual(denied('forged_review_channel'));
  const proof = {
    ...run,
    teardown_verified: true,
    proxy_closed: true,
    local_roots_cleaned: true,
    residue_scan: {
      cleanup_certain: true,
      files_scanned: 1,
      matched_hash_count: 0,
      reason: null
    }
  };
  expect(f.quarantine.finishCredentialedCleanup(marker.authority, proof)).toEqual({ quarantined: false });
  for (const lane of ['codex', 'claude_code'] as const) {
    expect(reopened.isLaneAllowed(lane)).toEqual({ ok: true });
  }
  const next = good(
    f.quarantine.beginCredentialedCleanup({
      ...run,
      run_id: 'another-run'
    })
  );
  expect(f.quarantine.finishCredentialedCleanup(next.authority, proof)).toMatchObject({
    quarantined: true,
    trigger_reason: 'cleanup_outcome_invalid'
  });
  expectNoSecrets(f, [sentinel('codex')], state, reopened.state);
});
