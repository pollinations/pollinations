# Deployment

## Isolated staging

Run **Deploy / Isolated staging** from `main`. Leave `pr` blank to reset
`.dev` to main, or enter an open, trusted PR number targeting main in this
repository. To test a workflow change before merging, run from that PR's
own branch with its number. Forks must stay in a sandbox without secrets.

Review the resolved commit before approving the protected `staging` job.
The workflow pins main or GitHub's merge preview (`refs/pull/N/merge`) once.
Start a new run to include changes made while waiting for approval. The website
and Enter stripes show the source and the first eight characters of the
deployed commit. Reload to see a new build.

Every publish deploys all services. Pending migrations apply once to
isolated D1. Resetting the code does not undo migrations or clear data.
If a deploy fails partway through, rerun the full deployment before testing.
The workflow enables generation. Test credits can incur real costs.

- The `staging` environment requires reviewer approval and
  `CLOUDFLARE_API_TOKEN_ISOLATED_STAGING` scoped to the isolated account.
  Deployments do not synchronize secrets.
- For a local full dry run, install dependencies in the root and `pollinations.ai`
  and run `npm run deploy:isolated-staging -- --service all --generation`.
  Local builds display `LOCAL`. Targeted dry runs still accept `--service`.
- Gen deploys its nine private MCP Workers first, skipping unchanged versions.
  The isolated account needs the `pollinations-repo` AI Search index, Browser
  Rendering and Dynamic Workers. Composio has its own deployment target.
- `all` deploys the website and then its router (`staging-gate`). Use the
  same deployment command with `--service staging-gate` for the router alone.
  The Wrangler staging sections supply build inputs only.
- Check the release with `npm run check:isolated-staging -- --login --generation --mcp`.

GitHub runs `check-invited-staging.mjs` after every publish.
Only that step receives `STAGING_SMOKE_API_KEY` from the protected
`staging` environment. It checks the invited key, model catalog and a short
text reply. The key is limited to `openai/gpt-5.4-nano`, no account scopes,
0.1 credits total and 30 days. An expired or missing key fails the check.
Renewal needs separate approval.

For generation use `Authorization: Bearer sk_…` from the CLI, the staging
website or Enter. Third-party browser origins, `X-API-Key`, keys in URLs,
multipart uploads, image edits and reference inputs on simple GET routes
stay closed. Text, image, audio and video GET requests use the same live
Enter check as JSON generation, including before cache hits.

Keep the same comma-separated `STAGING_ALLOWED_EMAILS` and
`STAGING_ALLOWED_GITHUB_IDS` settings on both Enter and Gen in the isolated
Cloudflare account. An email or GitHub ID match grants access. Empty lists
deny all accounts. Signed-in invitees can open any staging image by ID.
Play uses a staging App Key with only `https://pollinations.dev/play` as its
redirect. The public client ID lives in `shared/public-urls.ts`.
The private `composio-staging` Worker uses its own `pollinations_staging`
project. Keep its credential separate from the shared integration.
Use only Stripe sandbox settings and a sandbox webhook for
`https://enter.pollinations.dev/api/webhooks/stripe`.

## Workflows

| Workflow | Target | Automatic trigger |
| --- | --- | --- |
| `deploy-applications.yml` | Repository applications | Relevant push to `production` |
| `deploy-cloudflare-production.yml` | `enter`, `gen` and `media.pollinations.ai` | Relevant push to `production` |
| `deploy-isolated-staging.yml` | Isolated `pollinations.dev` | Manual only |
| `deploy-portkey-cloudflare.yml` | Portkey gateway | Relevant push to `production` |
| `deploy-website-cloudflare.yml` | `pollinations.ai` | Relevant push to `production` |

### Protected GitHub environments

This table lists GitHub environments with secrets. Check the branch and
reviewer rules before adding [credentials](../../../.claude/skills/enter-services/token-rotation.md).
Any eligible job targeting the environment can use its secrets. Keep these
credentials out of repository secrets.

