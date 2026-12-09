import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeClock, createFakeGitHubSink, createFakePermit, DeliveryExecutor } from '../scripts/tool-update/control-plane/executors.mjs';
import { type PolicyOptions, PolicyStore } from '../scripts/tool-update/control-plane/policy-store.mjs';

const destination = {
  repository_id: 1,
  issue_id: 2,
  approver_user_id: 3,
  anchor_author_id: 4
};
const candidate = {
  candidate_id: 'synthetic-release',
  source_digest: 'a'.repeat(64),
  dependencies_digest: 'b'.repeat(64)
};
const clock = createFakeClock('2026-01-10T12:00:00Z');
const deadline = clock.now() + 120_000;
let dir: string;
let policy: PolicyStore | undefined;
let options: PolicyOptions;
let sink: ReturnType<typeof createFakeGitHubSink>;

function store() {
  if (!policy) throw new Error('fixture_store_closed');
  return policy;
}
function delivery() {
  return new DeliveryExecutor({
    policy: store(),
    writeClient: sink.writeClient,
    advanceTime: clock.advanceMs
  });
}
function prepareClaim() {
  const p = store();
  expect(p.supersedeCandidate('codex', candidate).ok).toBe(true);
  for (const transition of [
    { kind: 'reconciled' },
    {
      kind: 'judged',
      judgment: 'unchanged'
    },
    { kind: 'local_gates_passed' }
  ] as const) {
    expect(p.advanceLocal('codex', transition).ok).toBe(true);
  }
  expect(delivery().publishPending().ok).toBe(true);
  const card = createFakePermit({
    destination,
    lane: 'codex',
    candidate,
    notAfter: new Date(deadline).toISOString(),
    steps: [
      {
        step_index: 0,
        kind: 'B0',
        count: 1,
        scenario_id: 'fixture',
        prerequisite_step_index: null,
        limits: {
          max_requests: 1,
          max_tokens: 0,
          max_wall_ms: 1000,
          max_usd_micros: 1
        }
      }
    ]
  });
  const opened = p.openCard(card);
  if (!opened.ok) throw new Error(opened.reason);
  expect(delivery().publishPending().ok).toBe(true);
  expect(p.ingestComment(sink.addComment(`/approve ${card.card_id} ${opened.scope_digest} ${card.nonce}`))).toEqual({ ok: true });
  expect(delivery().publishPending().ok).toBe(true);
  return {
    card_id: card.card_id,
    scope_digest: opened.scope_digest,
    step_index: 0,
    claimDeadlineMs: deadline
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'p2a-anchors-'));
  sink = createFakeGitHubSink({ clock, destination });
  options = {
    path: join(dir, 'synthetic.sqlite'),
    syntheticStoreMarker: 'p2a_isolated_synthetic',
    clock,
    readClient: sink.readClient,
    destination,
    budgets: { total: 10, codex: 5, claude_code: 5 }
  };
  policy = new PolicyStore(options);
});
afterEach(() => {
  policy?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('synthetic authority anchors', () => {
  it.each([
    ['before publication', { failBeforePublish: true }, 'synthetic_crash_before_publish', 0],
    ['after publication before acknowledgement', { failAfterPublishBeforeAck: true }, 'synthetic_crash_before_anchor_ack', 1]
  ] as const)('recovers a committed claim %s without duplicating the anchor', (_, faults, error, published) => {
    const request = prepareClaim();
    const count = sink.anchors().length;
    const claim = store().createClaim(request);
    if (!claim.ok) throw new Error(claim.reason);
    expect(() => delivery().publishPending(faults)).toThrow(error);
    expect(sink.anchors()).toHaveLength(count + published);
    expect(store().pendingAnchors()).toHaveLength(1);
    store().close();
    policy = new PolicyStore(options);
    sink.setAnchorDelivery({ duplicate: true, reverse: true });
    expect(delivery().publishPending()).toEqual({ ok: true });
    expect(delivery().publishPending()).toEqual({ ok: true });
    expect(sink.anchors()).toHaveLength(count + 1);
    expect(store().anchorReceipts()).toHaveLength(count + 1);
    expect(store().pendingAnchors()).toEqual([]);
    expect(store().claim(claim.claim_id)?.state).toBe('claimed');
  });

  it('escalates both lanes when an unacknowledged published claim survived a database rollback', () => {
    const request = prepareClaim();
    const backup = join(dir, 'synthetic-copy.sqlite');
    store().close();
    policy = undefined;
    copyFileSync(options.path, backup);
    policy = new PolicyStore(options);
    expect(store().createClaim(request).ok).toBe(true);
    expect(() => delivery().publishPending({ failAfterPublishBeforeAck: true })).toThrow('synthetic_crash_before_anchor_ack');
    store().close();
    policy = undefined;
    copyFileSync(backup, options.path);
    policy = new PolicyStore(options);
    expect(store().reconcileAnchors()).toEqual({
      ok: false,
      reason: 'anchor_rollback',
      escalate: true
    });
    expect(['codex', 'claude_code'].map(lane => store().lane(lane === 'codex' ? 'codex' : 'claude_code').state)).toEqual(['escalated', 'escalated']);
    expect(store().createClaim(request)).toEqual({
      ok: false,
      reason: 'anchor_rollback'
    });
  });

  it('ignores an unpinned author, blocks pending authority, and stops both lanes on pinned divergence', () => {
    const request = prepareClaim();
    expect(
      store().supersedeCandidate('claude_code', {
        ...candidate,
        candidate_id: 'other-release'
      }).ok
    ).toBe(true);
    const pending = store().pendingAnchors()[0];
    if (!pending) throw new Error('missing_pending_anchor');
    const { lane, seq, idempotency_key, head_digest } = pending;
    sink.injectAnchor({
      lane,
      seq,
      idempotency_key,
      head_digest,
      anchor_author_id: 999
    });
    expect(store().createClaim(request)).toEqual({
      ok: false,
      reason: 'anchor_pending'
    });
    sink.injectAnchor({
      lane,
      seq,
      idempotency_key,
      head_digest: 'f'.repeat(64),
      anchor_author_id: destination.anchor_author_id
    });
    expect(store().reconcileAnchors()).toEqual({
      ok: false,
      reason: 'anchor_divergence',
      escalate: true
    });
    expect(store().lane('codex').state).toBe('escalated');
    expect(store().lane('claude_code').state).toBe('escalated');
  });
});

describe('synthetic database integrity', () => {
  it('detects local log corruption even when the remote history is intact', () => {
    prepareClaim();
    const corrupt = new Database(options.path);
    try {
      expect(() => corrupt.exec("UPDATE events SET payload_json = '{}' WHERE seq = 1")).toThrow('append_only_event_log');
      expect(() => corrupt.exec('DELETE FROM events WHERE seq = 1')).toThrow('append_only_event_log');
      corrupt.exec("DROP TRIGGER events_no_update; UPDATE events SET payload_json = '{}' WHERE seq = 1");
    } finally {
      corrupt.close();
    }
    expect(store().reconcileAnchors()).toMatchObject({
      ok: false,
      reason: 'local_log_loss',
      escalate: true
    });
  });

  it('opens the isolated database in WAL mode', () => {
    const reader = new Database(options.path, { readonly: true });
    try {
      expect(reader.pragma('journal_mode', { simple: true })).toBe('wal');
    } finally {
      reader.close();
    }
  });

  it('refuses the simulated operational store and symlink aliases without modifying it', () => {
    const operational = join(dir, 'operational.sqlite');
    const alias = join(dir, 'alias.sqlite');
    writeFileSync(operational, 'synthetic sentinel');
    symlinkSync(operational, alias);
    expect(
      () =>
        new PolicyStore({
          ...options,
          path: operational,
          operationalStorePath: operational
        })
    ).toThrow('operational_store_overlap');
    expect(() => new PolicyStore({ ...options, path: alias })).toThrow('unsafe_local_path');
    expect(() => new PolicyStore({ ...options, path: operational })).toThrow('synthetic_store_header_required');
    expect(readFileSync(operational, 'utf8')).toBe('synthetic sentinel');
    expect(existsSync(`${operational}-wal`)).toBe(false);
  });
});
