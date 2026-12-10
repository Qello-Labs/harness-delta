import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { HostQuarantineController, initializeQuarantineStateFile } from '../scripts/tool-update/control-plane/containment.mjs';
import { createFakeClock, createFakeGitHubSink, createFakePermit, DeliveryExecutor } from '../scripts/tool-update/control-plane/executors.mjs';
import { type Outcome, type PolicyOptions, PolicyStore } from '../scripts/tool-update/control-plane/policy-store.mjs';
import { type ReviewAttestation, type ReviewBinding } from '../scripts/tool-update/control-plane/principals.mjs';
import { computeScopeDigest, hashRecord, type Lane, type PermitManifest, type TrialNonDollarEnvelope } from '../scripts/tool-update/control-plane/protocol.mjs';
import { expectedMaximumExposureReviewBinding, type MaximumExposureAnalysis } from '../scripts/tool-update/control-plane/trial-exposure.mjs';
import { CredentialedTrialRunner, type CredentialedTrialRunnerOptions, syntheticR2CriteriaDigest } from '../scripts/tool-update/control-plane/trial-runner.mjs';

export const minute = 60_000;
export const treeSha = 'e'.repeat(40);
const briefDigest = hashRecord('synthetic-brief');
const priceDigest = hashRecord('synthetic-price');
const model = 'synthetic-model';
const effort = 'synthetic-effort';
export const principal = 'synthetic-billing';
export const host = '127.0.0.1';
const destination = {
  repository_id: 11,
  issue_id: 12,
  approver_user_id: 13,
  anchor_author_id: 14
};
export const envelope = {
  subscription_account_id: 'user-claude-oauth-primary',
  max_scenarios_per_batch: 2,
  max_wall_ms_per_batch: 20_000,
  max_tokens_per_batch: 100,
  max_batches_per_month: 4
} satisfies TrialNonDollarEnvelope;
export const hash = (text: string) => createHash('sha256').update(text).digest('hex');
export function sentinel(lane: Lane, serial = 1) {
  return `${lane === 'codex' ? 'sk-test-synthetic-' : 'ya29.synthetic-'}nonsecret_fixture_${serial}`;
}

export const worker = String.raw`
const { createHash } = require('node:crypto');
const { request } = require('node:http');
const { realpathSync, symlinkSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const [scenario, model, effort, project] = process.argv.slice(1);
const codex = process.env.OPENAI_API_KEY;
const claude = process.env.HARNESS_DELTA_TRIAL_OAUTH;
if (Boolean(codex) === Boolean(claude) || process.env.P3B_AMBIENT_SENTINEL) process.exit(2);
const config = codex ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR;
const roots = [process.env.HOME, process.env.TMPDIR, config, process.cwd()];
if (new Set(roots).size !== roots.length || roots.some(root => realpathSync(root) !== root)) process.exit(3);
writeFileSync(join(config, 'synthetic-config'), 'fixture only');
const keyHash = createHash('sha256').update(codex || claude).digest('hex');
const proxy = new URL(process.env.HTTPS_PROXY);
if (proxy.hostname !== '127.0.0.1') process.exit(4);
const target = __TARGET__;
const req = request({host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: target});
req.on('error', () => process.exit(5));
req.on('connect', (res, socket) => {
  if (res.statusCode !== 200) { socket.destroy(); process.exit(6); }
  socket.on('error', () => process.exit(7));
  let response = '';
  socket.on('data', chunk => { response += chunk; });
  socket.on('end', () => {
    if (!response.startsWith('HTTP/1.1 204')) process.exit(8);
    if (__MODE__ === 'fail') process.exit(9);
    if (__MODE__ === 'symlink') symlinkSync('missing', join(config, 'unsafe'));
    if (__MODE__ === 'residue') {
      const synthetic = codex || claude;
      if (!/^(?:sk-test-synthetic-|ya29\.synthetic-)nonsecret_fixture_\d+$/.test(synthetic)) process.exit(10);
      writeFileSync(join(process.env.HOME, 'synthetic-residue'), synthetic, { mode: 0o600 });
    }
    if (__MODE__ === 'hold') setInterval(() => {}, 1000);
  });
  socket.write('GET /' + [scenario, model, effort, project, codex ? 'api-key' : 'oauth', keyHash].join('/') +
    ' HTTP/1.1\r\nHost: ' + target + '\r\nConnection: close\r\n\r\n');
});
req.end();
`;

