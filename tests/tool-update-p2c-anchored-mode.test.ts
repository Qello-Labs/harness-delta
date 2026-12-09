import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { copyFile, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runToolUpdateCommand } from '../scripts/tool-update-command.mjs';
import {
  type AnchorOptions,
  type EventAnchor,
  parseEventAnchorComment,
  renderEventAnchorBytes,
  syncAnchors,
  transitionToAnchoredMode,
  verifyAnchoredEventLog
} from '../scripts/tool-update/anchored-ops.mjs';
import { type EventInput, verifyLocalEventLog, withLocalEventLog } from '../scripts/tool-update/event-log.mjs';
import { fixture } from './tool-update-discovery-fixture.js';

const destination = {
  schema_version: 1 as const,
  repository_owner: 'fixture-owner',
  repository_name: 'fixture-ops',
  repository_id: 123,
  issue_number: 7,
  issue_id: 456,
  approver_user_id: 12,
  approver_login: 'fixture-approver',
  anchor_author_id: 789
};
const repoName = `${destination.repository_owner}/${destination.repository_name}`;
const repoPath = `/repos/${repoName}`;
const issuePath = `${repoPath}/issues/${destination.issue_number}`;
const commentsPath = `${issuePath}/comments`;
const repo = {
  full_name: repoName,
  id: destination.repository_id,
  private: true,
  visibility: 'private',
  archived: false
};
const issue = {
  id: destination.issue_id,
  number: destination.issue_number,
  state: 'open'
};
const time = '2026-12-09T03:04:05.000Z';
const nextDay = '2026-12-10T03:04:05.000Z';
const readToken = 'fixture-read-not-a-credential';
const writeToken = 'fixture-write-not-a-credential';
const date = new Date(time).toUTCString();
const hash = (hex: string) => hex.repeat(64);
const anchor: EventAnchor = {
  lane: 'codex',
  seq: 1,
  head_digest: hash('a'),
  idempotency_key: hash('b')
};
const fail = (status: string) => ({ exitCode: 2, output: { status } });

type Comment = {
  id: number;
  body: string;
  user: { id: number; type: string };
  created_at: string;
  updated_at: string;
  lastEditedAt?: unknown;
  last_edited_at?: unknown;
};

function github() {
  const comments: Comment[] = [];
  const posts: string[] = [];
  const violations: string[] = [];
  let id = 1000;
  const state = {
    repo: { ...repo },
    issue: { ...issue } as object,
    date: date as string | null,
    link: null as string | null
  };
  function add(body: string, patch: Partial<Comment> = {}) {
    comments.push({
      body,
      id: id++,
      user: { id: destination.anchor_author_id, type: 'Bot' },
      created_at: time,
      updated_at: time,
      ...patch
    });
  }
  const respond: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method;
    const headers = new Headers(init?.headers);
    expect(url.origin).toBe('https://api.github.com');
    expect(init?.redirect).toBe('manual');
    const responseHeaders = new Headers();
    if (state.date !== null) responseHeaders.set('date', state.date);
    if (method === 'POST') {
      expect(headers.get('authorization')).toBe(`Bearer ${writeToken}`);
      expect(url.pathname + url.search).toBe(commentsPath);
      if (typeof init?.body !== 'string') {
        throw new Error('missing fixture body');
      }
      const payload = JSON.parse(init.body) as { body: string };
      expect(Object.keys(payload)).toEqual(['body']);
      expect(parseEventAnchorComment(payload.body)).not.toBeNull();
      posts.push(payload.body);
      add(payload.body);
      return Promise.resolve(
        Response.json(
          { id: -1, body: 'untrusted post response' },
          {
            status: 201
          }
        )
      );
    }
    expect(method).toBe('GET');
    expect(headers.get('authorization')).toBe(`Bearer ${readToken}`);
    expect(init?.body).toBeUndefined();
    if (url.pathname === repoPath) {
      return Promise.resolve(Response.json(state.repo, { headers: responseHeaders }));
    }
    if (url.pathname === issuePath) {
      return Promise.resolve(Response.json(state.issue, { headers: responseHeaders }));
    }
    if (url.pathname === commentsPath) {
      if (state.link && !url.searchParams.has('page')) {
        responseHeaders.set('link', state.link);
      }
      return Promise.resolve(Response.json(comments, { headers: responseHeaders }));
    }
    throw new Error('unexpected synthetic request');
  };
  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    try {
      return respond(input, init);
    } catch (error) {
      violations.push(error instanceof Error ? error.message : 'unknown request violation');
      throw error;
    }
  });
  return { fetchImpl, comments, posts, state, add, violations };
}

