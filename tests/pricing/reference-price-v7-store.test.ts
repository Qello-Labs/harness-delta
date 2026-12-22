import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { main } from '../../src/cli.js';
import { Lifecycle } from '../../src/core/lifecycle.js';
import { putUsageWithEvidence } from '../../src/core/runtime-history.js';
import { EventV2Schema, RuntimeEvidenceSchema } from '../../src/flexible-contracts.js';
import { digest } from '../../src/pricing/price-catalog.js';
import { preparePriceCatalogRelease } from '../../src/pricing/price-catalog-release.js';
import { refreshOnlinePriceCatalog, type TrustedPriceCatalogSource } from '../../src/pricing/price-catalog-online.js';
import { preparePriceBasis, readPriceBasis, refreshPriceCatalog } from '../../src/pricing/price-catalog-store.js';
import { captureTaskCostSnapshot, createPriceRevaluation, readPriceRevaluation } from '../../src/comparison/reports/price-revaluation.js';
import { Store } from '../../src/store.js';
import { makeFlexibleFixture } from '../helpers/flexible-fixture.js';

const now = '2026-12-22T12:00:00Z';
const cutoff = '2026-01-01T00:00:10Z';
const bytes = (name = 'reference-catalog-2026-12-22-v7.json') => readFileSync(new URL(`../../config/prices/catalogs/${name}`, import.meta.url));

function seedClaudeUsage(store: Store, model = 'claude-opus-5-6', ttl: 'observed' | 'legacy' = 'observed') {
  const fixture = makeFlexibleFixture();
  const original = fixture.events[0];
  const originalRuntime = fixture.runtime[0];
  if (!original || !originalRuntime) throw new Error('missing_synthetic_metadata');
  const event = EventV2Schema.parse({
    ...original,
    payload: {
      ...original.payload,
      product: 'claude_code',
      product_version: '2.1.294',
      model,
      input_total: { status: 'observed', value: 180, reason: null },
      cached_input: { status: 'observed', value: 50, reason: null },
      output_total: { status: 'observed', value: 15, reason: null },
      cache_write_1h_observed: true,
      ...(ttl === 'observed'
        ? {
            cache_write_ttl: {
              status: 'observed',
              source: 'product_usage_cache_creation',
              five_minute_tokens: 20,
              one_hour_tokens: 10
            }
          }
        : {}),
      billing_components: [
        { kind: 'ordinary_input', reading: { status: 'observed', value: 100, reason: null } },
        { kind: 'cache_read', reading: { status: 'observed', value: 50, reason: null } },
        { kind: 'cache_write', reading: { status: 'observed', value: 30, reason: null } },
        { kind: 'output', reading: { status: 'observed', value: 15, reason: null } }
      ]
    }
  });
  const runtime = RuntimeEvidenceSchema.parse({
    ...originalRuntime,
    product: 'claude_code',
    product_version: '2.1.294',
    model,
    occurred_at: event.occurred_at,
    recorded_at: event.occurred_at
  });
  const life = new Lifecycle(store, () => '2026-01-01T00:00:00Z');
  life.registerProject(event.project_id, process.cwd());
  life.createTask(event.project_id, event.task_id, {
    type: 'feature',
    expected_size: 'small',
    assignee: 'user',
    product: 'claude_code',
    model,
    criterion_ids: ['criterion']
  });
  life.start(event.task_id);
  store.execute('INSERT INTO sessions(id,project_id,task_id,product,source_path) VALUES (?,?,?,?,?)', [
    event.session_id,
    event.project_id,
    event.task_id,
    'claude_code',
    '/synthetic/metadata'
  ]);
  putUsageWithEvidence(store, event, runtime);
  return event;
}

