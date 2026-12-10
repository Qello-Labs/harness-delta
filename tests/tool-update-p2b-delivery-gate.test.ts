import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertDeliveryMergeClient,
  type CapAuthorization,
  type CapCard,
  capCardSchema,
  checkDeliveryScope,
  type CheckRun,
  computeCapCardDigest,
  createDeliveryMergeClient,
  createFakeGitHubMergeServer,
  type D12RefusalProof,
  type D2AuthorityAmendment,
  DeliveryMergeExecutor,
  evaluateMergePreconditions,
  type MergeIntent,
  projectCapCardBytes,
  projectPublicProposalPr,
  type Proposal,
  type ProtectionPolicy,
  verifyCapAuthorization
} from '../scripts/tool-update/control-plane/delivery-gate.mjs';
import { createPolicyReadClient, type ReviewAttestation } from '../scripts/tool-update/control-plane/principals.mjs';

const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const advanced = 'c'.repeat(40);
const group = 'd'.repeat(40);
const diff = '1'.repeat(64);
const now = '2026-01-09T18:00:00Z';
const reviewedAt = '2026-01-09T17:00:00Z';
const author = { id: 10, type: 'User' } as const;
const checks = ['lint', 'tests'];
const green = (head_sha = head): CheckRun[] =>
  checks.map(name => ({
    name,
    head_sha,
    status: 'completed',
    conclusion: 'success'
  }));
function signal() {
  let resolve: () => void = () => {
    throw new Error('Uninitialized test signal');
  };
  const promise = new Promise<void>(done => {
    resolve = () => done();
  });
  return { promise, resolve };
}
const offline = {
  lane: 'codex',
  generation: 2,
  head_sha: head,
  base_sha: base,
  diff_digest: diff,
  changed_files: ['scripts/tool-update/discovery.mjs'],
  checks_passed: true,
  branch_name: 'feat/offline-delivery',
  pr_type: 'offline_proposal'
} as const satisfies Proposal;
const cap = {
  ...offline,
  pr_type: 'cap_proposal',
  branch_name: 'feat/cap-proposal',
  changed_files: ['src/core/tool-version-profiles.ts']
} as const satisfies Proposal;
const docs = {
  ...offline,
  pr_type: 'evidence_docs',
  branch_name: 'docs/evidence',
  changed_files: ['docs/evidence.md']
} as const satisfies Proposal;
const d11 = { d11PublicPrsEnabled: true };
const postP3 = { postP3DeliveryEnabled: true };
const strictPolicy = {
  mode: 'branch_protection_strict',
  repository_id: 100,
  branch: 'main',
  require_up_to_date: true,
  required_checks: checks,
  required_approving_review_count: 1,
  dismiss_stale_reviews: true,
  config_digest: '7'.repeat(64)
} as const satisfies ProtectionPolicy;
function refusalProof(policy: ProtectionPolicy): D12RefusalProof {
  if (policy.mode === 'none') {
    throw new Error('Cannot fixture a D12 proof without protection');
  }
  return {
    schema_version: 1,
    repository_id: policy.repository_id,
    branch: policy.branch,
    protection_mode: policy.mode,
    protection_config_digest: policy.config_digest,
    refusal_evidence_digest: '8'.repeat(64),
    observed_at: reviewedAt
  };
}
const amendment = {
  amended_prior_authority: true,
  clean_cycles_required: 2,
  observed_clean_cycles: 2,
  reset_criteria: ['any-failed-cycle'],
  eligible_pr_types: ['evidence_docs'],
  rollback_conditions: ['unexpected-diff']
} as const satisfies D2AuthorityAmendment;

function value<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) {
    throw new Error(`Unexpected refusal: ${JSON.stringify(result)}`);
  }
  return result as Extract<T, { ok: true }>;
}

function capCard(overrides: Partial<CapCard> = {}): CapCard {
  return {
    schema_version: 1,
    kind: 'cap_card',
    card_id: 'C-synthetic',
    nonce: 'f'.repeat(24),
    lane: 'codex',
    generation: 2,
    approver_user_id: author.id,
    repository_id: 20,
    issue_id: 30,
    not_after: '2026-01-10T00:00:00Z',
    old_bound: '0.10.0',
    new_bound: '0.12.0',
    intervening_versions: [
      { version: '0.11.0', outcome: 'skipped_superseded' },
      { version: '0.12.0', outcome: 'unchanged_proposed' }
    ],
    rule_revision: 'rule-2',
    evidence_mode: 'r3_verified',
    reviewed_diff_digest: diff,
    ...overrides
  };
}

function authorize(card = capCard()): Required<CapAuthorization> {
  return {
    card,
    now,
    approver_user_id: author.id,
    repository_id: 20,
    issue_id: 30,
    d6CapWithoutR3Approved: false,
    approval: {
      author,
      repository_id: 20,
      issue_id: 30,
      created_at: reviewedAt,
      updated_at: reviewedAt,
      body: `/approve ${card.card_id} ${computeCapCardDigest(card)} ${card.nonce}`
    }
  };
}

