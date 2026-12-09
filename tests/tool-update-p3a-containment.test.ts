// allow: SIZE_OK — the rollout keeps all containment evidence in one focused suite.
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertKeylessContainmentEnvironment,
  type ContainmentConnectProxy,
  createContainmentConnectProxy,
  HostQuarantineController,
  type ProxyEvent,
  type QuarantineClearance,
  renderPfContainmentRules,
  runContainedProcessGroup,
  runR2BackendDeniedProbe,
  scanCredentialResidue,
  validatePfContainmentRules,
  validateRunnerIsolation,
  verifyProcessTreeTeardown
} from '../scripts/tool-update/control-plane/containment.mjs';
import type { ReviewAttestation } from '../scripts/tool-update/control-plane/principals.mjs';

const host = '127.0.0.1';
const dirs: string[] = [];
const sockets = new Set<Socket>();
const cleanup: (() => Promise<void>)[] = [];
const hash = (content: string) => createHash('sha256').update(content).digest('hex');

function tempDir() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'hd-containment-'));
  dirs.push(dir);
  return dir;
}

function track(socket: Socket) {
  sockets.add(socket);
  socket.once('close', () => sockets.delete(socket));
  return socket;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const socket of sockets) socket.destroy();
  try {
    await Promise.all(
      cleanup
        .splice(0)
        .reverse()
        .map(close => close())
    );
  } finally {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

async function proxy(input: Parameters<typeof createContainmentConnectProxy>[0]) {
  const handle = await createContainmentConnectProxy(input);
  cleanup.push(() => handle.close());
  return handle;
}

async function loopbackEcho() {
  let connections = 0;
  const server = createServer(socket => {
    connections++;
    track(socket).on('error', () => socket.destroy());
    socket.pipe(socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  cleanup.push(() => new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve()))));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('echo listener has no TCP address');
  }
  return {
    target: `${host}:${address.port}`,
    connections: () => connections
  };
}

function handshake(handle: ContainmentConnectProxy, method: string, path: string) {
  return new Promise<{ status: number | undefined; socket?: Socket }>((resolve, reject) => {
    const req = request({ host, port: handle.port, method, path }, response => {
      response.resume();
      response.once('end', () => resolve({ status: response.statusCode }));
    });
    req.once('connect', (response, socket) => {
      track(socket);
      socket.on('error', () => socket.destroy());
      resolve({ status: response.statusCode, socket });
    });
    req.once('error', reject);
    req.setTimeout(2000, () => req.destroy(new Error('proxy handshake timed out')));
    req.end();
  });
}

function receive(socket: Socket, complete: (text: string) => boolean) {
  return new Promise<string>((resolve, reject) => {
    let text = '';
    function data(chunk: Buffer) {
      text += chunk.toString('utf8');
      if (!complete(text)) return;
      socket.off('close', prematureClose);
      socket.off('data', data);
      resolve(text);
    }
    const prematureClose = () => reject(new Error('socket closed before expected bytes'));
    socket.once('close', prematureClose);
    socket.on('data', data);
  });
}

function witnessClosedPort(port: number) {
  return new Promise<string | undefined>(resolve => {
    const socket = track(connect({ host, port }));
    socket.once('connect', () => {
      socket.destroy();
      resolve('connected');
    });
    socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code));
    socket.setTimeout(1000, () => {
      socket.destroy();
      resolve('timeout');
    });
  });
}

