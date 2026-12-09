// allow: SIZE_OK — this suite owns the synthetic ops delivery trust boundary.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { runToolUpdateCommand } from '../scripts/tool-update-command.mjs';
import { withLocalEventLog } from '../scripts/tool-update/event-log.mjs';
import {
  deliverOpsNotification,
  type DeliveryTestTask,
  type DiscoveryNotice,
  type OpsDestination,
  renderOpsCardBytes,
  validateOpsCardBytes,
  verifyDeliveryTestDone,
  verifyOpsDestination
} from '../scripts/tool-update/ops-notification.mjs';

const marker = 'ghp_synthetic_without_real_credentials';
const pathMarker = '/Users/fixture-only/private-input';
const raw = `${marker} ${pathMarker} synthetic-response-body`;
const token = 'fixture-ops-token_01+/.~==';
const destination = {
  schema_version: 1,
  kind: 'ops_notification_destination',
  repository_owner: 'Fixture-Owner',
  repository_name: 'fixture-ops',
  repository_id: 101,
  require_private: true,
  issue_number: 12,
  issue_id: 102,
  approver_user_id: 103,
  approver_login: 'fixture-approver'
} as const satisfies OpsDestination;
const card = {
  schema_version: 1,
  kind: 'discovery_notice',
  card_id: 'fixture-card',
  lane: 'codex',
  seq: 1,
  period_key: '2026-06-01',
  target: '1.2.3',
  candidate_id: 'a'.repeat(64),
  observation_id: 'b'.repeat(64),
  event_hash: 'c'.repeat(64)
} as const satisfies DiscoveryNotice;
const task = {
  schema_version: 1,
  kind: 'delivery_test_task',
  task_id: 'task-fixture',
  task_nonce: 'ad'.repeat(12),
  issued_at: '2026-06-01T09:00:00.325Z'
} as const satisfies DeliveryTestTask;
const origin = 'https://api.github.com';
const repoPath = '/repos/Fixture-Owner/fixture-ops';
const issuePath = `${repoPath}/issues/12`;
const commentsPath = `${issuePath}/comments`;
const userPath = '/users/fixture-approver';
const approver = { id: 103, login: 'Fixture-Approver', type: 'User' } as const;
const repo = {
  id: 101,
  full_name: 'fixture-owner/FIXTURE-OPS',
  private: true,
  visibility: 'private',
  archived: false,
  description: raw
};
const issue = {
  id: 102,
  number: 12,
  state: 'open',
  repository_url: `${origin}${repoPath.toLowerCase()}`,
  assignees: [approver],
  body: raw
};
const done = `/done ${task.task_id} ${task.task_nonce}`;
const comment = {
  id: 815,
  body: done,
  user: approver,
  created_at: '2026-06-01T09:00:01Z',
  updated_at: '2026-06-01T09:00:01Z'
};
const pins = { repository_id: 101, issue_id: 102 };
const fail = (status: string) => ({ exitCode: 2, output: { status } });
const pending = (incident = false) => ({
  exitCode: 2,
  output: {
    status: 'delivery_pending',
    task_id: task.task_id,
    ...pins,
    comment_id: null,
    confirmed_at: null,
    secret_incident_detected: incident
  }
});
const confirmed = (incident = false) => ({
  exitCode: 0,
  output: {
    status: 'delivery_confirmed',
    task_id: task.task_id,
    ...pins,
    comment_id: 815,
    confirmed_at: comment.created_at,
    secret_incident_detected: incident
  }
});

function json(value: unknown, status = 200, headers = {}) {
  return Response.json(value, {
    status,
    headers: { ...headers, 'x-fixture-body': raw }
  });
}