let fixtureDir: string;
beforeEach(() => {
  fixtureDir = mkdtempSync(join(realpathSync(tmpdir()), 'delivery-gate-'));
});
afterEach(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

function reviewSource(pr: Proposal, overrides: Partial<ReviewAttestation> = {}) {
  const channelDir = join(fixtureDir, 'review-channel');
  mkdirSync(channelDir, { recursive: true });
  const filePath = join(channelDir, `${pr.head_sha}-${pr.pr_type}.json`);
  const expectedClaim = {
    review_claim_id: 'review-synthetic',
    lane: pr.lane,
    generation: pr.generation,
    tree_sha: pr.head_sha,
    base_commit: pr.base_sha,
    evidence_digests: [pr.diff_digest],
    brief_digest: '2'.repeat(64)
  };
  const attestation: ReviewAttestation = {
    ...expectedClaim,
    schema_version: 1,
    kind: 'review_attestation',
    verdict: 'approve',
    implementer_model_family: 'openai',
    reviewer_model_family: 'anthropic',
    recorded_at: reviewedAt,
    ...overrides
  };
  writeFileSync(filePath, JSON.stringify(attestation));
  return { channelDir, filePath, expectedClaim, diff_digest: pr.diff_digest };
}

function mergeIntent(pr: Proposal = offline, pr_number = 1, overrides: Partial<ReviewAttestation> = {}): MergeIntent {
  return {
    pr: { ...pr, pr_number },
    tested_base_sha: pr.base_sha,
    review: reviewSource(pr, overrides),
    d12RefusalProof: refusalProof(strictPolicy),
    approver_user_id: author.id,
    requiredChecks: checks,
    checkRuns: green(pr.head_sha),
    prReviews: [
      {
        state: 'APPROVED',
        author,
        commit_id: pr.head_sha,
        submitted_at: reviewedAt,
        updated_at: reviewedAt
      }
    ]
  };
}

async function openFake(options: Partial<Parameters<typeof createFakeGitHubMergeServer>[0]> = {}, pr: Proposal = offline) {
  const server = createFakeGitHubMergeServer({
    mainHead: base,
    mode: 'branch_protection_strict',
    requiredChecks: checks,
    ...options
  });
  const authority = {
    ...d11,
    ...postP3,
    ...(pr.pr_type === 'cap_proposal' && { capAuthorization: authorize() })
  };
  const initial = mergeIntent(pr);
  value(
    await server.client.pushProposalBranch(pr, {
      ...authority,
      review: reviewSource(pr)
    })
  );
  const payload = value(projectPublicProposalPr(pr, authority)).payload;
  const { pr_number } = value(await server.client.openProposalPr(payload));
  server.setCheckRuns(pr.head_sha, green(pr.head_sha));
  server.setPrReviews(pr_number, initial.prReviews ?? []);
  server.setMergeGroup(pr_number, {
    sha: group,
    head_sha: pr.head_sha,
    base_sha: pr.base_sha
  });
  server.setCheckRuns(group, green(group));
  const protectionPolicy = await server.client.getProtectionPolicy();
  const intent: MergeIntent = {
    ...initial,
    ...(authority.capAuthorization && { capAuthorization: authority.capAuthorization }),
    pr: { ...pr, pr_number },
    d12RefusalProof: protectionPolicy.mode === 'none' ? undefined : refusalProof(protectionPolicy)
  };
  return { server, intent, protectionPolicy };
}

describe('delivery credential boundary', () => {
  it('accepts only its immutable exact-method port, not clones, inherited methods, extra keys or Policy read credentials', () => {
    const raw = {
      ...createFakeGitHubMergeServer({ mainHead: base }).client
    };
    const port = createDeliveryMergeClient(raw);
    expect(() => assertDeliveryMergeClient(port)).not.toThrow();
    expect(Reflect.ownKeys(port).sort()).toEqual([
      'getBranchHead',
      'getProtectionPolicy',
      'listCheckRuns',
      'listPrReviews',
      'mergePullRequest',
      'openProposalPr',
      'pushProposalBranch',
      'verifyPostMerge'
    ]);
    const policy = createPolicyReadClient({
      snapshot: () => ({
        repository: { id: 20, private: true, visibility: 'private' },
        issue: { id: 30, state: 'open' },
        date: now,
        anchors: [],
        cards: []
      }),
      getComment: () => null
    });
    expect(Object.keys(policy).sort()).toEqual(['getComment', 'snapshot']);
    for (const impostor of [raw, { ...port }, policy, new Proxy(port, {})]) {
      expect(() => assertDeliveryMergeClient(impostor)).toThrow('delivery_merge_credential_required');
    }
    const tampered = { ...raw };
    Reflect.setPrototypeOf(tampered, { injected: true });
    expect(() => createDeliveryMergeClient(tampered)).toThrow('delivery_merge_credential_required');
    const extra = { ...raw, overwrite: () => null };
    expect(() => createDeliveryMergeClient(extra)).toThrow('delivery_merge_credential_required');
    expect(Reflect.setPrototypeOf(port, Object.prototype)).toBe(false);
    expect(Reflect.set(port, 'mergePullRequest', () => null)).toBe(false);
  });
});

describe('deterministic delivery scope', () => {
  it.each([
    ['offline_proposal', ['docs/development/tool-update-example.md', 'scripts/tool-update/discovery.mjs', 'tests/tool-update-sample.test.ts']],
    [
      'cap_proposal',
      [
        'docs/supported-versions.ko.md',
        'docs/supported-versions.md',
        'src/core/tool-version-profiles.ts',
        'src/core/tool-version-promotion-result.json',
        'src/core/tool-version-promotions.json',
        'tests/source-compatibility-window.test.ts',
        'tests/tool-version-window.test.ts'
      ]
    ],
    ['evidence_docs', ['README.ko.md', 'README.md', 'docs/guide.md', 'docs/nested/sample.md']]
  ] as const)('allows only the declared path families for %s', (prType, changedFiles) => {
    expect(checkDeliveryScope({ prType, changedFiles })).toEqual({
      ok: true
    });
  });

  it.each([
    'tests/tool-update-p2a-delivery-gate.test.ts',
    'tests/tool-update-p2b-delivery-gate.test.ts',
    'tests/tool-update-p2c-delivery-gate.test.ts',
    'tests/tool-update-p3a-delivery-gate.test.ts',
    'tests/tool-update-p3b-credentialed-trials.test.ts',
    'tests/tool-update-event-log.test.ts',
    'tests/tool-update-ops-notification.test.ts',
    'tests/tool-update-scheduled-discovery.test.ts'
  ])('refuses offline proposals changing control-plane test artifact %s', file => {
    expect(
      checkDeliveryScope({
        prType: 'offline_proposal',
        changedFiles: [file]
      })
    ).toEqual({
      ok: false,
      reason: 'scope_file_not_allowlisted'
    });
  });

  it.each(
    [
      ['scripts/tool-update/../sample.mjs'],
      ['scripts/tool-update/.Git/config'],
      ['scripts/tool-update/.harness-delta/record.md'],
      ['scripts/tool-update/a\0.mjs'],
      ['scripts/tool-update/a\n'],
      ['scripts/tool-update/é.mjs'],
      ['/scripts/tool-update/a.mjs'],
      ['C:/scripts/tool-update/a.mjs'],
      ['scripts/tool-update/../x.mjs'],
      ['scripts/tool-update/z.mjs', 'scripts/tool-update/a.mjs'],
      ['scripts/tool-update/a.mjs', 'scripts/tool-update/a.mjs']
    ].map(files => [files])
  )('refuses invalid or ambiguous path list %j', changedFiles => {
    expect(
      checkDeliveryScope({
        prType: 'offline_proposal',
        changedFiles
      })
    ).toEqual({ ok: false, reason: 'invalid_delivery_scope' });
  });

  it.each([
    ['offline_proposal', 'src/core/tool-version-profiles.ts'],
    ['offline_proposal', '.github/workflows/other.yml'],
    ['offline_proposal', 'package.json'],
    ['offline_proposal', 'scripts/tool-update/control-plane/delivery-gate.mjs'],
    ['offline_proposal', 'scripts/tool-update/control-plane/policy-store.mjs'],
    ['offline_proposal', 'scripts/tool-update/anchored-store.mjs'],
    ['offline_proposal', 'scripts/tool-update/event-log.mjs'],
    ['offline_proposal', 'scripts/tool-update/ops-notification.mjs'],
    ['offline_proposal', 'scripts/tool-update/scheduled-discovery.d.mts'],
    ['offline_proposal', 'scripts/tool-update-command.mjs'],
    ['cap_proposal', 'src/core/tool-version-profiles.json'],
    ['cap_proposal', 'scripts/tool-update/sample.mjs'],
    ['evidence_docs', 'README.fr.md'],
    ['evidence_docs', 'tests/tool-update-sample.test.ts'],
    ['evidence_docs', 'docs/example.mjs']
  ] as const)('refuses %s changes to %s', (prType, file) => {
    expect(checkDeliveryScope({ prType, changedFiles: [file] })).toEqual({
      ok: false,
      reason: 'scope_file_not_allowlisted'
    });
  });

  it.each(['.github/workflows/ci.yml', 'scripts/ci-phase.mjs', 'scripts/CI-reporter.mjs'])('blocks %s before a push', async file => {
    const { client } = createFakeGitHubMergeServer({ mainHead: base });
    expect(
      await client.pushProposalBranch(
        {
          ...offline,
          changed_files: [file]
        },
        d11
      )
    ).toEqual({ ok: false, reason: 'ci_sink_change_unauthorized' });
    expect(await client.openProposalPr(value(projectPublicProposalPr(offline, d11)).payload)).toEqual({ ok: false, reason: 'branch_not_pushed' });
  });
});

describe('D11 public projection', () => {
  it.each([cap, docs])('does not enable $pr_type with D11, even with an approved cap card', async proposal => {
    const { client } = createFakeGitHubMergeServer({ mainHead: base });
    const authority = {
      ...d11,
      capAuthorization: authorize(),
      review: reviewSource(proposal)
    };
    const blocked = { ok: false, reason: 'post_p3_delivery_blocked' };
    expect(projectPublicProposalPr(proposal, authority)).toEqual(blocked);
    expect(await client.pushProposalBranch(proposal, authority)).toEqual(blocked);
    const { payload } = value(projectPublicProposalPr(proposal, { ...authority, ...postP3 }));
    expect(payload.labels).toEqual([]);
    expect(payload.body).not.toContain('offline-scoped proposal only');
  });

  it('defaults to no public PR and emits only the offline disclosure when explicitly enabled', () => {
    expect(projectPublicProposalPr(offline)).toEqual({
      ok: false,
      reason: 'public_pr_blocked_d11'
    });
    const { payload } = value(projectPublicProposalPr(offline, d11));
    expect(payload).toEqual({
      branch_name: offline.branch_name,
      title: 'Tool update: offline proposal (no native evidence)',
      body: 'No native evidence is claimed: offline-scoped proposal only; not a merge-ready live support or admission claim.',
      labels: ['no native evidence']
    });
  });

  it.each([
    { details: 'https://example.invalid/private-ops/issues/7' },
    { title: '/Users/synthetic/logs' },
    { body: '/tmp/synthetic' },
    { branch_name: 'feat/ops-issue-12' },
    { branch_name: 'feat/example-automation-20260109' },
    { branch_name: 'agent/private-branch' },
    { changed_files: ['.harness-delta/record.md'] },
    {
      changed_files: ['scripts/tool-update/ghp_SYNTHETICnotacredential.mjs']
    },
    {
      changed_files: ['scripts/tool-update/gho_SYNTHETICnotacredential.mjs']
    },
    { checks_passed: false }
  ])('rejects extra, unsafe or unverified candidate fields: %j', fields => {
    expect(projectPublicProposalPr({ ...offline, ...fields }, d11)).toEqual({ ok: false, reason: 'public_projection_rejected' });
  });

  it('requires cap authorization in the public proposal path as well as the merge path', () => {
    expect(projectPublicProposalPr(cap, postP3)).toEqual({
      ok: false,
      reason: 'cap_card_required'
    });
    expect(
      projectPublicProposalPr(cap, {
        ...postP3,
        capAuthorization: authorize()
      })
    ).toMatchObject({
      ok: true,
      payload: { branch_name: cap.branch_name }
    });
  });

  it('makes the branded port, not the adapter, reject unpushed and superseded projections', async () => {
    const server = createFakeGitHubMergeServer({ mainHead: base });
    let opens = 0;
    const client = createDeliveryMergeClient({
      ...server.client,
      pushProposalBranch: () => ({ ok: true }),
      openProposalPr: () => ({ ok: true, pr_number: ++opens })
    });
    const { payload } = value(projectPublicProposalPr(offline, d11));
    expect(await client.openProposalPr(payload)).toEqual({
      ok: false,
      reason: 'branch_not_pushed'
    });
    value(
      await client.pushProposalBranch(offline, {
        ...d11,
        review: reviewSource(offline)
      })
    );
    expect(await client.openProposalPr({ ...payload })).toEqual({
      ok: false,
      reason: 'public_projection_rejected'
    });
    const advancedPr = { ...offline, head_sha: advanced };
    value(
      await client.pushProposalBranch(advancedPr, {
        ...d11,
        review: reviewSource(advancedPr)
      })
    );
    expect(await client.openProposalPr(payload)).toEqual({
      ok: false,
      reason: 'superseded_branch_head'
    });
    expect(await client.openProposalPr(value(projectPublicProposalPr(advancedPr, d11)).payload)).toEqual({ ok: true, pr_number: 1 });
    expect(opens).toBe(1);
  });

  it('rejects a cap branch push before the approval exists', async () => {
    const { client } = createFakeGitHubMergeServer({ mainHead: base });
    const authority = { ...postP3, review: reviewSource(cap) };
    expect(await client.pushProposalBranch(cap, authority)).toEqual({
      ok: false,
      reason: 'cap_card_required'
    });
    expect(
      await client.pushProposalBranch(cap, {
        ...authority,
        capAuthorization: authorize()
      })
    ).toEqual({
      ok: true
    });
  });
});

describe('pre-push review boundary', () => {
  it('fails closed without D11 even if post-P3 delivery is enabled', async () => {
    const { client } = createFakeGitHubMergeServer({ mainHead: base });
    const gate = { ok: false, reason: 'public_pr_blocked_d11' };
    expect(await client.pushProposalBranch(offline)).toEqual(gate);
    expect(
      await client.pushProposalBranch(offline, {
        ...postP3,
        review: reviewSource(offline)
      })
    ).toEqual(gate);
    expect(projectPublicProposalPr(offline, postP3)).toEqual(gate);
  });

  it('fails closed if checks are false or absent', async () => {
    const { client } = createFakeGitHubMergeServer({ mainHead: base });
    const { checks_passed, ...missing } = offline;
    const authority = { ...d11, review: reviewSource(offline) };
    expect(
      await client.pushProposalBranch(
        {
          ...offline,
          checks_passed: !checks_passed
        },
        authority
      )
    ).toEqual({
      ok: false,
      reason: 'proposal_checks_not_passed'
    });
    expect(await client.pushProposalBranch(missing, authority)).toEqual({
      ok: false,
      reason: 'invalid_delivery_scope'
    });
  });

  it('fails closed without a review or with a review pinned to an older head', async () => {
    const { client } = createFakeGitHubMergeServer({ mainHead: base });
    const refused = { ok: false, reason: 'review_invalidated' };
    expect(await client.pushProposalBranch(offline, d11)).toEqual(refused);
    expect(await client.pushProposalBranch({ ...offline, head_sha: advanced }, { ...d11, review: reviewSource(offline) })).toEqual(refused);
  });

  it.each([
    [{ reviewer_model_family: 'openai' }, 'same_model_family'],
    [{ evidence_digests: ['6'.repeat(64)] }, 'review_binding_mismatch']
  ] satisfies [Partial<ReviewAttestation>, string][])('propagates authenticated review failures (%j)', async (attestation, reason) => {
    const { client } = createFakeGitHubMergeServer({ mainHead: base });
    expect(
      await client.pushProposalBranch(offline, {
        ...d11,
        review: reviewSource(offline, attestation)
      })
    ).toEqual({ ok: false, reason });
  });
});

describe('cap card authority', () => {
  it('renders the same digest for reordered keys and binds the reviewed digest to the approval command', () => {
    const { reviewed_diff_digest, ...fields } = capCard();
    const card = { ...fields, reviewed_diff_digest };
    const digest = computeCapCardDigest(card);
    const bytes = projectCapCardBytes({ reviewed_diff_digest, ...fields });
    expect(bytes.split('\n').at(-1)).toBe(`/approve C-synthetic ${digest} ${card.nonce}`);
    expect(computeCapCardDigest({ reviewed_diff_digest, ...fields })).toBe(digest);
    expect(bytes).toMatch(/^[ -~]+(?:\n[ -~]+)*$/u);
    expect(bytes).toContain(`reviewed diff: ${diff}`);
    expect(
      computeCapCardDigest({
        ...card,
        reviewed_diff_digest: '3'.repeat(64)
      })
    ).not.toBe(digest);
  });

  it.each([
    { free_text: 'synthetic untrusted text' },
    { old_bound: '0.12.0' },
    { old_bound: '0.010.0' },
    { intervening_versions: [] },
    { intervening_versions: [{ version: '0.11.0', outcome: 'verified' }] },
    { card_id: 'github_pat_SYNTHETICnotacredential' }
  ])('rejects invalid or unsafe authority fields: %j', fields => {
    expect(capCardSchema.safeParse({ ...capCard(), ...fields }).success).toBe(false);
  });

  it('does not let D6 waive the card or its exact human approval', () => {
    const d6 = authorize(capCard({ evidence_mode: 'd6_without_r3' }));
    const enabled = { ...d6, d6CapWithoutR3Approved: true };
    const { approval, card, ...settings } = enabled;
    expect(verifyCapAuthorization(cap, d6)).toEqual({
      ok: false,
      reason: 'r3_evidence_required'
    });
    expect(verifyCapAuthorization(cap, settings)).toEqual({
      ok: false,
      reason: 'cap_card_required'
    });
    expect(verifyCapAuthorization(cap, { ...settings, card })).toEqual({
      ok: false,
      reason: 'cap_card_not_approved'
    });
    expect(verifyCapAuthorization(cap, { ...enabled, now: card.not_after })).toEqual({ ok: false, reason: 'cap_card_expired' });
    expect(verifyCapAuthorization({ ...cap, diff_digest: '4'.repeat(64) }, enabled)).toEqual({ ok: false, reason: 'cap_card_diff_mismatch' });
    expect(verifyCapAuthorization(cap, { ...enabled, approval })).toEqual({
      ok: true
    });
  });

  it.each([
    { author: { id: 11, type: 'User' } },
    { author: { id: author.id, type: 'Bot' } },
    { issue_id: 31 },
    { repository_id: 21 },
    { updated_at: now },
    {
      created_at: '2026-01-10T00:00:00Z',
      updated_at: '2026-01-10T00:00:00Z'
    },
    { body: '/approve C-synthetic wrong-digest wrong-nonce' }
  ])('rejects substituted or edited approval: %j', fields => {
    const valid = authorize();
    const invalid = {
      ...valid,
      approval: { ...valid.approval, ...fields }
    };
    expect(
      evaluateMergePreconditions({
        ...mergeIntent(cap),
        capAuthorization: invalid,
        protectionPolicy: strictPolicy
      })
    ).toEqual({
      ok: false,
      reason: 'cap_card_not_approved'
    });
  });
});

describe('cap SemVer ranges', () => {
  const entries = (...versions: string[]) =>
    versions.map(version => ({
      version,
      outcome: 'unchanged_proposed' as const
    }));
  it.each([
    ['downgrade', '0.12.0', '0.10.0', ['0.10.0']],
    ['out of order', '0.10.0', '0.14.0', ['0.13.0', '0.12.0', '0.14.0']],
    ['not above old bound', '0.10.0', '0.12.0', ['0.10.0', '0.12.0']],
    ['above new bound', '0.10.0', '0.12.0', ['0.13.0', '0.12.0']],
    ['missing the new bound', '0.10.0', '0.12.0', ['0.11.0']],
    ['build metadata does not increase precedence', '0.10.0+1', '0.10.0+2', ['0.10.0+2']]
  ] as const)('rejects %s', (_case, old_bound, new_bound, versions) => {
    const card = capCard({
      old_bound,
      new_bound,
      intervening_versions: entries(...versions)
    });
    expect(capCardSchema.safeParse(card).success).toBe(false);
  });

  it('orders numeric prerelease parts numerically and places releases after prereleases', () => {
    const card = capCard({
      old_bound: '0.10.0',
      new_bound: '0.12.0+build.2',
      intervening_versions: entries('0.12.0-rc.2', '0.12.0-rc.10', '0.12.0+build.2')
    });
    expect(capCardSchema.safeParse(card).success).toBe(true);
  });

  it.each([{ lane: 'claude_code' }, { generation: 9 }] satisfies Partial<CapCard>[])('refuses cap card bound to another lane or generation: %j', fields => {
    expect(verifyCapAuthorization(cap, authorize(capCard(fields)))).toEqual({ ok: false, reason: 'cap_card_not_approved' });
  });

  it('refuses a cap card approved by a different human than the merge intent approver', () => {
    expect(
      evaluateMergePreconditions({
        ...mergeIntent(cap),
        approver_user_id: author.id + 1,
        capAuthorization: authorize(),
        protectionPolicy: strictPolicy
      })
    ).toEqual({ ok: false, reason: 'cap_card_not_approved' });
  });
});

describe('exact-head merge preconditions', () => {
  it('binds the approved request to both the tested base and head', () => {
    expect(
      evaluateMergePreconditions({
        ...mergeIntent(),
        protectionPolicy: strictPolicy
      })
    ).toEqual({
      ok: true,
      request: {
        pr_number: 1,
        expected_base_sha: base,
        expected_head_sha: head
      }
    });
  });

  it.each([
    { tree_sha: advanced },
    { base_commit: advanced },
    { evidence_digests: ['b'.repeat(64)] },
    { generation: 3 },
    { reviewer_model_family: 'openai' },
    { implementer_model_family: 'google' },
    { verdict: 'changes_requested' }
  ] satisfies Partial<ReviewAttestation>[])('rejects mismatched or non-independent reviewer attestation: %j', overrides => {
    expect(
      evaluateMergePreconditions({
        ...mergeIntent(offline, 1, overrides),
        protectionPolicy: strictPolicy
      })
    ).toEqual({
      ok: false,
      reason: 'review_invalidated'
    });
  });

  it('rejects an otherwise valid review moved outside the reviewer channel and symlinked back', () => {
    const intent = mergeIntent();
    if (!intent.review) throw new Error('Missing review fixture');
    const { filePath } = intent.review;
    const outside = join(fixtureDir, 'agent.json');
    const attestation = {
      ...intent.review.expectedClaim,
      kind: 'review_attestation',
      schema_version: 1,
      verdict: 'approve',
      implementer_model_family: 'openai',
      reviewer_model_family: 'anthropic',
      recorded_at: reviewedAt
    };
    writeFileSync(outside, JSON.stringify(attestation));
    rmSync(filePath);
    symlinkSync(outside, filePath);
    expect(
      evaluateMergePreconditions({
        ...intent,
        protectionPolicy: strictPolicy
      })
    ).toEqual({ ok: false, reason: 'review_invalidated' });
  });

  it.each([
    { head_sha: advanced },
    { base_sha: advanced },
    {
      diff_digest: '5'.repeat(64)
    }
  ])('invalidates review after the PR changes: %j', change => {
    const intent = mergeIntent();
    expect(
      evaluateMergePreconditions({
        ...intent,
        pr: { ...intent.pr, ...change },
        protectionPolicy: strictPolicy
      })
    ).toEqual({
      ok: false,
      reason: 'review_invalidated'
    });
  });

  it('does not merge a scope violation after an otherwise valid review', () => {
    const intent = mergeIntent({
      ...offline,
      changed_files: ['scripts/ci-reporter.mjs']
    });
    expect(
      evaluateMergePreconditions({
        ...intent,
        protectionPolicy: strictPolicy
      })
    ).toEqual({ ok: false, reason: 'ci_sink_change_unauthorized' });
  });
});

describe('remote checks, approval, and delivery authority', () => {
  it.each(
    [
      [],
      green().slice(0, 1),
      green(advanced),
      green().map(run => ({ ...run, status: 'in_progress' })),
      green().map(run => ({ ...run, conclusion: 'neutral' })),
      [
        ...green(),
        {
          name: 'lint',
          head_sha: head,
          status: 'completed',
          conclusion: 'failure'
        }
      ]
    ].map(runs => [runs])
  )('refuses non-green exact-head required checks (%j)', checkRuns => {
    expect(
      evaluateMergePreconditions({
        ...mergeIntent(),
        checkRuns,
        protectionPolicy: strictPolicy
      })
    ).toEqual({
      ok: false,
      reason: 'required_checks_not_green'
    });
  });

  it.each([
    { state: 'COMMENTED' },
    { author: { id: author.id + 1, type: 'User' } },
    { author: { id: author.id, type: 'Bot' } },
    { commit_id: advanced },
    { updated_at: now }
  ])('refuses stale, edited or unauthorized PR approval: %j', changed => {
    const intent = mergeIntent();
    const prReviews = (intent.prReviews ?? []).map(review => ({
      ...review,
      ...changed
    }));
    expect(
      evaluateMergePreconditions({
        ...intent,
        prReviews,
        protectionPolicy: strictPolicy
      })
    ).toEqual({
      ok: false,
      reason: 'approver_pr_approval_missing'
    });
  });

  it.each([
    { ...strictPolicy, mode: 'none' },
    { ...strictPolicy, require_up_to_date: false },
    { ...strictPolicy, required_checks: ['lint'] },
    { ...strictPolicy, required_approving_review_count: 0 },
    { ...strictPolicy, dismiss_stale_reviews: false }
  ] as const)('refuses missing or unproved tested-base policy: %j', protectionPolicy => {
    expect(
      evaluateMergePreconditions({
        ...mergeIntent(),
        protectionPolicy
      })
    ).toEqual({ ok: false, reason: 'delivery_blocked_d12' });
  });

  it.each(['policy_d2a', 'policy_d2b'] as const)('defaults to no automatic authority for %s', mergeMode => {
    expect(
      evaluateMergePreconditions({
        ...mergeIntent(),
        mergeMode,
        protectionPolicy: strictPolicy
      })
    ).toEqual({
      ok: false,
      reason: 'automatic_merge_forbidden'
    });
  });

  it.each([
    { observed_clean_cycles: 1 },
    { reset_criteria: [] },
    { rollback_conditions: [] },
    { eligible_pr_types: ['cap_proposal'] },
    { additional_authority: true }
  ] satisfies (
    | Partial<D2AuthorityAmendment>
    | {
        additional_authority: true;
      }
  )[])('refuses incomplete or ineligible amendments: %j', fields => {
    const d2AuthorityAmendment = { ...amendment, ...fields };
    expect(
      evaluateMergePreconditions({
        ...mergeIntent(docs),
        protectionPolicy: strictPolicy,
        mergeMode: 'policy_d2a',
        d2AuthorityAmendment
      })
    ).toEqual({
      ok: false,
      reason: 'automatic_merge_forbidden'
    });
  });

  it('accepts an eligible D2a amendment and still enforces the D2b cap card', () => {
    expect(
      evaluateMergePreconditions({
        ...mergeIntent(docs),
        protectionPolicy: strictPolicy,
        mergeMode: 'policy_d2a',
        d2AuthorityAmendment: amendment
      }).ok
    ).toBe(true);
    const d2b = {
      ...mergeIntent(cap),
      protectionPolicy: strictPolicy,
      mergeMode: 'policy_d2b',
      d2AuthorityAmendment: {
        ...amendment,
        eligible_pr_types: ['cap_proposal']
      }
    } as const;
    expect(evaluateMergePreconditions(d2b)).toEqual({
      ok: false,
      reason: 'cap_card_required'
    });
    expect(
      evaluateMergePreconditions({
        ...d2b,
        capAuthorization: authorize()
      }).ok
    ).toBe(true);
  });
});

describe('offline delivery executor', () => {
  it.each(['branch_protection_strict', 'merge_queue'] as const)('proves %s refuses a base advance after Delivery last checked', async mode => {
    const { server, intent } = await openFake({ mode });
    let attempts = 0;
    const mergeClient = createDeliveryMergeClient({
      ...server.client,
      mergePullRequest(request) {
        attempts++;
        expect(request).toEqual({
          pr_number: intent.pr.pr_number,
          expected_head_sha: head,
          expected_base_sha: base
        });
        server.advanceMain(advanced);
        return server.client.mergePullRequest(request);
      }
    });
    const executor = new DeliveryMergeExecutor({ mergeClient });
    expect(await executor.merge(intent)).toEqual({
      ok: false,
      reason: 'base_advanced_server_refused',
      invalidated: true
    });
    expect(attempts).toBe(1);
    expect(await server.client.getBranchHead()).toBe(advanced);
  });

  it.each(['branch_protection_strict', 'merge_queue'] as const)('merges only the exact checked pair with %s', async mode => {
    const { server, intent } = await openFake({ mode });
    const result = await new DeliveryMergeExecutor({
      mergeClient: server.client
    }).merge(intent);
    const expected =
      mode === 'merge_queue'
        ? group
        : createHash('sha256')
            .update(
              `${JSON.stringify({
                base,
                head,
                pr_number: intent.pr.pr_number
              })}\n`
            )
            .digest('hex')
            .slice(0, 40);
    expect(result).toEqual({ ok: true, merge_sha: expected });
    expect(await server.client.getBranchHead()).toBe(expected);
  });

  it('reads authorization from the server and rejects a merge group without successful tests', async () => {
    const { server, intent } = await openFake({ mode: 'merge_queue' });
    server.setCheckRuns(
      group,
      green(group).map(run => ({ ...run, conclusion: 'failure' }))
    );
    const executor = new DeliveryMergeExecutor({
      mergeClient: server.client
    });
    const forged = { ...intent, protectionPolicy: strictPolicy };
    expect(await executor.merge(forged)).toEqual({
      ok: false,
      reason: 'delivery_blocked_d12'
    });
    expect(await server.client.getBranchHead()).toBe(base);
  });

  it('blocks against a server with no protection', async () => {
    const { server, intent } = await openFake({ mode: 'none' });
    expect(
      await new DeliveryMergeExecutor({ mergeClient: server.client }).merge({
        ...intent,
        d12RefusalProof: refusalProof(strictPolicy)
      })
    ).toEqual({ ok: false, reason: 'delivery_blocked_d12' });
    expect(await server.client.getBranchHead()).toBe(base);
  });

  it('rejects a late head change even when the tested base has not advanced', async () => {
    const { server, intent } = await openFake();
    const mergeClient = createDeliveryMergeClient({
      ...server.client,
      async mergePullRequest(request) {
        const newer = { ...offline, head_sha: advanced };
        value(
          await server.client.pushProposalBranch(newer, {
            ...d11,
            review: reviewSource(newer)
          })
        );
        return server.client.mergePullRequest(request);
      }
    });
    expect(await new DeliveryMergeExecutor({ mergeClient }).merge(intent)).toEqual({
      ok: false,
      reason: 'head_changed_server_refused',
      invalidated: true
    });
    expect(await server.client.getBranchHead()).toBe(base);
  });

  it('holds the single-flight lock through post-merge verification across executor instances', async () => {
    const { server, intent } = await openFake();
    const entered = signal();
    const finish = signal();
    const mergeClient = createDeliveryMergeClient({
      ...server.client,
      async verifyPostMerge(request) {
        entered.resolve();
        await finish.promise;
        return server.client.verifyPostMerge(request);
      }
    });
    const active = new DeliveryMergeExecutor({ mergeClient }).merge(intent);
    const second = new DeliveryMergeExecutor({ mergeClient });
    try {
      await Promise.race([
        entered.promise,
        active.then(() => {
          throw new Error('Merge returned before reaching post-merge verification');
        })
      ]);
      expect(await second.merge(intent)).toEqual({
        ok: false,
        reason: 'merge_queue_busy'
      });
    } finally {
      finish.resolve();
    }
    expect((await active).ok).toBe(true);
    expect(await second.merge(intent)).toEqual({
      ok: false,
      reason: 'review_invalidated',
      invalidated: true
    });
  });

  it('leaves the accepted merge in place and escalates instead of reverting after verification fails', async () => {
    const { server, intent } = await openFake({ postMergeVerified: false });
    expect(await new DeliveryMergeExecutor({ mergeClient: server.client }).merge(intent)).toEqual({
      ok: false,
      reason: 'post_merge_verification_failed',
      issue_stays_open: true,
      escalate: true,
      revert_requires_scoped_card: true
    });
    expect(await server.client.getBranchHead()).not.toBe(base);
  });
});

describe('Policy-held D12 proof', () => {
  it.each(['branch_protection_strict', 'merge_queue'] as const)(
    'requires a proof for the current repository, branch, mode, and config under %s',
    async mode => {
      const { server, intent, protectionPolicy } = await openFake({
        mode
      });
      const proof = refusalProof(protectionPolicy);
      const executor = new DeliveryMergeExecutor({
        mergeClient: server.client
      });
      const failure = { ok: false, reason: 'delivery_blocked_d12' };
      const stale: D12RefusalProof[] = [
        { ...proof, repository_id: proof.repository_id + 1 },
        { ...proof, branch: 'other-branch' },
        {
          ...proof,
          protection_mode: mode === 'merge_queue' ? 'branch_protection_strict' : 'merge_queue'
        },
        { ...proof, protection_config_digest: 'a'.repeat(64) }
      ];
      for (const d12RefusalProof of [undefined, ...stale]) {
        expect(await executor.merge({ ...intent, d12RefusalProof })).toEqual(failure);
      }
      expect(await server.client.getBranchHead()).toBe(base);
    }
  );

  it.each([
    { requiredApprovingReviewCount: 0 },
    {
      dismissStaleReviews: false
    }
  ])('does not accept a matching proof if the live config does not enforce approvals: %j', async options => {
    const { server, intent } = await openFake({
      ...options,
      mode: 'merge_queue'
    });
    expect(await new DeliveryMergeExecutor({ mergeClient: server.client }).merge(intent)).toEqual({
      ok: false,
      reason: 'delivery_blocked_d12'
    });
  });
});

describe('fresh remote merge evidence', () => {
  it.each(['failed CI', 'dismissed approval', 'edited approval'] as const)('does not call merge after initially valid evidence changes to %s', async change => {
    const { server, intent, protectionPolicy } = await openFake();
    expect(evaluateMergePreconditions({ ...intent, protectionPolicy }).ok).toBe(true);
    if (change === 'failed CI') {
      server.setCheckRuns(
        head,
        green().map(run => ({ ...run, conclusion: 'failure' }))
      );
    } else {
      const reviews = await server.client.listPrReviews({
        pr_number: intent.pr.pr_number
      });
      const latest = reviews.map(review => ({
        ...review,
        submitted_at: now,
        state: change === 'dismissed approval' ? 'DISMISSED' : 'APPROVED',
        updated_at: change === 'edited approval' ? '2026-01-09T18:30:00Z' : now
      }));
      server.setPrReviews(intent.pr.pr_number, [...reviews, ...latest]);
    }
    let mergeRequests = 0;
    const client = createDeliveryMergeClient({
      ...server.client,
      mergePullRequest(request) {
        mergeRequests++;
        return server.client.mergePullRequest(request);
      }
    });
    expect(await new DeliveryMergeExecutor({ mergeClient: client }).merge(intent)).toEqual({
      ok: false,
      reason: change === 'failed CI' ? 'required_checks_not_green' : 'approver_pr_approval_missing'
    });
    expect(mergeRequests).toBe(0);
  });

  it('marks stale independent review invalidated even when the latest main head still matches', async () => {
    const { server, intent } = await openFake();
    reviewSource(offline, { verdict: 'changes_requested' });
    expect(await new DeliveryMergeExecutor({ mergeClient: server.client }).merge(intent)).toEqual({
      ok: false,
      reason: 'review_invalidated',
      invalidated: true
    });
  });

  it('merges a post-P3 cap proposal with a valid exact cap card', async () => {
    const { server, intent } = await openFake({}, cap);
    const result = value(await new DeliveryMergeExecutor({ mergeClient: server.client }).merge(intent));
    expect(result.merge_sha).not.toBe(base);
    expect(await server.client.getBranchHead()).toBe(result.merge_sha);
  });
});

describe('indeterminate merge outcomes', () => {
  it.each(['mergePullRequest', 'verifyPostMerge'] as const)('escalates when %s throws after the merge is accepted', async method => {
    const { server, intent } = await openFake();
    const client = createDeliveryMergeClient({
      ...server.client,
      async mergePullRequest(request) {
        const result = await server.client.mergePullRequest(request);
        if (method === 'mergePullRequest') {
          throw new Error('synthetic lost merge response');
        }
        return result;
      },
      verifyPostMerge() {
        throw new Error('synthetic verification read failure');
      }
    });
    expect(await new DeliveryMergeExecutor({ mergeClient: client }).merge(intent)).toEqual({
      ok: false,
      reason: method === 'mergePullRequest' ? 'merge_outcome_unverified' : 'post_merge_verification_failed',
      issue_stays_open: true,
      escalate: true,
      revert_requires_scoped_card: true
    });
    expect(await server.client.getBranchHead()).not.toBe(base);
  });
});