describe('runner isolation and keyless gate', () => {
  const config = {
    codex: {
      runnerUser: 'hd-runner-codex',
      uid: 501,
      gid: 601,
      homeDir: '/Runner/Codex',
      runRoot: '/Run/Codex',
      tmpDir: '/Tmp/Codex',
      proxyPort: 10024
    },
    claude_code: {
      runnerUser: 'hd-runner-claude',
      uid: 502,
      gid: 602,
      homeDir: '/Runner/Claude',
      runRoot: '/Run/Claude',
      tmpDir: '/Tmp/Claude',
      proxyPort: 10026
    }
  };

  it('accepts strict, disjoint D7 runner configurations', () => {
    expect(validateRunnerIsolation(config)).toEqual(config);
  });

  it.each([
    { uid: 0 },
    { uid: 501 },
    { gid: 601 },
    { proxyPort: 10024 },
    { proxyPort: 1023 },
    { runnerUser: 'hd-runner-codex' },
    { homeDir: '/runner/CODEX/child' },
    { runRoot: '/Runner/Claude/nested' },
    { tmpDir: 'relative' },
    { tmpDir: '/Tmp/../other' },
    { extra: true }
  ])('refuses overlap, aliasing or out-of-contract runner inputs (%j)', change => {
    expect(() =>
      validateRunnerIsolation({
        ...config,
        claude_code: { ...config.claude_code, ...change }
      })
    ).toThrow('runner_isolation_violation');
  });

  it.each([
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'GITHUB_TOKEN',
    'HARNESS_DELTA_TRIAL_TEST',
    'HARNESS_DELTA_ISSUER_TEST',
    'HARNESS_DELTA_USAGE_TEST'
  ])('rejects credential variable %s even if its value is empty', key => {
    const dir = tempDir();
    expect(() =>
      assertKeylessContainmentEnvironment({
        env: { [key]: '' },
        credentialDirs: [dir]
      })
    ).toThrow('trial_credential_present_before_p3a');
  });

  it('proves absence only in inspected empty credential directories', () => {
    const dir = tempDir();
    const input = { env: { LANG: 'C' }, credentialDirs: [dir] };
    expect(() => assertKeylessContainmentEnvironment(input)).not.toThrow();
    expect(() =>
      assertKeylessContainmentEnvironment({
        ...input,
        credentialDirs: []
      })
    ).toThrow('trial_credential_present_before_p3a');
    expect(() =>
      assertKeylessContainmentEnvironment({
        ...input,
        credentialDirs: [join(dir, 'missing')]
      })
    ).toThrow('trial_credential_present_before_p3a');
    writeFileSync(join(dir, '.hidden'), '');
    expect(() => assertKeylessContainmentEnvironment(input)).toThrow('trial_credential_present_before_p3a');
  });
});

describe('render-only PF rules', () => {
  const cfg = { runnerUser: 'hd-runner-codex', proxyPort: 39001 } as const;
  const pass = 'pass out quick on lo0 inet proto tcp from any to 127.0.0.1 port 39001 user hd-runner-codex keep state';
  const block = 'block drop out quick proto { tcp, udp } all user hd-runner-codex';
  const icmp = 'block drop out quick proto { icmp, icmp6 } all';
  const rules = `${pass}\n${block}\n`;

  it('emits exactly one narrow pass and a runner-scoped TCP/UDP block without host-wide rules', () => {
    expect(renderPfContainmentRules(cfg)).toBe(rules);
    expect(validatePfContainmentRules(`# Synthetic rule fixture\n\n\t${rules}`, cfg)).toBe(true);
  });

  it.each([
    rules.replace('on lo0', 'on en0'),
    rules.replace(host, '127.0.0.2'),
    rules.replace('39001', '39002'),
    rules.replace(' port 39001', ''),
    rules.replace(block, ''),
    `${rules}${icmp}\n`,
    rules.replace('hd-runner-codex', 'hd-runner-claude'),
    `${rules}${pass}\n`,
    `# Ignore the next line \\\n${rules}`,
    `${block}\n${pass}\n`,
    `${rules}block drop out quick all\n`
  ])('rejects silent policy broadening or a nonmatching deny (%j)', invalid => {
    expect(() => validatePfContainmentRules(invalid, cfg)).toThrow('pf_rule_violation');
  });
});