function upstreamDiscovery() {
  const discovery = fixture();
  const fetchImpl: typeof fetch = (input, init) => discovery.fetchImpl(input instanceof Request ? input.url : input.toString(), init);
  return { fetchImpl, calls: discovery.calls };
}

let root: string;
let paths: { stateDb: string; anchorFile: string };
let destinationPath: string;
let remote: ReturnType<typeof github>;
const inputs = () => ({ ...paths, destination });
const stateFlags = () => ['--state-db', paths.stateDb];
const localFlags = () => [...stateFlags(), '--anchor-file', paths.anchorFile];
const pinnedFlags = () => [...stateFlags(), '--destination', destinationPath];
const opts = (): AnchorOptions => ({
  fetchImpl: remote.fetchImpl,
  readToken,
  writeToken,
  now: () => time
});
const schedule = (product = 'codex') => ['scheduled-discover', '--product', product, '--out', join(root, 'records'), ...stateFlags()];
const transition = async () => await transitionToAnchoredMode(inputs(), opts());
const sync = async () => await syncAnchors(inputs(), opts());

beforeEach(async () => {
  root = await mkdtemp(join(realpathSync(tmpdir()), 'p2c-anchors-'));
  paths = {
    stateDb: join(root, 'db', 'events.sqlite'),
    anchorFile: join(root, 'anchor', 'events.jsonl')
  };
  destinationPath = join(root, 'destination.json');
  await writeFile(destinationPath, JSON.stringify(destination));
  remote = github();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
  expect(remote.violations).toEqual([]);
});

function localEvent(lane: EventInput['lane']): EventInput {
  return {
    lane,
    event_kind: 'candidate_detected',
    period_key: time.slice(0, 10),
    occurred_at: time,
    candidate_id: hash('a'),
    observation_id: hash('b'),
    result_status: 'metadata_reconciled'
  };
}

const empty = async () => await withLocalEventLog(paths, () => undefined);
const useDb = <T>(inspect: (db: Database.Database) => T): T => {
  const db = new Database(paths.stateDb, { fileMustExist: true });
  try {
    return inspect(db);
  } finally {
    db.close();
  }
};
const rows = <T>(sql: string) => useDb(db => db.prepare<[], T>(sql).all());
const stopReason = () => rows<{ stopped_reason: string | null }>('SELECT stopped_reason FROM store_meta');

test.each([false, true])('preserves historical event rows and anchors both transition events (populated: %s)', async populated => {
  const previous = await withLocalEventLog(paths, log => (populated ? [log.append(localEvent('claude_code')), log.append(localEvent('codex'))] : []));
  const result = await transition();
  expect(result).toMatchObject({
    status: 'anchored_transition_complete',
    anchors_published: 2,
    anchors_acknowledged: 2,
    pending_count: 0
  });
  expect(result.lanes.codex.seq).toBe(populated ? 2 : 1);
  expect(result.lanes.claude_code.seq).toBe(populated ? 2 : 1);
  expect(rows("SELECT * FROM events WHERE event_kind != 'anchoring_transitioned' ORDER BY lane, seq")).toEqual(previous);
  for (const [i, lane] of (['claude_code', 'codex'] as const).entries()) {
    const linked = rows<{ prev_hash: string }>(`SELECT prev_hash FROM events WHERE lane = '${lane}' AND event_kind = 'anchoring_transitioned'`);
    expect(linked).toEqual([
      {
        prev_hash: previous[i]?.event_hash ?? hash('0')
      }
    ]);
    const published = parseEventAnchorComment(remote.posts[i]);
    const head = result.lanes[lane];
    const canonical = `{"head_digest":"${head.head_hash}","issue_id":456,"kind":"event_anchor","lane":"${lane}","repository_id":123,"seq":${head.seq}}\n`;
    expect(published).toEqual({
      lane,
      seq: head.seq,
      head_digest: head.head_hash,
      idempotency_key: createHash('sha256').update(canonical).digest('hex')
    });
  }
  expect(useDb(db => db.pragma('journal_mode', { simple: true }))).toBe('wal');
  expect(useDb(db => db.pragma('foreign_key_check'))).toEqual([]);
});

