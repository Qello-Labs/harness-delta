import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runToolUpdateCommand } from '../scripts/tool-update-command.mjs';
import { type EventInput, type EventRow, verifyLocalEventLog, withLocalEventLog } from '../scripts/tool-update/event-log.mjs';
import { runScheduledDiscovery } from '../scripts/tool-update/scheduled-discovery.mjs';

let root: string;
let paths: { stateDb: string; anchorFile: string };
const genesis = '0'.repeat(64);

beforeEach(async () => {
  root = await mkdtemp(join(realpathSync(tmpdir()), 'discovery-events-'));
  paths = {
    stateDb: join(root, 'db', 'state.sqlite'),
    anchorFile: join(root, 'anchor', 'events.jsonl')
  };
});
afterEach(async () => rm(root, { recursive: true, force: true }));

const date = (day: number) => `2026-12-${String(day).padStart(2, '0')}`;
const instant = (day: number) => `${date(day)}T03:04:05.000Z`;
const input = (lane: EventInput['lane'], day: number): EventInput => ({
  lane,
  event_kind: 'candidate_detected',
  period_key: date(day),
  occurred_at: instant(day),
  candidate_id: 'a'.repeat(64),
  observation_id: 'b'.repeat(64),
  result_status: 'metadata_reconciled'
});
const stateFlags = () => ['--state-db', paths.stateDb, '--anchor-file', paths.anchorFile];

function hashEvent(row: EventRow) {
  const fields = Object.keys(row)
    .filter(key => key !== 'event_hash')
    .sort();
  const json = JSON.stringify(row, fields);
  return createHash('sha256').update(`${json}\n`).digest('hex');
}

test('chains each lane independently and enforces SQLite WAL, per-day uniqueness, and append-only triggers', async () => {
  const [codex, claude, next] = await withLocalEventLog(paths, eventLog => {
    const rows = [eventLog.append(input('codex', 9)), eventLog.append(input('claude_code', 9)), eventLog.append(input('codex', 10))];
    expect(() => eventLog.append(input('codex', 9))).toThrow('UNIQUE constraint failed: events.lane, events.period_key');
    return rows;
  });
  if (!codex || !claude || !next) {
    throw new Error('expected all three fixture events');
  }
  expect([codex, claude, next].map(row => [row.seq, row.prev_hash, row.event_hash])).toEqual([
    [1, genesis, hashEvent(codex)],
    [1, genesis, hashEvent(claude)],
    [2, codex.event_hash, hashEvent(next)]
  ]);
  const anchor = await readFile(paths.anchorFile, 'utf8');
  expect(
    anchor
      .trimEnd()
      .split('\n')
      .map(line => JSON.parse(line) as unknown)
  ).toEqual(
    [codex, claude, next].map(({ lane, seq, prev_hash, event_hash, occurred_at }) => ({
      schema_version: 1,
      mode: 'local',
      lane,
      seq,
      prev_hash,
      event_hash,
      occurred_at
    }))
  );
  expect(verifyLocalEventLog(paths)).toEqual({
    codex: { seq: 2, head_hash: next.event_hash },
    claude_code: { seq: 1, head_hash: claude.event_hash }
  });
  const db = new Database(paths.stateDb, { fileMustExist: true });
  try {
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(() => db.exec("UPDATE events SET result_status = 'discovery_incomplete' WHERE lane = 'codex'")).toThrow('append_only_event_log');
    expect(() => db.exec("DELETE FROM events WHERE lane = 'claude_code'")).toThrow('append_only_event_log');
  } finally {
    db.close();
  }
});

