# Reference prices 2026-12-22 v7

Status: published release,
[reference-prices-2026-12-22-v7](https://github.com/Qello-Labs/harness-delta/releases/tag/reference-prices-2026-12-22-v7).
Existing published assets, bootstrap, online source, defaults, frozen pins,
retained inputs and results remain unchanged.

The reviewed candidate is `752397985028305d627786e1b7b91311d1be3af9`, merged in
PR #158 as `276d27b289300945c1c8de08f58f656fc32da979`, with
[passing PR CI](https://github.com/Qello-Labs/harness-delta/actions/runs/50987240827).
The publication commit (the publication-documentation PR's merge) and its
passing exact-commit CI are identified in the GitHub release body. The actual
public-download and client-refresh check is performed after publication and
reported separately; these notes do not claim that check has run.

## Identity and minimum client

- File: `config/prices/catalogs/reference-catalog-2026-12-22-v7.json`.
- Catalog ID/version: `reference-catalog-2026-12-22`, **7**.
- Catalog schema: **3**; manifest envelope schema: **1**.
- Policy: `reference-standard-observed-cache-ttl-v3`.
- Matching: `exact-catalog-observed-cache-ttl-v3`.
- Arithmetic: `decimal160-disjoint-v1`.
- Minimum capability: `catalog-cache-ttl-v3`, unchanged from v6 and implemented in
  reviewed commit `c7ee96fc80d3e9046f476200c44b834aae45246e`, merged as
  `62f3841f79bb37c9b3b4e49dc78ce893109063e4`. Catalog version 7 adds no schema or
  contract and needs no newer client. V1/v2-only clients reject the policy/schema
  and keep accepted prices.
- Released client floor: tool release [v0.1.0](harness-delta-v0.1.0.md) supports
  `catalog-cache-ttl-v3` and catalog schemas 1-3; its Git tag, not private package
  version `0.0.0`, identifies the released client floor.
- Publication/verification day: `2026-12-22T00:00:00Z`. That's a day snapshot,
  not a vendor effective time or proof of publication. All effective bounds stay null.

V1 to v6 catalog files, IDs, pins and basis hashes stay as they were.

## Rates, sources and support

The [decision's rate and condition matrix](../decisions/reference-price-catalog.md#december-22-refresh-catalog-v7-schema-3)
lists every released rate in USD per million tokens, checked on 2026-12-22 against official
OpenAI and Anthropic pricing pages. The catalog has 21 canonical models and the two
retained aliases, `gpt-5.6` for `gpt-5.6-sol` and `claude-haiku-4-5` for
`claude-haiku-4-5-20251001`.

- **New:** `claude-opus-5-6` (4 / cache read 0.2 / 5m write 5 / 1h write 8 / output 20)
  and `claude-sonnet-5-6` (2 / cache read 0.1 / 5m write 2.5 / 1h write 4 / output 10).
  Both were released on 2026-12-21 with pinned dateless Claude API IDs, 0.05x cache-read
  multipliers and uniform 1M-context standard pricing.
- **Unchanged:** all nineteen rows carried from v6 keep their rates.

**OpenAI cache writes stay unpriced**, as in v5 and v6. Observed write tokens stay
stored and reported, and the write component gets `missing_rate`, so the amount is
partial wherever writes are present. A missing rate isn't missing usage and isn't zero.

**OpenAI long context isn't distinguished.** Requests above 272,000 input tokens get
the short-context reference rate. OpenAI states that for models and service tiers with
Long rates, Long rates apply to all input and output tokens above that threshold, so
the reference amount can understate such a request's actual charge.

`claude-mythos-5-2` remains excluded (limited availability / verification required) and
gives `unknown_model`, as do other unlisted models such as `gpt-6.2-cyber`,
`gpt-6.3-astra-law` and `gpt-6-cyber`. Fast/Ultrafast (including Opus 5.6 Fast mode),
Flex, Batch, background completion windows, regional/FedRAMP, Private Inference, Cyber
long context, data residency, boost, tools/media, subscriptions and discounts remain
excluded billing conditions. Price coverage grants no native admission, verified
counters, complete cost, trust promotion or inference.

## Release bytes and validation gates

The reviewed preparation produced these immutable release identities. Local
preparation is not evidence of a public download:

| Item | Value |
| --- | --- |
| Catalog bytes | `9943` |
| Catalog/artifact SHA-256 | `dfd8a92350809a30441545fdfd1f8d8e1791c84344222981f930cec8bcef32d6` |
| Artifact filename | `catalog-dfd8a92350809a30441545fdfd1f8d8e1791c84344222981f930cec8bcef32d6.json` |
| Manifest bytes | `490` |
| Manifest SHA-256 | `45261dfda9b23b354d3b71d991f6986ff2203e81cfcc16f171ba08f91d4efab3` |
| Canonical parsed catalog hash | `6e6d00437eec32a5a72ef25e1e777b7b19a009ea50b6bb110b5632ef4c039587` |
| Compiled basis ID | `catalog-prices-c14f8c0119e179d2362f98a2b9471e8a003a26acb25ed2a8bba25587cba803e8` |
| Compiled entries | `94` |

Select the supported runtime and native dependency ABI as described in
[CONTRIBUTING](../../CONTRIBUTING.md#development-environment). Reproduce the checks
and local immutable asset preparation:

```sh
npm test -- tests/pricing/reference-price-v7.test.ts tests/pricing/reference-price-v7-store.test.ts \
  tests/pricing/reference-price-v6.test.ts tests/pricing/reference-price-v6-store.test.ts \
  tests/pricing/reference-price-v5.test.ts tests/pricing/reference-price-v5-store.test.ts \
  tests/pricing/reference-price-update.test.ts tests/pricing/cache-ttl-pricing.test.ts \
  tests/pricing/haiku-request-pricing.test.ts tests/pricing/price-catalog-online.test.ts \
  tests/comparison/reports/price-revaluation.test.ts --project default
npm run check
node scripts/prepare-price-catalog-release.mjs config/prices/catalogs/reference-catalog-2026-12-22-v7.json .harness-delta/catalog-release-v7-20261222
```

Before publication, reconfirm rates, identifiers and publication-day metadata from
the official pages, and require independent review and passing exact-commit CI.
The GitHub release body binds the publication commit and CI separately from the
reviewed candidate above. Publication and any default/pin change require their own
authorization; publication does not authorize changing defaults or pins. After
publication, download and refresh the manifest/artifact in a fresh synthetic
database, verify the identities above and confirm prior assets are unchanged.
Report that actual public-download check separately.
