import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runToolUpdateCommand } from '../scripts/tool-update-command.mjs';
import { assessmentSchema } from '../scripts/tool-update/assessment.mjs';
import { candidateSchema, observationSchema } from '../scripts/tool-update/discovery.mjs';
import { digest } from '../scripts/tool-update/manifest.mjs';
import { sourcePathAllowlist } from '../scripts/tool-update/source-snapshot.mjs';

const entry = 'scripts/tool-update-command.mjs';
const instant = '2026-12-09T00:00:00.000Z';
const later = '2026-12-09T00:01:00.000Z';
const token = 'synthetic-token-not-a-credential';
const privatePath = '/Users/synthetic/private';
const rawError = 'synthetic raw HTTP error text';
const roots: string[] = [];
const discoverArgs = (out: string) => ['--product', 'codex', '--out', out];

beforeEach(() => vi.stubEnv('HARNESS_DELTA_GITHUB_TOKEN', token));
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function temporaryRoot() {
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'tool-update-entry-'));
  roots.push(root);
  return root;
}

function fixtureTransport(mode: 'ok' | 'mismatch' | 'http' | 'throw', secret: string, personalPath: string, message: string): typeof fetch {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    if (url.hostname === 'api.github.com' && headers.get('authorization') !== `Bearer ${secret}`) {
      throw new Error('missing synthetic request credential');
    }
    const json = (body: object) =>
      Response.json(
        {
          ...body,
          private_field: `${secret} ${personalPath}`
        },
        { headers: { etag: `"${secret}"` } }
      );
    if (mode === 'throw') {
      return Promise.reject(new Error(`${message} ${secret} ${personalPath}`));
    }
    if (mode === 'http') {
      return Promise.resolve(
        new Response(`${message} ${secret} ${personalPath}`, {
          status: 502,
          headers: { 'x-private': secret }
        })
      );
    }
    if (url.origin === 'https://registry.npmjs.org') {
      if (headers.has('authorization')) {
        throw new Error('credential sent to npm');
      }
      const name = '@openai/codex';
      const version = mode === 'mismatch' ? '0.164.0' : '0.163.0';
      const integrity = `sha512-${Buffer.alloc(64, 1).toString('base64')}`;
      return Promise.resolve(
        json({
          name,
          'dist-tags': { latest: version },
          versions: {
            [version]: { name, version, dist: { integrity } }
          }
        })
      );
    }
    if (url.origin === 'https://api.github.com') {
      if (url.pathname === '/repos/openai/codex') {
        return Promise.resolve(json({ id: 42, full_name: 'openai/codex' }));
      }
      if (url.pathname === '/repos/openai/codex/releases/latest') {
        return Promise.resolve(
          json({
            id: 101,
            tag_name: 'rust-v0.163.0',
            draft: false,
            prerelease: false
          })
        );
      }
      if (url.pathname === '/repos/openai/codex/git/ref/tags/rust-v0.163.0') {
        return Promise.resolve(
          json({
            ref: 'refs/tags/rust-v0.163.0',
            object: { type: 'commit', sha: 'a'.repeat(40) }
          })
        );
      }
    }
    return Promise.reject(new Error('fixture has no response for request'));
  };
}

function discover(out: string, at = instant, mode: Parameters<typeof fixtureTransport>[0] = 'ok') {
  return runToolUpdateCommand(['discover', ...discoverArgs(out)], {
    fetchImpl: fixtureTransport(mode, token, privatePath, rawError),
    now: () => at
  });
}

async function record(out: string, folder: string, id: string): Promise<unknown> {
  return JSON.parse(await readFile(join(out, folder, `${id}.json`), 'utf8'));
}

function expectNoPrivateData(output: string) {
  for (const value of [token, privatePath, rawError, 'private_field']) {
    expect(output).not.toContain(value);
  }
}

const invalidCommands = [
  '',
  'unknown',
  '--help',
  'record-review',
  'difference-job',
  'collect-difference-evidence',
  'judge',
  'prepare-promotion',
  'reconcile-promotion'
];

