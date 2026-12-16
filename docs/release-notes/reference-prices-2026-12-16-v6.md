# Reference prices 2026-12-16 v6

Status: **unpublished candidate**. No release or tag exists. Existing published
assets, bootstrap, online source, defaults, frozen pins, retained inputs and results
remain unchanged. Publication and any default/pin change need separate authorization.

## Identity and minimum client

- File: `config/prices/catalogs/reference-catalog-2026-12-16-v6.json`.
- Catalog ID/version: `reference-catalog-2026-12-16`, **6**.
- Catalog schema: **3**; manifest envelope schema: **1**.
- Policy: `reference-standard-observed-cache-ttl-v3`.
- Matching: `exact-catalog-observed-cache-ttl-v3`.
- Arithmetic: `decimal160-disjoint-v1`.
- Minimum capability: `catalog-cache-ttl-v3`, unchanged from v5 and implemented in
  reviewed commit `c7ee96fc80d3e9046f476200c44b834aae45246e`, merged as
  `62f3841f79bb37c9b3b4e49dc78ce893109063e4`. Catalog version 6 adds no schema or
  contract and needs no newer client. V1/v2-only clients reject the policy/schema
  and keep accepted prices.
- No semantic client floor exists; package `0.0.0` isn't one, and none is invented here.
- Publication/verification day: `2026-12-16T00:00:00Z`. That's a day snapshot,
  not a vendor effective time or proof of publication. All effective bounds stay null.

V1 to v5 catalog files, IDs, pins and basis hashes stay as they were.

## Rates, sources and support

The [decision's rate and condition matrix](../decisions/reference-price-catalog.md#december-16-refresh-candidate-catalog-v6-schema-3)
lists every rate in USD per million tokens, checked on 2026-12-16 against official
OpenAI and Anthropic pricing pages. The catalog has 19 canonical models and the two
retained aliases, `gpt-5.6` for `gpt-5.6-sol` and `claude-haiku-4-5` for
`claude-haiku-4-5-20251001`.

- **New:** `gpt-6.3-astra` (8 / cache read 0.4 / output 40) and `claude-fable-5-2`
  (8 / cache read 0.2 / 5m write 10 / 1h write 16 / output 40).
- **Repriced:** `gpt-5.6-sol` moves from the v5 promotional 4 / 0.4 / 20 to the
  post-promotion 5 / 0.5 / 30. The promotion ended on 2026-11-30.
- **Unchanged:** the other sixteen rows keep their v5 rates.

**OpenAI cache writes stay unpriced**, as in v5. Observed write tokens stay stored
and reported, and the write component gets `missing_rate`, so the amount is partial
wherever writes are present. A missing rate isn't missing usage and isn't zero.

**OpenAI long context isn't distinguished.** Requests above 272,000 input tokens get
the short-context reference rate. For `gpt-6.3-astra` the vendor applies long-context
rates to the entire request above that threshold, so the reference amount can
understate such a request's actual charge.

`claude-mythos-5-2` has published rates but no Claude API ID on the models overview,
so it isn't in the catalog and gives `unknown_model`, as do other unlisted models.
Fast/Ultrafast, Flex, Batch, background completion windows, regional/FedRAMP,
Private Inference, Cyber long context, boost, tools/media, subscriptions and discounts
remain excluded billing conditions. Price coverage grants no native admission,
verified counters, complete cost, trust promotion or inference.

## Release bytes and validation gates

Local preparation produced these identities. They aren't evidence of a public download:

| Item | Value |
| --- | --- |
| Catalog bytes | `8965` |
| Catalog/artifact SHA-256 | `d35474773fc25d48c4afbe0bdd141525f3cd5ef9260242b0268919cb802abda1` |
| Artifact filename | `catalog-d35474773fc25d48c4afbe0bdd141525f3cd5ef9260242b0268919cb802abda1.json` |
| Manifest bytes | `490` |
| Manifest SHA-256 | `223c3a2235a78852cd9da7aff30bbf4fa01779ba9d09cef630d99b0cbbff430b` |
| Canonical parsed catalog hash | `b2fe19830d4b4a5c02d04c46294d638145eb2d78e1ccf0174421892df6e8ab68` |
| Compiled basis ID | `catalog-prices-0f05491129abbf854775f437ee70cb89750b330f4a81071261c2fc6f9f4af949` |
| Compiled entries | `84` |

Select the supported runtime and native dependency ABI as described in
[CONTRIBUTING](../../CONTRIBUTING.md#development-environment). Reproduce the checks
and local immutable asset preparation:

```sh
npm test -- tests/pricing/reference-price-v6.test.ts tests/pricing/reference-price-v6-store.test.ts \
  tests/pricing/reference-price-v5.test.ts tests/pricing/reference-price-v5-store.test.ts \
  tests/pricing/reference-price-update.test.ts tests/pricing/cache-ttl-pricing.test.ts \
  tests/pricing/haiku-request-pricing.test.ts tests/pricing/price-catalog-online.test.ts \
  tests/comparison/reports/price-revaluation.test.ts --project default
npm run check
node scripts/prepare-price-catalog-release.mjs config/prices/catalogs/reference-catalog-2026-12-16-v6.json .harness-delta/catalog-release-v6-20261216
```

Before publication, reconfirm rates, identifiers and publication-day metadata from
the official pages, and require independent review and passing exact-commit CI.
If publication happens on a later UTC day, prepare a new snapshot instead of
reusing these dates. After authorized publication, download and refresh the
manifest/artifact in a fresh synthetic database, verify the identities above and
confirm prior assets are unchanged. Report that public-download check separately.