export function good<T extends object>(outcome: Outcome<T>) {
  if (!outcome.ok) throw new Error(outcome.reason);
  return outcome;
}

export const disposers: (() => void | Promise<void>)[] = [];

function openPolicy(options: PolicyOptions) {
  const policy = new PolicyStore(options);
  disposers.push(() => policy.close());
  return policy;
}

function persistedFiles(dir: string) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => readFileSync(join(entry.parentPath, entry.name)));
}

function reviewWriter(dirs: { readonly outside: string; readonly channel: string }, at: () => string) {
  return (binding: ReviewBinding, variant: 'independent' | 'same' | 'forged' = 'independent') => {
    const filePath = join(variant === 'forged' ? dirs.outside : dirs.channel, `${binding.review_claim_id}.json`);
    const review: ReviewAttestation = {
      ...binding,
      schema_version: 1,
      kind: 'review_attestation',
      verdict: 'approve',
      implementer_model_family: 'openai',
      reviewer_model_family: variant === 'same' ? 'openai' : 'anthropic',
      recorded_at: at()
    };
    writeFileSync(filePath, JSON.stringify(review), { mode: 0o600 });
    return filePath;
  };
}

export async function fixture(
  mode: 'success' | 'fail' | 'symlink' | 'residue' | 'hold' = 'success',
  config: {
    readonly storeReviewer?: 'unpinned';
    readonly verifyRunnerTeardown?: CredentialedTrialRunnerOptions['verifyRunnerTeardown'];
  } = {}
) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'p3b-trials-'));
  disposers.push(() => rmSync(dir, { recursive: true, force: true }));
  const reviewChannelDir = join(dir, 'review');
  const workspace = join(dir, 'work');
  const stateFile = join(dir, 'quarantine.json');
  const path = join(dir, 'policy.sqlite');
  mkdirSync(reviewChannelDir, { mode: 0o700 });
  mkdirSync(workspace, { mode: 0o700 });
  initializeQuarantineStateFile(stateFile);
  const reviewerUid = process.getuid?.();
  if (!reviewerUid) {
    throw new Error('Synthetic review must run as a non-root user');
  }
  const seen: string[] = [];
  let notifyRequest: () => void = () => {};
  const requested = new Promise<void>(resolve => {
    notifyRequest = resolve;
  });
  const server = createServer((request, response) => {
    seen.push(request.url ?? '');
    response.writeHead(204).end();
    notifyRequest();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  disposers.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      })
  );
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Missing loopback listener');
  }
  const authority = `${host}:${address.port}`;
  const workerSource = worker.replace('__TARGET__', JSON.stringify(authority)).replaceAll('__MODE__', JSON.stringify(mode));
  const clock = createFakeClock('2026-01-31T23:00:00Z');
  const at = (offset = 0) => new Date(clock.now() + offset).toISOString();
  const sink = createFakeGitHubSink({ clock, destination });
  const policyOptions = {
    path,
    reviewChannelDir,
    ...(config.storeReviewer === 'unpinned' ? {} : { reviewerUid }),
    clock,
    readClient: sink.readClient,
    destination,
    syntheticStoreMarker: 'p2a_isolated_synthetic',
    budgets: {
      total: 50_000_000,
      codex: 50_000_000,
      claude_code: 50_000_000
    }
  } satisfies PolicyOptions;
  const policy = openPolicy(policyOptions);
  const delivery = new DeliveryExecutor({
    policy,
    writeClient: sink.writeClient,
    advanceTime: clock.advanceMs
  });
  const publish = () => good(delivery.publishPending());
  const comment = (...args: Parameters<typeof sink.addComment>) => policy.ingestComment(sink.addComment(...args));
  const quarantineOptions = {
    approverUserId: destination.approver_user_id,
    reviewerUid,
    reviewChannelDir,
    reviewSubject: {
      generation: 1,
      tree_sha: treeSha,
      base_commit: 'd'.repeat(40),
      evidence_digests: [briefDigest]
    },
    stateFile
  };
  const quarantine = new HostQuarantineController(quarantineOptions);
  const options = {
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
    trustedBillingPrincipalIds: new Set([principal]),
    confirmedPriceBasisDigests: new Set([priceDigest]),
    ...(config.verifyRunnerTeardown ? { verifyRunnerTeardown: config.verifyRunnerTeardown } : {})
  };
  let runner: CredentialedTrialRunner | undefined;
  const getRunner = () => (runner ??= new CredentialedTrialRunner(options));
  const launch = () => ({ launchDeadlineMs: clock.now() + 5 * minute });
  const claim = (card: PermitManifest, step_index: number) => ({
    card_id: card.card_id,
    scope_digest: computeScopeDigest(card),
    step_index,
    claimDeadlineMs: clock.now() + 5 * minute
  });
  const register = (card: PermitManifest, text = sentinel(card.product, card.generation)) => {
    const credential = new TextEncoder().encode(text);
    const result = getRunner().registerBatch({
      lane: card.product,
      card_id: card.card_id,
      vendor_project_id: card.collection.trial_project_id,
      credential
    });
    expect(credential.every(byte => byte === 0)).toBe(true);
    return result;
  };
  return {
    reviewChannelDir,
    workspace,
    stateFile,
    seen,
    requested,
    authority,
    clock,
    at,
    policy,
    publish,
    comment,
    mismatchedPolicy: () => openPolicy({ ...policyOptions, reviewerUid: reviewerUid + 1 }),
    quarantineOptions,
    quarantine,
    options,
    get runner() {
      return getRunner();
    },
    reviewFile: reviewWriter({ outside: dir, channel: reviewChannelDir }, at),
    claim,
    launch,
    register,
    files: () => persistedFiles(dir)
  };
}