test.each(invalidCommands)('rejects %j before handing control or I/O options to the runner', async command => {
  const toolUpdateRunner = vi.fn();
  const fetchImpl = vi.fn<typeof fetch>();
  expect(
    await runToolUpdateCommand(command ? [command, '--out', privatePath] : [], {
      nodeMajor: 24,
      toolUpdateRunner,
      fetchImpl,
      root: privatePath
    })
  ).toEqual({ exitCode: 2, output: { status: 'invalid_arguments' } });
  expect(toolUpdateRunner).not.toHaveBeenCalled();
  expect(fetchImpl).not.toHaveBeenCalled();
});

test.each([22, 25, 27])('rejects Node %i before an allowed command can run', async nodeMajor => {
  const toolUpdateRunner = vi.fn();
  const fetchImpl = vi.fn<typeof fetch>();
  expect(await runToolUpdateCommand(['discover', ...discoverArgs(privatePath)], { nodeMajor, toolUpdateRunner, fetchImpl })).toEqual({
    exitCode: 2,
    output: { status: 'unsupported_node' }
  });
  expect(toolUpdateRunner).not.toHaveBeenCalled();
  expect(fetchImpl).not.toHaveBeenCalled();
});

const id = 'a'.repeat(64);
const heads = {
  github: '0.163.0',
  npm_latest: '0.163.0',
  npm_stable: '0.163.0'
};
const success = {
  status: 'metadata_reconciled',
  candidate_id: id,
  observation_id: id,
  heads
};
const assessment = { status: 'assessment_created', assessment_id: id };
test.each([
  ['discover', { exitCode: 0, output: success, private_field: token }],
  ['discover', { exitCode: 0, output: { ...success, private_field: token } }],
  [
    'discover',
    {
      exitCode: 0,
      output: {
        ...success,
        heads: { ...heads, private_field: privatePath }
      }
    }
  ],
  [
    'discover',
    {
      exitCode: 0,
      output: { ...success, heads: { ...heads, github: '0.163.0\n' } }
    }
  ],
  [
    'discover',
    {
      exitCode: 0,
      output: { ...success, heads: { ...heads, npm_stable: '00.163.0' } }
    }
  ],
  [
    'discover',
    {
      exitCode: 0,
      output: {
        ...success,
        heads: { ...heads, npm_latest: `${'9'.repeat(10)}.0.0` }
      }
    }
  ],
  [
    'discover',
    {
      exitCode: 0,
      output: {
        ...success,
        heads: { github: '0.163.0', npm_latest: '0.163.0' }
      }
    }
  ],
  [
    'discover',
    {
      exitCode: 0,
      output: { ...success, observation_id: id.toUpperCase() }
    }
  ],
  [
    'discover',
    {
      exitCode: 0,
      output: { ...success, observation_id: `${id.slice(1)}\n` }
    }
  ],
  ['discover', { exitCode: 0, output: { ...success, candidate_id: null } }],
  [
    'discover',
    {
      exitCode: 2,
      output: { ...success, status: 'release_mismatch' }
    }
  ],
  ['discover', { exitCode: 0, output: assessment }],
  ['assess', { exitCode: 0, output: success }],
  [
    'assess',
    {
      exitCode: 0,
      output: { ...assessment, assessment_id: `${id}a` }
    }
  ],
  ['assess', { exitCode: 2, output: assessment }],
  ['assess', { exitCode: 2, output: { status: 'review_recorded' } }],
  ['assess', { exitCode: 2, output: { status: `${rawError} ${token}` } }]
])('fails closed on malformed %s projection %#', async (subcommand, result) => {
  expect(
    await runToolUpdateCommand([subcommand], {
      nodeMajor: 26,
      toolUpdateRunner: () => result
    })
  ).toEqual({
    exitCode: 2,
    output: { status: 'internal_error' }
  });
});