test('rejects local/anchored mode confusion and makes anchor metadata immutable in SQLite', async () => {
  await empty();
  expect(await runToolUpdateCommand(['verify-event-log', ...pinnedFlags()], opts())).toEqual(fail('anchor_integrity_failed'));
  expect(await runToolUpdateCommand(schedule(), { fetchImpl: remote.fetchImpl })).toEqual(fail('invalid_arguments'));
  expect(remote.fetchImpl).not.toHaveBeenCalled();
  await transition();
  expect(await runToolUpdateCommand(['verify-event-log', ...localFlags()], opts())).toEqual(fail('anchor_integrity_failed'));
  expect(await runToolUpdateCommand(['transition-to-anchored', ...localFlags(), '--destination', destinationPath], opts())).toEqual(fail('already_anchored'));
  useDb(db => {
    for (const sql of [
      "UPDATE store_meta SET anchoring_mode = 'local'",
      "UPDATE store_meta SET destination_digest = 'other'",
      'UPDATE store_meta SET anchor_author_id = 12',
      'DELETE FROM store_meta',
      "INSERT OR REPLACE INTO store_meta VALUES (2, 'anchored', 1, 2, 3, 'other', '2000-01-01', NULL)"
    ]) {
      expect(() => db.exec(sql)).toThrow('immutable_anchor_binding');
    }
    expect(() => db.exec('UPDATE events SET seq = 2')).toThrow('append_only_event_log');
    expect(() => db.exec('DELETE FROM events')).toThrow('append_only_event_log');
  });
  expect(remote.posts).toHaveLength(2);
});

async function expectSealedLocalCommandsToRefuse() {
  const upstream = upstreamDiscovery();
  const before = await readFile(paths.stateDb);
  const anchors = await readFile(paths.anchorFile);
  const options = { fetchImpl: upstream.fetchImpl, now: () => nextDay };
  expect(await runToolUpdateCommand([...schedule(), '--anchor-file', paths.anchorFile], options)).toEqual(fail('anchor_integrity_failed'));
  expect(await runToolUpdateCommand(['verify-event-log', ...localFlags()], options)).toEqual(fail('anchor_integrity_failed'));
  expect(upstream.calls).toEqual([]);
  expect(await readFile(paths.stateDb)).toEqual(before);
  expect(await readFile(paths.anchorFile)).toEqual(anchors);
  expect(await readdir(dirname(paths.stateDb))).toEqual(['events.sqlite']);
  expect(await readdir(root)).not.toContain('records');
}

test('restoring only the pre-transition DB cannot restart local discovery against the sealed anchor file', async () => {
  await withLocalEventLog(paths, log => log.append(localEvent('codex')));
  const backup = join(root, 'before-transition.sqlite');
  await copyFile(paths.stateDb, backup);
  await transition();
  await copyFile(backup, paths.stateDb);

  await expectSealedLocalCommandsToRefuse();
});