type Reply = (url: URL, method: string) => Response | Promise<Response> | undefined;
function transport(reply?: Reply) {
  const calls: {
    readonly url: URL;
    readonly method: string;
    readonly body: RequestInit['body'];
    readonly authorization: string | null;
  }[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
    const method = init?.method ?? 'GET';
    calls.push({
      url,
      method,
      body: init?.body,
      authorization: new Headers(init?.headers).get('authorization')
    });
    if (url.origin !== origin || init?.redirect !== 'manual' || !init.signal) throw new Error(`invalid fixture request ${raw}`);
    const override = reply?.(url, method);
    if (override) return override;
    if (url.pathname === repoPath && method === 'GET') return json(repo);
    if (url.pathname === issuePath && method === 'GET') return json(issue);
    if (url.pathname === userPath && method === 'GET') {
      return json(approver);
    }
    if (url.pathname === commentsPath && method === 'POST') {
      return json({ id: 201, body: raw }, 201);
    }
    if (url.pathname === commentsPath && method === 'GET') {
      return json([comment]);
    }
    throw new Error(`unexpected fixture request ${raw}`);
  });
  return { calls, fetchImpl };
}

const at =
  (target: string, value: unknown): Reply =>
  url =>
    url.pathname === target ? json(value) : undefined;
const post = (fixture: ReturnType<typeof transport>) => fixture.calls.filter(request => request.method === 'POST');
const noLeak = (value: string) => {
  expect([marker, pathMarker, token, 'synthetic-response-body', 'x-fixture-body'].some(term => value.includes(term))).toBe(false);
};

test.each([
  ['public repository', at(repoPath, { ...repo, private: false }), 'destination_not_private'],
  ['internal visibility with private true', at(repoPath, { ...repo, visibility: 'internal' }), 'destination_not_private'],
  ['public visibility with private true', at(repoPath, { ...repo, visibility: 'public' }), 'destination_not_private'],
  ['missing visibility', at(repoPath, { ...repo, visibility: undefined }), 'destination_not_private'],
  ['repository ID drift', at(repoPath, { ...repo, id: 501 }), 'destination_drift'],
  ['repository name drift', at(repoPath, { ...repo, full_name: 'fixture/other' }), 'destination_drift'],
  ['archived repository', at(repoPath, { ...repo, archived: true }), 'destination_drift'],
  ['issue ID drift', at(issuePath, { ...issue, id: 502 }), 'destination_drift'],
  ['issue number drift', at(issuePath, { ...issue, number: 13 }), 'destination_drift'],
  ['closed issue', at(issuePath, { ...issue, state: 'closed' }), 'destination_drift'],
  ['PR issue', at(issuePath, { ...issue, pull_request: null }), 'destination_drift'],
  [
    'wrong issue repository',
    at(issuePath, {
      ...issue,
      repository_url: `${origin}/repos/fixture/other`
    }),
    'destination_drift'
  ],
  ['foreign assignee', at(issuePath, { ...issue, assignees: [{ ...approver, id: 503 }] }), 'destination_drift'],
  [
    'bot assignee',
    at(issuePath, {
      ...issue,
      assignees: [{ ...approver, type: 'Bot' }]
    }),
    'destination_drift'
  ],
  [
    'redirect',
    () =>
      json({ body: raw }, 307, {
        location: 'https://elsewhere.invalid/'
      }),
    'delivery_failed'
  ]
] as const)('fails closed with zero writes on %s', async (_, reply, code) => {
  const fixture = transport(reply);
  const result = await deliverOpsNotification(
    { destination, card },
    {
      token,
      ...fixture
    }
  );
  expect(result).toEqual(fail(code));
  expect(post(fixture)).toEqual([]);
  expect(fixture.calls.every(call => call.url.origin === origin)).toBe(true);
  noLeak(JSON.stringify(result));
});

test.each([
  { ...approver, id: 503 },
  { ...approver, type: 'Bot' }
])('does not assign an unpinned or bot user returned by the user lookup', async user => {
  const fixture = transport(url => {
    if (url.pathname === issuePath) {
      return json({ ...issue, assignees: [] });
    }
    if (url.pathname === userPath) {
      return json(user);
    }
  });
  expect(
    await deliverOpsNotification(
      { destination, card },
      {
        token,
        ...fixture
      }
    )
  ).toEqual(fail('destination_drift'));
  expect(post(fixture)).toEqual([]);
});