test('rejects nested, same, ancestor, hard-linked, or symlinked state paths before opening SQLite', async () => {
  const dbDir = dirname(paths.stateDb);
  const anchorDir = dirname(paths.anchorFile);
  await mkdir(dbDir);
  await mkdir(anchorDir);
  const alias = join(root, 'alias');
  await symlink(anchorDir, alias, 'dir');
  const dbLink = join(dbDir, 'symlink.sqlite');
  await symlink(join(dbDir, 'not-created'), dbLink);
  const anchorLink = join(anchorDir, 'link');
  await symlink(join(anchorDir, 'not-created'), anchorLink);
  const hardLink = join(anchorDir, 'hard-link');
  await writeFile(paths.anchorFile, '');
  await link(paths.anchorFile, hardLink);
  const cases = [
    { ...paths, anchorFile: join(dbDir, 'nested.jsonl') },
    { ...paths, anchorFile: paths.stateDb },
    { ...paths, anchorFile: dbDir },
    { ...paths, anchorFile: join(alias, 'events.jsonl') },
    { ...paths, stateDb: join(alias, 'state.sqlite') },
    { ...paths, anchorFile: anchorLink },
    { ...paths, stateDb: dbLink },
    { ...paths, anchorFile: hardLink }
  ];
  for (const unsafe of cases) {
    const action = vi.fn();
    await expect(withLocalEventLog(unsafe, action)).rejects.toMatchObject({
      code: 'unsafe_output'
    });
    expect(() => verifyLocalEventLog(unsafe)).toThrow('unsafe_output');
    expect(action).not.toHaveBeenCalled();
  }
  expect(await readdir(dbDir)).toEqual(['symlink.sqlite']);
  expect((await readdir(anchorDir)).sort()).toEqual(['events.jsonl', 'hard-link', 'link']);
});

async function expectAllLanesStopped() {
  const fetchImpl = vi.fn<typeof fetch>();
  const expected = {
    exitCode: 2,
    output: { status: 'anchor_integrity_failed' }
  };
  for (const lane of ['codex', 'claude_code']) {
    expect(
      await runScheduledDiscovery(['--product', lane, '--out', join(root, 'never-created'), ...stateFlags()], { fetchImpl, now: () => instant(11) })
    ).toEqual(expected);
  }
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(lstatSync(join(root, 'never-created'), { throwIfNoEntry: false })).toBeUndefined();
  expect(lstatSync(`${paths.stateDb}.lock`, { throwIfNoEntry: false })).toBeUndefined();
  expect(
    await runToolUpdateCommand(['verify-event-log', ...stateFlags()], {
      fetchImpl
    })
  ).toEqual(expected);
}

type Corruption = 'tamper' | 'divergence' | 'rollback' | 'loss' | 'missing DB' | 'bad mode' | 'bad version' | 'malformed tail' | 'unknown anchor field';
async function damage(kind: Corruption) {
  switch (kind) {
    case 'tamper':
    case 'bad mode':
    case 'bad version': {
      const db = new Database(paths.stateDb, { fileMustExist: true });
      try {
        if (kind === 'tamper') {
          db.exec(`DROP TRIGGER events_no_update; UPDATE events SET observation_id = '${'c'.repeat(64)}' WHERE lane = 'codex'`);
        } else {
          db.exec(`PRAGMA ignore_check_constraints = ON; UPDATE store_meta SET ${kind === 'bad mode' ? "anchoring_mode = 'anchored'" : 'schema_version = 2'}`);
        }
      } finally {
        db.close();
      }
      return;
    }
    case 'rollback':
      await copyFile(join(root, 'backup.sqlite'), paths.stateDb);
      return;
    case 'loss':
    case 'missing DB':
      await rm(kind === 'loss' ? paths.anchorFile : paths.stateDb);
      return;
    case 'divergence':
    case 'malformed tail':
    case 'unknown anchor field': {
      const text = await readFile(paths.anchorFile, 'utf8');
      const changed =
        kind === 'divergence'
          ? text.replace(instant(10), '2026-12-10T03:04:06.000Z')
          : kind === 'malformed tail'
            ? `${text}partial`
            : text.replace('"lane":"codex"', '"extra":true,"lane":"codex"');
      await writeFile(paths.anchorFile, changed);
    }
  }
}