test('retries an interrupted seal-to-upgrade transition only for the same pin without appending a second seal', async () => {
  await empty();
  const before = await readFile(paths.stateDb);
  const args = ['transition-to-anchored', ...localFlags(), '--destination', destinationPath];
  expect(
    await runToolUpdateCommand(args, {
      ...opts(),
      failAfterSealBeforeUpgrade: true
    })
  ).toEqual(fail('delivery_failed'));
  expect(await readFile(paths.stateDb)).toEqual(before);
  expect(remote.posts).toEqual([]);
  const seal = await readFile(paths.anchorFile, 'utf8');
  const destinationDigest = createHash('sha256').update('{"anchor_author_id":789,"issue_id":456,"repository_id":123}\n').digest('hex');
  expect(seal).toBe(`{"destination_digest":"${destinationDigest}","kind":"anchoring_transitioned","schema_version":1,"sealed_at":"${time}"}\n`);
  expect((await stat(paths.anchorFile)).mode & 0o777).toBe(0o600);
  await expectSealedLocalCommandsToRefuse();
  const calls = remote.fetchImpl.mock.calls.length;
  await expect(
    transitionToAnchoredMode(
      {
        ...inputs(),
        destination: { ...destination, issue_id: 457 }
      },
      opts()
    )
  ).rejects.toThrow('anchor_integrity_failed');
  expect(remote.fetchImpl).toHaveBeenCalledTimes(calls);
  expect(await readFile(paths.stateDb)).toEqual(before);

  expect(await runToolUpdateCommand(args, opts())).toMatchObject({
    exitCode: 0,
    output: {
      status: 'anchored_transition_complete',
      anchors_acknowledged: 2
    }
  });
  expect(remote.posts).toHaveLength(2);
  expect(await readFile(paths.anchorFile, 'utf8')).toBe(seal);
});

const invalidSealHistory = {
  'duplicate seal': (history: string, seal: string) => history + seal + seal,
  'nonterminal seal': (history: string, seal: string) => seal + history,
  'malformed seal': (history: string, seal: string) => history + seal.replace('"schema_version":1', '"schema_version":2'),
  'partial seal': (history: string, seal: string) => history + seal.slice(0, -2),
  'noncanonical seal': (history: string, seal: string) => history + ' ' + seal,
  'missing pre-seal history': (_history: string, seal: string) => seal
};

test.each(Object.entries(invalidSealHistory))('refuses to resume with %s before any remote request', async (_case, damage) => {
  await withLocalEventLog(paths, log => log.append(localEvent('codex')));
  const before = await readFile(paths.stateDb);
  const history = await readFile(paths.anchorFile, 'utf8');
  await expect(
    transitionToAnchoredMode(inputs(), {
      ...opts(),
      failAfterSealBeforeUpgrade: true
    })
  ).rejects.toThrow('delivery_failed');
  const sealed = await readFile(paths.anchorFile, 'utf8');
  expect(sealed.startsWith(history)).toBe(true);
  const altered = damage(history, sealed.slice(history.length));
  await writeFile(paths.anchorFile, altered);
  remote.fetchImpl.mockClear();

  await expect(transition()).rejects.toThrow('anchor_integrity_failed');
  expect(remote.fetchImpl).not.toHaveBeenCalled();
  expect(await readFile(paths.stateDb)).toEqual(before);
  expect(await readFile(paths.anchorFile, 'utf8')).toBe(altered);
  await expectSealedLocalCommandsToRefuse();
});

test.each([
  ['failBeforePublish', 0],
  ['failAfterPublishBeforeAck', 1]
] as const)('recovers %s across database reopen without duplicate remote comments', async (fault, posted) => {
  await empty();
  await expect(transitionToAnchoredMode(inputs(), { ...opts(), [fault]: true })).rejects.toThrow('delivery_failed');
  expect(remote.posts).toHaveLength(posted);
  expect(rows('SELECT seq FROM pending_anchors')).toEqual([
    { seq: 1 },
    {
      seq: 1
    }
  ]);
  expect(rows('SELECT * FROM anchor_receipts')).toEqual([]);
  expect(await sync()).toMatchObject({
    anchors_published: 2 - posted,
    anchors_acknowledged: 2,
    pending_count: 0
  });
  expect(await sync()).toMatchObject({
    anchors_published: 0,
    anchors_acknowledged: 2,
    pending_count: 0
  });
  expect(remote.posts).toHaveLength(2);
});

test('ignores forged, human-authored, and edited anchors while deduplicating repeated pinned pages', async () => {
  await empty();
  const forged = renderEventAnchorBytes({ ...anchor, seq: 999 });
  remote.add(forged, { user: { id: 123, type: 'Bot' } });
  remote.add(forged, {
    user: { id: destination.anchor_author_id, type: 'User' }
  });
  remote.add(forged, { updated_at: nextDay });
  remote.add(forged, { lastEditedAt: null });
  remote.add(forged, { last_edited_at: null });
  remote.add(`${forged}\n`);
  remote.state.link = `<https://api.github.com/repositories/123/issues/7/comments?per_page=100&page=2>; rel="next"`;
  await transition();
  remote.comments.reverse();
  expect(await sync()).toMatchObject({
    anchors_published: 0,
    anchors_acknowledged: 2
  });
  expect(remote.posts).toHaveLength(2);
});

