# Harness Delta project workflow profile

This project workflow profile summarizes repository conventions. [AGENTS.md](../AGENTS.md)
remains the single shared entry point; do not add duplicate tool-specific
instruction files. Follow [CONTRIBUTING.md](../CONTRIBUTING.md) and the
[development workflow](../docs/development/workflow.md) for the full procedures.

## Repository conventions

- Default branch: `main`. Name new work branches `<type>/<kebab-case-description>`;
  use an [allowed work type](../CONTRIBUTING.md#branch-names), not a tool prefix.
- Write repository artifacts, commits, and PR text in English. Use Conventional
  Commits (`<type>: <imperative summary>`); commitlint checks the structure.
- Develop on Node 24 or 26 (`>=24 <25 || >=26 <27`); CI and actual native
  qualification use Node 24.

## Scope and privacy

- Confirm the approved scope, stopping point, branch, base, and worktree status.
  Preserve unrelated changes and map acceptance criteria to evidence.
- Keep local records under `.harness-delta/work/<work-id>/`; never stage them or
  copy private content into shared artifacts. Use synthetic fixtures.
- Confirm changes to [requirements](../docs/requirements.md), collection scope,
  or public contracts before implementing them.

## Verification and handoff

- For documentation, check links, examples, and consistency; use
  `node .claude/skills/docs-refresh/scripts/check-docs.mjs` for link and bilingual checks.
- Before submitting staged work, run `npm run check:privacy` and inspect `git diff --cached`.
- For implementation changes, build first (`npm run build`), run focused tests,
  and pass `npm run check`. The full gate runs the privacy index check, generated
  asset check, `npm run format:check`, `npm run lint`, `npm run typecheck`,
  `npm run build`, and `npm test`, in that order.
- Obtain independent agent review of the complete scoped diff, including new
  files, and resolve material findings; if unavailable, record `review-pending`
  (self-review is not independent review). Record evidence and distinguish local
  checks from remote CI. Stop at the approved handoff.

## Generated assets and specialized procedures

After an approved registry edit, run `node scripts/generate-tool-version-assets.mjs`.
Verify with `node scripts/generate-tool-version-assets.mjs --check`. Do not hand-edit:

- `scripts/generated/tool-version-data.mjs`, `scripts/generated/tool-version-data.d.mts`, or `scripts/generated/current-support.json`.
- `scripts/session-binding-codex-hook.mjs` or `scripts/session-binding-codex-promoted-hook.mjs`.
- `skills/harness-connect-promoted-claude/scripts/connect.mjs` or `skills/harness-connect-promoted-claude/scripts/claude-session-hook.mjs`.
- `docs/support-matrix.md`, `docs/support-matrix.ko.md`, or `src/core/tool-version-promotion-result.json`.
- Generated marker blocks in `docs/runbooks/harness-connect.{md,ko.md}` and `docs/runbooks/workflow-quickstart.{md,ko.md}`.

Use the project-local [tool-version-update](../.claude/skills/tool-version-update/SKILL.md)
and [docs-refresh](../.claude/skills/docs-refresh/SKILL.md) skills for those tasks.
Follow the separate [tool release](../docs/development/tool-releases.md) and
[price catalog release](../docs/development/price-catalog-releases.md) checklists.
Release preparation does not authorize publication, collection activation,
new support, or default/pin/cap changes. Obtain separate approval before pushing or merging.