test.each([
  [
    'reference-catalog-2026-12-16-v6.json',
    'd35474773fc25d48c4afbe0bdd141525f3cd5ef9260242b0268919cb802abda1',
    'catalog-prices-0f05491129abbf854775f437ee70cb89750b330f4a81071261c2fc6f9f4af949'
  ],
  [
    'reference-catalog-2026-11-25-v5.json',
    'cce7964ed3b74b7feee5a0110b2eacc28d4220799292d90cdc65d3260877b805',
    'catalog-prices-1f952f78851c52e13ee04d4c94a0ae1e64bd02ab722e849fc52e7a90a023af53'
  ]
] as const)('v7 refresh preserves frozen bytes and prices of %s and revalues claude-opus-5-6 via opt-in revaluation', async (name, hash, tableId) => {
  const store = new Store(':memory:');
  try {
    const event = seedClaudeUsage(store, 'claude-opus-5-6', 'observed');
    const oldBytes = bytes(name);
    expect(digest(oldBytes)).toBe(hash);
    expect(await refreshPriceCatalog(store, () => Promise.resolve(oldBytes), hash, now)).toMatchObject({ status: 'updated' });
    const old = preparePriceBasis(store, now);
    expect(old.table.id).toBe(tableId);
    const input = captureTaskCostSnapshot(store, { inputId: 'frozen', taskId: event.task_id, tableId, cutoff, inputBasis: 'output-only-v1' }, now);
    const original = createPriceRevaluation(store, { id: 'original', inputId: input.input_id, targetTableId: tableId }, now);
    expect(original.tasks[0]?.cost).toMatchObject({
      partial_amount: null,
      legacy_unverified_partial_amount: null,
      complete_amount: null,
      price_reasons: ['unknown_model']
    });
    const frozenInput = store.get('SELECT payload,hash FROM price_cost_inputs WHERE id=?', [input.input_id]);
    const frozenResult = store.get('SELECT payload FROM price_revaluations WHERE id=?', ['original']);
    const candidateBytes = bytes();
    expect(await refreshPriceCatalog(store, () => Promise.resolve(candidateBytes), digest(candidateBytes), now)).toMatchObject({ status: 'updated' });
    const next = preparePriceBasis(store, now);
    expect(next.table.version).toBe('catalog-v7');
    store.execute('DELETE FROM runtime_evidence', []);
    store.execute('DELETE FROM events', []);
    const revalued = createPriceRevaluation(store, { id: 'revalued', inputId: input.input_id, targetTableId: next.table.id }, now);
    expect(revalued.tasks[0]?.cost).toMatchObject({
      partial_amount: null,
      legacy_unverified_partial_amount: '0.00089',
      complete_amount: null,
      unpriced_events: 0
    });
    expect(revalued.tasks[0]?.usage_snapshot_hash).toBe(input.tasks[0]?.usage_snapshot_hash);
    expect(readPriceBasis(store, tableId)).toEqual(old);
    expect(readPriceRevaluation(store, 'original')).toEqual(original);
    expect(store.get('SELECT payload,hash FROM price_cost_inputs WHERE id=?', [input.input_id])).toEqual(frozenInput);
    expect(store.get('SELECT payload FROM price_revaluations WHERE id=?', ['original'])).toEqual(frozenResult);
    expect(digest(bytes(name))).toBe(hash);
  } finally {
    store.close();
  }
});

test('v7 revaluation does not backfill TTL for historical boolean-only claude-sonnet-5-6 snapshots', async () => {
  const store = new Store(':memory:');
  try {
    const event = seedClaudeUsage(store, 'claude-sonnet-5-6', 'legacy');
    const v6Bytes = bytes('reference-catalog-2026-12-16-v6.json');
    expect(await refreshPriceCatalog(store, () => Promise.resolve(v6Bytes), digest(v6Bytes), now)).toMatchObject({ status: 'updated' });
    const old = preparePriceBasis(store, now);
    const input = captureTaskCostSnapshot(
      store,
      { inputId: 'legacy-frozen', taskId: event.task_id, tableId: old.table.id, cutoff, inputBasis: 'output-only-v1' },
      now
    );
    const v7Bytes = bytes();
    expect(await refreshPriceCatalog(store, () => Promise.resolve(v7Bytes), digest(v7Bytes), now)).toMatchObject({ status: 'updated' });
    const next = preparePriceBasis(store, now);
    const revalued = createPriceRevaluation(store, { id: 'legacy-revalued', inputId: input.input_id, targetTableId: next.table.id }, now);
    expect(revalued.tasks[0]?.cost).toMatchObject({
      partial_amount: null,
      legacy_unverified_partial_amount: '0.000355',
      complete_amount: null,
      unknown_price_components: 1,
      price_reasons: ['unverified_condition']
    });
  } finally {
    store.close();
  }
});

test('v7 CLI reports claude-sonnet-5-6 TTL-split prices without changing stored usage', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(now));
  const directory = mkdtempSync(join(tmpdir(), 'synthetic-price-v7-'));
  const db = join(directory, 'metadata.sqlite');
  const store = new Store(db);
  let output = '';
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(value => {
    output += String(value);
    return true;
  });
  try {
    const event = seedClaudeUsage(store, 'claude-sonnet-5-6', 'observed');
    const stored = store.get('SELECT payload FROM events WHERE id=?', [event.id]);
    const candidateBytes = bytes();
    expect(await refreshPriceCatalog(store, () => Promise.resolve(candidateBytes), digest(candidateBytes), now)).toMatchObject({ status: 'updated' });
    expect(await main(['--db', db, 'price-table', 'estimate-task', event.task_id, '--cutoff', cutoff])).toBe(0);
    const report: unknown = JSON.parse(output);
    expect(report).toMatchObject({
      catalog_id: 'reference-catalog-2026-12-22',
      legacy_unverified_partial_amount: '0.000445',
      complete_amount: null,
      unpriced_events: 0
    });
    expect(report).toHaveProperty(
      'matches',
      expect.arrayContaining([
        expect.objectContaining({ component: 'ordinary_input', canonical_model: 'claude-sonnet-5-6', status: 'matched', price_per_unit: '2' }),
        expect.objectContaining({ component: 'cache_read', canonical_model: 'claude-sonnet-5-6', status: 'matched', price_per_unit: '0.1' }),
        expect.objectContaining({ component: 'cache_write', canonical_model: 'claude-sonnet-5-6', cache_ttl: '5m', status: 'matched', price_per_unit: '2.5' }),
        expect.objectContaining({ component: 'cache_write', canonical_model: 'claude-sonnet-5-6', cache_ttl: '1h', status: 'matched', price_per_unit: '4' }),
        expect.objectContaining({ component: 'output', canonical_model: 'claude-sonnet-5-6', status: 'matched', price_per_unit: '10' })
      ])
    );
    expect(store.get('SELECT payload FROM events WHERE id=?', [event.id])).toEqual(stored);
    expect(output).not.toContain(directory);
  } finally {
    stdout.mockRestore();
    store.close();
    rmSync(directory, { recursive: true, force: true });
    vi.useRealTimers();
  }
});

