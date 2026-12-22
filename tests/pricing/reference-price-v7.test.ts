import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { compilePriceBasis, matchCatalogComponent, parsePriceCatalog } from '../../src/pricing/price-catalog.js';
import { projectCatalogCost } from '../../src/pricing/catalog-cost-report.js';
import { priceUsage } from '../../src/pricing/pricing.js';
import { EventV2Schema, RuntimeEvidenceSchema } from '../../src/flexible-contracts.js';
import { makeFlexibleFixture } from '../helpers/flexible-fixture.js';

const candidateUrl = new URL('../../config/prices/catalogs/reference-catalog-2026-12-22-v7.json', import.meta.url);
const previousUrl = new URL('../../config/prices/catalogs/reference-catalog-2026-12-16-v6.json', import.meta.url);
const cutoff = '2026-12-22T00:00:02Z';
const observed = (value: number) => ({ status: 'observed' as const, value, reason: null });

function candidateBasis() {
  return compilePriceBasis(parsePriceCatalog(JSON.parse(readFileSync(candidateUrl, 'utf8'))));
}

function claudeUsage(model: string, five = 20, hour = 10, ttl: 'observed' | 'missing' | 'error' | 'legacy' = 'observed', ordinary = 100) {
  const original = makeFlexibleFixture().events[0];
  if (!original) throw new Error('missing_synthetic_event');
  const writeTotal = five + hour;
  const event = EventV2Schema.parse({
    ...original,
    occurred_at: '2026-12-22T00:00:01Z',
    payload: {
      ...original.payload,
      product: 'claude_code',
      product_version: '2.1.294',
      model,
      input_total: observed(ordinary + 50 + writeTotal),
      cached_input: observed(50),
      output_total: observed(15),
      reasoning_output: observed(5),
      ...(hour ? { cache_write_1h_observed: true } : {}),
      ...(ttl === 'legacy'
        ? {}
        : {
            cache_write_ttl:
              ttl === 'observed'
                ? { status: 'observed', source: 'product_usage_cache_creation', five_minute_tokens: five, one_hour_tokens: hour }
                : { status: ttl, source: 'product_usage_cache_creation', reason: ttl === 'missing' ? 'not_available' : 'source_error' }
          }),
      billing_components: [
        { kind: 'ordinary_input', reading: observed(ordinary) },
        { kind: 'cache_read', reading: observed(50) },
        { kind: 'cache_write', reading: observed(writeTotal) },
        { kind: 'output', reading: observed(15) }
      ]
    }
  });
  const runtime = RuntimeEvidenceSchema.parse({
    id: event.payload.runtime_evidence_id,
    task_id: event.task_id,
    session_id: event.session_id,
    turn_id: null,
    request_id: 'synthetic-request',
    model: event.payload.model,
    effort: null,
    product: 'claude_code',
    product_version: '2.1.294',
    source: 'product_log',
    boundary: 'request',
    occurred_at: event.occurred_at,
    recorded_at: event.occurred_at
  });
  return { event, runtime };
}

test('v7 compiles under the unchanged schema-three contract without OpenAI write rates', () => {
  const basis = candidateBasis();
  expect(basis.catalog).toMatchObject({
    catalog_id: 'reference-catalog-2026-12-22',
    catalog_version: 7,
    schema_version: 3,
    policy_id: 'reference-standard-observed-cache-ttl-v3'
  });
  expect(basis.catalog.models).toHaveLength(21);
  expect(basis.table.entries).toHaveLength(94);
  expect(basis.table.entries.filter(entry => entry.product === 'codex' && entry.component === 'cache_write')).toEqual([]);
  expect(basis.matching_version).toBe('exact-catalog-observed-cache-ttl-v3');
  expect(basis.conditions.openai).toBe('standard_short');
});

test.each([
  ['claude-opus-5-6', '4', '0.2', '5', '8', '20'],
  ['claude-sonnet-5-6', '2', '0.1', '2.5', '4', '10']
] as const)('v7 compiles separate 5m and 1h write rates for %s', (model, input, read, write5m, write1h, output) => {
  const entries = candidateBasis().table.entries.filter(entry => entry.model === model);
  expect(entries.map(({ component, price_per_unit, cache_ttl }) => ({ component, price_per_unit, cache_ttl }))).toEqual(
    expect.arrayContaining([
      { component: 'ordinary_input', price_per_unit: input, cache_ttl: undefined },
      { component: 'cache_read', price_per_unit: read, cache_ttl: undefined },
      { component: 'cache_write', price_per_unit: write5m, cache_ttl: '5m' },
      { component: 'cache_write', price_per_unit: write1h, cache_ttl: '1h' },
      { component: 'output', price_per_unit: output, cache_ttl: undefined }
    ])
  );
  expect(entries).toHaveLength(5);
  expect(entries.every(entry => entry.product === 'claude_code')).toBe(true);
});

