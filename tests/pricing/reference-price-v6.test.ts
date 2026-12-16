import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { compilePriceBasis, matchCatalogComponent, parsePriceCatalog } from '../../src/pricing/price-catalog.js';
import { projectCatalogCost } from '../../src/pricing/catalog-cost-report.js';
import { priceUsage } from '../../src/pricing/pricing.js';
import { EventV2Schema, RuntimeEvidenceSchema, type BillingComponent } from '../../src/flexible-contracts.js';
import { makeFlexibleFixture } from '../helpers/flexible-fixture.js';

const candidateUrl = new URL('../../config/prices/catalogs/reference-catalog-2026-12-16-v6.json', import.meta.url);
const previousUrl = new URL('../../config/prices/catalogs/reference-catalog-2026-11-25-v5.json', import.meta.url);
const cutoff = '2026-12-16T00:00:02Z';
const observed = (value: number) => ({ status: 'observed' as const, value, reason: null });

function candidateBasis() {
  return compilePriceBasis(parsePriceCatalog(JSON.parse(readFileSync(candidateUrl, 'utf8'))));
}

function usage(model = 'gpt-6.3-astra', write: BillingComponent['reading'] = observed(30)) {
  const original = makeFlexibleFixture().events[0];
  if (!original) throw new Error('missing_synthetic_event');
  return EventV2Schema.parse({
    ...original,
    occurred_at: '2026-12-16T00:00:01Z',
    payload: {
      ...original.payload,
      product: 'codex',
      product_version: '0.178.0',
      model,
      input_total: observed(write.status === 'observed' ? 120 + write.value : 150),
      cached_input: observed(20),
      output_total: observed(10),
      reasoning_output: observed(5),
      billing_components: [
        { kind: 'ordinary_input', reading: observed(100) },
        { kind: 'cache_read', reading: observed(20) },
        { kind: 'cache_write', reading: write },
        { kind: 'output', reading: observed(10) }
      ]
    }
  });
}

test('v6 compiles under the unchanged schema-three contract without OpenAI write rates', () => {
  const basis = candidateBasis();
  expect(basis.catalog).toMatchObject({
    catalog_id: 'reference-catalog-2026-12-16',
    catalog_version: 6,
    schema_version: 3,
    policy_id: 'reference-standard-observed-cache-ttl-v3'
  });
  expect(basis.catalog.models).toHaveLength(19);
  expect(basis.table.entries).toHaveLength(84);
  expect(basis.table.entries.filter(entry => entry.product === 'codex' && entry.component === 'cache_write')).toEqual([]);
  expect(basis.matching_version).toBe('exact-catalog-observed-cache-ttl-v3');
  expect(basis.conditions.openai).toBe('standard_short');
});

test.each([
  ['gpt-6.3-astra', ['8', '0.4', '40'], '0.001208'],
  ['gpt-5.6-sol', ['5', '0.5', '30'], '0.00081']
] as const)('v6 prices %s at its current Standard rate while keeping observed writes unpriced', (model, rates, amount) => {
  const event = usage(model);
  const basis = candidateBasis();
  const report = projectCatalogCost([event, event], basis, event.task_id, cutoff, 'output-only-v1');
  expect(report).toMatchObject({
    event_count: 1,
    partial_amount: null,
    legacy_unverified_partial_amount: amount,
    complete_amount: null,
    unknown_price_components: 1,
    unpriced_events: 1,
    price_reasons: ['missing_rate']
  });
  for (const [index, component] of (['ordinary_input', 'cache_read', 'output'] as const).entries()) {
    expect(report.matches.find(match => match.component === component)).toMatchObject({
      canonical_model: model,
      status: 'matched',
      price_per_unit: rates[index]
    });
  }
  expect(report.matches.find(match => match.component === 'cache_write')).toMatchObject({
    status: 'unavailable',
    reason: 'missing_rate',
    price_per_unit: null
  });
  expect(event.payload.billing_components.find(component => component.kind === 'cache_write')?.reading).toEqual(observed(30));
  expect(priceUsage(event, basis.table)).toMatchObject({ amount: null, partial_amount: amount, reasons: ['unpriced_component'] });
});