describe('loopback CONNECT and R2', () => {
  it('denies a backend CONNECT with no upstream dial and retains only a sanitized denial', async () => {
    const echo = await loopbackEcho();
    const events: ProxyEvent[] = [];
    const server = await proxy({
      allowedDestinations: [],
      maxTunnels: 0,
      tunnelDeadlineMs: 2000,
      onEvent: event => events.push(event)
    });
    const denied = await handshake(server, 'CONNECT', echo.target);

    expect(denied.status).toBe(403);
    expect(echo.connections()).toBe(0);
    expect(events).toEqual([
      {
        reason: 'destination_not_allowed',
        target: echo.target
      }
    ]);
    expect(server.telemetry()).toEqual({
      tunnels_opened: 0,
      tunnels_denied: 1,
      tunnels_deadline_closed: 0,
      active_tunnels: 0
    });
  });

  it('rejects non-CONNECT methods and does not expose malformed targets', async () => {
    const events: ProxyEvent[] = [];
    const server = await proxy({
      allowedDestinations: [],
      maxTunnels: 0,
      tunnelDeadlineMs: 2000,
      onEvent: event => events.push(event)
    });

    expect((await handshake(server, 'POST', '/opaque-synthetic')).status).toBe(405);
    expect((await handshake(server, 'CONNECT', `${host}:00080`)).status).toBe(403);
    expect(events).toEqual([
      { reason: 'method_not_allowed', target: null },
      { reason: 'destination_not_allowed', target: null }
    ]);
  });

  it('forwards pipelined opaque bytes and enforces a lifetime tunnel budget before dialing', async () => {
    const echo = await loopbackEcho();
    const events: ProxyEvent[] = [];
    const server = await proxy({
      allowedDestinations: [echo.target],
      maxTunnels: 1,
      tunnelDeadlineMs: 3000,
      onEvent: event => events.push(event)
    });
    const client = track(connect({ host, port: server.port }));
    client.on('error', () => client.destroy());
    const reply = receive(client, text => text.endsWith('opaque-hello'));
    client.write(`CONNECT ${echo.target} HTTP/1.1\r\nHost: ${echo.target}\r\n\r\nopaque-hello`);

    expect(await reply).toMatch(/^HTTP\/1\.1 200 [^\r]+\r\n\r\nopaque-hello$/u);
    const closed = new Promise<void>(resolve => client.once('close', () => resolve()));
    client.end();
    await closed;
    const attempts = await Promise.all([handshake(server, 'CONNECT', echo.target), handshake(server, 'CONNECT', echo.target)]);
    expect(attempts.map(result => result.status)).toEqual([429, 429]);
    expect(events).toEqual([
      { reason: 'tunnel_limit_exceeded', target: echo.target },
      { reason: 'tunnel_limit_exceeded', target: echo.target }
    ]);
    expect(echo.connections()).toBe(1);
  });

  it('terminates both ends of an idle tunnel on the hard deadline', async () => {
    const echo = await loopbackEcho();
    const events: ProxyEvent[] = [];
    const server = await proxy({
      allowedDestinations: [echo.target],
      maxTunnels: 1,
      tunnelDeadlineMs: 300,
      onEvent: event => events.push(event)
    });
    const { status, socket } = await handshake(server, 'CONNECT', echo.target);
    if (!socket) throw new Error('CONNECT did not provide a socket');
    expect(status).toBe(200);
    await new Promise<void>(resolve => socket.once('close', () => resolve()));
    expect(events).toEqual([
      {
        reason: 'tunnel_deadline_exceeded',
        target: echo.target
      }
    ]);
    await server.close();
    expect(server.telemetry()).toEqual({
      tunnels_opened: 1,
      tunnels_denied: 0,
      tunnels_deadline_closed: 1,
      active_tunnels: 0
    });
    expect([...sockets].filter(socket => !socket.destroyed)).toHaveLength(0);
  });

  it('closes active tunnels, idle clients and the listener on launcher shutdown', async () => {
    const echo = await loopbackEcho();
    const server = await proxy({
      allowedDestinations: [echo.target],
      maxTunnels: 1,
      tunnelDeadlineMs: 3000
    });
    const active = await handshake(server, 'CONNECT', echo.target);
    const idle = track(connect({ host, port: server.port }));
    idle.on('error', () => idle.destroy());
    await new Promise<void>(resolve => idle.once('connect', resolve));
    if (!active.socket) throw new Error('CONNECT did not provide a socket');
    const closed = [active.socket, idle].map(socket => new Promise<void>(resolve => socket.once('close', () => resolve())));

    await Promise.all([server.close(), server.close(), ...closed]);
    expect(server.telemetry()).toEqual({
      tunnels_opened: 1,
      tunnels_denied: 0,
      tunnels_deadline_closed: 0,
      active_tunnels: 0
    });
    expect(await witnessClosedPort(server.port)).toBe('ECONNREFUSED');
  });

  it('proves the real synthetic child received 403 and the child and proxy were torn down', async () => {
    expect(await runR2BackendDeniedProbe()).toEqual({
      ok: true,
      backend_denied: true,
      teardown_verified: true,
      proxy_closed: true
    });
  });
});

const stubbornListener = `
process.on('SIGTERM', () => {});
require('node:net').createServer().listen(0, '${host}', function () {
  process.send({ pid: process.pid, port: this.address().port });
});
`;
const spawnListener = `
const { writeFileSync } = require('node:fs');
const grand = require('node:child_process').spawn(process.execPath, ['-e', process.argv[1]], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
grand.on('message', info => {
  writeFileSync(process.argv[2], String(info.pid) + ':' + String(info.port));
  process.exit(0);
});
`;