test.each([
  ['claude-opus-5-6', 20, 0, '0.00081'],
  ['claude-opus-5-6', 0, 20, '0.00087'],
  ['claude-opus-5-6', 20, 10, '0.00089'],
  ['claude-opus-5-6', 0, 0, '0.00071'],
  ['claude-sonnet-5-6', 20, 0, '0.000405'],
  ['claude-sonnet-5-6', 0, 20, '0.000435'],
  ['claude-sonnet-5-6', 20, 10, '0.000445'],
  ['claude-sonnet-5-6', 0, 0, '0.000355']
] as const)('v7 prices %s disjoint 5m=%i / 1h=%i writes once without double counting replays or reasoning', (model, five, hour, amount) => {
  const { event, runtime } = claudeUsage(model, five, hour, 'observed');
  const basis = candidateBasis();
  expect(priceUsage(event, basis.table)).toMatchObject({ amount, partial_amount: amount, reasons: [] });
  const report = projectCatalogCost([event, event], basis, event.task_id, cutoff, 'output-only-v1', {
    referenceBinding: true,
    runtimeEvidence: [runtime]
  });
  expect(report).toMatchObject({
    event_count: 1,
    partial_amount: null,
    legacy_unverified_partial_amount: amount,
    complete_amount: null,
    unknown_price_components: 0,
    unpriced_events: 0,
    matching_version: 'exact-catalog-observed-cache-ttl-v3',
    report_version: 'catalog-observed-cost-cache-ttl-v3'
  });
  expect(report.matches.filter(match => match.component === 'cache_write')).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ canonical_model: model, cache_ttl: '5m', status: 'matched' }),
      expect.objectContaining({ canonical_model: model, cache_ttl: '1h', status: 'matched' })
    ])
  );
});

test.each([
  ['claude-opus-5-6', 'missing', '0.00071'],
  ['claude-opus-5-6', 'error', '0.00071'],
  ['claude-opus-5-6', 'legacy', '0.00071'],
  ['claude-sonnet-5-6', 'missing', '0.000355'],
  ['claude-sonnet-5-6', 'error', '0.000355'],
  ['claude-sonnet-5-6', 'legacy', '0.000355']
] as const)('v7 preserves %s aggregate writes while excluding write cost when TTL is %s', (model, ttl, partialAmount) => {
  const { event, runtime } = claudeUsage(model, 20, 10, ttl);
  const basis = candidateBasis();
  const report = projectCatalogCost([event], basis, event.task_id, cutoff, 'output-only-v1', {
    referenceBinding: true,
    runtimeEvidence: [runtime]
  });
  expect(report).toMatchObject({
    partial_amount: null,
    legacy_unverified_partial_amount: partialAmount,
    complete_amount: null,
    unknown_price_components: 1,
    unpriced_events: 1,
    price_reasons: ['unverified_condition']
  });
  expect(report.matches.find(match => match.component === 'cache_write')).toMatchObject({
    status: 'unavailable',
    reason: 'unverified_condition',
    price_per_unit: null
  });
  expect(event.payload.billing_components.find(component => component.kind === 'cache_write')?.reading).toEqual(observed(30));
  expect(priceUsage(event, basis.table)).toMatchObject({ amount: null, partial_amount: partialAmount, reasons: ['unpriced_component'] });
});

test.each([
  ['claude-opus-5-6', 900000, '3.60031'],
  ['claude-sonnet-5-6', 900000, '1.800155']
] as const)('v7 applies uniform 1M-context standard pricing for %s at %i ordinary input tokens', (model, ordinary, amount) => {
  const { event, runtime } = claudeUsage(model, 0, 0, 'observed', ordinary);
  const report = projectCatalogCost([event], candidateBasis(), event.task_id, cutoff, 'output-only-v1', {
    referenceBinding: true,
    runtimeEvidence: [runtime]
  });
  expect(report).toMatchObject({
    legacy_unverified_partial_amount: amount,
    complete_amount: null,
    unpriced_events: 0
  });
});

test.each([
  ['gpt-5.6', 'codex', 'gpt-5.6-sol', '30'],
  ['claude-haiku-4-5', 'claude_code', 'claude-haiku-4-5-20251001', '5']
] as const)('v7 keeps the explicit alias %s', (model, product, canonical, rate) => {
  const { event } = claudeUsage(model);
  event.payload.product = product;
  expect(matchCatalogComponent(event, 'output', candidateBasis())).toMatchObject({
    canonical_model: canonical,
    status: 'matched',
    price_per_unit: rate
  });
});

test.each([
  ['claude-opus-5-6-20261221', 'claude_code'],
  ['claude-sonnet-5-6-20261221', 'claude_code'],
  ['claude-opus-5-6-fast', 'claude_code'],
  ['claude-sonnet-5-6-fast', 'claude_code'],
  ['claude-mythos-5-2', 'claude_code'],
  ['gpt-6.2-cyber', 'codex'],
  ['gpt-6.3-astra-law', 'codex']
] as const)('v7 does not normalize unlisted model %s', (model, product) => {
  const { event } = claudeUsage(model);
  event.payload.product = product;
  expect(matchCatalogComponent(event, 'output', candidateBasis())).toMatchObject({
    status: 'unavailable',
    reason: 'unknown_model',
    price_per_unit: null
  });
});

test('v7 carries all 19 v6 rows with identical rates and adds only claude-opus-5-6 and claude-sonnet-5-6', () => {
  const previous = parsePriceCatalog(JSON.parse(readFileSync(previousUrl, 'utf8')));
  const next = candidateBasis().catalog;
  for (const row of previous.models) {
    expect(next.models.find(model => model.model === row.model)).toEqual({ ...row, verified_at: next.verified_at });
  }
  expect(
    next.models
      .map(model => model.model)
      .filter(model => !previous.models.some(row => row.model === model))
      .sort()
  ).toEqual(['claude-opus-5-6', 'claude-sonnet-5-6']);
  expect(next.models.every(model => model.effective_from === null && model.effective_until === null)).toBe(true);
});
