# Tool update pipeline: discovery and static assessment

[한국어](tool-update-pipeline.ko.md)

This guide covers the maintainer tool-update pipeline. It finds the current stable
Codex CLI or Claude Code release from official metadata, compares that candidate
against the routes this repository declares, collects machine difference records, and
prepares non-authorizing promotion proposals. A candidate isn't support, an assessment
isn't admission, and none of these records changes a default.

## What the pipeline does

- `discover` reads official GitHub release and npm package metadata for one product.
  It writes an immutable observation record and, on success, an immutable candidate
  record.
- `assess` reads a candidate, the observation that produced it, an optional
  review baseline, and any number of optional contract review records. It projects
  the current repository source and writes an immutable assessment record.
- `record-review` validates a hand-authored contract review record and publishes it.
  It never generates a judgment.
- `difference-job`, `collect-difference-evidence` and `judge` build machine
  difference records, and `assess --judgment` reads them through a separate channel
  (see [Machine difference commands](#machine-difference-commands)).
- `prepare-promotion` and `reconcile-promotion` turn an explicit input inventory
  into non-authorizing promotion proposals offline
  (see [Promotion commands](#promotion-commands)).

It won't install anything or run a vendor binary. It also doesn't read sessions,
the user database, or tool configuration, and it never changes admission, defaults,
CI, or tracked files. `discover`, `scheduled-discover`, and `collect-difference-evidence`
send fixed read requests to official endpoints, with no
caller-supplied URL parameters. An explicitly supplied GitHub token is used only
in request headers and is never retained in records.

The local wrapper allows only `discover`, `assess`, `scheduled-discover`,
`verify-event-log`, `notify-ops`, `confirm-ops-test`, `transition-to-anchored`,
and `sync-anchors`. It prints one JSON line
to stdout and nothing to stderr.
With npm, use `npm run --silent` for this guarantee. Without `--silent`, npm
prints its own banner and failure lines that can include local arguments or paths.

The tool never performs a contract review. It only records and reads a maintainer's
manual judgments. Conformance, regression, admission, and default promotion are
separate stages outside this pipeline. The repository-owned
[admitted Claude runner](tool-update-conformance.md) has synthetic coverage;
its actual-binary acceptance and execution approval remain separate.

## Prerequisites

- A checkout running Node 24 or 26. The command doesn't install Node.
- Dependencies installed with `npm ci`, following [CONTRIBUTING](../../CONTRIBUTING.md#development-environment).
- A private local output directory that isn't tracked by Git and isn't a symlink.
  Keep records there, outside shared artifacts.

Symlinked parent directories are rejected too. On macOS, canonicalize temporary
paths under `/var` or `/tmp` to their physical paths before passing them.

`assess` compiles the current TypeScript source into a private temporary directory
using the existing lockfile dependencies. It doesn't use a stale `dist` build.
Imperative operation/topology rules are checked against reviewed source digests.
If those source files change, `source_scope_changed` stops assessment until the
maintainer reviews the rules again; it never silently keeps the old scope.

The current `static-assessment-v7` writer captures exactly 91 deduplicated paths, with
no spare entries, under a 256 KiB record limit. Beyond the loaded modules and reviewed
scope files, it includes hash-only inputs—without loading them or following their
imports—covering candidate parsers (`src/nested-candidate.ts`,
`src/codex-candidate-rollout.ts`), window installers/bundles and execution-pin inputs,
promotion registry/denial files, and the four v7 authority paths
(`src/binding/session-binding-promotion.ts`, `src/claude-process-binary-fields.ts`,
`src/core/ordinary-window-control.ts`, `src/core/ordinary-window-segment.ts`).
Assessment never constructs a Store or queries local denials; changes to hash-only
files surface as `baseline_source_changed` or `review_source_changed` (not
`source_scope_changed`). Execution pins separately freeze the complete source and
build trees. Historical closures (`static-assessment-v1` at 32 paths through
`static-assessment-v6` at 87 paths, schemas 1–10) remain frozen and readable without
rewriting; old digests cannot close current contract review gates, and adding source
inputs never changes exact support or activation.

## Discover a candidate

Use the npm entry:

```sh
out="$HOME/tool-update-records/codex"
npm run --silent tool-update:discover -- --product codex --out "$out"
```

Or run the existing command directly:

```sh
out="$HOME/tool-update-records/codex"
node scripts/tool-update.mjs discover --product codex --out "$out"
```

Use `--product claude_code` for Claude Code. To attach review coverage, add
`--baseline "$baseline_file"` (see [Review baseline](#review-baseline)).

The command prints one JSON line:

```json
{"status":"metadata_reconciled","candidate_id":"<64 hex>","observation_id":"<64 hex>","heads":{"github":"<version>","npm_latest":"<version>","npm_stable":"<version>"}}
```

Discovery verifies the official repository name and numeric ID, then compares
GitHub's published `/releases/latest` with both npm's `latest` tag and its maximum
stable version. GitHub's chosen latest is not assumed to be its highest historical
semantic version. Without a baseline, only that target is pinned.
With a baseline, the review universe is npm's stable versions from the earliest
explicit baseline through the target, including both endpoints. Every selected
version must have a matching published stable GitHub release and exact tag commit.
Tag lookups use the same prefix spelling as the current GitHub latest tag.
Alternate tag spellings are neither queried nor checked for conflicts.
GitHub-only intermediate releases and full historical GitHub coverage are not
verified. Historical release pagination is not requested or followed.
It revalidates mutable resources with ETags or repeated digests before finishing.
For GitHub latest and by-tag release objects, both repeated reads and revalidation
compare a canonical projection of exactly `id`, `tag_name`, `draft` and `prerelease`.
Changes to any consumed value still fail with `metadata_drift`; ignored release
fields such as asset download counts and JSON whitespace do not cause drift.
Unknown or malformed release data remains refused. Repository metadata, tag refs,
npm metadata and every other resource retain raw-byte comparison. Conditional 304,
Link handling, byte/request/deadline limits and failure codes are unchanged.
Full 40-hex SHA-addressed annotated tag objects are not revalidated; repository
metadata, release metadata, tag refs and npm metadata still are.
Repeated reads must agree on that resource's comparison digest within the job,
including raw-byte checks for SHA-addressed objects.
Observation `checks[].sha256` remains the initial raw-response hash (or ordered
multi-part digest), and `checks[].validator` remains the initial ETag hash,
multi-part digest or null. Neither is replaced by a projection hash or the later
response's receipt. Identical initial responses and clock inputs keep their record
bytes and IDs; changed ignored bytes or validators can still change observation
IDs through these raw receipts, while identical consumed values keep candidate IDs.
Drift or an exhausted budget is `discovery_incomplete`,
not success. That check gives bounded retrieval consistency. It isn't an atomic
snapshot across GitHub and npm, so don't describe it as one.

A failed discovery still writes a sanitized observation when storage works. In that
case `candidate_id` is `null` and the exit code is 2. An earlier successful
observation never stands in for a failed one.

Without an explicit token, this increment uses unauthenticated public requests.
GitHub's unauthenticated primary limit is
[60 requests per hour per originating IP](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api).
Revalidation and tag resolution also consume requests. The local 512-response
ceiling does not grant that much upstream quota; `rate_limited` leaves discovery incomplete.
There is no automatic retry or credential discovery. The network commands read
only the optional `HARNESS_DELTA_GITHUB_TOKEN` environment variable. A non-empty
value opts in to a Bearer authorization header on `https://api.github.com` only;
npm and refused cross-origin redirects never receive it. `GITHUB_TOKEN`, `gh`
configuration and keychains are not read. Non-empty values must use RFC 6750 ASCII
`b64token` characters with optional trailing `=` padding. Whitespace (including
tabs), controls, DEL and non-ASCII values cause a fixed failure before any fetch.
A 401 uses the existing `http_error` discovery
reason or `source_http_error` collector failure. The credential is never included
in records, IDs or diagnostics; identical responses produce identical records
with or without authentication. Authentication does not raise local limits or
guarantee upstream quota.
Each reviewed version needs multiple GitHub requests, including revalidation.
An old baseline can exhaust upstream quota far below the local ceiling. Advance
a baseline only after actual contract review, not to bypass the limit.

Decoded response caps are 64MiB for release objects, 32MiB for npm and 4MiB
for other GitHub responses. Initial retrieval and revalidation share a 512MiB
budget; the 120-second deadline remains. Large release-asset
metadata is discarded after projection, not retained in records. The scoped mode
avoids full-history release pagination without claiming complete historical inventory.

New observations use `schema_version: 2` and
`inventory_scope: "latest_and_npm_review_range"`. Assessments use schema 11 and
carry the observation's scope (`legacy_full_inventory` for schema-1 inputs).
Legacy schema-1 observations and assessments remain readable without rewriting
them. The legacy scope label reflects the old record format, not authenticated
proof of its coverage. Candidate schema and identity are unchanged. `metadata_reconciled` proves
only the labeled scope, not full historical coverage or runtime compatibility.

## Schedule local discovery

In local anchoring mode, share the private database between both products and keep the
anchor file outside the database directory. After transition, follow the [anchored-mode instructions](#p2c-anchored-mode-transition) instead.

```sh
out="$HOME/tool-update-records"
state_db="$HOME/tool-update-state/discovery.sqlite"
anchor_file="$HOME/tool-update-anchor/discovery.jsonl"
npm run --silent tool-update:scheduled-discover -- --product codex --out "$out" \
  --state-db "$state_db" --anchor-file "$anchor_file" --retain-observations 30
node scripts/tool-update-command.mjs verify-event-log --state-db "$state_db" --anchor-file "$anchor_file"
```

Use `--product claude_code` for Claude Code. A successful or failed discovery
consumes the product's one attempt per UTC day. There are no automatic retries,
and an active run blocks another run before it fetches. Across days, an existing
candidate ID produces `discovery_deduplicated` with `wake: false` and a new
observation. A new candidate produces `candidate_detected` with `wake: true`.
A failed metadata check produces `discovery_failed` and writes a failed
observation when storage is writable. If record publication fails, the attempt
still consumes the day's quota but does not mark the candidate as detected.
No earlier success replaces a failure. `wake` is a local output field, not a
notification.

Retention keeps the newest `--retain-observations` records (default 30, range
1–3650), the current observation, and all observations referenced by first
detections. Only older unreferenced observation files are pruned. Candidate files,
event rows, and the anchor are not pruned. If pruning fails, the anchored result
is still returned with `observations_pruned: 0`.

The local SQLite WAL log hash-chains each product's events and appends one
matching line per event to the separate local anchor. Run the standalone
`verify-event-log` while no scheduled run is active. It is read-only and
verifies both lanes. Local anchoring does not protect against a coordinated
rollback of both copies.

If an interrupted run leaves `concurrent_run_active`, pause the schedule and
confirm no scheduled discovery process is running before removing
`<state-db>.lock`. Then run `verify-event-log` before resuming the schedule.
If it reports `anchor_integrity_failed` (for example, after a mismatch,
rollback, or loss), keep the schedule paused and inspect the database and the
external anchor file. Both lanes stop before fetching; there is no automatic
repair.

`renderLaunchdPlist` renders a macOS daily calendar job (09:00 local time by
default) that invokes Node directly. Supply `standardOutPath` and
`standardErrorPath` as distinct absolute file paths in an existing private
local directory outside the database and record directories. Read the stdout
file for the one-line JSON result from each invocation, including failures
before an event is written. The renderer neither installs nor loads the job,
and the job does not run on load or restart on failure. Scheduling makes no
external writes, sends no notifications, uses no remote anchoring, runs no
vendor binary, and makes no support or admission claim.

## Send an ops notification

Use an explicitly supplied private destination JSON file (`$dest`) with the
pinned repository and issue IDs and the human approver's ID and login. Use
`HARNESS_DELTA_OPS_GITHUB_TOKEN`, an installation token from the dedicated GitHub
App with minimal `issues: write` permission on the private ops repository.
These commands do not read `GITHUB_TOKEN`, `HARNESS_DELTA_GITHUB_TOKEN`, or `gh`
configuration.

```sh
npm run --silent tool-update:notify-ops -- --destination "$dest" --card "$card"
node scripts/tool-update-command.mjs confirm-ops-test --destination "$dest" \
  --task-id "$task_id" --task-nonce "$task_nonce" --issued-at "$issued_at"
```

Before writing, `notify-ops` checks the repository's numeric ID and private
visibility, the numeric ID of the open non-PR issue, and the exact outgoing
UTF-8 bytes. It verifies or adds the pinned human assignee and mentions them
for GitHub Mobile delivery. The strict `discovery_notice` and `delivery_test_task`
cards allow only bounded IDs, enums, counts, digests, versions, dates, and
fixed text. Diffs, paths, free text, secrets, and approval commands are refused.

To record observed delivery, the approver checks the test card on their phone
and replies exactly `/done <task_id> <task_nonce>`. `confirm-ops-test` reads the
issue directly and accepts only a matching, unedited comment from the pinned
human at or after the task was issued. A secret-shaped comment sets the local
`secret_incident_detected` flag without printing the comment or echoing it
remotely. Synthetic confirmation is not evidence of a real phone notification.

These commands are notifications only. They do not change the store's
anchoring mode. They publish no authority-bearing events or anchors, start no
runs, and make no support or admission claim.

## Assess a candidate

Use the npm entry:

```sh
candidate_id="<id from discover>"
observation_id="<id from discover>"
npm run --silent tool-update:assess -- \
  --manifest "$out/candidates/$candidate_id.json" \
  --observation "$out/observations/$observation_id.json" \
  --out "$out"
```

Or run the existing command directly:

```sh
candidate_id="<id from discover>"
observation_id="<id from discover>"
node scripts/tool-update.mjs assess \
  --manifest "$out/candidates/$candidate_id.json" \
  --observation "$out/observations/$observation_id.json" \
  --out "$out"
```

Replace the quoted placeholders with the IDs printed by `discover`. If you leave out
`--out`, the assessment goes in the record root two levels above the manifest file.
Pass the same `--baseline "$baseline_file"` you used for discovery, if any. Add
`--review "$review_file"` once per contract review record (see
[Contract review records](#contract-review-records)). On success the command prints
`{"status":"assessment_created","assessment_id":"..."}` and exits 0.

## Records and identities

| Directory | Record | Identity |
| --- | --- | --- |
| `observations/` | One retrieval: UTC check times, source IDs, response digests and validators, completeness, fixed result codes | Includes timestamps, so every real requery gets a new ID |
| `candidates/` | Product, exact stable version, tag and commit, npm version and integrity | Only canonical release fields, so the same release keeps its ID |
| `reviews/` | One manual contract review of one lane and one release edge: fixed codes and digests only | Canonical record fields; the same review keeps its ID |
| `assessments/` | Candidate ID, observation ID, baseline digest or missing state, source digest, rule revision, lane results, supplied/unused review IDs (schemas 3, 4 and 6–11) and judgment IDs (schemas 7–11) | Changes when any of those inputs change |

Each file is named `<sha256>.json` over canonical JSON. Records are write-once.
Rewriting identical bytes succeeds, while different bytes under an existing ID fail
with `record_conflict`. There's no mutable `latest` alias or `candidate.json`.
Select records by the IDs printed for your run. A newer release gets a new
candidate and never retargets an old one.

Each response check keeps its first `queried_at` and final successful `checked_at`
separately. Failure observations can contain only partially revalidated checks.

## Reading an assessment

Results are keyed by explicit product, route, profile, operation, and topology for
every code-owned profile. Exact-only and unsupported profiles stay visible as such.

Every lane is static:

- Live dimensions (invalidation, binary, permissions, config, authentication) are
  `not_assessed`.
- The consumed-contract checklist starts with every contract `unknown`. Only matching
  review records change it.
- `contracts_reviewed` is `unknown` unless review records settle it (see below).
  Conformance, regression, implementation review, admission, and default promotion
  are always `not_assessed`.

Coverage is `review_required` when a baseline row exists for the lane and
`baseline_missing` otherwise. Neither value means the release works.
`review_sources` binds allowlisted upstream source/schema or changelog paths to
each release commit. Their availability is `not_assessed`: these are review
requirements, not claims that the files were fetched or their contracts verified.
These source locations are review starting points and can move upstream. Confirm
each path at the pinned commit before treating it as available review evidence.

### Selection policy

With review records, the current schema-11 manual channel includes a strict `selection_policy`
object in every lane. Frozen schema 6 retains the same requirement:

```json
{
  "parser_base_transition": "none | minor | major | null",
  "baseline_transition": "none | minor | major | null",
  "next_step": "<code>"
}
```

`parser_base_transition` compares the parser base to the target;
`baseline_transition` compares the baseline row's `last_reviewed_version` to the
target. A major-number difference is `major`, a minor-number difference is `minor`,
and otherwise the value is `none`, including patch changes. Missing parser bases
or baseline rows produce JSON `null`, not the string `"null"`. These fields separate
the two comparisons; the existing combined transition reasons remain unchanged.

`next_step` describes the existing selection path. The first matching row wins:

| Code | Condition |
| --- | --- |
| `operation_unsupported` | The operation is not allowed |
| `retired` | The `retired` reason is present |
| `selected_exact` | Compatibility resolved with parser version equal to the target |
| `selected_window` | Compatibility resolved through a window |
| `exact_admission_required` | Nothing resolved and the `exact_only` reason is present |
| `older_version_unsupported` | Nothing resolved and the target is at or below an existing window's base |
| `window_extension_required` | A window exists and the target is at or beyond its upper bound |
| `window_rule_required` | No window exists and the lane is not exact-only |

No `next_step` value means support, qualification, or admission. `selected_*`
describes parser selection only. Source review alone cannot clear `exact_only`
or `no_window`. Older versions without an exact profile remain unsupported under
[ADR 013](../decisions/013-forward-version-compatibility.md);
`older_version_unsupported` has no promotion path. These descriptions do not change
reasons, compatibility, windows, review coverage, gates, or live checks.
An unmatched state fails with `invalid_record` rather than guessing a path.
The assessment record limit remains 256 KiB.

The current writer emits schema 11 with `static-assessment-v7` for the plain, manual
and machine channels. Readers for schemas 1-10 are frozen history: schemas 1–4 with
`static-assessment-v1` and schemas 5-7 with their named `static-assessment-v2` or
`static-assessment-v3` revision, schema 8 with `static-assessment-v4`, schema 9 with
`static-assessment-v5` and schema 10 with `static-assessment-v6`.
The two root-policy IDs are accepted with v3 on schemas 5-7, v4 on schema 8,
v5 on schema 9, v6 on schema 10 and v7 on schema 11; v2 records are not rewritten.
The v3 schemas add two ordinary root-reference
policy lanes, `codex-binding-root-window-v1` and `claude-binding-root-window-v1`,
with historical rule revisions `codex-ordinary-root-window-v1` and
`claude-ordinary-root-window-v1`. Current schema 11 Codex writers use
`codex-ordinary-root-window-v6`; frozen Codex v1, v2, v3, v4 and v5 records keep
their historical rules and aren't relabeled. Earlier schemas do not accept the
v2, v3, v4, v5 or v6 rule.
Each covers root only: link, collect and restart,
`exact_only:false`, depth 0 and one member, with no launch, resume or family lane.
These finite policy lanes are distinct from exact admission lanes. Static selection
doesn't read activation state, doesn't clear `exact_only` on legacy lanes and
doesn't make a release usable; `selected_window` on a policy lane describes
selection only. Legacy lanes keep their values in the new schemas. Both policies are
implemented for offline acceptance, ordinary-window collection disabled pending
separate product activation and native acceptance.

The separately delivered Codex bundle/setup uses `source_only` root references,
not verified root-own usage. Only a separately activated, explicitly active frozen
window task may use stable `0.163.0 < v < 0.181.0` before per-target deeper
conformance; no exact row is added for a window-only target. This limited exception
does not cover children, exact support, cap changes or promotion, which retain the
deeper verification gate. Failed required contracts, contradictions, revocation
and incompatible versions still stop observation. Delivery, installation or static
selection does not satisfy activation or native acceptance. See
[ADR 013](../decisions/013-forward-version-compatibility.md#codex-root-reference-exception)
and the [canonical verification boundary](../../.claude/skills/tool-version-update/references/verification.md#closed-codex-root-reference-boundary).

Window pin validation is a separate `ordinary_window_execution_pins` kind, schema 1
in its own namespace, with `pin_scheme_revision: ordinary-window-execution-v1`.
`snapshotWindowPins` / `assertWindowPins` freeze the code-owned Codex and Claude raw producers,
selected skills and instrument inputs, source/build trees, matching built copies,
runtime, package and lock independently for source and built selection. The packet
is not a runner or execution/activation approval; old exact pin functions and
approval schema 1 retain their meaning. No native/target/backend run, new budget,
publisher/variant change, cap renewal or successor record is created by validating it.

## Promotion records

Three additional revision-1 kinds describe portable promotion metadata:
`promotion_proposal`, `promotion_validation` and `promotion_decision`. They use
strict recursive schemas, canonical JSON, SHA-256 IDs, the 256 KiB limit and
immutable publication in `promotion-proposals/`, `promotion-validations/` and
`promotion-decisions/`. Only the two commands below produce proposals; no command
produces validations or decisions.

All three are non-authorizing. A decision record describes an external decision;
schema validity does not establish consent or change runtime support. The pure
gate reducer keeps admission, qualification and children separate, preserves
unknown and deferred actual evidence, and stops at `ready_for_decision`.
`review_needed` successors retain predecessor, grant, mapping, descriptor and
unresolved-finding references; they cannot revoke or restore authority. The
separate versioned promotion-engine identity covers the record and reducer
dependencies. It does not replace the difference-engine or assessment identities.

## Promotion commands

Both commands are offline and explicit. Each reads one input inventory file and
publishes into one record root:

```sh
node scripts/tool-update.mjs prepare-promotion --input "$inventory_file" --out "$out"
node scripts/tool-update.mjs reconcile-promotion --input "$inventory_file" --out "$out"
```

The input is a strict revision-1 JSON envelope. It lists every record the run may
read by content ID and file reference, nothing else. The commands never discover,
crawl a directory or follow a latest pointer, so a result is complete only for the
inventory it was given. One invocation accepts at most 256 referenced records and
256 lineage edges, and each record keeps the 256 KiB limit.

Each file reference is `{"id":"<canonical SHA-256>","path":"<input file>"}`.
Relative paths resolve from the inventory file's directory. IDs are recomputed
from parsed canonical record bytes; filenames are not identities. The inventory
file is also bounded to 256 KiB. Both envelopes reject unknown fields:

| Envelope | Required fields |
| --- | --- |
| Preparation | `schema_version:1`, `kind:"promotion_preparation"`, `selection_reason`, `selection_reference`, `scope`, `requested_grants`, `candidate`, `observation`, `assessments`, `jobs`, `judgments`, `descriptor`, `registry`, `ledger`, `decision_payload`, `mappings`, `predecessor_proposals`, `gate_matrix`, `required_validation` |
| Reconciliation | `schema_version:1`, `kind:"promotion_reconciliation"`, `judgments`, `proposals`, `decisions`, `descriptors`, `mappings`, `successors` |

Preparation's candidate, observation, descriptor, registry, ledger and decision
payload are single file references; the other record inputs are arrays of file
references. At least one assessment and job are required. The registry is the
supplied registry array; the ledger retains its versioned result-ledger shape.
The decision payload has the `promotion_decision` fields except
`registry_before_digest` and `effective_projection_digest`; it is read for preview,
never published. `scope`, gates, grants and validation classes use the promotion
record schemas. `predecessor_proposals` retains unresolved findings rather than
preparing a fresh ready proposal around them. Reconciliation's six input lists
are arrays of file references, including empty arrays where applicable.

Coverage mappings use `schema_version:1`, `kind:"promotion_coverage_mapping"`,
`original_lane`, `scope`, `descriptor_digest`, `review_reference`, `contracts`
and `facets`. They cannot expand operation or topology. Descriptor successors use
`schema_version:1`, `kind:"promotion_descriptor_successor"`,
`predecessor_descriptor_digest`, `successor_descriptor_digest`,
`predecessor_proposal_id`, `successor_proposal_id`, `coverage_mapping_ids`
and `review_reference`. Both definitions have content IDs and strict schemas;
their review references describe external review, not machine approval.

- `prepare-promotion` binds the supplied candidate, observation, assessment, job
  and judgment records, the pending descriptor, the registry and ledger state, the
  supplied decision preview payload and its scoped proof inputs. The promotion gate
  reducer derives the proposal state, which never goes past `ready_for_decision`.
  The descriptor, registry-before and proposed-projection digests come from the
  existing descriptor and ledger digest functions, computed from that preview payload.
  Proof from another lane doesn't count.
- `reconcile-promotion` validates the supplied proposal and decision chains, the
  reviewed lane coverage mappings and reviewed same-target descriptor successors.
  It follows only those mappings and successors, keeps the original evidence lane
  IDs and publishes a `review_needed` successor for each affected overlap. Unresolved
  findings carry forward. A stale or unknown judgment, or a later unaffected one
  without a reviewed resolution, can't clear a finding. Supplied IDs that match
  nothing are reported as unused. Invalid revisions, missing predecessors, cycles
  and conflicting mappings fail before anything is published, and identical inputs
  give the same result.

Each run prints one fixed JSON status line. Output is only an immutable
`promotion_proposal` with no authority. Neither command writes a validation or
decision, changes runtime support, or edits the registry, ledger or baselines. They
make no network, database, native, vendor binary, configuration or session access.

Preparation returns `promotion_prepared` and `proposal_id`. Reconciliation returns
`promotion_reconciled`, sorted `proposal_ids`, the declared `input_ids` and explicit
`unused_ids`. Identity mismatches, conflicting mappings and invalid lineage return
`promotion_identity_mismatch`, `promotion_mapping_conflict` or
`promotion_lineage_invalid` with exit 2; invalid schemas use `invalid_record`.

## Promotion support status

Promotion records, commands, the effective projection, the denial Store and the
promoted payload-only bundles are offline infrastructure. Offline completion is not
operational support.

- No real promoted descriptor or grant exists. `src/core/tool-version-promotions.json`
  holds no authorizing decision, and the generated support matrix lists no promoted
  descriptor. Every promoted route stays unavailable until a real grant exists.
- Pre-release gates R0 to R7 are pending: selection, actual-binary conformance,
  native and backend trials, real-session review, the concrete decision, product
  activation and delivery. None has run or been approved.
- A grant is prospective and scoped to its exact product, version, source, route,
  operation, topology, platform and runtime. It doesn't requalify history, backfill
  unobserved intervals or change the trust of earlier observations.
- A root grant can't read or enroll children. Each exact child scope needs its own grant.
- Grants leave historical event and snapshot bytes, the Codex 0.163.0 and Claude
  2.1.306 defaults, saved selections, settings hashes, assignments, protocols and
  prices unchanged. A retired or revoked saved exact selection is refused, never
  replaced by the default.
- An installed promoted copy stays payload-only and makes no native access without a
  current grant. A stale read-capable legacy registration makes the promoted flow
  refuse before launch.
- `reconcile-promotion` publishes only non-authorizing `review_needed` successors.
  It never approves, revokes or restores authority, and it doesn't edit the
  registry, ledger or Store.
- Caps, the Codex 0.166.0 exception, workflow version selection, prices and
  activation are unchanged. This infrastructure claims no new version support.

## Machine difference records

Three separate schema-1 kinds describe machine claims: `difference_job` binds the
candidate, observation, lane, nullable baseline, parser base, inventory and frozen
policy; `difference_evidence` binds finite methods, endpoint hashes and structured
findings; `difference_judgment` reduces required facets and comparisons into all
eight consumed groups. They retain strict recursive schemas, the 256 KiB limit,
canonical JSON, SHA-256 IDs and no-replace publication in `difference-jobs/`,
`difference-evidence/` and `difference-judgments/`. Content, free text, URLs, local
paths and approval fields are rejected. Engine identity uses its own explicit,
versioned file list, separate from the assessment source digest.

Adjacent baseline and parser-base edges plus a cumulative parser comparison are
required, even for equal baseline/target versions. Missing, stale or incomplete
proof stays unknown; applicable confirmed contradictions outrank passing fixtures.
A changed source hash alone establishes no impact. Native/backend/real-session
validation remains pending with windows closed. Static jobs use `not_applicable`
and null build/native/artifact digests. Under the conservative map, only Codex
groups without required native/backend facets can become `ready_for_scoped_review`
with complete unchanged client-source proof; Claude documentation or synthetic
replay alone cannot establish unchanged upstream behavior. No entire lane is
operationally ready. These records grant no authority and never become manual reviews.
Only the commands below create them, and only `assess --judgment` consumes judgments.

The Codex source library uses injected transport only, exact `rust-v<version>`
tags and pinned commits from the job, and code-owned paths. Map v2 compares the
complete Cargo workspace, configuration, patch and vendored-input tree identities,
including serialization, producers, transformations, hooks and invocation inputs.
Changed or incomplete closures remain unknown. The checked-in draft-07 config
schema can identify known consumed model, effort or sandbox field/type/enum changes;
it cannot establish unchanged rollout, hook or whole-group serialized contracts.
Only `api.github.com` is contacted, with same-origin/resource manual redirects.
Limits are 4 MiB decoded per document, 16 MiB per job including identity
revalidation and five redirects. For `n` distinct required version/commit refs,
the Codex response budget is `min(8 + 24 * n, 1024)` and its deadline is
`min(7500 + 22500 * n, 900000)` milliseconds. Jobs above 42 refs fail with
`source_response_limit` before any fetch because their unbounded allowance
would exceed the fixed response ceiling. Failed, truncated,
drifted or exhausted reads produce unavailable evidence, never partial success.
Revalidation skips only exact `/git/trees/<sha>`, `/git/blobs/<sha>` and
`/git/tags/<sha>` paths with full 40-hex SHAs, and `/contents/<path>` with exactly
a full-SHA `ref` query. Repository metadata, tag refs, named refs and unclassified
paths remain revalidated. For the Codex repository root only, repeated gets and
revalidation compare a canonical projection of `id`, `name`, `full_name`,
`owner.login`, `owner.id` and `fork`. Changes to consumed identity still fail with
`source_identity_drift`; unrelated metadata such as `size` and JSON whitespace
do not. Malformed bodies remain refused with the existing failure codes.
Every other resource, including Claude repository metadata, refs, tags, commits,
trees, blobs, compare and release resources, keeps raw-byte comparison.
Conditional 304 handling, pins and limits are unchanged. The root comparison
digest is transient, not a recorded raw-response receipt. Difference evidence
`from_content_hash` and `to_content_hash` still identify source closures or schema
projections; identical consumed inputs and job bindings keep evidence bytes and
IDs. Discovery observation raw receipts are unchanged. Shared tree and schema-blob
SHAs are reused within a job. With distinct objects per ref across `n` refs,
the current synthetic closure uses `2 + 22 * n` initial requests plus mutable
revalidations (5 refs fit within the 128-response / 120-second base allowance;
per-ref scaling adds two requests above measured growth and preserves `120000 / 128` ms
per allowed response up to the 15-minute ceiling). Actual graphs, tag chains and
redirects may differ and can still exhaust a bounded allowance; these synthetic
counts are not measurements of a release's actual upstream graph.
Bodies are transient; records retain hashes and finite findings only. Client-source
identity does not establish packaging, native execution, delivery or backend meaning.

The Claude documentation library keeps the same byte/redirect bounds and host,
with its unchanged fixed 128-response, 120-second budget. It authenticates
`anthropics/claude-code`, resolves exact `v<version>` tags to the job commits and
reads pinned `CHANGELOG.md` blobs without redundant SHA-object revalidation.
Mutable repository metadata, tag refs and unversioned contents remain revalidated.
Only exact version sections in the comparison
interval are inspected. A finite keyword table requests scoped checks; only a
complete mapped statement contradicting a consumed guarantee can mark it affected.
Quiet, absent or unsupported documentation never establishes `unaffected`.
Unversioned documentation is context only: its receipt keeps a content hash,
fetch time, `release: null` and `unversioned_doc`; release evidence has null content
hashes and stays unavailable. No additional documentation host is admitted.

The synthetic replay library compares independent numeric and ownership ledgers
with parser/provider or synthetic-client results. It preserves terminal replay,
partial finality and missing-versus-zero readings. Test/harness and fixture/input
hashes are bound separately from the engine digest. These fixtures, including the
historical Claude stub/oracle, never test an unexecuted release or establish
backend counter meaning. Native, backend and real-session validation stays pending.
Only `collect-difference-evidence` calls the two network libraries.

## Machine difference commands

These commands are explicit and local. Nothing schedules them, and no remote
workflow runs them. Each prints one fixed JSON status line.

```sh
node scripts/tool-update.mjs difference-job \
  --manifest "$out/candidates/$candidate_id.json" \
  --observation "$out/observations/$observation_id.json" \
  --route "<route>" --profile "<profile_id>" \
  --operation "<operation>" --topology "<topology>" \
  --out "$out"
node scripts/tool-update.mjs collect-difference-evidence \
  --job "$out/difference-jobs/$job_id.json" --out "$out"
node scripts/tool-update.mjs judge \
  --job "$out/difference-jobs/$job_id.json" \
  --evidence "$out/difference-evidence/$evidence_id.json" \
  --out "$out"
node scripts/tool-update.mjs assess \
  --manifest "$out/candidates/$candidate_id.json" \
  --observation "$out/observations/$observation_id.json" \
  --judgment "$out/difference-judgments/$judgment_id.json" \
  --out "$out"
```

- `difference-job` is offline. It reads the candidate and observation records, one
  lane and an optional `--baseline`, and takes the parser base from code, not from
  an argument. If the observation lacks that base's pinned commit, the job keeps
  a null parser base and incomplete coverage; it never guesses a commit or fetches
  extra releases. It prints `difference_job_created` with `job_id`.
- `collect-difference-evidence` is the only new command with network access; the
  existing `discover` is the other. It reads one published job and runs the bounded
  collectors described above. It prints `difference_evidence_created` with
  `evidence_ids` and a nullable `failure`, which is a fixed bounded collector code.
  A complete collection exits 0; a failure exits 2.
- `judge` is offline. It reads one job and any number of `--evidence` records,
  recomputes the current identities and prints `difference_judgment_created` with
  `judgment_id`.
- `assess` accepts `--judgment` once per published judgment, alongside its existing
  options. It loads each referenced job from `difference-jobs/<job_id>.json` in the
  same record root. It reads records only: no network, Store, vendor binary or session.

Malformed records, unsupported revisions, and a judgment whose candidate,
observation, commit or lane doesn't match the assessment inputs fail with a fixed
status and exit 2. Nothing is published. Identical replays are deduplicated, and two
different judgments for the same job are rejected.

### Assessment schema 7

Schema 7 is frozen history; the current writer emits these fields in schema 11 when
`assess` gets at least one `--judgment`, and readers for schemas 1-6 don't change.
Schema 7 keeps the whole static and manual projection and adds:

- sorted top-level `judgment_ids` and `unused_judgment_ids`;
- automated results per lane, kept apart from the manual review fields;
- results per comparison, which describe the job's scope only. They aren't
  independent impact claims for each release edge;
- explicit pending validation for native, backend and real-session facets;
- conflicts where a manual review and a machine judgment disagree. Both values stay,
  and neither overrides the other.

A judgment that is structurally valid but stale still produces
`assessment_created`. If its source digest, engine digest, map revision or policy
revision differs from the current one, the automated result is `unknown` with a
fixed freshness reason (`stale_source`, `stale_engine`, `stale_map` or `stale_policy`). A missing baseline, a
baseline equal to the target, or an incomplete parser chain leaves the result pending.

Neither frozen schema 7 nor the current schema-11 machine channel establishes support. Machine results never close `contracts_unknown`,
`exact_only`, `upper_bound`, `minor_transition`, `no_window`, live `not_assessed`
fields, conformance, admission or default gates. They never write a support, live,
admission, default or block decision, and they never make a version outside its
window selectable. An `affected` result writes no block either.

## Contract review records

A contract review record is a manual claim by a maintainer: "for this lane and this
release edge, these consumed contracts are unaffected, affected, or unknown." The tool
checks its shape and whether it matches the observed releases and current source. It
does not check that the review was done or that the judgments are right. A `closed`
lane means the supplied claims judge every contract `unaffected`.
It is not support: conformance, regression, implementation review, admission, and
default promotion stay `not_assessed`.

The record is a strict object. It has no free text, names, timestamps, or paths:

```json
{
  "schema_version": 1,
  "kind": "contract_review",
  "product": "codex",
  "route": "<route>",
  "profile_id": "<profile_id>",
  "operation": "<operation>",
  "topology": "<topology>",
  "contract_revision": "consumed-v1",
  "from": { "version": "<version>", "commit": "<40 hex>" },
  "to": { "version": "<version>", "commit": "<40 hex>" },
  "contracts": [
    { "contract_id": "identity_source_mapping", "judgment": "unaffected | affected | unknown" }
  ],
  "evidence_ids": ["<64 hex>"],
  "source_digest": "<64 hex>"
}
```

This shows the shape only. `contracts` must list all eight consumed contracts once each,
in the order of `consumedContracts`; the example shows one entry. `evidence_ids` is a
nonempty, sorted list of unique 64-character hex IDs. `from.version` must be lower than
`to.version`. `source_digest` is the source digest of the assessment the review was
done against.

### Workflow

1. Review the release edge by hand and write the record file.
2. Publish it:

   ```sh
   node scripts/tool-update.mjs record-review --input "$review_file" --out "$out"
   ```

   It prints `{"status":"review_recorded","review_id":"<64 hex>"}`. The file lands at
   `reviews/<review_id>.json`.
3. Run `assess` with one `--review "$out/reviews/<review_id>.json"` per record. The order of
   the options doesn't change the result.

When the baseline already covers the target version (no release edges), a lane is
closed only if a supplied record has `to.version` equal to the target, matches the
current source digest, judges all eight contracts `unaffected`, and its review ID is
listed in that baseline row's `evidence_ids`. A record alone never closes a lane the
human-approved baseline doesn't bind. Lanes with `baseline_missing` stay unknown
whatever is supplied.

### How assess applies records

The current writer emits `schema_version: 11` with `static-assessment-v7` across all
three channels:

- **Plain** (no `--review` and no `--judgment`): omits `review_ids`,
  `unused_review_ids` and lane `selection_policy`.
- **Manual** (at least one `--review`): includes sorted `review_ids`,
  `unused_review_ids` and each lane's `selection_policy`.
- **Machine** (at least one `--judgment`): always includes `review_ids` and
  `unused_review_ids` (both `[]` when no `--review` is supplied) alongside
  `judgment_ids` and `unused_judgment_ids`; lane `selection_policy` is still included
  only when `--review` is supplied.

Its bytes and ID still change whenever an input does, including the source
digest. Frozen schema 1–10 assessments remain readable and are never rewritten.

- A record applies to a lane edge only if the lane key, `contract_revision`, and the
  `from` and `to` versions and commits all match the observation, and `source_digest`
  equals the current snapshot digest. Otherwise that edge stays `unknown`.
- If everything matches except `source_digest`, the edge stays `unknown` and the lane
  gets the reason `review_source_changed`. This isn't an error.
- `unused_review_ids` lists records no assessment reader used. A parser-comparison
  chain also counts as use: if it reads an unbound record on a zero-edge lane,
  that record is not listed, but `contracts_reviewed` stays `unknown` without
  baseline binding.
- `review.contracts` is the per-contract worst case across the interval: `affected`,
  then `unknown`, then `unaffected`. `contracts_reviewed` is `closed` only when every
  contract is `unaffected`, `affected` when any is (with the reason `contracts_affected`),
  and `unknown` otherwise. `contracts_unknown` is removed only when closed. Every other
  reason, such as `exact_only`, `no_window`, and `minor_transition`, stays, and live
  fields, other gates, and `review_sources` don't change.
- `parser_comparison` stays `unknown` unless a contiguous chain of matching records runs
  from the parser base version to the target, with every adjacent release and endpoint
  commit pinned in the observation. A missing parser base, a skipped observed release,
  or a commit gap leaves the comparison `unknown`.

## Review baseline

The baseline is optional and reviewed by hand. Without it, discovery still reconciles
the stable head, but review coverage stays incomplete as `baseline_missing`. The
tool never infers a baseline from the parser base or the current default.

The file is a strict object:

```json
{
  "schema_version": 1,
  "kind": "baseline",
  "rows": [
    {
      "product": "codex",
      "route": "<route>",
      "profile_id": "<profile_id>",
      "operation": "<operation>",
      "topology": "<topology>",
      "last_reviewed_version": "<version>",
      "contract_revision": "consumed-v1",
      "evidence_ids": ["<64 hex>"],
      "source_digest": "<64 hex>"
    }
  ]
}
```

This shows the shape only, and it isn't usable input. Each value must come from a
real, manually reviewed record: the release you actually reviewed, the evidence IDs
for that review, and the digest of the source you reviewed. `evidence_ids` must be a
nonempty list of unique 64-character hex IDs. Duplicate keys, unknown keys, and
malformed rows are rejected with `invalid_baseline`. A version newer than the target
fails as `baseline_ahead`. No command updates a baseline.

## Status codes and exit behavior

Every run prints exactly one JSON status line containing fixed codes and safe IDs.
Versions may appear in normalized form. Raw response bodies, error messages, and
local paths are never printed.

| Exit | Status | Meaning |
| --- | --- | --- |
| 0 | `metadata_reconciled` | Discovery finished and wrote a candidate |
| 0 | `event_log_verified` | Both event lanes pass local-file or anchored verification |
| 0 | `anchored_transition_complete` | The operational store transitioned and its initial anchors were acknowledged |
| 0 | `anchors_synchronized` | Anchors were reconciled; no pending anchors remain |
| 2 | `quota_exceeded` | This product already attempted discovery on this UTC day |
| 2 | `concurrent_run_active` | The local discovery lock belongs to an active run or remains after an interrupted run |
| 2 | `anchor_integrity_failed` | Event log or anchor integrity could not be established; both lanes stop |
| 2 | `already_anchored` | The store cannot transition a second time |
| 2 | `anchor_pending` | A prior event still needs acknowledgement; discovery did not fetch |
| 2 | `anchor_rollback`, `anchor_divergence`, `acknowledged_anchor_missing` | Remote and local anchor evidence conflict; `sync-anchors` persists a stop for both lanes, while anchored `verify-event-log` reports the same failures without persisting a stop |
| 2 | `clock_skew_exceeded` | The GitHub HTTP time is more than 60 seconds from local time |
| 0 | `assessment_created` | Static assessment written |
| 0 | `review_recorded` | Contract review record published |
| 0 | `difference_job_created` | Difference job published |
| 0 | `difference_evidence_created` | Evidence collection completed and published (`failure` is `null`) |
| 0 | `difference_judgment_created` | Difference judgment published |
| 0 | `promotion_prepared` | Promotion proposal published |
| 0 | `promotion_reconciled` | Promotion reconciliation proposal published |
| 2 | `difference_evidence_created` | Collection failed; `failure` carries a fixed collector code |
| 2 | `release_mismatch` | GitHub and npm stable heads, or npm `latest` and the stable maximum, disagree |
| 2 | `discovery_incomplete` | Missing selected release, budget exhaustion, or drift on revalidation |
| 2 | `metadata_conflict` | Conflicting release identity, tag resolution, or integrity |
| 2 | `invalid_arguments` | Unknown command or missing option |
| 2 | `unsupported_node` | The npm entry requires Node 24 or 26 |
| 2 | `invalid_record`, `record_too_large`, `record_conflict`, `record_read_failed`, `record_write_failed`, `unsafe_output` | Local record input or storage failure |
| 2 | `invalid_baseline`, `baseline_ahead` | Baseline rejected |
| 2 | `invalid_review` | A review record is malformed or breaks a fixed rule |
| 2 | `review_conflict` | Two different records cover the same lane and release edge |
| 2 | `review_commit_conflict` | A record's commit differs from the observed commit for that version |
| 2 | `difference_identity_mismatch`, `difference_job_mismatch` | A judgment or evidence record does not belong to its job or assessment |
| 2 | `difference_judgment_conflict` | Different judgments reference the same job |
| 2 | `promotion_identity_mismatch`, `promotion_mapping_conflict`, `promotion_lineage_invalid` | Promotion inputs disagree on identity, mapping or predecessor lineage |
| 2 | `source_snapshot_unavailable`, `source_scope_changed`, `source_drift`, `observation_mismatch` | Source projection failed, reviewed scope changed, or inputs don't belong together |
| 0 | `notification_delivered` | The private issue accepted the projected notification comment |
| 0 | `delivery_confirmed` | The pinned human posted a valid delivery-test reply |
| 2 | `delivery_pending` | No valid delivery-test reply was found |
| 2 | `invalid_destination` | The destination record was rejected |
| 2 | `destination_not_private`, `destination_drift` | The destination is not private or no longer matches the pins |
| 2 | `projection_rejected` | The card, exact anchor bytes, or delivery-test input failed projection |
| 2 | `auth_token_invalid` | A dedicated ops token is absent, malformed, or reused across anchor roles |
| 2 | `delivery_failed` | A bounded GitHub request or response failed validation |
| 2 | `internal_error` | Unexpected local failure; no raw exception is printed |

For `discover`, an ahead baseline appears as `baseline_ahead` in the failure
observation's reasons; stdout still reports `discovery_incomplete`. The `assess`
command returns `baseline_ahead` directly.

Fix the cause and run again. Don't edit records by hand.

## P2a offline control plane

P2a uses an isolated synthetic SQLite WAL store in anchored mode, a fake clock
and GitHub sink, and injected run and herdr dispatchers. It is not connected to
the operational discovery or notification commands. P2a does not alter the
operational store or change its anchoring mode.

The D7 principal layout targets macOS arm64 (`Mac16,10`). `hd-policy` owns the
store and the read-only GitHub port. `hd-delivery` holds the write port and
publishes only on a Policy order. `hd-agent` requests steps without those
credentials or store access. `hd-reviewer` writes only to the independent review
channel. Review records bind the claim, generation, exact tree, base and evidence,
and must come from the pinned reviewer family (`anthropic`), distinct from the
pinned implementer family (`openai`). `hd-runner-codex` and
`hd-runner-claude` are separate and hold no credentials at rest. P2a does not
provision these OS accounts.

Policy binds a typed approval to a `scope-v2` permit. It reserves the maximum
spend at claim time. The launcher commits a one-use dispatch intent and waits
for its exact anchor acknowledgement. It then rechecks the deadline, scope,
budget, and, for R3, the 30-minute MTD limit before any launch. The launch
receipt is a separate transaction. If a launch may have happened without a
receipt, Policy does not retry or release the reservation automatically.
Anchor divergence or rollback stops both lanes.

Supersession fences old approvals, queued work, and completions by generation.
Claiming R3 freezes the generation until independent evidence review or terminal
non-success (`not_launched`, `expired`, `failed`, `changes_requested`).
Main drift preserves spend and marks affected evidence historical. The stateless
Supervisor is pinned to headless Claude Code `2.1.340` (`claude-opus-5-5`,
auto-update disabled), simulated in P2a. Each bounded wake sees only the
`model_context` projection and submits one typed request. Only Policy can
authorize an offline fix or review dispatch.

The stop boundary is **local proposals only**: no pushes, PRs, live GitHub
writes, live runs or vendor trials, support claims, or admission claims.

## P2c anchored mode transition

Before an approved transition, require the D4 private ops repository and open
issue, a destination record with their pinned numeric IDs and dedicated App
`anchor_author_id`, and accepted P2a synthetic anchoring evidence. Configure
`HARNESS_DELTA_OPS_READ_TOKEN` for Policy GETs and a separate
`HARNESS_DELTA_OPS_WRITE_TOKEN` for Delivery anchor POSTs. Neither falls back to
general GitHub credentials.

```sh
npm run --silent tool-update:transition-anchored -- --state-db "$state_db" --anchor-file "$anchor_file" --destination "$dest"
npm run --silent tool-update:sync-anchors -- --state-db "$state_db" --destination "$dest"
node scripts/tool-update-command.mjs verify-event-log --state-db "$state_db" --destination "$dest"
```

`transition-to-anchored` is irreversible. It seals the local anchor file before
upgrading SQLite, preserves the existing event hashes, and records a transition and
pending anchor in each lane without consuming daily discovery quota. Keep the
sealed file: it prevents a pre-transition DB backup from passing local verification.
If the transition stops after sealing but before the upgrade, retry with the
same pinned destination. If a process was forcibly terminated, first follow the
existing interrupted-lock recovery procedure.

`scheduled-discover` records each event and its pending anchor atomically and
does not use either ops token. Remove `--anchor-file` from both discovery
schedules after transitioning; keep the sealed file itself. Stagger the daily
runs for `codex` and `claude_code`. Run `sync-anchors` after each discovery run and
before the next one. Both lanes share the `anchor_pending` gate: one
unacknowledged anchor on either lane blocks both lanes before they fetch upstream
metadata. If discovery returns `anchor_pending`, run `sync-anchors` before
retrying.

`sync-anchors` checks the private destination, GitHub clock and pinned App comments
before posting. If a prior post succeeded without a local receipt, retrying
acknowledges it without reposting. Anchored `verify-event-log` is read-only and uses
only the read token. Both commands scan at most 1,000 issue comments (10 pages
of 100) within a 16 MiB budget. Plan issue rotation in a later phase, before
reaching either limit. Successful anchor command responses expose only a boolean
`secret_incident_detected` flag, never comment contents. Fail-closed responses
report only a status and omit the flag.

Because discovery does not read the ops issue, it cannot detect restoration of
an earlier, already acknowledged anchored DB before appending one event. The
next `sync-anchors` detects the discrepancy and stops both lanes: it reports
`anchor_divergence` if the new event occupies the rolled-back sequence, or
`anchor_rollback` if the remote anchor is still ahead. Missing acknowledged
comments also stop both lanes. A persisted `stopped_reason` is permanent.
Escalate to the human operator and investigate the root cause. Do not hand-edit
the DB. Only after resolving the incident, start a new store or ops issue under
a separately approved transition.

The stop boundary is **anchored operation**. A first live anchor requires
separate approval; no live runs, vendor trials, pushes, PRs, or support or
admission claims are authorized here.

## P2b delivery gate

The delivery gate decides whether Delivery may merge a proposal. It accepts only an
exact head: the reviewed tree, base and head commit must match what was tested and
reviewed, and any new push invalidates the earlier decision. The tested base must
be enforced by the server through branch protection. A local check alone doesn't
satisfy it.

Each PR type has its own path allowlist. Control-plane modules, control-plane tests
(`tests/tool-update-p<N>-*.test.ts`) and CI workflow files are never allowlisted for
an `offline_proposal`, so a proposal can't change the gate that judges it.
Three legacy control-plane test paths that don't follow the `p<N>` naming are
excluded explicitly as well: `tests/tool-update-event-log.test.ts`,
`tests/tool-update-ops-notification.test.ts` and
`tests/tool-update-scheduled-discovery.test.ts`.

Defaults stay conservative. Under D11, offline proposals don't open public PRs before
P3. Under D12, branch protection waits on an Admin and automated merge stays blocked.
The gate is a synthetic, offline check here; it makes no live GitHub writes.

## P3a keyless containment

P3a builds the containment pieces a trial would run inside, without any credential.
`hd-runner-codex` and `hd-runner-claude` stay separate, and each run gets its own
private roots.

The macOS `pf` rules are render-only. They allow a runner's TCP only to the loopback
proxy port and block UDP. Rendering doesn't load the rules, and nothing here runs `pfctl`,
`sudo` or changes OS accounts. The rules don't cover ICMP or ICMPv6. Before host
activation, compensating ICMP/ICMPv6 controls must be in place and verified on the
host; that is a stated precondition, not something P3a has done.

The launcher owns a fresh CONNECT proxy on `127.0.0.1` for each run. It allows only
the manifest's destinations, a bounded tunnel count and a tunnel deadline, and the
launcher closes it after the run. Teardown proof is process-group based: it shows
the launched process group is gone. It doesn't prove that a descendant which left
the group under the same UID was stopped, so treat that case as a known limit.

The R2 probe is synthetic and expects the backend to be denied. A bounded residue
scan hashes credential-shaped values in the run's roots and compares them with the
released key's SHA-256 digest. It never stores raw values and reads only within its
size and file limits.

Cleanup uncertainty, residue or a proxy failure quarantines the shared host, which
blocks both lanes. Only an independent `hd-reviewer` clearance lifts it.

## P3b credentialed trial runner

P3b adds the runtime for card-approved credentialed trials. Here it's implemented
and tested with synthetic credentials, loopback targets and Node child processes
only. A separate contained R3 trial on Codex CLI `0.175.0` informed the ordinary-window
renewal, not exact-version admission. This guide provides no live trial command;
each live trial requires host activation and its own approval.

The cycle per product is B0, R2, independent R2 review, R3, then independent R3
evidence review. R3 is refused unless B0 was acquired, R2 met its fixed criteria
digest and an `hd-reviewer` of a different model family approved the R2 evidence.
Only the bound trial executor can launch or certify those steps. It checks
quarantine before every launch.

### Batch broker

A human creates, enters, revokes and confirms each credential (D3). Automated
issuance and automated usage reads stay blocked. The broker binds a credential to
one lane, vendor project and card, and rejects it on another lane. It holds the raw
value only in memory and retains only its SHA-256 digest for identity and residue
checking. Snapshots, receipts and errors never include the raw value.

The unit of authority is one card's R3 batch. Steps run in manifest order (for
Codex, `normal` then `cache_repeat`). The next step runs only if the previous one
succeeded and its local cleanup proof passed. Completion, an early stop, failure,
expiry or abandonment ends the batch and drops the secret reference. A continuation
after an early stop is refused with `batch_ended_no_continuation`.

Local cleanup and vendor-side invalidation are separate. After a batch ends, the
lane stays `vendor_invalidation_pending` until a human confirms the invalidation
through a `/done` task. For Claude Code OAuth (D5), deleting the local config
directory only records local cleanup; the vendor sign-out or revocation still needs
its own confirmation before the next Claude batch.

### Exposure and budget gates

Each R3 route needs a reviewed maximum-exposure analysis bound to the lane, route,
card, scope digest and manifest digest. Its bound combines two kinds of limits.
The first is the preventive transport and process limits the runner enforces itself:
destinations, tunnels, deadlines, wall time, model, effort, invocation count and
in-flight limits. The second is two route hard limits that the runner can't
enforce, so they're enforced outside it (for example by the vendor project or a
gateway) and attested by the reviewer: `max_request_starts_per_slot` and
`max_tokens_per_request`. Both are bound to the analysis's `evidence_digest`, the
digest of the reviewed evidence that shows they're enforced. Changed evidence means
a new digest and a new review. Counter stops, token stops and delayed vendor monthly limits are
observational. They react after usage happens, so they can't serve as the bound.
Dollar-billed routes also need a confirmed price basis, a known billing principal
and an enforceable vendor limit. The analysis is refused if its worst case exceeds
the ledger reservation or the card's approved limit, even when the monthly balance
is larger.

Settlement at $0 is narrow. A clean R3 outcome settles its ledger reservation to
$0 only on a synthetic loopback route, which can't reach a vendor. No non-loopback
route is admitted yet. Before one is, a clean credentialed claim on it must keep its
reservation until it's reconciled, either by a reviewed settlement through
`reconcileTrialSettlement` or by a later `/mtd` observation that accounts for it. A
clean exit alone never proves zero spend.

For dollar-billed routes, a human types a fresh `/mtd` observation (D9). It must
match the card, billing principal and currency, have `observed_at` no later than the
comment time, and be at most 30 minutes old at both claim and final launch check.
A stale value returns `mtd_stale_recheck_required` without repeating B0 or R2.
If it goes stale after dispatch intent, the old permit stays consumed. Recovery
needs vendor invalidation, a fresh observation, and a new approved R3 batch
bound to the same still-current keyless evidence.

The default D8 policy allows $10.00 per month in total, all of it on `codex`, and
$0.00 on `claude_code`. Each lane gets at most 4 R3 batches a month, 8 in total.
The control plane allows up to 6 wakes per hour and 200,000 tokens per UTC day
per lane, and 20 turns per UTC day across both lanes.
Claude Code OAuth runs under a non-dollar envelope: a named subscription account,
at most 2 scenarios and 10 minutes of wall time per batch, 4 batches a month, and an
observational 50,000-token stop per batch. Worst-case cost and run count are
reserved at claim. An uncertain outcome stays reserved at worst case across a period
rollover until it's reconciled. Caps never grow automatically; a change needs a
separate cap card and a human merge.

### Shared-host quarantine

Credentialed launches require a private quarantine state file, written atomically.
Before releasing a credential the launcher records cleanup as pending. Only matching
cleanup proof from that launcher can clear the pending marker routinely. A restart
doesn't lift it.

The state file is provisioned once, offline, with the
`initializeQuarantineStateFile(stateFile)` helper. It's a module function, not a CLI
command. It writes `{ quarantined: false }` with mode `0600` into a directory owned
by the current user with no group or other write bits. It refuses if a state file or
lock already exists. After that, every read checks the file and its parent. The
controller fails closed with `quarantine_state_corrupt`, which blocks both lanes,
when the file is missing, corrupt, invalid or a symlink, when the file or parent
isn't owned by the current user, or when the parent is group- or other-writable. A
missing file never means "not quarantined".

Recovering from `quarantine_state_corrupt` is an incident, not a routine reviewer
clearance. An operator does it:

1. Suspend both lanes and any service that can write quarantine state. Verify no
   runner or quarantine-state writer remains active and every credential released
   since the last known-good state is revoked.
2. Preserve the incident evidence and fix ownership and permissions on the state
   file's directory. Remove the damaged file. If an interrupted write left
   `<stateFile>.lock`, retire that interlock under operator authority only after
   confirming no writer can still hold it. Its age alone does not prove it stale.
3. Under the operator's own authority, re-provision a fresh file with
   `initializeQuarantineStateFile(stateFile)`.
4. Record an incident clearance review that names the cause, the checks from steps
   1 and 2, and who authorized the re-provision.

An ordinary `hd-reviewer` clearance can't stand in for this; it applies only to a
readable, valid state file.

Any cleanup uncertainty quarantines both lanes. When the quarantine came from a
credentialed run, clearing it needs two separate things. First, Policy must confirm
that the affected batch's vendor invalidation was recorded through its bound human
`/done`. A caller's own claim that keys were revoked doesn't count. Second, an
independent `hd-reviewer` must approve clearance. A review without the Policy
confirmation is refused with `affected_key_revocation_unconfirmed`, so a leaked
`codex` key keeps `claude_code` blocked too until the confirmation lands.

The stop boundary is **synthetic runtime only**: no host activation, live vendor
trials, real credentials, spend, pushes, PRs, or support or admission claims.

## Limits

- Local historical source windows are repository declarations. They don't claim
  anything about the latest upstream release.
- Discovery CLI tests use synthetic metadata. They do not qualify a vendor binary
  or authorize a native run.
- Support, qualification, admission, and default changes still follow the
  [development workflow](workflow.md) and the product requirements.
- The approved order is registry, closed ordinary windows, difference judgment,
  then selective promotion. Each later native, promotion and publication gate
  still applies.

## Official metadata contracts

- [GitHub latest release](https://docs.github.com/en/rest/releases/releases#get-the-latest-release)
- [GitHub release by exact tag](https://docs.github.com/en/rest/releases/releases#get-a-release-by-tag-name)
- [GitHub exact references](https://docs.github.com/en/rest/git/refs#get-a-reference)
- [npm package metadata](https://github.com/npm/registry/blob/main/docs/responses/package-metadata.md)