| Environment | Allowed branch | Environment secrets |
| --- | --- | --- |
| `staging` | Any branch with a required reviewer | `CLOUDFLARE_API_TOKEN_ISOLATED_STAGING`, `STAGING_SMOKE_API_KEY` |
| `production` | `production` | `SOPS_AGE_KEY_CORE` for Enter, Gen and Media, `SOPS_AGE_KEY` for MCP and other applications, `SOPS_AGE_KEY_ECONOMICS` for Economics, `TINYBIRD_KPI_READ_TOKEN` for KPI, `E2B_API_KEY` for E2B templates, and the [Cloudflare deployment tokens](#cloudflare-deployment-tokens) |
| `production-d1-migrations` | `production` with a required reviewer | `CLOUDFLARE_API_TOKEN_D1_MIGRATIONS` (D1 Edit) |
| `production-d1-fraud` | `main` | `CLOUDFLARE_API_TOKEN_D1_FRAUD` (D1 Read), `STRIPE_FRAUD_READ_KEY` |
| `production-d1-usernames` | `main` | `CLOUDFLARE_API_TOKEN_D1_USERNAMES` (D1 Edit), `TINYBIRD_USERNAMES_READ_TOKEN` |
| `production-d1-export` | `main` | `D1_EXPORT_TOKEN`, `TINYBIRD_D1_APPEND_TOKEN` |
| `tinybird-traffic` | `main` | `TINYBIRD_TRAFFIC_APPEND_TOKEN` |
| `tinybird-catalog` | `main` | `TINYBIRD_CATALOG_APPEND_TOKEN` |
| `app-metrics` | `main` | `TINYBIRD_APP_METRICS_READ_TOKEN` |
| `repo-weaver` | `main` | `TINYBIRD_WEAVER_READ_TOKEN` |
| `community-leaderboards` | `main` | `TINYBIRD_LEADERBOARDS_READ_TOKEN`, `COMMUNITY_WEBHOOK_URL` |
| `infra-watch-heartbeat` | `main` | `DISCORD_WEBHOOK_URL` |
| `weekly-evals` | `main` | `PLN_GITHUB_EVALS_KEY` |
| `deploy-polli` | `main` | `POLLI_DISCORD_TOKEN`, `POLLI_POLLINATIONS_API_KEY` |

Before rotating the webhooks, evals key or Polli credentials, check the
matching SOPS entries in Infra Watch, model evals or Polli. Updating GitHub
leaves those copies unchanged.

### Cloudflare deployment tokens

Set `CLOUDFLARE_PRODUCTION_ACCOUNT_ID` as a GitHub repository variable. The
account ID is public in Wrangler configuration. Fraud review, username sync
and AI Search also use it from `main`. Store the tokens below in the
`production` environment. Workflows pass the selected token and account
to Wrangler as `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

| Application `credentials` | Production secret | Consumers |
| --- | --- | --- |
| `workers` | `CLOUDFLARE_WORKERS_DEPLOY_TOKEN` | Enter (including reload after Gen deploys), Media, MCP servers, Mama Barbara, Economics, KPI, Infra Watch, ZONOS, website, Portkey and legacy caches |
| `pages` | `CLOUDFLARE_PAGES_DEPLOY_TOKEN` | Model Monitor |
| `observability` | `CLOUDFLARE_OBSERVABILITY_DEPLOY_TOKEN` | Observability (Grafana) |
| Separate Gen workflow | `CLOUDFLARE_GEN_DEPLOY_TOKEN` | Gen and its outbound Worker, queue consumer updates, ZONOS checks and Gen binding cleanup |

`deploy-applications.yml` selects the token from `credentials` in `deploy.json`.
Omitting it or setting it to `none` passes no Cloudflare credentials in that
workflow. On production pushes, `deploy-cloudflare-production.yml` deploys
apps whose names end in `-mcp` with the Workers token directly.

Worker editing is limited to the named deployment targets. Check the token's
allowlist before adding or renaming a Worker. Gen needs account-wide Queues
Write because Wrangler updates its media receipts consumer on each deploy.

Worker deploys leave R2 lifecycle rules unchanged. Bucket configuration
requires account-wide R2 access. Review and apply changes separately, then
verify the live rules against [Gen](../../../gen.pollinations.ai/r2-lifecycle.json)
for `pollinations-text-enter` and [Media](../../../media.pollinations.ai/r2-lifecycle.json)
for `pollinations-media`.

### Production D1 access

Migrations, fraud review and username sync use separate account-owned
Cloudflare tokens. Follow the [Infra Watch allowlist procedure](../../README.md#direct-production-d1-access)
when rotating them. Fraud review keeps automatic bans off. Username sync
updates user records. The [D1 export](../../../.claude/skills/enter-services/token-rotation.md#d1-export)
reads through Enter's Worker binding and needs no Cloudflare API token.

For a code-only hotfix, dispatch `Deploy / Cloudflare production` from the
`production` branch and select `enter`, `gen`, or `media`. The workflow
checks the latest production D1 migration attempt on GitHub. If the target
and SQL fingerprint match its successful receipt, the workflow skips the
protected migration job entirely. With the current Wrangler settings, the fingerprint
covers top-level SQL migrations. Snapshot and deferred-file edits can reuse
the receipt. Gen tests and Worker deployment checks still run as usual.

The first release under this workflow needs a successful live migration check
to establish the receipt. A changed schema, interrupted migration, or expired
receipt also requires a live check. Add a forward migration to correct SQL
already attempted in production. After an out-of-band D1 restore, invalidate
the corresponding receipt and reconcile the restored migration history before
starting a fresh production workflow. Retrying a failed Worker job rechecks
the recorded attempt. If a newer migration intervened, use **Re-run all
jobs** to evaluate the schema again.

If D1 overload interrupts a schema release, reverting its SQL files cannot
authorize an older receipt. Wrangler applies files separately, so earlier
files may have committed even if a later file failed. Keep the attempted SQL
in place, wait for D1 to recover, and rerun the migration check. Add any
required correction as a new migration. Ship a code-only incident fix ahead
of pending migrations when the two changes can be released independently.
[Wrangler migration semantics](https://developers.cloudflare.com/d1/wrangler-commands/#d1-migrations-apply)

When both Enter and Gen change, the workflow finishes deploying Enter before
starting Gen. After deploying Gen, it checks the account route through the
public gateway. The probe sends no credentials and expects HTTP 401. If it
fails, check the active Worker version before retrying. Gen has already deployed
by that step. A failure alone does not establish a D1 outage.

`deploy-applications.yml` finds `deploy.json` in application directories one
or two levels below `apps/` or `operations/`. It deploys from
`production`. Manual dispatch also runs from `production` and accepts an
application name or path.

Legacy Chat and React addresses use native Cloudflare Redirect Rules in the
`pollinations.ai` and `myceli.ai` zones:

- `chat.pollinations.ai` and `chat.myceli.ai` → `https://openwebui.pollinations.ai/` → `https://openwebui.pollinations.app/`
- `react.pollinations.ai` and `react.myceli.ai` → `https://github.com/pollinations/pollinations/tree/main/packages/ui`

These rules return HTTP 301, discard the old path and preserve query strings.
A separate rule in the `myceli.ai` zone sends the retired Worker hosts
(`enter`, `gen`, `media`, `mcp`, `text`, `image`, `kpi`, `economics`,
`observability`, `model-monitor`, `pollinations`) to the same path and query on
`pollinations.ai` with a 308; `pollinations.myceli.ai` goes to the apex.
The four DNS records are proxied A records pointing to `192.0.2.1`; no Pages
project or repository deployment manifest is needed.

Collective memory is GitHub Pages from the `pages` branch of
`pollinations/collective-memory` at `memory.pollinations.app` (a DNS-only
CNAME to `pollinations.github.io`; the Sites name `memory` is reserved). A
Redirect Rule sends `memory.pollinations.ai/*` to the same path on `.app` with
HTTP 301 and the query string kept.

Map to Isometric, AI Dungeon Master, Product Packaging Designer, Virtual Makeup,
Changelog Generator, and Opposite Prompt Generator deploy from their standalone
repositories through [`Deploy / Pollinations Site`](../../../.github/workflows/deploy-pollinations-site.yml).
Their legacy Pages deployments redirect the old `*.pollinations.ai` hosts to
the matching `*.pollinations.app` hosts once sign-in and generation are
verified. The redirects preserve the path and query string.

Serve `https://ai-dungeon-master.pollinations.ai/export-save.html` on the old
Pages project and exclude this path from the redirect. It exports browser-local
saves. The new site's sign-in screen can import the file. Retain the old Pages
projects for rollback.

Health checks expect HTTP 200 by default. Redirect-only apps set `verify_redirect`
to their destination URL; every checked URL must return HTTP 301 with that exact
destination before deployment succeeds.