test.each<Corruption>(['tamper', 'divergence', 'rollback', 'loss', 'missing DB', 'bad mode', 'bad version', 'malformed tail', 'unknown anchor field'])(
  '%s stops all lanes before any fetch',
  async kind => {
    await withLocalEventLog(paths, log => log.append(input('claude_code', 9)));
    await copyFile(paths.stateDb, join(root, 'backup.sqlite'));
    await withLocalEventLog(paths, log => log.append(input('codex', 10)));
    await damage(kind);
    await expectAllLanesStopped();
  }
);

test('a crash after SQLite commit but before the anchor append leaves a durable gap and stops all lanes', async () => {
  await withLocalEventLog(paths, log => log.append(input('claude_code', 9)));
  const anchorBefore = await readFile(paths.anchorFile, 'utf8');
  const attempt = await runScheduledDiscovery(['--product', 'codex', '--out', join(root, 'records'), ...stateFlags()], {
    now: () => instant(10),
    fetchImpl: () => Promise.resolve(new Response(null, { status: 502 })),
    failAnchorWriteForTest: () => {
      throw new Error('synthetic crash');
    }
  });
  expect(attempt).toEqual({
    exitCode: 2,
    output: { status: 'anchor_integrity_failed' }
  });
  expect(await readFile(paths.anchorFile, 'utf8')).toBe(anchorBefore);
  await expectAllLanesStopped();
  const db = new Database(paths.stateDb, {
    readonly: true,
    fileMustExist: true
  });
  try {
    expect(db.prepare('SELECT lane, seq, event_kind FROM events WHERE lane = ?').get('codex')).toEqual({
      lane: 'codex',
      seq: 1,
      event_kind: 'discovery_failed'
    });
  } finally {
    db.close();
  }
});

function verifyCli(args: readonly string[]) {
  const deny = 'data:text/javascript,globalThis.fetch=()=>{process.stderr.write("unexpected network");throw new Error("denied")};';
  const child = spawnSync(process.execPath, ['--import', deny, 'scripts/tool-update-command.mjs', 'verify-event-log', ...args], {
    encoding: 'utf8',
    timeout: 15_000
  });
  if (child.error) throw child.error;
  expect(child.stderr).toBe('');
  expect(child.stdout).toMatch(/^[^\r\n]+\n$/);
  return [child.status, JSON.parse(child.stdout) as unknown];
}

test('the real verifier is read-only for both an open WAL and a cleanly closed DB', async () => {
  const check = async (row: EventRow, filenames: string[]) => {
    const parent = dirname(paths.stateDb);
    expect((await readdir(parent)).sort()).toEqual(filenames);
    const inputs = [
      paths.anchorFile,
      paths.stateDb,
      ...filenames.filter(name => name.endsWith('-wal') || name.endsWith('-shm')).map(name => join(parent, name))
    ];
    const before = await Promise.all(inputs.map(path => readFile(path)));
    expect(verifyCli(stateFlags())).toEqual([
      0,
      {
        status: 'event_log_verified',
        anchoring_mode: 'local',
        lanes: {
          codex: { seq: 1, head_hash: row.event_hash },
          claude_code: { seq: 0, head_hash: genesis }
        }
      }
    ]);
    expect(await Promise.all(inputs.map(path => readFile(path)))).toEqual(before);
    expect((await readdir(parent)).sort()).toEqual(filenames);
  };
  const row = await withLocalEventLog(paths, async log => {
    const event = log.append(input('codex', 9));
    await check(event, ['state.sqlite', 'state.sqlite-shm', 'state.sqlite-wal', 'state.sqlite.lock']);
    return event;
  });
  await check(row, ['state.sqlite']);
  await rm(paths.anchorFile);
  expect(verifyCli(stateFlags())).toEqual([
    2,
    {
      status: 'anchor_integrity_failed'
    }
  ]);
  expect(verifyCli(['--state-db', paths.stateDb])).toEqual([
    2,
    {
      status: 'invalid_arguments'
    }
  ]);
  expect(verifyCli(['--state-db', paths.stateDb, '--anchor-file', join(dirname(paths.stateDb), 'unsafe')])).toEqual([2, { status: 'unsafe_output' }]);
});
