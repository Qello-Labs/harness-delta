import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { cp, mkdir, mkdtemp, open, readdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runToolUpdateCommand } from '../scripts/tool-update-command.mjs';
import { candidateSchema, observationSchema, type Product } from '../scripts/tool-update/discovery.mjs';
import { verifyLocalEventLog } from '../scripts/tool-update/event-log.mjs';
import { digest, publishRecord } from '../scripts/tool-update/manifest.mjs';
import { renderLaunchdPlist, runScheduledDiscovery, type ScheduledDiscoveryResult } from '../scripts/tool-update/scheduled-discovery.mjs';

vi.mock(import('node:fs/promises'), { spy: true });

const cli = 'scripts/tool-update-command.mjs';
const secret = 'synthetic-github-token-not-a-credential';
const personalPath = '/Users/synthetic/private-config';
const rawError = 'synthetic raw HTTP message';
type Mode = 'ok' | 'mismatch' | 'http' | 'throw' | 'conflict';
let root: string;
let out: string;
let stateDb: string;
let anchorFile: string;

beforeEach(async () => {
  root = await mkdtemp(join(realpathSync(tmpdir()), 'scheduled-discovery-'));
  out = join(root, 'records');
  stateDb = join(root, 'state', 'events.sqlite');
  anchorFile = join(root, 'anchor', 'events.jsonl');
  vi.stubEnv('HARNESS_DELTA_GITHUB_TOKEN', secret);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const at = (day: number) => `2026-12-${String(day).padStart(2, '0')}T00:00:00.000Z`;
const args = (product: Product = 'codex') => ['--product', product, '--out', out, '--state-db', stateDb, '--anchor-file', anchorFile];
const fixed = (status: string) => ({ exitCode: 2, output: { status } });

function fixtureTransport(mode: Mode, version: string, token: string, path: string, message: string): typeof fetch {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    const privateField = `${token} ${path} ${message}`;
    const json = (body: object) =>
      Promise.resolve(
        Response.json(
          { ...body, private_field: privateField },
          {
            headers: { etag: `"${token}"` }
          }
        )
      );
    if (url.origin === 'https://api.github.com' && headers.get('authorization') !== `Bearer ${token}`) throw new Error('wrong fixture authorization');
    if (mode === 'throw') return Promise.reject(new Error(privateField));
    if (mode === 'http') {
      return Promise.resolve(
        new Response(privateField, {
          status: 502,
          headers: { 'x-private': token }
        })
      );
    }
    const claude = decodeURIComponent(url.pathname).includes('claude-code');
    const repository = claude ? 'anthropics/claude-code' : 'openai/codex';
    const tag = `${claude ? 'v' : 'rust-v'}${version}`;
    if (url.origin === 'https://registry.npmjs.org' && !headers.has('authorization')) {
      const name = claude ? '@anthropic-ai/claude-code' : '@openai/codex';
      const target = mode === 'mismatch' ? '9.0.0' : version;
      const integrity = `sha512-${Buffer.alloc(64, 1).toString('base64')}`;
      return json({
        name,
        'dist-tags': { latest: target },
        versions: {
          [target]: { name, version: target, dist: { integrity } }
        }
      });
    }
    if (url.origin === 'https://api.github.com') {
      const base = `/repos/${repository}`;
      if (url.pathname === base) {
        return json({
          id: 42,
          full_name: mode === 'conflict' ? 'wrong/repository' : repository
        });
      }
      if (url.pathname === `${base}/releases/latest`) {
        return json({
          id: 101,
          tag_name: tag,
          draft: false,
          prerelease: false
        });
      }
      if (url.pathname === `${base}/git/ref/tags/${tag}`) {
        return json({
          ref: `refs/tags/${tag}`,
          object: { type: 'commit', sha: 'a'.repeat(40) }
        });
      }
    }
    throw new Error('missing fixture response');
  };
}

function fetchFor(mode: Mode = 'ok', version = '2.3.4') {
  return fixtureTransport(mode, version, secret, personalPath, rawError);
}

function run(
  day: number,
  options: {
    product?: Product;
    mode?: Mode;
    version?: string;
    retain?: number;
  } = {}
) {
  const argv = args(options.product);
  if (options.retain !== undefined) {
    argv.push('--retain-observations', String(options.retain));
  }
  return runScheduledDiscovery(argv, {
    now: () => at(day),
    fetchImpl: fetchFor(options.mode, options.version)
  });
}

function event(result: ScheduledDiscoveryResult) {
  if (!('event_kind' in result.output)) {
    throw new Error(`expected event, got ${result.output.status}`);
  }
  return result.output;
}

const observationPath = (id: string) => join(out, 'observations', `${id}.json`);
async function observation(id: string) {
  return observationSchema.parse(JSON.parse(await readFile(observationPath(id), 'utf8')));
}

test('new candidates wake once and deduplication on the next UTC day retains a new observation', async () => {
  const first = event(await run(9));
  const repeat = event(await run(10));
  const changed = event(await run(11, { version: '2.3.5' }));
  expect(first).toMatchObject({
    status: 'metadata_reconciled',
    event_kind: 'candidate_detected',
    wake: true,
    seq: 1,
    period_key: '2026-12-09'
  });
  expect(repeat).toMatchObject({
    event_kind: 'discovery_deduplicated',
    wake: false,
    seq: 2,
    candidate_id: first.candidate_id,
    period_key: '2026-12-10'
  });
  expect(changed).toMatchObject({
    event_kind: 'candidate_detected',
    wake: true,
    seq: 3,
    period_key: '2026-12-11'
  });
  expect(changed.candidate_id).not.toBe(first.candidate_id);
  expect(repeat.observation_id).not.toBe(first.observation_id);
  expect((await observation(repeat.observation_id)).checked_at).toBe(at(10));
  expect((await observation(first.observation_id)).checked_at).toBe(at(9));
  expect((await readdir(join(out, 'candidates'))).sort()).toEqual([first.candidate_id, changed.candidate_id].map(id => `${id}.json`).sort());
});

test.each([
  ['mismatch', 'release_mismatch', 'stable_head_mismatch', 3],
  ['http', 'discovery_incomplete', 'http_error', 1],
  ['throw', 'discovery_incomplete', 'request_failed', 1],
  ['conflict', 'metadata_conflict', 'metadata_conflict', 1]
] as const)('%s records a failure (not yesterday’s success) and uses the daily quota with no retry', async (mode, status, reason, calls) => {
  const first = event(await run(9));
  const fetchImpl = vi.fn(fetchFor(mode));
  const failed = await runScheduledDiscovery(args(), {
    now: () => at(10),
    fetchImpl
  });
  const row = event(failed);
  expect(failed.exitCode).toBe(2);
  expect(row).toMatchObject({
    status,
    event_kind: 'discovery_failed',
    candidate_id: null,
    wake: false,
    seq: 2,
    period_key: '2026-12-10'
  });
  expect(row.observation_id).not.toBe(first.observation_id);
  expect(await observation(row.observation_id)).toMatchObject({
    candidate_id: null,
    reasons: ['baseline_missing', reason],
    releases: []
  });
  expect(fetchImpl).toHaveBeenCalledTimes(calls);
  expect(await readdir(join(out, 'candidates'))).toEqual([`${first.candidate_id}.json`]);
  expect(verifyLocalEventLog({ stateDb, anchorFile }).codex).toEqual({
    seq: 2,
    head_hash: row.event_hash
  });
  fetchImpl.mockClear();
  expect(
    await runScheduledDiscovery(args(), {
      now: () => at(10),
      fetchImpl
    })
  ).toEqual(fixed('quota_exceeded'));
  expect(fetchImpl).not.toHaveBeenCalled();
});

test('quota applies to a lane and UTC day, not the other lane or the next day', async () => {
  expect(event(await run(9)).lane).toBe('codex');
  const fetchImpl = vi.fn(fetchFor());
  expect(
    await runScheduledDiscovery(args(), {
      now: () => '2026-12-09T23:59:59.999Z',
      fetchImpl
    })
  ).toEqual(fixed('quota_exceeded'));
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(event(await run(9, { product: 'claude_code' }))).toMatchObject({
    lane: 'claude_code',
    seq: 1,
    wake: true
  });
  expect(event(await run(10))).toMatchObject({
    lane: 'codex',
    seq: 2,
    wake: false
  });
});

test.each(['candidates', 'observations'] as const)('%s publication failure consumes quota without losing tomorrow’s first wake', async folder => {
  await mkdir(out);
  const obstacle = join(out, folder);
  const transport = fetchFor();
  let obstructed = false;
  const failed = await runToolUpdateCommand(['scheduled-discover', ...args()], {
    now: () => at(9),
    async fetchImpl(input, init) {
      if (!obstructed) {
        await writeFile(obstacle, 'not a record directory', {
          flag: 'wx'
        });
        obstructed = true;
      }
      return transport(input, init);
    }
  });
  expect(failed).toEqual(fixed('unsafe_output'));
  await unlink(obstacle);

  const published = folder === 'candidates' ? await readdir(join(out, 'observations')) : [];
  expect(published).toHaveLength(folder === 'candidates' ? 1 : 0);
  const db = new Database(stateDb, {
    readonly: true,
    fileMustExist: true
  });
  try {
    expect(db.prepare('SELECT event_kind, candidate_id, observation_id, result_status FROM events').all()).toEqual([
      {
        event_kind: 'discovery_failed',
        candidate_id: null,
        observation_id: published[0]?.slice(0, 64) ?? null,
        result_status: 'discovery_incomplete'
      }
    ]);
  } finally {
    db.close();
  }
  const fetchImpl = vi.fn(fetchFor());
  expect(
    await runScheduledDiscovery(args(), {
      now: () => at(9),
      fetchImpl
    })
  ).toEqual(fixed('quota_exceeded'));
  expect(fetchImpl).not.toHaveBeenCalled();

  const retried = await run(10);
  expect(retried.exitCode).toBe(0);
  const next = event(retried);
  expect(next).toMatchObject({
    event_kind: 'candidate_detected',
    wake: true,
    seq: 2
  });
  const candidate = candidateSchema.parse(JSON.parse(await readFile(join(out, 'candidates', `${next.candidate_id}.json`), 'utf8')));
  expect(candidate.target).toBe('2.3.4');
  expect(await observation(next.observation_id)).toMatchObject({
    checked_at: at(10),
    candidate_id: next.candidate_id
  });
});

test('an observation pruning failure after anchoring never suppresses the first wake', async () => {
  let headAtPrune;
  vi.mocked(readdir).mockImplementationOnce(() => {
    headAtPrune = verifyLocalEventLog({ stateDb, anchorFile }).codex;
    return Promise.reject(new Error('synthetic pruning I/O failure'));
  });
  const attempted = await runToolUpdateCommand(['scheduled-discover', ...args()], { now: () => at(9), fetchImpl: fetchFor() });
  expect(attempted).toMatchObject({
    exitCode: 0,
    output: {
      status: 'metadata_reconciled',
      event_kind: 'candidate_detected',
      wake: true,
      observations_pruned: 0
    }
  });
  if (!('event_hash' in attempted.output)) {
    throw new Error('expected anchored event');
  }
  expect(headAtPrune).toEqual({
    seq: 1,
    head_hash: attempted.output.event_hash
  });
  expect(event(await run(10))).toMatchObject({
    event_kind: 'discovery_deduplicated',
    wake: false,
    seq: 2
  });
});

function barrier() {
  let resolve: () => void = () => {
    throw new Error('barrier has no resolver');
  };
  const promise = new Promise<void>(ready => {
    resolve = () => ready();
  });
  return { promise, resolve };
}

test('a live run holds the cross-lane lock until done; the loser does not fetch or unlink it', async () => {
  const started = barrier();
  const release = barrier();
  const transport = fetchFor();
  const first = runScheduledDiscovery(args(), {
    now: () => at(9),
    async fetchImpl(input, init) {
      started.resolve();
      await release.promise;
      return transport(input, init);
    }
  });
  const fetchImpl = vi.fn<typeof fetch>();
  try {
    await Promise.race([
      started.promise,
      first.then(result => {
        throw new Error(`run never reached transport: ${result.output.status}`);
      })
    ]);
    const lock = await readFile(`${stateDb}.lock`);
    expect(
      await runScheduledDiscovery(args('claude_code'), {
        now: () => at(9),
        fetchImpl
      })
    ).toEqual(fixed('concurrent_run_active'));
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await readFile(`${stateDb}.lock`)).toEqual(lock);
  } finally {
    release.resolve();
    expect(event(await first).event_kind).toBe('candidate_detected');
  }
  expect(await readdir(dirname(stateDb))).toEqual(['events.sqlite']);
});