export type Fixture = Awaited<ReturnType<typeof fixture>>;
interface CardOptions {
  readonly lane?: Lane;
  readonly rounds?: number;
  readonly reserved?: number;
  readonly cardLimit?: number;
  readonly nonDollar?: TrialNonDollarEnvelope | null;
  readonly runnerDigest?: string;
  readonly billingPrincipal?: string;
}

export function draftCard(f: Fixture, input: CardOptions = {}): PermitManifest {
  const lane = input.lane ?? 'codex';
  const usd = input.reserved ?? (lane === 'codex' ? 100 : 0);
  const next = f.policy.lane(lane).active_candidate_id === null ? 1 : f.policy.lane(lane).generation + 1;
  const candidate = {
    candidate_id: `synthetic-${lane}-${next}`,
    source_digest: hashRecord([lane, next]),
    dependencies_digest: hashRecord('deps')
  };
  const { generation } = good(f.policy.supersedeCandidate(lane, candidate));
  good(f.policy.advanceLocal(lane, { kind: 'reconciled' }));
  good(f.policy.advanceLocal(lane, { kind: 'judged', judgment: 'unchanged' }));
  good(f.policy.advanceLocal(lane, { kind: 'local_gates_passed' }));
  f.publish();
  const limits = {
    max_wall_ms: 4000,
    max_tokens: 20,
    max_requests: 2,
    max_usd_micros: 0
  };
  const r3 = Array.from({ length: input.rounds ?? 2 }, (_, index) => ({
    step_index: index + 2,
    kind: 'R3' as const,
    scenario_id: index ? 'cache_repeat' : 'normal',
    count: 1,
    prerequisite_step_index: 1,
    limits: { ...limits, max_usd_micros: usd }
  }));
  const fake = createFakePermit({
    destination,
    lane,
    candidate,
    generation,
    cardId: `trial-${lane}-${generation}`,
    nonce: hashRecord([lane, generation]).slice(0, 24),
    notAfter: f.at(4 * 60 * minute),
    steps: [
      {
        step_index: 0,
        kind: 'B0',
        scenario_id: 'acquire',
        count: 1,
        prerequisite_step_index: null,
        limits
      },
      {
        step_index: 1,
        kind: 'R2',
        scenario_id: 'denied-network',
        count: 1,
        prerequisite_step_index: 0,
        limits
      },
      ...r3
    ]
  });
  return {
    ...fake,
    model,
    effort,
    auth_mode: lane === 'codex' ? 'manual_api_key' : 'oauth_human_task',
    billing_principal_id: input.billingPrincipal ?? (lane === 'codex' ? principal : envelope.subscription_account_id),
    r2_acceptance_criteria_digest: syntheticR2CriteriaDigest,
    pins: {
      ...fake.pins,
      runner_digest: input.runnerDigest ?? hashRecord(f.options.workerSource)
    },
    permitted_endpoints: {
      ...fake.permitted_endpoints,
      r3: [`https://${f.authority}`]
    },
    credentialed_trial: {
      vendor_project_id: fake.collection.trial_project_id,
      card_approved_limit_micros: input.cardLimit ?? usd * r3.length,
      non_dollar_envelope: input.nonDollar !== undefined ? input.nonDollar : lane === 'codex' ? null : envelope,
      steps: r3.map(step => ({
        step_index: step.step_index,
        model,
        effort,
        invocation_count: 1,
        allowed_destinations: [f.authority],
        max_tunnels: 1,
        tunnel_deadline_ms: 3000,
        max_wall_ms: limits.max_wall_ms,
        max_in_flight_at_close: 1,
        max_overlapping_per_tunnel: 1
      }))
    }
  };
}