function listenerWitness(path: string) {
  const [pid, port] = readFileSync(path, 'utf8').split(':').map(Number);
  if (pid === undefined || port === undefined || !Number.isSafeInteger(pid) || pid <= 1 || !Number.isSafeInteger(port) || port <= 0 || port > 65535) {
    throw new Error('invalid synthetic listener witness');
  }
  return { pid, port };
}

function stopWitnessListener(path: string) {
  try {
    const { pid } = listenerWitness(path);
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && (error.code === 'ESRCH' || error.code === 'ENOENT'))) throw error;
  }
}

describe('owned process groups', () => {
  it('tears down a SIGTERM-ignoring grandchild and independently checks its listener after a normal leader exit', async () => {
    const witness = join(tempDir(), 'listener');
    try {
      const result = await runContainedProcessGroup({
        command: process.execPath,
        args: ['-e', spawnListener, stubbornListener, witness],
        maxWallMs: 2000
      });

      const { pid, port } = listenerWitness(witness);
      expect(result).toMatchObject({
        ok: true,
        exitCode: 0,
        timedOut: false,
        teardown_verified: true,
        surviving_pids: []
      });
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      expect(await witnessClosedPort(port)).toBe('ECONNREFUSED');
    } finally {
      stopWitnessListener(witness);
    }
  });

  it('refuses to verify a group with a live listener, then tears it down on abort', async () => {
    const witness = join(tempDir(), 'group');
    const abort = new AbortController();
    const child = runContainedProcessGroup({
      command: process.execPath,
      args: [
        '-e',
        `require('node:net').createServer().listen(0, '${host}', function () {
        require('node:fs').writeFileSync(process.argv[1], process.pid + ':' + this.address().port);
      });`,
        witness
      ],
      maxWallMs: 3500,
      signal: abort.signal
    });
    try {
      await expect.poll(() => listenerWitness(witness), { timeout: 1500 }).toHaveProperty('pid');
      const { pid, port } = listenerWitness(witness);
      expect(await witnessClosedPort(port)).toBe('connected');
      expect(await verifyProcessTreeTeardown(pid, { timeoutMs: 150 })).toEqual({ teardown_verified: false, surviving_pids: [pid] });
      abort.abort();
      expect(await child).toMatchObject({
        ok: false,
        timedOut: false,
        teardown_verified: true,
        surviving_pids: []
      });
      expect(await witnessClosedPort(port)).toBe('ECONNREFUSED');
    } finally {
      abort.abort();
      await child;
    }
  });

  it('returns only bounded output counts and excludes ambient environment variables', async () => {
    vi.stubEnv('P3A_SYNTHETIC_AMBIENT', 'fixture');
    const dir = tempDir();
    const result = await runContainedProcessGroup({
      command: process.execPath,
      args: [
        '-e',
        `if ('P3A_SYNTHETIC_AMBIENT' in process.env || process.env.HOME !== process.argv[1]) process.exit(2);
      process.stdout.write('x'.repeat(32768)); process.stderr.write('z'.repeat(49152));`,
        dir
      ],
      env: { HOME: dir },
      maxWallMs: 2000
    });
    expect(typeof result.pgid).toBe('number');
    expect(result).toEqual({
      ok: true,
      exitCode: 0,
      signal: null,
      pgid: result.pgid,
      timedOut: false,
      teardown_verified: true,
      surviving_pids: [],
      stdout_bytes: 16384,
      stderr_bytes: 16384
    });
  });

  it('marks a wall timeout as unsuccessful even after teardown is verified', async () => {
    const result = await runContainedProcessGroup({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      maxWallMs: 500,
      graceMs: 50
    });
    expect(result).toMatchObject({
      ok: false,
      timedOut: true,
      exitCode: null,
      teardown_verified: true,
      surviving_pids: []
    });
  });
});

