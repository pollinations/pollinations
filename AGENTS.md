# Agent Guidelines for pollinations.ai

## App Submission Handling

Two-phase review: AI evidence + human decision via `apps-review-submissions.yml`. Source of truth: `operations/app-management/app.json`.

Flow: user opens an `APP-SUBMISSION` issue → AI checks the live app and optional repository → `APP-NEEDS-INFO` or `APP-REVIEW` → ElliotEtag or voodoohop adds `APP-APPROVED` → `apps-publish-submissions.yml` validates the issue again, prepends the app to `operations/app-management/app.json`, and opens an auto-merge PR that closes the issue via `Fixes #NNN`.

`APP-SUBMISSION` is the persistent type label. `APP-NEEDS-INFO`, `APP-REVIEW`, and `APP-APPROVED` describe review state. Quest rewards are detected separately from the merged catalog and are not announced by the submission workflows.

The optional Quest field names an open community quest issue. The catalog PR then closes that quest too, and the quest check pays the submitter as the co-author of the bot's commit. Approving such a submission also accepts the quest, so check that the app completes it.

New submissions must credit Pollinations with the badge (`packages/ui/src/brand/badge-made-with.svg`) in the README, or on the app page when there is no repository, and upload a 16:9 screenshot (PNG/JPEG/WebP, ≤5 MB, ≥1280×720). Publishing converts it to WebP 1280×720 on `media.pollinations.ai` and sets `screenshotUrl`.

Catalog fields are defined in `operations/app-management/app.js`; categories and platforms in `operations/app-management/ingestion/submission.js`. After manual catalog edits, run `node operations/app-management/app.js validate`.

## Community Publisher Access

Requests use the Community Publisher Access issue template. Access means adding the requester's numeric GitHub ID to `shared/auth/github-id-list.ts`, with the requester as co-author. Paying customers (Tinybird `paid_customers`) get access without further checks. Others first run their model as a private community model and get access once it has a track record.

## Discord