export function publishCard(f: Fixture, card: PermitManifest) {
  good(f.policy.openCard(card));
  good(f.options.delivery.publishOpenCard(card.card_id));
  expect(f.comment(`/approve ${card.card_id} ${computeScopeDigest(card)} ${card.nonce}`)).toEqual({ ok: true });
  f.publish();
  return card;
}

export function openCard(f: Fixture, input: CardOptions = {}) {
  return publishCard(f, draftCard(f, input));
}

export function exposure(card: PermitManifest, index = 2, unitMicros = 5): MaximumExposureAnalysis {
  const trial = card.credentialed_trial;
  const pin = trial?.steps.find(entry => entry.step_index === index);
  if (!trial || !pin) throw new Error('Missing synthetic R3 pin');
  const { step_index, ...preventive_limits } = pin;
  const paid = card.product === 'codex';
  return {
    schema_version: 1,
    kind: 'maximum_exposure_analysis',
    lane: card.product,
    route_id: card.route,
    card_id: card.card_id,
    step_index,
    scope_digest: computeScopeDigest(card),
    manifest_digest: computeScopeDigest(card),
    preventive_limits,
    preventive_basis: {
      kind: 'route_hard_limits',
      evidence_digest: hashRecord('synthetic-route-limits'),
      max_request_starts_per_slot: 1,
      max_tokens_per_request: 3
    },
    max_requests: 2,
    max_tokens: 6,
    max_exposure_micros: paid ? 2 * Math.ceil((3 * unitMicros) / 2) : 0,
    billing_principal_id: card.billing_principal_id,
    non_dollar_envelope: trial.non_dollar_envelope,
    price_basis_digest: paid ? priceDigest : null,
    price_confirmed: paid,
    enforceable_vendor_limit: paid,
    price_unit: paid ? { micros_per_unit: unitMicros, tokens_per_unit: 2 } : null
  };
}

export function exposureFile(f: Fixture, card: PermitManifest, analysis: unknown, variant?: Parameters<Fixture['reviewFile']>[1]) {
  const binding = expectedMaximumExposureReviewBinding(analysis, {
    treeSha,
    briefDigest,
    baseCommit: card.base_commit,
    generation: card.generation
  });
  return binding ? f.reviewFile(binding, variant) : join(f.reviewChannelDir, 'absent.json');
}

export function witness(card: PermitManifest, scenario: string, serial = card.generation) {
  return `/${[
    scenario,
    model,
    effort,
    card.collection.trial_project_id,
    card.product === 'codex' ? 'api-key' : 'oauth',
    hash(sentinel(card.product, serial))
  ].join('/')}`;
}