test('discovery IDs are content-addressed and only the observation changes with the clock', async () => {
  const out = await temporaryRoot();
  const first = await discover(out);
  const repeat = await discover(out);
  const next = await discover(out, later);
  if (first.output.status !== 'metadata_reconciled' || next.output.status !== 'metadata_reconciled') throw new Error('expected reconciled metadata');
  const { candidate_id: candidateId, observation_id: observationId } = first.output;
  const candidate = candidateSchema.parse(await record(out, 'candidates', candidateId));
  const observation = observationSchema.parse(await record(out, 'observations', observationId));
  expect(first).toEqual({
    exitCode: 0,
    output: {
      status: 'metadata_reconciled',
      candidate_id: digest(candidate),
      observation_id: digest(observation),
      heads
    }
  });
  expect(repeat).toEqual(first);
  expect(next.output.candidate_id).toBe(candidateId);
  expect(next.output.observation_id).not.toBe(observationId);
  expect(await readdir(out)).toEqual(['candidates', 'observations']);
  expect(await readdir(join(out, 'candidates'))).toEqual([`${candidateId}.json`]);
  expect((await readdir(join(out, 'observations'))).sort()).toEqual([observationId, next.output.observation_id].map(value => `${value}.json`).sort());
});

test.each([
  ['mismatch', 'release_mismatch', 'stable_head_mismatch', heads.github],
  ['http', 'discovery_incomplete', 'http_error', null],
  ['throw', 'discovery_incomplete', 'request_failed', null]
] as const)('%s publishes a new failed observation instead of reusing the previous success', async (mode, status, reason, github) => {
  const out = await temporaryRoot();
  const prior = await discover(out);
  const failed = await discover(out, later, mode);
  if (prior.output.status !== 'metadata_reconciled' || !('observation_id' in failed.output)) throw new Error('expected both observations');
  const observed = observationSchema.parse(await record(out, 'observations', failed.output.observation_id));
  const npm = mode === 'mismatch' ? '0.164.0' : null;
  expect(failed).toEqual({
    exitCode: 2,
    output: {
      status,
      candidate_id: null,
      observation_id: digest(observed),
      heads: { github, npm_latest: npm, npm_stable: npm }
    }
  });
  expect(observed).toMatchObject({
    candidate_id: null,
    checked_at: later,
    releases: [],
    reasons: ['baseline_missing', reason]
  });
  expect(failed.output.observation_id).not.toBe(prior.output.observation_id);
  expect(await readdir(join(out, 'candidates'))).toEqual([`${prior.output.candidate_id}.json`]);
  expectNoPrivateData(JSON.stringify(failed));
  expectNoPrivateData(await readFile(join(out, 'observations', `${failed.output.observation_id}.json`), 'utf8'));
});

test('invalid baseline and unsafe output give fixed failures without substituting a prior result', async () => {
  const parent = await temporaryRoot();
  const out = join(parent, 'out');
  const baseline = join(parent, 'baseline.json');
  const alias = join(parent, 'alias');
  const fetchImpl = vi.fn<typeof fetch>();
  expect((await discover(out)).exitCode).toBe(0);
  const before = await inventory(out);
  await writeFile(
    baseline,
    JSON.stringify({
      schema_version: 1,
      kind: 'baseline',
      rows: [],
      private_field: token
    })
  );
  await symlink(out, alias, 'dir');
  expect(await runToolUpdateCommand(['discover', ...discoverArgs(out), '--baseline', baseline], { fetchImpl })).toEqual({
    exitCode: 2,
    output: { status: 'invalid_baseline' }
  });
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(await discover(alias, later)).toEqual({
    exitCode: 2,
    output: { status: 'unsafe_output' }
  });
  expect(await inventory(out)).toEqual(before);
});