Guild ID `885844321461485618` (https://discord.gg/k9F7SyTgqn) — use for Discord MCP tools.

## Repository Structure

- `enter.pollinations.ai/` — Auth gateway + billing (Cloudflare Worker)
- `gen.pollinations.ai/` — Edge router + image/text generation Worker
- `operations/infrastructure/gpu/` — Image GPU backends, fleet inventory, and deployment tooling
- `pollinations.ai/` — React frontend
- `packages/sdk/` — `@pollinations/sdk` (client + React hooks)
- `packages/mcp/` — shared handlers for the hosted stateless MCP server (see `packages/mcp/AGENTS.md`)
- `shared/` — auth, registry, IP queue; `shared/registry/` holds model registries
- `apps/` — Applications maintained in this repository. Hosted agent source lives in `apps/agents/`.
- `operations/app-management/` — Community app catalog and automation
- `operations/` — Internal dashboards, monitoring, data sync, news, app management and infrastructure; folder map in `operations/README.md`
- `operations/news/` — News pipeline: daily, weekly and monthly posts, per-PR Discord posts and the News page data

## Domains

- `pollinations.ai` is the public name of the product, its APIs (including the Classic `image.`/`text.` hosts), docs, investor pages, Model Monitor and internal dashboards.
- Those Workers and dashboards also keep a `<name>.myceli.ai` address; Cloudflare limits heavy traffic on `pollinations.ai`, so heavy callers use `myceli.ai`. Keep both addresses, with `pollinations.ai` as the canonical one.
- Community and side apps, including collective memory, live only on `<name>.pollinations.app`. An old `.ai` address keeps a path-preserving 301 to the `.app` address.
- MCP servers reached only through Gen's service bindings (`gen.pollinations.ai/mcp/<id>`) get no address of their own.
- Internal and investor hosts (`kpi`, `economics`, `docs`, `pitch`, `observability`, staging) stay out of search on both domains through the "Noindex" response-header rules; add new internal hosts there. Model Monitor stays indexable.
- Before deleting a host, check its traffic. A redirect-only host uses a proxied `A 192.0.2.1` record; give kept records a Cloudflare comment saying what they serve.

## API Gateway

Primary: `https://gen.pollinations.ai` → routes to `enter.pollinations.ai` for auth/billing.

- Auth: `sk_` keys authenticate requests; `pk_` App Keys only identify an app (OAuth `client_id`) and get `401` as a key. Keys: https://enter.pollinations.ai/keys
- Billing: prepaid API credit in US dollars. API reference: `APIDOCS.md`; service operations: `.claude/skills/enter-services/SKILL.md`.
- Pack checkout: Stripe. Polar is retired from runtime; do not add Polar SDKs,
  Worker bindings, webhooks, or automated writes. Historical Polar handling
  (pre-Stripe pack revenue, Nov 2025–Jan 2026) lives in the Economics provider
  collection skill (`.claude/skills/economics-provider-collection/`).
- Services: Text (Portkey, multi-provider), Image (gen Worker dispatch to providers/GPU backends), Video (Wan/Veo/LTX), Audio (ElevenLabs, TTM)
- Bill from the usage the provider reports: a usage block, or a billing header
  such as fal's `x-fal-billable-units`. Do not rebuild the provider's price
  formula from request parameters. Derive usage from the request only when the
  provider reports none, and check it against the provider's billing records.
- Successful billable text responses must contain valid provider usage. Reject
  non-stream responses without it; streamed protocols must contain terminal
  usage and fail the stream otherwise.
- Use **credits**, **paid credit** and **quest credit** in replies, documentation and product copy. Quote amounts in US dollars. Never use legacy field names as currency names.
- Top-ups add paid credit (`pack_balance`). Completing quests earns quest credit (`tier_balance`). Keep the legacy `tier` D1 column and `tier_balance` wire name for compatibility. See `shared/db/better-auth.ts`.
- Referral links must use the canonical landing page with a short `?ref=` value; record analytics behind the page instead of exposing a tracking API as the destination URL.

### Local Development

Run `npm run dev` per service: enter on `3000` (API at `/api/*`), gen on `8788` (including image API tests).

Staging databases are disposable. Migrate, clear, or recreate staging data as needed for the task without repeated confirmation; verify the target is staging first. Production data and secret changes retain their separate approval rules.

Local API test:

```bash
curl "http://localhost:8788/image/test?model=flux" -H "Authorization: Bearer $TOKEN"
curl "http://localhost:8788/v1/chat/completions" -H "Authorization: Bearer $TOKEN" ...
```

## Durable Media Requests

- Media generation uses the durable generation coordinator so callers can
  disconnect and rejoin long-running generations. Add a request-wide deadline
  only when a concrete provider or product contract requires one.
- Prove identical-request disconnect/rejoin, one upstream execution, completed
  R2 cache retrieval, one wallet debit, and one billed Tinybird event.

## Coding Principles — Simplicity & Radical YAGNI (CRITICAL)

- For coding and code reviews, read and use the repo-wide [Ponytail skill](.agents/skills/ponytail/SKILL.md) to look for the smallest correct solution. Its brevity advice does not override explicit requests or this repository's safety, testing, and design-decision requirements.
- Code is debt: implement only what's needed now. Prefer deleting or reusing code over adding it; avoid speculative abstractions, configuration, and helpers.
- Use plain data and small functions. No classes or inheritance; compose functions and keep side effects at the edges where practical.
- Prefer declarative tables, configuration, and data transformations when they make behavior clearer. Keep control flow easy to follow; fewer lines do not justify clever or dense code.
- Keep data flow unidirectional and state ownership explicit. Derive values from their source instead of maintaining synchronized copies.
- Keep modules loosely coupled with focused responsibilities and explicit inputs/outputs. Keep gateways thin; transform requests only where the actual protocol or provider contract requires it.
- Reuse existing patterns and one source of truth. Share genuinely common logic without forcing unrelated cases into a generic framework.
- No legacy compatibility fallbacks or extra runtime guards solely for a brief deployment cutover. Prefer a one-time migration and coordinated consumer updates, then remove obsolete paths.
- Simplification must preserve required behavior. Check real consumers before deleting code; preserve auth, billing, and meaningful model semantics. Judge success by reduced complexity and correctness, not deleted-line counts alone.
- Registry-declared fallback pairs are maintainer-owned; do not add runtime price, compatibility, target availability/privacy, or parameter-normalization guards unless a concrete declared pair requires one.

## Secret Mutation Safety

**CRITICAL — never mutate a secret without the user's separate, explicit, scoped approval.**

- A secret mutation changes secret material or its lifecycle: creating, replacing, rotating, revoking, or regenerating a credential, token, API key, certificate, GitHub secret, provider secret, or encrypted SOPS value.
- Re-uploading unchanged encrypted values through an existing reviewed deployment workflow is routine deployment, not rotation, and needs no separate secret approval. This exception applies only when the user requested the deployment and the diff changes neither the secret source, mapping, target environment, nor upload command.
- Before any mutation, stop and state the exact secret name (never its value), environments, reason, expected impact, execution order, verification, and rollback.
- Require a new approval in the current conversation after presenting that plan. General instructions such as “go ahead,” “fix it,” “deploy,” “continue,” or approval for the surrounding model/task work do not count.
- For a first-time secret addition, require: `Yes, you can add <SECRET_NAME> to <ENVIRONMENTS> now.`
- For replacing an existing secret, require: `Yes, you can rotate <SECRET_NAME> in <ENVIRONMENTS> now.`
- Approval is valid only for the named secret, environments, and one described operation. Never reuse or broaden it.
- Do not edit a secret file, change provider/GitHub secret state, or open or push a secret-change PR before receiving that approval.
- If exposure is suspected, report it immediately and stop. Do not revoke or rotate until the explicit approval is received.
- Read-only inspection may continue, but never print, echo, log, or otherwise expose secret values.
- Never synchronize production secrets from an unmerged commit or a branch other than `production`.
- For rotation, add and verify the replacement first, merge the encrypted update, deploy from `production`, run live tests for every affected service, and only then revoke the previous credential.

## Cloudflare Production Deployment Safety

**CRITICAL — production Cloudflare deployments must always run through GitHub Actions:**

- Use the production deployment workflow `Deploy / Cloudflare production`; use `workflow_dispatch` (and its `service` input to target one worker) when path filters do not trigger it.
- Dispatch production workflows only from the `production` branch. Select a secret-synchronization input only after the Secret Mutation Safety approval gate.
- Never run `wrangler deploy --env production`, a production deployment npm script, or a direct production Worker upload from a local machine or agent session.
- If CI credentials lack a required permission, follow the Secret Mutation Safety approval gate before updating the scoped GitHub Actions secret and rerunning the workflow. Never bypass CI with a local Cloudflare OAuth session.
- After the workflow succeeds, verify the active Worker version and required bindings before testing production traffic.

## Production D1 Query Safety (CRITICAL)

- **Agents never query production D1.** One slow read can stall Enter, Gen, Media and Infra Watch. This covers Wrangler, the dashboard, REST, MCP, remote bindings, scripts, aliases and wrappers. The [hook](.claude/hooks/prod-d1-guard.mjs) only sees shell commands. Never work around it, broaden credentials or reauthorize Wrangler to restore missing D1 scopes.
- **Start with read-only Tinybird** (`pollinations_enter`). Use [tb-prod.sh](enter.pollinations.ai/observability/scripts/tb-prod.sh) with a read-only `TINYBIRD_PROD_SQL_READ_TOKEN` from your secret manager. The developer reader covers only generation events and hourly usage. Account and reward lookups require separately authorized access. Select only necessary fields. Use `current_d1_user` for balances and bans, `current_d1_account` for linked identities, `current_d1_apikey` for key metadata, `current_d1_session` for sessions and `current_d1_community_model` for models. Raw `d1_*` tables include older and incomplete snapshots.
- Check and report `max(synced_at)` in UTC for each snapshot used. The [sync](.github/workflows/data-sync-d1-tinybird.yml) runs every four hours, one table at a time. Timestamps mark export starts. Tables can disagree or lag longer. For claimed rewards use `quest_reward FINAL` filtered to production and non-null `claimed_at`. It cannot verify pending grants.
- If access or fields are missing, the snapshot is too old, or the decision requires live state, report the gap to a maintainer. Never trigger a fresh export to fill it. Use local D1 for development and reviewed CI for staging when direct access is unavailable. Avoid production dev modes such as Enter’s `dev:production` that connect local code to real data.
- **Human maintainers only** may run a live support or incident check with isolated access. Announce and audit each use. Run one read-only `SELECT` for one known record or account using equality on an indexed column such as a primary key, `user.email` or `apikey.user_id`. Select only the columns needed. For non-unique keys, use the smallest `LIMIT` needed for the check. Never batch, loop, run production queries in parallel, or retry on overload. Writes follow the existing production approval and migration rules.
- Before a new query shape, run `EXPLAIN QUERY PLAN` for the exact SQL on staging. Use it on production only if the plan shows `SEARCH` on the lookup key. Any `SCAN`, including `SCAN … USING COVERING INDEX`, is prohibited. Recheck the plan after changing the query. A `LIMIT` or a small result can still read many rows.
- Never run audits, backfill dry runs, or exploratory SQL against live production D1, even if read-only. Run counts, joins, `json_extract` filters and other multi-account analysis on snapshots or staging.
- For stalls, compare Tinybird `d1_call_event` and `d1_query` with sampled D1 Query Insights and Cloudflare audit logs. Review unexpected production query API calls daily, especially OAuth. Record UTC times, client, authentication type and overlapping overloads or 503s. Audit records alone do not identify the SQL.

## Tinybird Deployment Safety (CRITICAL)

- Two workspaces: `pollinations_enter` (prod) and `pollinations_enter_staging` (staging + dev + local). Pipes and datasources must be deployed to **both** — no CI auto-deploy yet.
- Use the Tinybird **Forward CLI** as `tb` (not Classic) from `enter.pollinations.ai/observability`, always with `--cloud` (otherwise it hits Tinybird Local/Docker).
- Do not rely on `.tinyb` for workspace selection. Always pass an explicit workspace-scoped `TB_TOKEN` with `WORKSPACE:DEPLOY` and `--host https://api.europe-west2.gcp.tinybird.co`; never source deploy credentials from Enter runtime secrets.
- Always validate and deploy to **staging first**, verify, then prod only when requested.
- Use the [`tb_private` shell function](.claude/skills/tinybird-deploy/SKILL.md#protect-the-local-token-cache) for every authenticated CLI call, even dry runs. Forward can save tokens in `.tinyb`.
- Validate first: `tb_private --cloud --host "$TB_HOST" deployment create --check --no-allow-destructive-operations`
- Deploy staging: `tb_private --cloud --host "$TB_HOST" deployment create --wait --no-allow-destructive-operations`
- Verify staging: `tb_private --cloud --host "$TB_HOST" --staging endpoint ls` and `tb_private --cloud --host "$TB_HOST" deployment ls`
- Never `tb push` (deprecated). Avoid `tb deploy`; use explicit `deployment create` commands so promotion is never accidental.
- Intentional staging migrations/resets within the task may use `--allow-destructive-operations` without further confirmation. Production destructive operations, `--auto`, and `deployment promote` require explicit permission.
- Verify all consumers within a workspace before modifying a pipe (pipes are NOT cross-workspace; each workspace has its own copy)
- Investigate datasource or pipe deletions reported by validation. Restore accidentally missing definitions; intentional staging deletions follow the disposable-data rule above. Ask before deleting production resources.
- Forward materialized views cannot use `UNION`; split sources into separate materialized pipes writing to the same datasource.
- Timeouts: use `uniq()` not `uniqExact()`; avoid CTE+JOIN; single-pass queries; for large time ranges use `start_date` parameter week-by-week
- Full procedure: `.claude/skills/tinybird-deploy/SKILL.md`

## Economics Environment Safety

- `operations/dashboards/economics/web` local development must read Tinybird staging
  (`pollinations_enter_staging`) through
  `operations/dashboards/economics/secrets/web.dev.json`.
- Production Economics deployments read
  `operations/dashboards/economics/secrets/web.json`. Never decrypt that production file
  directly into the local `.dev.vars` file.
- After switching, merging, or rebasing an Economics branch, rerun
  `npm run decrypt-vars` before trusting the local dashboard. The generated
  `.dev.vars` must preserve the separately approved app session signing secret
  and load the staging-only read token via `scripts/write-dev-vars.mjs`.
- A local dashboard showing production-only or stale provider rows is an
  environment-routing failure; fix the local reader before changing ledger
  data or publishing another correction.

## Code Style & Workflow

- Modern JS/TS, ES modules (all `.js` are ESM). Follow existing formatting. Comment complex logic.
- Run `npx @biomejs/biome check --write <file>` after edits and before commits. It runs the repo's own Biome once `npm ci` has installed it; a bare `npx biome` can run an unrelated npm package.
- Before implementing or resuming work: read the latest accepted decision and current code, verify API assumptions on the web, and check related PRs/issues. Before reviving old work, check its discussion, close reason, and remaining user-visible gap; an absent feature alone is not evidence that it is needed.
- Reuse existing logic: search `shared/` for auth, queue, registry, SSE parsing, and retry utilities before writing new ones.
- Use environment variables for credentials; validate input.
- When adding a React browser/IIFE bundle, grep bundled dependencies'
  published dist for `react/jsx-runtime` and `react-dom` imports before
  choosing shim vs external; transitive deps such as `@ark-ui/react` Portal can
  reintroduce externals the package source does not import.

### Commands & Files

- Maintain project skills in `.claude/skills/`. Expose them to Codex through
  relative directory links in `.agents/skills/`; keep command adapters as
  pointers to their maintained instructions, never copied workflows.
- Skills from other repos (`grill-me`, `grilling`) stay unedited and pinned in
  `skills-lock.json`; refresh them with `npx -y skills@1.7.2 add
  mattpocock/skills --skill grill-me --skill grilling --agent claude-code --copy -y`.

- Don't use `cd` in bash; use `cwd` parameter.
- Don't create `.md` docs unless asked.
- Always use absolute paths.
- Preserve Claude Code's cache: don't edit files manually during its sessions; run `/compact` only when necessary.
- Search targeted paths.
- Keep scratch files clearly labeled in `temp/`.
- `packages/sdk` keeps its own `package-lock.json` because it is published standalone. After changing `packages/sdk/package.json`, regenerate it with `npm install --prefix packages/sdk --workspaces=false --package-lock-only`; a plain workspace install updates only the root lockfile.
- `packages/sdk`, `packages/ui` and `packages/polli-cli` publish to npm from `main` only when their `version` changes; CI skips a version already on npm. A PR that changes what one of them ships bumps that version (prereleases take the next number on the same tag, e.g. `5.1.0-alpha.8`), including the package's own `package-lock.json` where it has one. SDK changes also get a `CHANGELOG.md` entry.
  Bump with `npm version prerelease --no-git-tag-version` (`patch` for the CLI), run in `packages/sdk` and `packages/polli-cli` with `--workspaces=false`, and from the root with `--workspace packages/ui`, so each lockfile updates too.

## Testing

For Enter and Gen, run `npm run test` from the service directory (Vitest + CF Workers pool). Before Enter tests, run `npm run decrypt-vars`. For other apps/packages, use their declared test runner and scoped instructions.

Run individually — full suite is slow:

```bash
npx vitest run --testNamePattern="name"
npx vitest run test/file.test.ts
```

- Test real code, not mocks — use direct imports. Don't create mock infrastructure or preemptive test helpers.
- Run contributor PR code only in a sandbox without secrets (Codex `-s read-only`, an E2B sandbox or a container), never directly on a maintainer machine.
- Read existing tests before adding; prefer extending existing files; follow existing conventions.
- Test meaningful behavior and concrete regressions. Avoid tests that merely mirror the implementation or hardcode mutable catalog data; keep intentional contract and pricing snapshots.
- Don't modify test files to make tests pass — fix the code.
- Snapshots (enter): VCR-style, replayed by default. `TEST_VCR_MODE=record` to record; default `replay-or-record`.
- Test keys: `enter.pollinations.ai/.testingtokens` contains `ENTER_API_TOKEN_LOCAL`, `ENTER_API_TOKEN_REMOTE`, `ENTER_TOKEN`, `GITHUB_TOKEN`.
- Production API tests should hit `gen.pollinations.ai`.
- Shrinking large snapshots: video/image snapshots can be 10–30 MB because stream chunks store raw binary as text (`TextDecoder` output in `shared/test/mocks/vcr.ts:336`). To shrink: replace `response.body.data` array with one tiny chunk `[{"data": "<minimal-bytes>", "delay": 1}]`. For mp4, a valid 20-byte ftyp box is `\x00\x00\x00\x14ftypisom\x00\x00\x00\x00isom` (use `bytes.decode('latin-1')` in Python). Tests only check headers/status, not media content.

## Data-processing documentation maintenance

- Update the public provider inventory or Privacy Policy and its Last updated date when a change makes their statements inaccurate. Keep routing details, evidence and unresolved provider reviews in the relevant PR or issue. Update the internal DPA only when its proposed terms, annexes or publication blockers change; keep it outside website assets and navigation until approved.
- Verify affected recipients, locations, data use, retention, processing terms and transfer safeguards from operational and contractual evidence. Record unknowns; do not present them as verified. A model name, hostname or provider headquarters does not establish where processing occurs.
- Check applicable contract and notice requirements before recipient changes or other material processing changes take effect. Editing a provider list is not customer notice. Obtain operator/legal review before changing contractual commitments; escalate urgent exceptions to the maintainer.

## Models & API Changes

- Before model changes, read and follow `.claude/skills/model-management/SKILL.md`.
- Text models: add config in `gen.pollinations.ai/src/text/configs/modelConfigs.ts`, entry in `gen.pollinations.ai/src/text/availableModels.ts`. Provider configs (Portkey/Bedrock/OpenAI-compat) in `gen.pollinations.ai/src/text/configs/providerConfigs.ts`.
- Image models: handler in `gen.pollinations.ai/src/image/`, register in `shared/registry/image.ts`.
- Update the model registry and OpenAPI source schemas/routes for new models.
- Model descriptions must describe only capabilities or differentiators; never repeat the model title or name.
- API changes: maintain backward compatibility; document; handle errors.
- Never edit or regenerate `APIDOCS.md` in a feature PR. It is generated from the live OpenAPI schema after a successful production deploy by `.github/workflows/docs-regenerate-api-reference.yml`, which opens a separate docs PR. Make documentation changes in the source schemas, routes, introductions, or recipes instead.
- API docs source text: strictly technical, no marketing; link dynamic endpoints (e.g. `/models`) vs hardcoded lists; no internal impl/env vars; minimal examples for both simplified and OpenAI-compatible endpoints.

## Workflow Orchestration

- For support email, use `.claude/skills/pollinations-support-triage/SKILL.md`.
- Plan non-trivial work and re-plan when assumptions change.
- Delegate only large, independent work; handle small tasks and self-verification locally.
- Before fanning work out to other agents or models, or asking one for a second opinion, read `.claude/skills/multi-model-work/SKILL.md`.
- For competing community quest implementations, read and follow `.claude/skills/quest-solution-review/SKILL.md`.
- After a correction, check whether existing guidance already covers it. Propose a narrow update for a repeated pattern or material safety failure; keep one-off product decisions in the relevant issue/PR. Replace superseded guidance instead of adding another rule.
- Fix reported bugs and failing CI; use logs, errors, or failing tests as evidence.

### Grill Plans Before Building

- Use the `grilling` skill often (`.claude/skills/grilling/`; users start it with `/grill-me`). Grill every non-trivial feature, design, API or pricing change, quest, and any plan with open choices, even when the request already looks executable.
- Look facts up yourself in the code, docs, issues and PRs; ask the user only about intent and tradeoffs. Ask every question that is unblocked now in one numbered round, each with your recommended answer, then let the answers shape the next round.
- Keep working on parts that don't depend on the answers. Decide routine, reversible details yourself, and briefly restate the settled design before building.
- Don't repeat answered questions or ask for permission already given. Existing approval and safety rules still apply.

## Compact Instructions

Preserve during compaction: modified files/lines, code/diffs/implementation details, test and command results/errors, plan/progress/pending work, user preferences/corrections, and architectural decisions/rationale.

## Git Workflow

- Creating a branch or worktree needs no approval — branch off the current
  `origin/main` rather than piling onto an unrelated branch.
- Integrate follow-up work directly on the active branch and its PR. Opening an
  additional PR the user did not ask for still needs a check-in first.
- Feature branches target `main`. Promote `main` to `production` only through a separate promotion PR; never target `production` directly with feature or fix work.
- "send to git" = git status, diff, branch, commit all, push, PR description.
- Verify branch: `git branch --show-current` and confirm if unsure (branch mix-ups are a recurring mistake).
- Avoid force pushes (`--force`, `--force-with-lease`) — prefer follow-up commits.
- Don't request PR reviews or comment `polli` unless the user explicitly asks.
- If the active PR is already merged, open a follow-up branch only when the user
  requests another PR.

## Communication Style

Be concise. PRs/comments/issues: bullets, <200 words, no fluff.

- Explain what changes for the user and why in plain language; use a small before/after table when it makes a comparison easier.
- PRs: "- Adds X", "- Fix Y"; 3-5 bullets; titles "fix:"/"feat:"/"Add"; no marketing.
- Issue comments: bullets only; facts not opinions; link code; be direct (no "I think"/"maybe").
- Code reviews: focus on what needs improving; link specific lines; don't praise fine code or repeat obvious things.

### Pollinations identity

- Show prices and balances with a dollar sign before the amount (for example, `$0.0001`). Use this convention in user-facing copy, documentation, and replies.

- Pollinations.ai is the product brand. Use `hello@pollinations.ai` for public support, privacy, legal, and general customer contact, and `billing@pollinations.ai` for billing contact.
- Myceli.AI OÜ is the registered legal entity and data controller. Preserve its legal name, copyright and ownership attribution, contributor identities, provider-account identities, infrastructure hostnames, and entity-specific operational contacts.
- Never replace Myceli entity or infrastructure references merely because they differ from the Pollinations product brand. Change them only as part of an explicitly requested legal-entity or infrastructure migration.

## GitHub Project Manager (Weaver)

Weaver (`apps/agents/weaver/`) sets the Dev project Area and Priority on every new issue and PR, with four Models areas (Add, Repair, Update, Retire), and assigns each new PR to its author, following `apps/agents/weaver/system-prompt.md`. That file is the one definition of areas and priorities; read it before classifying work by hand. Labels are only for workflows (`APP-*`, `BEE-CENSUS`, `HONEY-CENSUS`, the community quest label, `VOTING`, `REVIEW` (each outside contributor's one item under review, set by `repo-park-extra-items.yml`), `READY-TO-MERGE` (someone with triage access asks ElliotEtag or voodoohop to review and merge a tested PR; it skips the one-item queue and never merges by itself), the reward category labels `reward-helpful`, `reward-solid`, `reward-substantial`, `reward-major`, which set the reward of a PR, an issue or a quest) and goals (`REVENUE`); don't repurpose them or create new labels ad hoc.

## Contributor Attribution

- Link the relevant issue with `Fixes #issue` or `Addresses #issue` in PRs.
- Credit contributors with `Co-authored-by: {username} <{user_id}+{username}@users.noreply.github.com>` (numeric user ID from the issue API).
- For publisher-allowlist PRs prompted by an access-request issue, add the requester as a `Co-authored-by` contributor using their numeric GitHub ID.