test('invalid arguments, unsafe output, and invalid baselines fail before fetch or record creation', async () => {
  const baseline = join(root, 'baseline.json');
  await writeFile(baseline, '{"schema_version":2}');
  const alias = join(root, 'unsafe');
  await symlink(root, alias, 'dir');
  const fetchImpl = vi.fn<typeof fetch>();
  const check = (argv: string[]) => runScheduledDiscovery(argv, { fetchImpl });
  expect(await check([...args(), '--retain-observations', '0'])).toEqual(fixed('invalid_arguments'));
  expect(await check([...args(), '--retain-observations', '3651'])).toEqual(fixed('invalid_arguments'));
  expect(await check([...args().slice(0, 2), '--out', alias, ...args().slice(4)])).toEqual(fixed('unsafe_output'));
  expect(await check([...args(), '--baseline', baseline])).toEqual(fixed('invalid_baseline'));
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(await readdir(dirname(stateDb))).toEqual([]);
  await expect(readdir(out)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('retention keeps newest by time and descending filename, all detected provenance, and the current run', async () => {
  const detected = event(await run(9));
  const unreferenced = event(await run(10));
  const tied = await publishRecord(
    out,
    {
      ...(await observation(unreferenced.observation_id)),
      reasons: []
    },
    observationSchema
  );
  const [older, newest] = [unreferenced.observation_id, tied].sort();
  if (!older || !newest) {
    throw new Error('expected two observations with the same timestamp');
  }
  const alias = observationPath('f'.repeat(64));
  await symlink(observationPath(detected.observation_id), alias);
  const extra = join(out, 'observations', 'not-an-observation.json');
  await writeFile(extra, 'left untouched');
  const before = await readFile(anchorFile, 'utf8');
  const current = event(await run(8, { retain: 1 }));
  expect(current.observations_pruned).toBe(1);
  await expect(readFile(observationPath(older))).rejects.toMatchObject({
    code: 'ENOENT'
  });
  expect((await readdir(join(out, 'observations'))).sort()).toEqual(
    [...[newest, detected.observation_id, current.observation_id, 'f'.repeat(64)].map(id => `${id}.json`), 'not-an-observation.json'].sort()
  );
  expect(await readFile(extra, 'utf8')).toBe('left untouched');
  expect(await readdir(join(out, 'candidates'))).toEqual([`${detected.candidate_id}.json`]);
  const after = await readFile(anchorFile, 'utf8');
  expect(after.startsWith(before)).toBe(true);
  expect(after.trimEnd().split('\n')).toHaveLength(3);
  expect(verifyLocalEventLog({ stateDb, anchorFile }).codex).toEqual({
    seq: 3,
    head_hash: current.event_hash
  });
});

const anchoredPlist = {
  label: 'example.tool-discovery',
  product: 'claude_code',
  nodePath: '/example/bin/node',
  repoRoot: '/example/r&e<p>o',
  outDir: '/example/out',
  stateDb: '/example/state/discovery.db',
  standardOutPath: '/example/logs/results & failures.jsonl',
  standardErrorPath: `/example/logs/'errors".log`,
  baselinePath: `/example/'review".json`
} as const;

const plist = {
  ...anchoredPlist,
  anchorFile: '/example/anchor/events.jsonl'
} as const;

test('launchd rendering is deterministic, daily, non-restarting and uses escaped direct Node arguments', () => {
  const xml = renderLaunchdPlist(plist);
  expect(xml).toBe(
    renderLaunchdPlist({
      ...plist,
      hour: 9,
      minute: 0,
      retainObservations: 30
    })
  );
  expect(xml).toMatch(
    /<key>StartCalendarInterval<\/key>\s*<dict>\s*<key>Hour<\/key><integer>9<\/integer>\s*<key>Minute<\/key><integer>0<\/integer>\s*<\/dict>/
  );
  expect(xml).toMatch(
    /<key>ProgramArguments<\/key>\s*<array>\s*<string>\/example\/bin\/node<\/string>\s*<string>\/example\/r&amp;e&lt;p&gt;o\/scripts\/tool-update-command.mjs<\/string>\s*<string>scheduled-discover<\/string>/
  );
  expect(xml).toMatch(/<string>--anchor-file<\/string>\s*<string>\/example\/anchor\/events\.jsonl<\/string>/);
  expect(xml).toContain('<string>/example/&apos;review&quot;.json</string>');
  expect(xml).toContain('<key>RunAtLoad</key><false/>');
  expect(xml).toContain('<key>ProcessType</key><string>Background</string>');
  expect(xml).toMatch(/<key>StandardOutPath<\/key>\s*<string>\/example\/logs\/results &amp; failures\.jsonl<\/string>/);
  expect(xml).toMatch(/<key>StandardErrorPath<\/key>\s*<string>\/example\/logs\/&apos;errors&quot;\.log<\/string>/);
  expect(xml).not.toMatch(/KeepAlive|npm|launchctl/);
});

test('launchd renders an anchored-mode plist without a local anchor argument', () => {
  const xml = renderLaunchdPlist(anchoredPlist);

  expect(xml).toMatch(/^<\?xml[^>]*\?>[\s\S]*<plist version="1\.0">\s*<dict>[\s\S]*<\/dict>\s*<\/plist>\n$/);
  expect(xml).toMatch(/<string>--state-db<\/string>\s*<string>\/example\/state\/discovery\.db<\/string>\s*<string>--retain-observations<\/string>/);
  expect(xml).not.toContain('--anchor-file');
  if (process.platform === 'darwin') {
    const lint = spawnSync('/usr/bin/plutil', ['-lint', '--', '-'], {
      input: xml,
      encoding: 'utf8',
      timeout: 5_000
    });
    if (lint.error) throw lint.error;
    expect(lint.status, lint.stdout + lint.stderr).toBe(0);
  }
});

test.each([
  { outDir: 'relative' },
  { standardOutPath: '/example/logs/invalid\npath' },
  { standardOutPath: '/example/state/scheduled.log' },
  { standardErrorPath: '/example/logs/../OUT/observations/result.log' },
  { standardErrorPath: anchoredPlist.standardOutPath }
])('launchd rejects unsafe or overlapping anchored-mode paths: %j', invalid => {
  expect(() => renderLaunchdPlist({ ...anchoredPlist, ...invalid })).toThrow('invalid_arguments');
});

test.each([
  { hour: 24 },
  { minute: -1 },
  { minute: 0.5 },
  { product: 'other' },
  { outDir: 'relative' },
  { nodePath: '/example/\nnode' },
  { anchorFile: '/example/\x7fanchor' },
  { standardOutPath: undefined },
  { standardErrorPath: 'relative.log' },
  { standardOutPath: '/example/logs/invalid\npath' },
  { standardOutPath: '/example/state/scheduled.log' },
  { standardErrorPath: '/example/logs/../OUT/observations/result.log' },
  { standardErrorPath: plist.anchorFile },
  { standardErrorPath: plist.standardOutPath },
  { label: 'bad\nlabel' },
  { retainObservations: 3651 }
])('launchd rejects invalid fields %#', invalid => {
  expect(() => {
    Reflect.apply(renderLaunchdPlist, undefined, [
      {
        ...plist,
        ...invalid
      }
    ]);
  }).toThrow('invalid_arguments');
});

async function inventory(dir: string) {
  const entries = await readdir(dir, {
    recursive: true,
    withFileTypes: true
  });
  return Promise.all(
    entries
      .sort((a, b) => join(a.parentPath, a.name).localeCompare(join(b.parentPath, b.name)))
      .map(async entry => {
        const path = join(entry.parentPath, entry.name);
        return [path, entry.isFile() ? digest(await readFile(path, 'utf8')) : entry.isSymbolicLink() ? 'symlink' : 'directory'];
      })
  );
}

function subprocess(command: string, argv: string[], cwd: string, env: NodeJS.ProcessEnv, exit: number): unknown {
  const child = spawnSync(command, argv, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 15_000
  });
  if (child.error) throw child.error;
  expect(child.status).toBe(exit);
  expect(child.stderr).toBe('');
  expect(child.stdout).toMatch(/^[^\r\n]+\n$/);
  expectSafe(child.stdout + child.stderr);
  const output: unknown = JSON.parse(child.stdout);
  return output;
}

function expectSafe(text: string) {
  for (const value of [secret, personalPath, rawError, 'HARNESS_DELTA_GITHUB_TOKEN', 'private_field', root]) expect(text).not.toContain(value);
}

function preload() {
  return `
globalThis.fetch = () => { process.stderr.write('unexpected network access\\n'); throw new Error('fixture denied network'); };
if (process.argv[1]?.endsWith('/${cli}')) {
  const NativeDate = Date;
  const epoch = NativeDate.parse(process.env.FIXTURE_AT);
  globalThis.Date = class extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [epoch])); }
    static now() { return epoch; }
  };
  if (process.env.FIXTURE_MODE !== 'deny') {
    globalThis.fetch = (${fixtureTransport.toString()})(process.env.FIXTURE_MODE, '2.3.4', process.env.HARNESS_DELTA_GITHUB_TOKEN,
      ${JSON.stringify(personalPath)}, ${JSON.stringify(rawError)});
  }
}
`;
}

async function isolatedProject() {
  const project = join(root, 'project');
  await mkdir(join(project, 'scripts'), { recursive: true });
  await cp('scripts/tool-update', join(project, 'scripts/tool-update'), {
    recursive: true
  });
  await cp(cli, join(project, cli));
  await cp('package.json', join(project, 'package.json'));
  await symlink(realpathSync('node_modules'), join(project, 'node_modules'), 'dir');
  const loader = join(root, 'preload.mjs');
  await writeFile(loader, preload());
  const home = join(root, 'home');
  await mkdir(home);
  const env = {
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
    HOME: home,
    NODE_OPTIONS: `--import=${pathToFileURL(loader).href}`,
    HARNESS_DELTA_GITHUB_TOKEN: secret,
    npm_config_offline: 'true',
    npm_config_cache: join(root, 'npm-cache'),
    npm_config_userconfig: join(root, 'user.npmrc'),
    npm_config_globalconfig: join(root, 'global.npmrc')
  };
  return { project, env };
}

test('real Node and silent npm isolate output, state and privacy; a held OS lock blocks before a fetch', async () => {
  const { project, env } = await isolatedProject();
  const before = await inventory(project);
  const node = (mode: Mode | 'deny', day: number, exit: number) =>
    subprocess(process.execPath, [cli, 'scheduled-discover', ...args()], project, { ...env, FIXTURE_MODE: mode, FIXTURE_AT: at(day) }, exit);
  await mkdir(dirname(stateDb));
  const lockPath = `${stateDb}.lock`;
  const held = await open(lockPath, 'wx');
  try {
    await held.writeFile('owned by another process');
    expect(node('deny', 9, 2)).toEqual({
      status: 'concurrent_run_active'
    });
    expect(await readdir(dirname(stateDb))).toEqual(['events.sqlite.lock']);
    expect(await readFile(lockPath, 'utf8')).toBe('owned by another process');
  } finally {
    await held.close();
    await rm(lockPath);
  }
  expect(node('ok', 9, 0)).toMatchObject({
    status: 'metadata_reconciled',
    wake: true
  });
  const npm = subprocess(
    'npm',
    ['run', '--silent', 'tool-update:scheduled-discover', '--', ...args()],
    project,
    { ...env, FIXTURE_MODE: 'http', FIXTURE_AT: at(10) },
    2
  );
  expect(npm).toMatchObject({
    status: 'discovery_incomplete',
    candidate_id: null,
    event_kind: 'discovery_failed',
    wake: false,
    seq: 2
  });
  expect(node('deny', 10, 2)).toEqual({ status: 'quota_exceeded' });
  for (const entry of await readdir(out, {
    recursive: true,
    withFileTypes: true
  })) {
    if (entry.isFile()) {
      expectSafe(await readFile(join(entry.parentPath, entry.name), 'utf8'));
    }
  }
  expectSafe(await readFile(anchorFile, 'utf8'));
  const db = new Database(stateDb, {
    readonly: true,
    fileMustExist: true
  });
  try {
    expectSafe(JSON.stringify(db.prepare('SELECT * FROM events ORDER BY seq').all()));
  } finally {
    db.close();
  }
  expect(await inventory(project)).toEqual(before);
}, 30_000);

test('wrapper rejects nested extra fields and inconsistent wake flags for the new commands', async () => {
  const scheduled = await run(9);
  const id = 'a'.repeat(64);
  const lanes = {
    codex: { seq: 1, head_hash: id, private_field: secret },
    claude_code: { seq: 0, head_hash: id }
  };
  expect(
    await runToolUpdateCommand(['verify-event-log'], {
      toolUpdateRunner: () => ({
        exitCode: 0,
        output: {
          status: 'event_log_verified',
          anchoring_mode: 'local',
          lanes
        }
      })
    })
  ).toEqual(fixed('internal_error'));
  expect(
    await runToolUpdateCommand(['scheduled-discover'], {
      toolUpdateRunner: () => ({
        exitCode: 0,
        output: { ...event(scheduled), wake: false }
      })
    })
  ).toEqual(fixed('internal_error'));
  expect(
    await runToolUpdateCommand(['scheduled-discover'], {
      toolUpdateRunner: () => ({
        exitCode: 0,
        output: {
          ...event(scheduled),
          heads: { ...event(scheduled).heads, private_field: secret }
        }
      })
    })
  ).toEqual(fixed('internal_error'));
});