test.each(['verified', 'assignment missing', 'repository became public'] as const)('assigns only after a pinned human lookup: %s', async scenario => {
  let assigned = false;
  const fixture = transport((url, method) => {
    if (url.pathname === issuePath && !assigned) {
      return json({ ...issue, assignees: [] });
    }
    if (url.pathname === `${issuePath}/assignees` && method === 'POST') {
      assigned = true;
      return json(
        {
          ...issue,
          assignees: scenario === 'assignment missing' ? [] : [approver]
        },
        201
      );
    }
    if (url.pathname === repoPath && assigned && scenario === 'repository became public') return json({ ...repo, private: false });
  });
  const result = await deliverOpsNotification(
    { destination, card },
    {
      token,
      ...fixture
    }
  );
  expect(fixture.calls.slice(0, 4).map(call => [call.method, call.url.pathname])).toEqual([
    ['GET', repoPath],
    ['GET', issuePath],
    ['GET', userPath],
    ['POST', `${issuePath}/assignees`]
  ]);
  expect(post(fixture).map(call => call.url.pathname)).toEqual(scenario === 'verified' ? [`${issuePath}/assignees`, commentsPath] : [`${issuePath}/assignees`]);
  expect(post(fixture)[0]?.body).toBe(JSON.stringify({ assignees: [destination.approver_login] }));
  expect(result.output.status).toBe(
    scenario === 'verified' ? 'notification_delivered' : scenario === 'assignment missing' ? 'destination_drift' : 'destination_not_private'
  );
  noLeak(
    JSON.stringify({
      result,
      bodies: post(fixture).map(call => call.body)
    })
  );
});

const discoveryBody = [
  '[discovery notice]',
  '@fixture-approver',
  'lane: codex',
  'target: 1.2.3',
  'card_id: fixture-card',
  'seq: 1',
  'period_key: 2026-06-01',
  `candidate_id: ${card.candidate_id}`,
  `observation_id: ${card.observation_id}`,
  `event_hash: ${card.event_hash}`,
  'notifications only | no authority granted | no run started',
  ''
].join('\n');
const deliveryBody = [
  '[delivery test]',
  '@fixture-approver',
  'task_id: task-fixture',
  `issued_at: ${task.issued_at}`,
  `To confirm GitHub Mobile receipt, reply exactly: ${done}`,
  'notifications only | /done confirms delivery only | no run authority',
  ''
].join('\n');

function delivered(notification: DiscoveryNotice | DeliveryTestTask, body: string) {
  return {
    status: 'notification_delivered',
    ...pins,
    kind: notification.kind,
    target_id: notification.kind === 'discovery_notice' ? notification.card_id : notification.task_id,
    comment_id: 201,
    body_sha256: createHash('sha256').update(body).digest('hex')
  };
}

test.each([
  [card, discoveryBody],
  [task, deliveryBody]
] as const)('sends exact projected bytes without reassigning the pinned human: $kind', async (notification, body) => {
  const fixture = transport();
  const bytes = renderOpsCardBytes(notification, destination.approver_login);
  expect(bytes).toEqual(Buffer.from(body));
  expect(validateOpsCardBytes(bytes, notification.kind)).toBe(body);
  expect(
    await deliverOpsNotification(
      { destination, card: notification },
      {
        token,
        ...fixture
      }
    )
  ).toEqual({
    exitCode: 0,
    output: delivered(notification, body)
  });
  expect(fixture.calls.map(call => [call.method, call.url.pathname])).toEqual([
    ['GET', repoPath],
    ['GET', issuePath],
    ['POST', commentsPath]
  ]);
  expect(post(fixture)[0]?.body).toBe(JSON.stringify({ body }));
  noLeak(JSON.stringify(post(fixture).map(call => call.body)));
});

test.each([
  { additional: raw },
  { card_id: pathMarker },
  { card_id: '.harness-delta' },
  { card_id: 'diff --git' },
  { card_id: marker },
  { card_id: 'sk-fixture-secret' },
  { card_id: 'Bearer fixture-secret' },
  { card_id: 'free text' },
  { card_id: '/approve' },
  { card_id: 'fixture-card\n' },
  { card_id: 'a'.repeat(2049) },
  { card_id: 'https://example.invalid' },
  { target: '01.2.3' },
  { target: '1.2.3-rc.1' },
  { period_key: '2026-02-29' },
  { seq: Number.MAX_SAFE_INTEGER + 1 },
  { kind: 'anchor' }
])('rejects unprojected card input before any request', async change => {
  const fixture = transport();
  const result = await deliverOpsNotification(
    {
      destination,
      card: { ...card, ...change }
    },
    { token, ...fixture }
  );
  expect(result).toEqual(fail('projection_rejected'));
  expect(fixture.calls).toEqual([]);
  noLeak(JSON.stringify(result));
});