test.each(['anchor_divergence', 'acknowledged_anchor_missing', 'anchor_rollback'] as const)(
  'read-only verify reports %s without writes; sync persists the stop for both discovery lanes',
  async code => {
    await empty();
    await transition();
    if (code === 'anchor_divergence') {
      remote.add(renderEventAnchorBytes(anchor));
    } else if (code === 'acknowledged_anchor_missing') {
      remote.comments.shift();
    } else {
      const backup = join(root, 'before-discovery.sqlite');
      await copyFile(paths.stateDb, backup);
      expect(
        (
          await runToolUpdateCommand(schedule(), {
            fetchImpl: upstreamDiscovery().fetchImpl,
            now: () => time
          })
        ).exitCode
      ).toBe(0);
      await sync();
      await copyFile(backup, paths.stateDb);
    }
    const existing = remote.posts.length;
    expect(await runToolUpdateCommand(['verify-event-log', ...pinnedFlags()], opts())).toEqual(fail(code));
    expect(stopReason()).toEqual([{ stopped_reason: null }]);
    expect(await runToolUpdateCommand(['sync-anchors', ...pinnedFlags()], opts())).toEqual(fail(code));
    expect(stopReason()).toEqual([{ stopped_reason: code }]);
    expect(() => useDb(db => db.exec('UPDATE store_meta SET stopped_reason = NULL'))).toThrow('immutable_anchor_stop');
    const never = vi.fn<typeof fetch>();
    for (const lane of ['codex', 'claude_code']) {
      expect(
        await runToolUpdateCommand(schedule(lane), {
          fetchImpl: never
        })
      ).toEqual(fail('anchor_integrity_failed'));
    }
    expect(never).not.toHaveBeenCalled();
    expect(remote.posts).toHaveLength(existing);
    expect(await runToolUpdateCommand(['sync-anchors', ...pinnedFlags()], opts())).toEqual(fail(code));
  }
);

test.each([
  ['public', { private: false }, {}, date, 'destination_not_private'],
  ['internal', { visibility: 'internal' }, {}, date, 'destination_not_private'],
  ['archived', { archived: true }, {}, date, 'destination_drift'],
  ['wrong repo', { id: 88 }, {}, date, 'destination_drift'],
  ['case-drifted name', { full_name: repoName.toUpperCase() }, {}, date, 'destination_drift'],
  ['wrong issue', {}, { id: 2 }, date, 'destination_drift'],
  ['closed issue', {}, { state: 'closed' }, date, 'destination_drift'],
  ['pull request', {}, { pull_request: {} }, date, 'destination_drift'],
  ['skewed date', {}, {}, new Date(Date.parse(time) + 61_000).toUTCString(), 'clock_skew_exceeded'],
  ['invalid date', {}, {}, 'bogus', 'delivery_failed'],
  ['absent date', {}, {}, null, 'delivery_failed']
] as const)('refuses a %s without changing the local DB or publishing', async (_case, repoPatch, issuePatch, header, status) => {
  await empty();
  const before = await readFile(paths.stateDb);
  remote.state.repo = { ...repo, ...repoPatch };
  remote.state.issue = { ...issue, ...issuePatch };
  remote.state.date = header;
  await expect(transition()).rejects.toThrow(status);
  expect(await readFile(paths.stateDb)).toEqual(before);
  expect(verifyLocalEventLog(paths).codex.seq).toBe(0);
  expect(remote.posts).toEqual([]);
});

test('refuses transition when a valid pinned remote anchor is ahead of the local store', async () => {
  await empty();
  const before = await readFile(paths.stateDb);
  remote.add(renderEventAnchorBytes(anchor));
  await expect(transition()).rejects.toThrow('anchor_rollback');
  expect(await readFile(paths.stateDb)).toEqual(before);
  expect(remote.posts).toEqual([]);
});