test('v6 compiles separate Claude Fable 5.2 5m and 1h write rates', () => {
  const entries = candidateBasis().table.entries.filter(entry => entry.model === 'claude-fable-5-2');
  expect(entries.map(({ component, price_per_unit, cache_ttl }) => ({ component, price_per_unit, cache_ttl }))).toEqual(
    expect.arrayContaining([
      { component: 'ordinary_input', price_per_unit: '8', cache_ttl: undefined },
      { component: 'cache_read', price_per_unit: '0.2', cache_ttl: undefined },
      { component: 'cache_write', price_per_unit: '10', cache_ttl: '5m' },
      { component: 'cache_write', price_per_unit: '16', cache_ttl: '1h' },
      { component: 'output', price_per_unit: '40', cache_ttl: undefined }
    ])
  );
  expect(entries).toHaveLength(5);
  expect(entries.every(entry => entry.product === 'claude_code')).toBe(true);
});

test.each([
  ['ordinary_input', '8'],
  ['cache_read', '0.2'],
  ['output', '40']
] as const)('v6 matches claude-fable-5-2 %s exactly', (component, rate) => {
  const event = usage('claude-fable-5-2');
  event.payload.product = 'claude_code';
  expect(matchCatalogComponent(event, component, candidateBasis())).toMatchObject({
    canonical_model: 'claude-fable-5-2',
    status: 'matched',
    price_per_unit: rate
  });
});

test.each([
  ['gpt-5.6', 'codex', 'gpt-5.6-sol', '30'],
  ['claude-haiku-4-5', 'claude_code', 'claude-haiku-4-5-20251001', '5']
] as const)('v6 keeps the explicit alias %s', (model, product, canonical, rate) => {
  const event = usage(model);
  event.payload.product = product;
  expect(matchCatalogComponent(event, 'output', candidateBasis())).toMatchObject({
    canonical_model: canonical,
    status: 'matched',
    price_per_unit: rate
  });
});

test.each([
  ['gpt-6.3-astra-fast', 'codex'],
  ['gpt-6.3', 'codex'],
  ['gpt-6-cyber', 'codex'],
  ['claude-mythos-5-2', 'claude_code'],
  ['claude-fable-5-2-20261201', 'claude_code']
] as const)('v6 does not normalize unlisted model %s', (model, product) => {
  const event = usage(model);
  event.payload.product = product;
  expect(matchCatalogComponent(event, 'output', candidateBasis())).toMatchObject({
    status: 'unavailable',
    reason: 'unknown_model',
    price_per_unit: null
  });
});

test('v6 changes carried rows only by repricing the ended Sol promotion', () => {
  const previous = parsePriceCatalog(JSON.parse(readFileSync(previousUrl, 'utf8')));
  const next = candidateBasis().catalog;
  for (const row of previous.models) {
    const expected = { ...row, verified_at: next.verified_at };
    if (row.model === 'gpt-5.6-sol') expected.rates = { ordinary_input: '5', cache_read: '0.5', output: '30' };
    expect(next.models.find(model => model.model === row.model)).toEqual(expected);
  }
  expect(
    next.models
      .map(model => model.model)
      .filter(model => !previous.models.some(row => row.model === model))
      .sort()
  ).toEqual(['claude-fable-5-2', 'gpt-6.3-astra']);
  expect(next.models.every(model => model.effective_from === null && model.effective_until === null)).toBe(true);
});

test.each([
  [272000, '2.176008'],
  [272001, '2.176016']
] as const)('v6 keeps the short-context reference label and rates for a %i-token gpt-6.3-astra request', (tokens, amount) => {
  const event = usage();
  event.payload.input_total = observed(tokens);
  const ordinary = event.payload.billing_components.find(component => component.kind === 'ordinary_input');
  if (!ordinary) throw new Error('missing_synthetic_component');
  ordinary.reading = observed(tokens - 50);
  const runtime = RuntimeEvidenceSchema.parse({
    id: event.payload.runtime_evidence_id,
    task_id: event.task_id,
    session_id: event.session_id,
    turn_id: null,
    request_id: 'synthetic-request',
    model: event.payload.model,
    effort: null,
    product: event.payload.product,
    product_version: event.payload.product_version,
    source: 'product_log',
    boundary: 'request',
    occurred_at: event.occurred_at,
    recorded_at: event.occurred_at
  });
  const report = projectCatalogCost([event], candidateBasis(), event.task_id, cutoff, 'output-only-v1', {
    referenceBinding: true,
    runtimeEvidence: [runtime]
  });
  expect(report).toMatchObject({
    reference_conditions: { openai: 'standard_short' },
    legacy_unverified_partial_amount: amount,
    complete_amount: null,
    price_reasons: ['missing_rate']
  });
  expect(report.matches.find(match => match.component === 'ordinary_input')).toMatchObject({ status: 'matched', price_per_unit: '8' });
  expect(report.matches.find(match => match.component === 'output')).toMatchObject({ status: 'matched', price_per_unit: '40' });
});