test.each([
  `${discoveryBody}${pathMarker}\n`,
  `${discoveryBody}.harness-delta\n`,
  `${discoveryBody}diff --git\n`,
  `${discoveryBody}${marker}\n`,
  `${discoveryBody}sk-fixture\n`,
  `${discoveryBody}Bearer fixture\n`,
  `${discoveryBody}/approve\n`,
  `${discoveryBody}\0`,
  `${discoveryBody}\u001b`,
  discoveryBody.replaceAll('\n', '\r\n'),
  discoveryBody.replace('seq: 1', 'seq: 01'),
  discoveryBody.replace('@fixture-approver', '+fixture-approver'),
  discoveryBody.replace('[discovery notice]', '[discovery notice](https://example.invalid)'),
  'a'.repeat(2049),
  Buffer.concat([Buffer.from(discoveryBody), Buffer.from([0xff])])
])('rejects tampered card bytes rather than normalizing or dropping content', bytes => {
  expect(() => validateOpsCardBytes(bytes, 'discovery_notice')).toThrow('projection_rejected');
});

test.each(['', 'a\n', 'a b', 'a=b', 'é', '\t', 'a'.repeat(513)])('rejects malformed explicit ops token before any request', async auth => {
  const fixture = transport();
  expect(
    await deliverOpsNotification(
      { destination, card },
      {
        token: auth,
        ...fixture
      }
    )
  ).toEqual(fail('auth_token_invalid'));
  expect(fixture.calls).toEqual([]);
});

test('uses only the dedicated ops environment token and gives the explicit token precedence', async () => {
  vi.stubEnv('GITHUB_TOKEN', 'fixture-unrelated-token');
  vi.stubEnv('HARNESS_DELTA_GITHUB_TOKEN', 'fixture-discovery-token');
  vi.stubEnv('HARNESS_DELTA_OPS_GITHUB_TOKEN', undefined);
  const fixture = transport();
  expect(await deliverOpsNotification({ destination, card }, fixture)).toEqual(fail('auth_token_invalid'));
  expect(fixture.calls).toEqual([]);
  vi.stubEnv('HARNESS_DELTA_OPS_GITHUB_TOKEN', 'fixture-env-ops-token');
  expect((await deliverOpsNotification({ destination, card }, fixture)).exitCode).toBe(0);
  expect(
    (
      await deliverOpsNotification(
        { destination, card },
        {
          ...fixture,
          token
        }
      )
    ).exitCode
  ).toBe(0);
  expect(fixture.calls.map(call => call.authorization)).toEqual([
    ...Array.from({ length: 3 }, () => 'Bearer fixture-env-ops-token'),
    ...Array.from({ length: 3 }, () => `Bearer ${token}`)
  ]);
});

test.each(['', '\n', '\r\n'])('accepts one exact unedited human reply with the optional %j ending', async ending => {
  const fixture = transport(at(commentsPath, [{ ...comment, body: done + ending }]));
  expect(
    await verifyDeliveryTestDone(
      { destination, task },
      {
        token,
        ...fixture
      }
    )
  ).toEqual(confirmed());
  expect(post(fixture)).toEqual([]);
  expect(fixture.calls.at(-1)?.url.search).toBe('?per_page=100');
});