describe('hashed file residue', () => {
  it('finds each supported credential shape without returning plaintext or full hashes', () => {
    const dir = tempDir();
    const tokens = [
      `sk-proj-${'f'.repeat(28)}`,
      'synthetic-bearer-token',
      'synthetic-oauth-token',
      '-----BEGIN PRIVATE KEY-----\nZml4dHVyZQ==\n-----END PRIVATE KEY-----',
      '0123456789abcdef'.repeat(2)
    ];
    writeFileSync(join(dir, 'fixture'), [tokens[0], `Bearer ${tokens[1]}`, `oauth_token="${tokens[2]}"`, tokens[3], tokens[4], tokens[0]].join('\n'));
    const result = scanCredentialResidue({
      roots: [dir],
      releasedKeyHashes: tokens.map(hash)
    });
    expect(result).toEqual({
      cleanup_certain: false,
      files_scanned: 1,
      matched_hash_count: 5,
      reason: 'credential_residue_match'
    });
  });

  it('counts only hashes selected by the launcher and accepts a complete clean scan', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'fixture'), 'Bearer synthetic-unrelated-value');
    const result = scanCredentialResidue({
      roots: [dir],
      releasedKeyHashes: [hash('synthetic-other-value')]
    });
    expect(result).toEqual({
      cleanup_certain: true,
      files_scanned: 1,
      matched_hash_count: 0,
      reason: null
    });
  });

  it.each([{ maxFiles: 0 }, { maxBytesPerFile: 2 }, { maxDepth: 0 }])('fails closed on a scan budget (%j)', budget => {
    const dir = tempDir();
    writeFileSync(join(dir, 'fixture'), 'fixture');
    expect(
      scanCredentialResidue({
        roots: [dir],
        releasedKeyHashes: [],
        ...budget
      })
    ).toEqual({
      cleanup_certain: false,
      files_scanned: 0,
      matched_hash_count: 0,
      reason: 'scan_budget_exceeded'
    });
  });

  it('fails closed on a missing root, noncanonical root and symlink in an ancestor', () => {
    const dir = tempDir();
    const alias = join(dir, 'alias');
    const target = tempDir();
    mkdirSync(join(target, 'nested'));
    symlinkSync(target, alias);
    for (const root of [join(dir, 'missing'), `${dir}/./alias`, `${dir}/\0`]) {
      expect(scanCredentialResidue({ roots: [root], releasedKeyHashes: [] }).reason).toBe('scan_incomplete_unreadable');
    }
    for (const root of [dir, join(alias, 'nested')]) {
      expect(scanCredentialResidue({ roots: [root], releasedKeyHashes: [] }).reason).toBe('unsafe_symlink_residue');
    }
  });
});

function quarantineFixture() {
  const dir = tempDir();
  const reviewerUid = process.getuid?.();
  if (!reviewerUid) {
    throw new Error('synthetic review must run as a non-root user');
  }
  const controller = new HostQuarantineController({
    approverUserId: 93,
    reviewerUid,
    reviewChannelDir: dir,
    reviewSubject: {
      generation: 4,
      tree_sha: 'a'.repeat(40),
      base_commit: 'b'.repeat(40),
      evidence_digests: [hash('fixture')]
    }
  });
  return { dir, controller };
}

const cleanupOutcome = {
  lane: 'codex',
  run_id: 'synthetic-run',
  teardown_verified: true,
  proxy_closed: true,
  residue_scan: {
    cleanup_certain: true,
    files_scanned: 1,
    matched_hash_count: 0,
    reason: null
  }
} as const;

function clearanceFixture() {
  const { controller, dir } = quarantineFixture();
  const state = controller.recordCleanupOutcome({
    ...cleanupOutcome,
    proxy_closed: false
  });
  if (!state.quarantined) {
    throw new Error('proxy cleanup failure did not quarantine');
  }
  const clearance: QuarantineClearance = {
    quarantine_id: state.quarantine_id,
    approver_user_id: 93,
    affected_keys_revoked: true,
    host_remediated: true,
    cleared_at: '2026-01-01T00:00:00.000Z'
  };
  const review: ReviewAttestation = {
    ...controller.expectedClearanceReview(clearance),
    schema_version: 1,
    kind: 'review_attestation',
    implementer_model_family: 'openai',
    reviewer_model_family: 'anthropic',
    verdict: 'approve',
    recorded_at: '2026-01-01T00:00:00.000Z'
  };
  const reviewPath = join(dir, `${state.quarantine_id}.json`);
  return { controller, clearance, review, reviewPath };
}