async function inventory(root: string) {
  const entries = await readdir(root, {
    withFileTypes: true,
    recursive: true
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

function execute(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = {}) {
  const child = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 15_000
  });
  if (child.error) throw child.error;
  return child;
}

function expectLine(child: ReturnType<typeof execute>, status: number, output: object) {
  expect(child.status).toBe(status);
  expect(child.stderr).toBe('');
  expect(child.stdout).toMatch(/^[^\r\n]+\n$/);
  expect(JSON.parse(child.stdout)).toEqual(output);
}

test('real early rejections need neither a runner nor installed packages', async () => {
  const root = await temporaryRoot();
  await cp(entry, join(root, 'command.mjs'));
  const before = await inventory(root);
  for (const command of invalidCommands) {
    const args = command ? [command, '--out', join(root, 'never-created')] : [];
    const child = execute(process.execPath, ['command.mjs', ...args], root);
    expectLine(child, 2, { status: 'invalid_arguments' });
  }
  const node22 = 'data:text/javascript,Object.defineProperty(process.versions,"node",{value:"22.0.0"})';
  const unsupported = execute(process.execPath, ['--import', node22, 'command.mjs', 'discover', ...discoverArgs(join(root, 'never-created'))], root);
  expectLine(unsupported, 2, { status: 'unsupported_node' });
  expect(await inventory(root)).toEqual(before);
});

test.each([
  ['nested field', `return { exitCode: 0, output: { ...${JSON.stringify(success)}, heads: { ...${JSON.stringify(heads)}, private_field: secret } } };`],
  ['throw', 'throw new Error(secret);']
])('real wrapper emits one fixed error for a runner %s', async (_, body) => {
  const root = await temporaryRoot();
  await cp(entry, join(root, 'command.mjs'));
  await symlink(realpathSync('node_modules'), join(root, 'node_modules'), 'dir');
  await writeFile(join(root, 'tool-update.mjs'), `const secret = ${JSON.stringify(`${token} ${privatePath}`)};\nexport function runToolUpdate() { ${body} }\n`);
  const child = execute(process.execPath, ['command.mjs', 'discover', ...discoverArgs(root)], root);
  expectLine(child, 2, { status: 'internal_error' });
  expectNoPrivateData(child.stdout + child.stderr);
});

async function isolatedProject(root: string) {
  const project = join(root, 'project');
  await mkdir(join(project, 'scripts'), { recursive: true });
  await cp('scripts/tool-update', join(project, 'scripts/tool-update'), {
    recursive: true
  });
  for (const path of new Set([entry, 'scripts/tool-update.mjs', ...sourcePathAllowlist])) {
    await mkdir(dirname(join(project, path)), { recursive: true });
    await cp(path, join(project, path));
  }
  await symlink(realpathSync('node_modules'), join(project, 'node_modules'), 'dir');
  return project;
}

function preloader() {
  return `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
globalThis.fetch = () => { throw new Error('unexpected fixture network access'); };
if (process.argv[1]?.endsWith('/${entry}')) {
  const NativeDate = Date;
  const epoch = NativeDate.parse(${JSON.stringify(instant)});
  globalThis.Date = class extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [epoch])); }
    static now() { return epoch; }
  };
  const deny = () => {
    process.stderr.write('unexpected access to fixture private state or network\\n');
    throw new Error('forbidden fixture access');
  };
  const home = process.env.HOME;
  const guard = original => function (file, ...args) {
    const path = file instanceof URL ? fileURLToPath(file) : Buffer.isBuffer(file) ? file.toString() : file;
    if (typeof path === 'string' && (resolve(path) === home || resolve(path).startsWith(home + sep))) deny();
    return original.call(this, file, ...args);
  };
  for (const name of ['access', 'open', 'readFile', 'stat', 'lstat', 'readdir', 'realpath']) {
    // Preserve realpath's native variant used by TypeScript's node system.
    for (const key of [name, name + 'Sync']) {
      const original = fs[key];
      fs[key] = guard(original);
      if (original.native) fs[key].native = guard(original.native);
    }
    fs.promises[name] = guard(fs.promises[name]);
  }
  fs.createReadStream = guard(fs.createReadStream);
  syncBuiltinESMExports();
  globalThis.fetch = process.argv[2] === 'assess'
    ? deny
    : (${fixtureTransport.toString()})(process.env.FIXTURE_MODE, process.env.HARNESS_DELTA_GITHUB_TOKEN,
        ${JSON.stringify(privatePath)}, ${JSON.stringify(rawError)});
}
`;
}

test('real Node and npm produce bounded private JSON while npm assessment never reads user state', async () => {
  const root = await temporaryRoot();
  const project = await isolatedProject(root);
  const out = join(root, 'output');
  const loader = join(root, 'transport.mjs');
  const home = join(root, 'private-home');
  const tmp = join(root, 'scratch');
  for (const path of ['.codex/sessions/fixture.jsonl', '.codex/config.toml', '.claude/settings.json', '.harness-delta/data.db']) {
    const target = join(home, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, token);
  }
  await mkdir(tmp);
  await writeFile(loader, preloader());
  const env = {
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
    HOME: home,
    TMPDIR: tmp,
    NODE_OPTIONS: `--import=${pathToFileURL(loader).href}`,
    npm_config_cache: join(root, 'npm-cache'),
    npm_config_userconfig: join(root, 'user.npmrc'),
    npm_config_globalconfig: join(root, 'global.npmrc'),
    HARNESS_DELTA_GITHUB_TOKEN: token,
    FIXTURE_MODE: 'ok'
  };
  const before = await inventory(project);
  const expected = await discover(join(root, 'expected'));
  if (expected.output.status !== 'metadata_reconciled') {
    throw new Error('expected reconciled metadata');
  }
  const direct = execute(process.execPath, [entry, 'discover', ...discoverArgs(out)], project, env);
  expectLine(direct, 0, expected.output);
  const npm = (command: string, args: readonly string[], mode = 'ok') =>
    execute('npm', ['run', '--silent', `tool-update:${command}`, '--', ...args], project, { ...env, FIXTURE_MODE: mode });
  expectLine(npm('discover', discoverArgs(out)), 0, expected.output);
  const failure = await discover(join(root, 'expected'), instant, 'http');
  const failed = npm('discover', discoverArgs(out), 'http');
  expectLine(failed, 2, failure.output);
  expectNoPrivateData(failed.stdout + failed.stderr);

  const assessArgs = [
    '--manifest',
    join(out, 'candidates', `${expected.output.candidate_id}.json`),
    '--observation',
    join(out, 'observations', `${expected.output.observation_id}.json`),
    '--out',
    out
  ];
  const assessed = await runToolUpdateCommand(['assess', ...assessArgs], {
    root: project
  });
  if (assessed.output.status !== 'assessment_created') {
    throw new Error(`expected static assessment, got ${assessed.output.status}`);
  }
  const assessmentProcess = npm('assess', assessArgs);
  expectLine(assessmentProcess, 0, assessed.output);
  expectLine(execute(process.execPath, [entry, 'assess', ...assessArgs], project, env), 0, assessed.output);
  const row = assessmentSchema.parse(await record(out, 'assessments', assessed.output.assessment_id));
  expect(row.lanes.length).toBeGreaterThan(0);
  for (const lane of row.lanes) {
    expect(lane.gates).toMatchObject({
      contracts_reviewed: 'unknown',
      admission: 'not_assessed',
      default_promotion: 'not_assessed'
    });
    expect(lane.live).toEqual({
      invalidation: 'not_assessed',
      binary: 'not_assessed',
      permissions: 'not_assessed',
      config: 'not_assessed',
      authentication: 'not_assessed'
    });
  }
  expectNoPrivateData(direct.stdout + assessmentProcess.stdout);
  for (const entry of await readdir(out, {
    recursive: true,
    withFileTypes: true
  })) {
    if (entry.isFile()) {
      expect(entry.name).toMatch(/^[a-f0-9]{64}\.json$/);
      expectNoPrivateData(await readFile(join(entry.parentPath, entry.name), 'utf8'));
    }
  }
  expect(await inventory(project)).toEqual(before);
}, 30_000);