test('rejects equal read and write credentials before sealing the local anchor or changing SQLite', async () => {
  await empty();
  const before = await readFile(paths.stateDb);

  const result = await runToolUpdateCommand(['transition-to-anchored', ...localFlags(), '--destination', destinationPath], {
    ...opts(),
    writeToken: readToken
  });
  expect(result).toEqual(fail('auth_token_invalid'));
  expect(await readFile(paths.stateDb)).toEqual(before);
  expect(await readdir(root)).not.toContain('anchor');
  expect(remote.posts).toEqual([]);
  expect(verifyLocalEventLog(paths).codex.seq).toBe(0);
});

test('does not follow pagination beyond the pinned issue, including when a next link names another origin', async () => {
  await empty();
  remote.state.link = '<https://example.invalid/repos/fixture-owner/fixture-ops/issues/7/comments?page=2>; rel="next"';
  await expect(transition()).rejects.toThrow('delivery_failed');
  expect(remote.fetchImpl).toHaveBeenCalledTimes(3);
  expect(remote.posts).toEqual([]);
  expect(verifyLocalEventLog(paths).codex.seq).toBe(0);
});

test('rejects unsafe byte projections and write token echoes without posting', async () => {
  expect(renderEventAnchorBytes(anchor)).toBe(`[event anchor] lane codex | seq 1 | head ${hash('a')} | key ${hash('b')}`);
  const valid = renderEventAnchorBytes(anchor);
  for (const invalid of [`${valid}\n`, `${valid} é`, valid.replace('seq 1', 'seq 01'), valid.replace('seq 1', 'seq 9999999999999999')]) {
    expect(parseEventAnchorComment(invalid)).toBeNull();
  }
  expect(() => renderEventAnchorBytes({ ...anchor, head_digest: 'BOGUS' })).toThrow('projection_rejected');
  await empty();
  await expect(
    transitionToAnchoredMode(inputs(), {
      ...opts(),
      writeToken: 'claude_code'
    })
  ).rejects.toThrow('projection_rejected');
  expect(remote.posts).toEqual([]);
  expect(rows('SELECT seq FROM pending_anchors')).toEqual([
    { seq: 1 },
    {
      seq: 1
    }
  ]);
});