describe('shared host quarantine', () => {
  it('quarantines both lanes when supplied malformed cleanup evidence', () => {
    const { controller } = quarantineFixture();
    const outcome = controller.recordCleanupOutcome({
      lane: 'claude_code',
      run_id: cleanupOutcome.run_id,
      proxy_closed: true,
      teardown_verified: true
    });
    expect(outcome).toMatchObject({
      quarantined: true,
      trigger_reason: 'cleanup_outcome_invalid',
      trigger_lane: 'claude_code'
    });
    for (const lane of ['codex', 'claude_code'] as const) {
      expect(controller.isLaneAllowed(lane)).toMatchObject({
        ok: false,
        reason: 'host_quarantined'
      });
    }
  });
  it('uses a teardown veto to quarantine both lanes and does not clear on a later clean receipt', async () => {
    const { controller } = quarantineFixture();
    const result = await runContainedProcessGroup({
      command: process.execPath,
      args: ['-e', ''],
      maxWallMs: 2000,
      teardownCheck: () => false
    });
    expect(result).toMatchObject({
      ok: false,
      exitCode: 0,
      teardown_verified: false
    });
    const state = controller.recordCleanupOutcome({
      ...cleanupOutcome,
      teardown_verified: result.teardown_verified
    });
    expect(state).toMatchObject({
      quarantined: true,
      trigger_lane: 'codex',
      trigger_reason: 'teardown_unverified'
    });
    if (!state.quarantined) {
      throw new Error('cleanup uncertainty must quarantine');
    }
    expect(controller.recordCleanupOutcome(cleanupOutcome)).toEqual(state);
    for (const lane of ['codex', 'claude_code'] as const) {
      expect(controller.isLaneAllowed(lane)).toEqual({
        ok: false,
        reason: 'host_quarantined',
        quarantine_id: state.quarantine_id
      });
    }
  });

  it('blocks both lanes if a residue scan is incomplete despite verified process and proxy cleanup', () => {
    const { controller } = quarantineFixture();
    const residue_scan = scanCredentialResidue({
      roots: [join(tempDir(), 'absent')],
      releasedKeyHashes: []
    });
    const state = controller.recordCleanupOutcome({
      ...cleanupOutcome,
      lane: 'claude_code',
      residue_scan
    });
    expect(state).toMatchObject({
      quarantined: true,
      trigger_lane: 'claude_code',
      trigger_reason: 'scan_incomplete_unreadable'
    });
    expect(controller.isLaneAllowed('codex')).toMatchObject({
      ok: false,
      reason: 'host_quarantined'
    });
  });

  it('requires a complete clearance and a pinned independent approval bound to the exact clearance', () => {
    const { controller, clearance, review, reviewPath } = clearanceFixture();
    expect(controller.clearQuarantine(clearance)).toEqual({
      ok: false,
      reason: 'forged_review_channel'
    });
    writeFileSync(reviewPath, JSON.stringify({ ...review, reviewer_model_family: 'openai' }), { mode: 0o600 });
    expect(controller.clearQuarantine(clearance)).toEqual({
      ok: false,
      reason: 'same_model_family'
    });
    writeFileSync(reviewPath, JSON.stringify({ ...review, verdict: 'changes_requested' }));
    expect(controller.clearQuarantine(clearance)).toEqual({
      ok: false,
      reason: 'quarantine_clearance_invalid'
    });
    writeFileSync(reviewPath, JSON.stringify(review));
    chmodSync(reviewPath, 0o666);
    expect(controller.clearQuarantine(clearance)).toEqual({
      ok: false,
      reason: 'forged_review_channel'
    });
    chmodSync(reviewPath, 0o600);
    for (const change of [{ affected_keys_revoked: false }, { host_remediated: false }, { approver_user_id: 94 }, { cleared_at: '2026-01-02T00:00:00.000Z' }]) {
      expect(controller.clearQuarantine({ ...clearance, ...change })).toEqual({ ok: false, reason: 'quarantine_clearance_invalid' });
    }
    expect(controller.isLaneAllowed('claude_code')).toMatchObject({
      ok: false,
      reason: 'host_quarantined'
    });
    expect(controller.clearQuarantine(clearance)).toEqual({ ok: true });
    expect(controller.isLaneAllowed('codex')).toEqual({ ok: true });
    expect(controller.isLaneAllowed('claude_code')).toEqual({ ok: true });
  });

  it('cannot reuse a clearance after a subsequent uncertainty under a new quarantine ID', () => {
    const { controller, clearance, review, reviewPath } = clearanceFixture();
    writeFileSync(reviewPath, JSON.stringify(review), { mode: 0o600 });
    const state = controller.recordCleanupOutcome({
      ...cleanupOutcome,
      proxy_closed: false,
      run_id: 'another-synthetic-run'
    });

    expect(state).toMatchObject({
      quarantined: true,
      trigger_reason: 'proxy_cleanup_unverified',
      first_trigger: {
        quarantine_id: clearance.quarantine_id,
        run_id: cleanupOutcome.run_id
      }
    });
    expect(controller.clearQuarantine(clearance)).toEqual({
      ok: false,
      reason: 'quarantine_clearance_invalid'
    });
  });
});