test.each([
  { user: { ...approver, type: 'Bot' } },
  { user: { ...approver, id: 991 } },
  { updated_at: '2026-06-01T09:00:02Z' },
  { lastEditedAt: null },
  { last_edited_at: '2026-06-01T09:01:00Z' },
  { body: done.replace(task.task_id, 'wrong-task') },
  { body: done.replace(task.task_nonce, 'a'.repeat(16)) },
  { body: ` ${done}` },
  { body: `${done}\n\n` },
  { body: `${done} trailing` },
  { body: `intro\n${done}` },
  {
    created_at: '2026-06-01T09:00:00.324Z',
    updated_at: '2026-06-01T09:00:00.324Z'
  },
  {
    created_at: '2026-06-01T09:00:00.400+00:00',
    updated_at: '2026-06-01T09:00:00.400+00:00'
  }
])('does not confirm an out-of-contract reply', async change => {
  const fixture = transport(at(commentsPath, [{ ...comment, ...change }]));
  expect(
    await verifyDeliveryTestDone(
      { destination, task },
      {
        token,
        ...fixture
      }
    )
  ).toEqual(pending());
  expect(post(fixture)).toEqual([]);
});

test('verifies pinned destination identifiers without assigning or exposing server fields', async () => {
  const fixture = transport(at(issuePath, { ...issue, assignees: [] }));
  expect(await verifyOpsDestination(destination, { token, ...fixture })).toEqual(pins);
  expect(fixture.calls.map(call => [call.method, call.url.pathname])).toEqual([
    ['GET', repoPath],
    ['GET', issuePath]
  ]);
});

test.each(['next only', 'next and last'] as const)('scans later pages for incidents without writing: %s', async relation => {
  const nextPage = `${origin}/repositories/101/issues/12/comments?page=2&per_page=100`;
  const next = `<${nextPage}>; rel="next"`;
  const link = relation === 'next only' ? next : `${next}, <${nextPage}>; rel="last"`;
  const fixture = transport(url => {
    if (url.pathname !== commentsPath) return;
    if (url.searchParams.has('page')) {
      return json([{ id: 999, body: `${raw} ${token}` }]);
    }
    return json([comment], 200, { link });
  });
  const result = await verifyDeliveryTestDone(
    { destination, task },
    {
      token,
      ...fixture
    }
  );
  expect(result).toEqual(confirmed(true));
  noLeak(JSON.stringify(result));
  expect(fixture.calls.map(call => [call.method, call.url.search])).toEqual([
    ['GET', ''],
    ['GET', ''],
    ['GET', '?per_page=100'],
    ['GET', '?per_page=100&page=2']
  ]);
});

test.each([
  `https://elsewhere.invalid${commentsPath}?per_page=100&page=2`,
  `${origin}${commentsPath}?per_page=100&page=1`,
  `${origin}${issuePath}/wrong?per_page=100&page=2`,
  `${origin}${commentsPath}?per_page=100&page=2&secret=fixture`
])('rejects an off-scope or cyclic pagination link without following it', async link => {
  const fixture = transport(url => (url.pathname === commentsPath ? json([], 200, { link: `<${link}>; rel="next"` }) : undefined));
  expect(
    await verifyDeliveryTestDone(
      { destination, task },
      {
        token,
        ...fixture
      }
    )
  ).toEqual(fail('delivery_failed'));
  expect(fixture.calls.map(call => call.method)).toEqual(['GET', 'GET', 'GET']);
});

const entry = 'scripts/tool-update-command.mjs';
const opsEntry = 'scripts/tool-update/ops-notification.mjs';
const withFiles = async (root: string) => {
  const destPath = join(root, 'destination.json');
  const cardPath = join(root, 'card.json');
  await Promise.all([writeFile(destPath, JSON.stringify(destination)), writeFile(cardPath, JSON.stringify(card))]);
  const notify = ['notify-ops', '--destination', destPath, '--card', cardPath];
  const confirm = ['confirm-ops-test', '--destination', destPath, '--task-id', task.task_id, '--task-nonce', task.task_nonce, '--issued-at', task.issued_at];
  return { destPath, cardPath, notify, confirm };
};