test('v7 prepared release manifest validates online refresh and retains cached v6 on bad hash, rollback or future date', async () => {
  const store = new Store(':memory:');
  try {
    const v6Bytes = bytes('reference-catalog-2026-12-16-v6.json');
    expect(await refreshPriceCatalog(store, () => Promise.resolve(v6Bytes), digest(v6Bytes), now)).toMatchObject({ status: 'updated' });
    const release = preparePriceCatalogRelease(bytes());
    expect(release.manifest).toMatchObject({
      schema_version: 1,
      publisher_id: 'harness-delta',
      policy_id: 'reference-standard-observed-cache-ttl-v3',
      catalog_id: 'reference-catalog-2026-12-22',
      catalog_version: 7,
      artifact_bytes: release.artifact.length,
      artifact_sha256: digest(release.artifact),
      artifact_file: `catalog-${digest(release.artifact)}.json`
    });
    const source: TrustedPriceCatalogSource = { manifestUrl: 'https://catalog.example.invalid/v7/manifest.json', publisherId: 'harness-delta' };
    const requestUrl = (url: Parameters<typeof globalThis.fetch>[0]) => (typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);
    const serve = (manifestBody: unknown, artifactBody: Buffer = release.artifact) =>
      vi.fn<typeof globalThis.fetch>(url => {
        const target = requestUrl(url);
        if (target === source.manifestUrl) return Promise.resolve(new Response(JSON.stringify(manifestBody), { status: 200 }));
        if (target.endsWith(`/${release.manifest.artifact_file}`)) return Promise.resolve(new Response(new Uint8Array(artifactBody), { status: 200 }));
        return Promise.resolve(new Response('not found', { status: 404 }));
      });

    // Reject bad hash and retain v6
    expect(
      await refreshOnlinePriceCatalog(store, source, { fetch: serve(release.manifest, Buffer.from(`${release.artifact.toString('utf8')} `)) }, now)
    ).toMatchObject({ status: 'failed' });
    expect(preparePriceBasis(store, now).table.version).toBe('catalog-v6');

    // Reject schema mismatch and retain v6
    expect(await refreshOnlinePriceCatalog(store, source, { fetch: serve({ ...release.manifest, schema_version: 2 }) }, now)).toMatchObject({
      status: 'failed'
    });
    expect(preparePriceBasis(store, now).table.version).toBe('catalog-v6');

    // Reject policy mismatch and retain v6
    expect(
      await refreshOnlinePriceCatalog(store, source, { fetch: serve({ ...release.manifest, policy_id: 'reference-standard-unknown-v9' }) }, now)
    ).toMatchObject({ status: 'failed' });
    expect(preparePriceBasis(store, now).table.version).toBe('catalog-v6');

    // Reject future publication date and retain v6
    expect(await refreshOnlinePriceCatalog(store, source, { fetch: serve(release.manifest) }, '2026-12-21T23:59:59Z')).toMatchObject({ status: 'failed' });
    expect(preparePriceBasis(store, now).table.version).toBe('catalog-v6');

    // Accept valid v7 release
    expect(await refreshOnlinePriceCatalog(store, source, { fetch: serve(release.manifest) }, now)).toMatchObject({
      status: 'updated',
      catalog_id: 'reference-catalog-2026-12-22'
    });
    const accepted = preparePriceBasis(store, now);
    expect(accepted.table.version).toBe('catalog-v7');
    expect(accepted.catalog.catalog_version).toBe(7);

    // Reject rollback to v6 and retain v7
    const v6Release = preparePriceCatalogRelease(v6Bytes);
    expect(
      await refreshOnlinePriceCatalog(
        store,
        source,
        {
          fetch: vi.fn<typeof globalThis.fetch>(url => {
            const target = requestUrl(url);
            if (target === source.manifestUrl) return Promise.resolve(new Response(JSON.stringify(v6Release.manifest), { status: 200 }));
            return Promise.resolve(new Response(new Uint8Array(v6Release.artifact), { status: 200 }));
          })
        },
        now
      )
    ).toMatchObject({ status: 'failed', reason: 'catalog_rollback' });
    expect(preparePriceBasis(store, now).table.version).toBe('catalog-v7');
  } finally {
    store.close();
  }
});