test('never uses fallback credentials or reads the write token during verification; only a secret flag leaves the reader', async () => {
  await empty();
  await transition();
  remote.fetchImpl.mockClear();
  vi.stubEnv('HARNESS_DELTA_OPS_READ_TOKEN', undefined);
  vi.stubEnv('GITHUB_TOKEN', readToken);
  vi.stubEnv('HARNESS_DELTA_GITHUB_TOKEN', readToken);
  vi.stubEnv('HARNESS_DELTA_OPS_GITHUB_TOKEN', readToken);
  await expect(verifyAnchoredEventLog(inputs(), { fetchImpl: remote.fetchImpl })).rejects.toThrow('auth_token_invalid');
  expect(remote.fetchImpl).not.toHaveBeenCalled();
  const text = 'github_pat_synthetic-do-not-echo';
  remote.add(text);
  vi.stubEnv('HARNESS_DELTA_OPS_READ_TOKEN', readToken);
  const options = {
    fetchImpl: remote.fetchImpl,
    now: () => time,
    get writeToken(): never {
      throw new Error('write token was accessed');
    }
  };
  const result = await runToolUpdateCommand(['verify-event-log', ...pinnedFlags()], options);
  expect(result).toMatchObject({
    exitCode: 0,
    output: { secret_incident_detected: true, acknowledged_count: 2 }
  });
  expect(JSON.stringify(result)).not.toContain(text);
  expect(remote.fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET', 'GET']);
  expect(remote.posts).toHaveLength(2);
});

test('gates both discovery lanes until sync, preserves same-day quota, and verifies without local write artifacts', async () => {
  await withLocalEventLog(paths, log => log.append(localEvent('claude_code')));
  await transition();
  const anchorFile = await readFile(paths.anchorFile);
  const upstream = upstreamDiscovery();
  const options = { fetchImpl: upstream.fetchImpl, now: () => time };
  expect(await runToolUpdateCommand(schedule('claude_code'), options)).toEqual(fail('quota_exceeded'));
  expect(upstream.calls).toEqual([]);
  const first = await runToolUpdateCommand([...schedule(), '--anchor-file', paths.anchorFile], options);
  expect(first).toMatchObject({
    exitCode: 0,
    output: { seq: 2, event_kind: 'candidate_detected' }
  });
  expect(rows('SELECT lane,seq FROM pending_anchors')).toEqual([
    {
      lane: 'codex',
      seq: 2
    }
  ]);
  expect(await readFile(paths.anchorFile)).toEqual(anchorFile);
  const never = vi.fn<typeof fetch>();
  expect(
    await runToolUpdateCommand(schedule('claude_code'), {
      fetchImpl: never
    })
  ).toEqual(fail('anchor_pending'));
  expect(never).not.toHaveBeenCalled();
  expect(remote.posts).toHaveLength(2);
  expect(await sync()).toMatchObject({
    pending_count: 0,
    anchors_acknowledged: 3,
    anchors_published: 1
  });
  expect(
    await runToolUpdateCommand(schedule(), {
      ...options,
      now: () => nextDay
    })
  ).toMatchObject({ exitCode: 0, output: { seq: 3 } });
  const before = await readFile(paths.stateDb);
  expect(await readdir(dirname(paths.stateDb))).toEqual(['events.sqlite']);
  expect(await verifyAnchoredEventLog(inputs(), opts())).toMatchObject({
    pending_count: 1,
    acknowledged_count: 3,
    lanes: { codex: { seq: 3 } }
  });
  expect(await readdir(dirname(paths.stateDb))).toEqual(['events.sqlite']);
  expect(await readFile(paths.stateDb)).toEqual(before);
});

test('fails closed when an event loses its pending anchor row', async () => {
  await empty();
  await expect(
    transitionToAnchoredMode(inputs(), {
      ...opts(),
      failBeforePublish: true
    })
  ).rejects.toThrow('delivery_failed');
  useDb(db => db.exec("DELETE FROM pending_anchors WHERE lane = 'codex'"));
  remote.fetchImpl.mockClear();
  expect(await runToolUpdateCommand(schedule(), opts())).toEqual(fail('anchor_integrity_failed'));
  expect(await runToolUpdateCommand(['sync-anchors', ...pinnedFlags()], opts())).toEqual(fail('anchor_integrity_failed'));
  expect(await runToolUpdateCommand(['verify-event-log', ...pinnedFlags()], opts())).toEqual(fail('anchor_integrity_failed'));
  expect(remote.fetchImpl).not.toHaveBeenCalled();
});

test('does not append a discovery event when its pending-anchor insert aborts', async () => {
  await empty();
  await transition();
  useDb(db =>
    db.exec(`CREATE TRIGGER fixture_fault BEFORE INSERT ON pending_anchors
		BEGIN SELECT RAISE(ABORT, 'synthetic insert fault'); END`)
  );

  const result = await runToolUpdateCommand(schedule(), {
    fetchImpl: upstreamDiscovery().fetchImpl,
    now: () => time
  });
  expect(result).toEqual(fail('internal_error'));
  expect(rows('SELECT lane, seq FROM events ORDER BY lane')).toEqual([
    {
      lane: 'claude_code',
      seq: 1
    },
    { lane: 'codex', seq: 1 }
  ]);
  expect(rows('SELECT lane, seq FROM pending_anchors')).toEqual([]);
});

test('rejects a supplied destination whose author differs from the immutable pin before any GitHub request', async () => {
  await empty();
  await transition();
  remote.fetchImpl.mockClear();
  const repinned = {
    ...inputs(),
    destination: { ...destination, anchor_author_id: 42 }
  };
  await expect(syncAnchors(repinned, opts())).rejects.toThrow('destination_drift');
  await expect(verifyAnchoredEventLog(repinned, opts())).rejects.toThrow('destination_drift');
  expect(remote.fetchImpl).not.toHaveBeenCalled();
  expect(stopReason()).toEqual([{ stopped_reason: null }]);
});

test('refuses a missing local source or overlapping anchor directory before any GitHub request', async () => {
  await expect(transition()).rejects.toThrow('anchor_integrity_failed');
  await empty();
  await expect(
    transitionToAnchoredMode(
      {
        ...inputs(),
        anchorFile: join(root, 'overlaps.jsonl')
      },
      opts()
    )
  ).rejects.toThrow('unsafe_output');
  expect(remote.fetchImpl).not.toHaveBeenCalled();
  expect(verifyLocalEventLog(paths).codex.seq).toBe(0);
});

function cliFixture(initial: readonly Comment[], skew: number) {
  return `const { repo, issue, repoPath, issuePath, commentsPath, readToken, writeToken, anchorAuthor, initial, skew } = ${JSON.stringify({
    repo,
    issue,
    repoPath,
    issuePath,
    commentsPath,
    readToken,
    writeToken,
    anchorAuthor: destination.anchor_author_id,
    initial,
    skew
  })};
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== 'https://api.github.com' || init.redirect !== 'manual') throw Error('unexpected fixture origin');
    const headers = { date: new Date(Date.now() + skew).toUTCString() };
    const auth = new Headers(init.headers).get('authorization');
    if (init.method === 'GET' && auth === 'Bearer ' + readToken) {
      if (url.pathname === repoPath) return Response.json(repo, { headers });
      if (url.pathname === issuePath) return Response.json(issue, { headers });
      if (url.pathname === commentsPath) return Response.json(initial, { headers });
    }
    if (init.method === 'POST' && url.pathname === commentsPath && auth === 'Bearer ' + writeToken) {
      const { body } = JSON.parse(init.body);
      const id = 2000 + initial.length;
      const created_at = new Date().toISOString();
      initial.push({ id, body, user: { type: 'Bot', id: anchorAuthor }, created_at, updated_at: created_at });
      return Response.json({ id }, { status: 201 });
    }
    throw Error('unexpected fixture request');
  };`;
}

function spawnCli(args: string[], expected: number, initial: readonly Comment[] = [], skew = 0): unknown {
  const preload = `data:text/javascript,${encodeURIComponent(cliFixture(initial, skew))}`;
  const result = spawnSync(process.execPath, ['--import', preload, 'scripts/tool-update-command.mjs', ...args], {
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      ...process.env,
      HARNESS_DELTA_OPS_READ_TOKEN: readToken,
      HARNESS_DELTA_OPS_WRITE_TOKEN: writeToken
    }
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(expected);
  const parsed = JSON.parse(result.stdout) as unknown;
  expect(result.stdout).toBe(`${JSON.stringify(parsed)}\n`);
  return parsed;
}

test('exercises real CLI argv, exit codes, strict JSON, and empty stderr entirely offline', async () => {
  await empty();
  const transitionArgs = ['transition-to-anchored', ...localFlags(), '--destination', destinationPath];
  expect(spawnCli(transitionArgs, 2, [], -120_000)).toEqual({
    status: 'clock_skew_exceeded'
  });
  expect(spawnCli(transitionArgs, 0)).toMatchObject({
    status: 'anchored_transition_complete',
    anchors_published: 2,
    anchors_acknowledged: 2
  });
  expect(spawnCli(transitionArgs, 2)).toEqual({ status: 'already_anchored' });
  const receipts = rows<EventAnchor & { remote_comment_id: number }>('SELECT lane, seq, head_digest, idempotency_key, remote_comment_id FROM anchor_receipts');
  const comments = receipts.map(({ remote_comment_id, ...payload }) => ({
    id: remote_comment_id,
    body: renderEventAnchorBytes(payload),
    user: { id: destination.anchor_author_id, type: 'Bot' },
    created_at: time,
    updated_at: time
  }));
  expect(spawnCli(['sync-anchors', ...pinnedFlags()], 0, comments)).toMatchObject({
    status: 'anchors_synchronized',
    anchors_published: 0
  });
  expect(spawnCli(['verify-event-log', ...pinnedFlags()], 0, comments)).toMatchObject({ status: 'event_log_verified', acknowledged_count: 2 });
  expect(spawnCli(['verify-event-log', ...localFlags()], 2)).toEqual({
    status: 'anchor_integrity_failed'
  });
});