async function withScratch<T>(use: (root: string) => Promise<T>) {
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'tool-update-ops-'));
  try {
    return await use(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test.each([
  ['unknown key', { private_context: { text: raw } }],
  ['unenforced App slug', { app_slug: 'fixture-app' }],
  ['unenforced App ID', { app_id: 104 }],
  ['safe numeric ID', { repository_id: Number.MAX_SAFE_INTEGER + 1 }],
  ['repository name', { repository_name: '..' }],
  ['login newline', { approver_login: 'fixture-approver\n' }],
  ['private literal', { require_private: false }]
] as const)('rejects destination schema mismatch for %s before any network', async (_, change) => {
  const fixture = transport();
  expect(
    await deliverOpsNotification(
      {
        destination: { ...destination, ...change },
        card
      },
      { token, ...fixture }
    )
  ).toEqual(fail('invalid_destination'));
  expect(fixture.calls).toEqual([]);
});

test('rejects destination files over 64 KiB, symlinked files and parents, and unsupported flags before I/O', async () => {
  await withScratch(async root => {
    const files = await withFiles(root);
    const fixture = transport();
    const options = { token, ...fixture };
    const linkedFile = join(root, 'linked.json');
    const parent = join(root, 'link');
    await symlink(files.destPath, linkedFile);
    await symlink(root, parent, 'dir');
    const notifyTo = (path: string) => ['notify-ops', '--destination', path, '--card', files.cardPath];
    expect(await runToolUpdateCommand(notifyTo(linkedFile), options)).toEqual(fail('unsafe_output'));
    expect(await runToolUpdateCommand(notifyTo(join(parent, 'destination.json')), options)).toEqual(fail('unsafe_output'));
    expect(await runToolUpdateCommand(notifyTo(join(root, 'nonexistent.json')), options)).toEqual(fail('record_read_failed'));
    expect(await runToolUpdateCommand([...files.notify, '--out', pathMarker], options)).toEqual(fail('invalid_arguments'));
    await writeFile(files.destPath, JSON.stringify(destination).padEnd(64 * 1024 + 1, ' '));
    expect(await runToolUpdateCommand(files.notify, options)).toEqual(fail('invalid_destination'));
    expect(fixture.calls).toEqual([]);
  });
});

test.each([
  { task_id: marker },
  { task_nonce: 'xyz' },
  {
    issued_at: '2026-06-01T24:00:00Z'
  },
  { issued_at: '2026-06-01T09:00Z' }
])('rejects invalid confirmation input without remote reads', async change => {
  const fixture = transport();
  expect(
    await verifyDeliveryTestDone(
      {
        destination,
        task: { ...task, ...change }
      },
      { token, ...fixture }
    )
  ).toEqual(fail('projection_rejected'));
  expect(fixture.calls).toEqual([]);
});

test.each(['response bytes', 'total comment bytes', 'page count'] as const)('fails closed at the %s limit', async limit => {
  const fixture = transport(url => {
    if (url.pathname !== commentsPath) return;
    const page = Number(url.searchParams.get('page') ?? '1');
    const size = limit === 'response bytes' ? 4 * 1024 * 1024 : limit === 'total comment bytes' ? 4 * 1024 * 1024 - 128 : 0;
    return json([{ body: 'a'.repeat(size) }], 200, {
      link: `<${origin}${commentsPath}?per_page=100&page=${page + 1}>; rel="next"`
    });
  });
  expect(
    await verifyDeliveryTestDone(
      { destination, task },
      {
        token,
        ...fixture
      }
    )
  ).toEqual(fail('delivery_failed'));
  expect(fixture.calls.filter(call => call.url.pathname === commentsPath).length).toBe(
    limit === 'response bytes' ? 1 : limit === 'total comment bytes' ? 5 : 10
  );
  expect(post(fixture)).toEqual([]);
});

test('uses one deadline for the sequence and aborts a stalled injected response without writing', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let reached = () => {};
  const started = new Promise<void>(resolve => {
    reached = resolve;
  });
  const fixture = transport(url => {
    if (url.pathname === issuePath) {
      reached();
      return new Promise<Response>(() => {});
    }
  });
  try {
    const run = deliverOpsNotification(
      { destination, card },
      {
        token,
        ...fixture
      }
    );
    await started;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await run).toEqual(fail('delivery_failed'));
    expect(fixture.fetchImpl.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
    expect(post(fixture)).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  [
    'notify-ops',
    {
      exitCode: 2,
      output: { status: 'notification_delivered' }
    }
  ],
  [
    'notify-ops',
    {
      exitCode: 0,
      output: { ...delivered(card, discoveryBody), raw }
    }
  ],
  [
    'notify-ops',
    {
      exitCode: 0,
      output: {
        ...delivered(card, discoveryBody),
        target_id: marker
      }
    }
  ],
  ['confirm-ops-test', { exitCode: 0, output: pending().output }],
  [
    'confirm-ops-test',
    {
      exitCode: 2,
      output: { ...pending().output, comment_id: 815 }
    }
  ],
  ['confirm-ops-test', { ...confirmed(), response: raw }]
] as const)('projects a malformed %s runner outcome to internal_error', async (name, result) => {
  const projected = await runToolUpdateCommand([name], {
    toolUpdateRunner: () => result
  });
  expect(projected).toEqual(fail('internal_error'));
  noLeak(JSON.stringify(projected));
});

async function copyEntry(root: string) {
  for (const path of [entry, opsEntry, 'scripts/tool-update/manifest.mjs', 'scripts/tool-update/lanes.mjs', 'package.json']) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await cp(path, join(root, path));
  }
  await symlink(realpathSync('node_modules'), join(root, 'node_modules'), 'dir');
}

function preloader() {
  return `
const fixtures = ${JSON.stringify({
    origin,
    repoPath,
    issuePath,
    commentsPath,
    repo,
    issue,
    comment,
    token,
    discoveryBody,
    marker,
    raw
  })};
const mode = process.env.FIXTURE_MODE;
const denied = () => {
  process.stderr.write('unexpected fixture fetch or write\\n');
  throw new Error(fixtures.raw);
};
const record = (value, status = 200) => Response.json(value, { status, headers: { 'x-fixture-body': fixtures.raw } });
globalThis.fetch = (input, init) => {
  const url = new URL(input);
  if (url.origin !== fixtures.origin || init.redirect !== 'manual' ||
      new Headers(init.headers).get('authorization') !== 'Bearer ' + fixtures.token ||
      ['invalid_destination', 'invalid_arguments', 'projection_rejected', 'auth_token_invalid', 'unsafe_output', 'record_read_failed'].includes(mode)) denied();
  if (init.method === 'GET') {
    if (url.pathname === fixtures.repoPath) {
      return record({ ...fixtures.repo, visibility: mode === 'destination_not_private' ? 'internal' : 'private' });
    }
    if (url.pathname === fixtures.issuePath) return record({ ...fixtures.issue, id: mode === 'destination_drift' ? 999 : fixtures.issue.id });
    if (url.pathname === fixtures.commentsPath && url.search === '?per_page=100') {
      const hostile = { ...fixtures.comment, id: 814, body: fixtures.raw + ' /approve untrusted' };
      return record(mode === 'delivery_pending' ? [hostile] : [hostile, fixtures.comment]);
    }
  }
  if (init.method === 'POST' && url.pathname === fixtures.commentsPath && ['success', 'delivery_failed'].includes(mode)) {
    if (init.body !== JSON.stringify({ body: fixtures.discoveryBody })) denied();
    if (mode === 'delivery_failed') throw new Error(fixtures.raw + fixtures.token);
    return record({ id: 201, body: fixtures.raw, secret: fixtures.token }, 201);
  }
  return denied();
};
`;
}

function invoke(root: string, loader: string, mode: string, args: readonly string[], npm = false) {
  const env = {
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
    HOME: dirname(loader),
    TMPDIR: dirname(loader),
    NODE_OPTIONS: `--import=${pathToFileURL(loader).href}`,
    npm_config_cache: join(dirname(loader), 'npm-cache'),
    npm_config_userconfig: join(dirname(loader), 'user.npmrc'),
    npm_config_globalconfig: join(dirname(loader), 'global.npmrc'),
    npm_config_offline: 'true',
    npm_config_update_notifier: 'false',
    HARNESS_DELTA_OPS_GITHUB_TOKEN: mode === 'auth_token_invalid' ? `${token}\n` : token,
    GITHUB_TOKEN: marker,
    HARNESS_DELTA_GITHUB_TOKEN: marker,
    FIXTURE_MODE: mode
  };
  const argv = npm ? ['run', '--silent', 'tool-update:notify-ops', '--', ...args.slice(1)] : [entry, ...args];
  return spawnSync(npm ? 'npm' : process.execPath, argv, {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 10_000
  });
}

function expectOutput(child: ReturnType<typeof invoke>, code: number, output: object) {
  expect(child.error).toBeUndefined();
  expect(child.signal).toBeNull();
  expect(child.status).toBe(code);
  noLeak(child.stdout + child.stderr);
  expect(child.stderr).toBe('');
  const lines = child.stdout.split('\n');
  expect(lines).toHaveLength(2);
  expect(lines[1]).toBe('');
  expect(JSON.parse(lines[0] ?? '')).toEqual(output);
}

async function withProject<T>(
  use: (fixture: {
    readonly root: string;
    readonly project: string;
    readonly loader: string;
    readonly files: Awaited<ReturnType<typeof withFiles>>;
  }) => Promise<T>
) {
  return await withScratch(async root => {
    const project = join(root, 'project');
    const loader = join(root, 'transport.mjs');
    await copyEntry(project);
    await writeFile(loader, preloader());
    return await use({
      root,
      project,
      loader,
      files: await withFiles(root)
    });
  });
}

test('real Node and npm produce one sanitized line and leave the live local WAL, anchor and project untouched', async () => {
  await withProject(async ({ root, project, loader, files }) => {
    const stateDb = join(project, 'state', 'events.sqlite');
    const anchorFile = join(root, 'anchors', 'chain.jsonl');
    await mkdir(dirname(stateDb));
    await mkdir(dirname(anchorFile));
    await withLocalEventLog({ stateDb, anchorFile }, async log => {
      log.append({
        lane: 'codex',
        event_kind: 'candidate_detected',
        period_key: card.period_key,
        occurred_at: task.issued_at,
        candidate_id: card.candidate_id,
        observation_id: card.observation_id,
        result_status: 'metadata_reconciled'
      });
      const paths = [stateDb, `${stateDb}-wal`, `${stateDb}-shm`, anchorFile];
      const readState = () => Promise.all(paths.map(path => readFile(path)));
      const before = await readdir(project, { recursive: true });
      const state = await readState();
      expect(state[1]?.length).toBeGreaterThan(0);
      expectOutput(invoke(project, loader, 'success', files.notify), 0, delivered(card, discoveryBody));
      expectOutput(invoke(project, loader, 'success', files.notify, true), 0, delivered(card, discoveryBody));
      expectOutput(invoke(project, loader, 'success', files.confirm), 0, confirmed(true).output);
      expect(await readState()).toEqual(state);
      expect((await readdir(project, { recursive: true })).sort()).toEqual(before.sort());
    });
  });
});

test.each([
  'invalid_destination',
  'invalid_arguments',
  'unsafe_output',
  'record_read_failed',
  'projection_rejected',
  'auth_token_invalid',
  'destination_not_private',
  'destination_drift',
  'delivery_failed',
  'delivery_pending',
  'internal_error'
] as const)('real CLI output sinks contain no forbidden input or output bytes: %s', async status => {
  await withProject(async ({ root, project, loader, files }) => {
    const args = status === 'delivery_pending' ? files.confirm : files.notify;
    if (status === 'invalid_destination') {
      await writeFile(files.destPath, JSON.stringify({ ...destination, private_text: raw }));
    }
    if (status === 'invalid_arguments') args.push('--unknown', raw);
    if (status === 'projection_rejected') {
      await writeFile(files.cardPath, JSON.stringify({ ...card, card_id: raw }));
    }
    if (status === 'unsafe_output') {
      const link = join(root, 'link.json');
      await symlink(files.destPath, link);
      args[2] = link;
    }
    if (status === 'record_read_failed') {
      args[2] = join(root, 'missing.json');
    }
    if (status === 'internal_error') {
      await cp(join(project, opsEntry), join(project, dirname(opsEntry), 'original.mjs'));
      await writeFile(
        join(project, opsEntry),
        `export * from './original.mjs';\nexport function runOpsCommand() { return ${JSON.stringify({
          exitCode: 0,
          output: {
            ...delivered(card, discoveryBody),
            raw,
            token
          }
        })}; }\n`
      );
    }
    const output = status === 'delivery_pending' ? pending(true).output : { status };
    expectOutput(invoke(project, loader, status, args), 2, output);
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});
