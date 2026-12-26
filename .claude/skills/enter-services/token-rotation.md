# Internal token rotation

Follow [Secret Mutation Safety](../../../AGENTS.md#secret-mutation-safety).
Get separate approval for each named credential, operation and environment
before changing a value, editing SOPS or opening a secret-change PR. Include
the rollout, verification and rollback plan. Never print credentials.

## Find the consumers

Check both the encrypted key names and the workflow or service that reads
them. Check the [protected GitHub environments](../../../operations/infrastructure/deployment/README.md#protected-github-environments)
before changing an Actions secret. Matching names alone don't prove two values are the same.

| Token | Where to check |
|---|---|
| `PLN_ENTER_TOKEN` | Enter and Gen SOPS, general Enter admin routes |
| `D1_EXPORT_TOKEN` | `production-d1-export` and the [D1 export](#d1-export) hash in Enter |
| `PLN_GPU_TOKEN` | Gen SOPS and the [GPU workers](#gpu-workers). Enter's dev and staging SOPS files also hold copies. |
| `TINYBIRD_INGEST_TOKEN` | Enter, Gen and Media SOPS |
| `TINYBIRD_READ_TOKEN` | Enter dev and staging use the staging `tinybird_enter_read` (14 endpoints). Production uses its own `tinybird_enter_read` with the same grants. Observability SOPS uses `tinybird_grafana_read`. KPI uses its own reader below. |
| `TINYBIRD_PROD_SQL_READ_TOKEN` | Supply `tinybird_developer_read` for `pollinations_enter` from your secret manager to `tb-prod.sh`. READ only on `generation_event_v2`, `generation_usage_hourly` and `terms_check_event`. Keep it out of Worker bindings. |

For the two internal `PLN_*` tokens, generate a fresh 32-byte random value
privately. Coordinate both sides so receivers accept the new value before
callers switch. Check for authentication failures after the switch.

### Tinybird

| Consumer | Tinybird token | Where the consumer gets it |
|---|---|---|
| Cloudflare, GitHub and Search Console traffic | `tinybird_traffic_append` | `tinybird-traffic` → `TINYBIRD_TRAFFIC_APPEND_TOKEN` |
| App catalog | `tinybird_catalog_append` | `tinybird-catalog` → `TINYBIRD_CATALOG_APPEND_TOKEN` |
| D1 snapshots | `tinybird_d1_append` | `production-d1-export` → `TINYBIRD_D1_APPEND_TOKEN` |
| Community leaderboards | `tinybird_leaderboards_read` | `community-leaderboards` → `TINYBIRD_LEADERBOARDS_READ_TOKEN` |
| App metrics | `tinybird_app_metrics_read` | `app-metrics` → `TINYBIRD_APP_METRICS_READ_TOKEN` |
| Weaver | `tinybird_weaver_read` | `repo-weaver` → `TINYBIRD_WEAVER_READ_TOKEN` |
| Username sync | `tinybird_usernames_read` | `production-d1-usernames` → `TINYBIRD_USERNAMES_READ_TOKEN` |
| KPI dashboard | `tinybird_kpi_read` | `production` → `TINYBIRD_KPI_READ_TOKEN` → Worker `TINYBIRD_READ_TOKEN`. Update the SHA-256 fingerprint of the exact token (no trailing newline) in the [deploy script](../../../operations/dashboards/kpi/scripts/deploy.sh) on rotation. |
| Infra Watch incidents | `infra_watch_append` | Infra Watch SOPS → `TINYBIRD_INFRA_WATCH_APPEND_TOKEN` |
| [Economics Stripe sync](../../../operations/dashboards/economics/README.md#stripe-financial-source-staging) | `tinybird_economics_stripe_read` | Economics ingest SOPS → `TINYBIRD_STRIPE_IDENTITY_READ_TOKEN`. READ only on `economics_stripe_identities` in production. |
| [Economics uploads](../economics-provider-collection/SKILL.md) | `operations_ingest` | Economics ingest SOPS → `TINYBIRD_PROD_INGEST_TOKEN` (production) or `TINYBIRD_OPS_INGEST_TOKEN` (staging) |

Trace the `secrets.*` reference in the workflow. App metrics and Weaver pass
their own tokens to scripts as `TINYBIRD_READ_TOKEN`. No workflow on `main`
or `production` reads the repository secret of that name.
Traffic scripts similarly use `TINYBIRD_SYNC_TOKEN` as a local name for the
append token. The old GitHub sync secret was retired.

During retirement, reserve `tinybird_read` (READ on `app_directory_public`)
and `tinybird_ingest` (APPEND on `tier_event`) for rollback only. Verify both
token values are unchanged before and after each promotion. Watch for denied
reads and compare ingestion counts with normal traffic for a week. Write logs
do not identify the token. If a consumer breaks, get approval to restore its
required grants. Removing the last grants needs separate approval and may
permanently invalidate both values.

1. Verify the workspace, token ID and grants before rotating. Use an explicit
   workspace credential with the required permissions. For grant changes, follow the
   [Tinybird deployment guide](../tinybird-deploy/SKILL.md). Verify staging
   (`pollinations_enter_staging`) before production (`pollinations_enter`).
2. Add and verify a scoped replacement while the old token works. An
   [in-place refresh](https://www.tinybird.co/docs/api-reference/token-api)
   invalidates the old value immediately. Stop if overlap is impossible and
   get explicit approval for that cutover and its recovery plan.
3. Update each approved consumer. Use the Worker steps below for SOPS-backed
   Workers. Verify reads on the intended endpoint and check the next normal
   writer run for successful ingestion. Revoke the old token only after all
   consumers pass and revocation is separately approved.

Tinybird documents the [workspace admin token as the JWT signing key](https://www.tinybird.co/docs/forward/core-concepts/jwt).
The name `tinybird_sync` alone doesn't identify the signer. If invalidating
JWTs is the goal, confirm the signer and test an old JWT against a protected
endpoint using a Bearer header. Verify that the request is denied.

### D1 export

Enter accepts only `D1_EXPORT_TOKEN` on `POST /api/admin/trigger-d1-sync`.
`PLN_ENTER_TOKEN` returns 401. Enter checks one hash, so plan an approved
cutover between four-hourly exports.

1. Generate 32 random bytes privately. Verify the SHA-256 hex digest of the
   exact encoded bearer value without a trailing newline. Change only
   `D1_EXPORT_TOKEN_SHA256` under `[env.production.vars]` in
   [wrangler.toml](../../../enter.pollinations.ai/wrangler.toml) in the PR.
2. After a successful run, pause the idle [export workflow](../../../.github/workflows/data-sync-d1-tinybird.yml).
   Promote the hash from `main` to `production` by PR. Verify the Enter
   deployment, then replace `D1_EXPORT_TOKEN` in `production-d1-export`.
   Leave the Tinybird token unchanged.
3. Resume and dispatch from `main`. Check all five jobs and fresh, complete
   snapshots in the five `current_d1_*` pipes. On 401, pause and recover
   the matching token and hash together with approval. Reverting the hash
   alone cannot restore the previous GitHub secret.

## Deploy production Worker secrets

1. Edit the approved SOPS entries and review the encrypted diff in a PR to
   `main`. Follow [Sync Production](../sync-production/SKILL.md) for a separate
   `main` → `production` PR. Review the full promotion diff before merge.
2. Check GitHub Actions for the promoted commit. Only sync production
   secrets from `production`. If path filters skipped the target, dispatch
   the matching workflow from that branch for just that target.
   - [Deploy / Cloudflare production](../../../.github/workflows/deploy-cloudflare-production.yml)
     automatically reapplies each service's secrets after every Enter, Gen
     or Media deployment. For manual runs, select the target with `service`.
   - [Deploy / Applications](../../../.github/workflows/deploy-applications.yml)
     installs Infra Watch secrets. Select `app` = `operations/monitoring/infra-watch`.
     The Cloudflare production job for Infra Watch preserves existing secrets.
3. Verify the secret upload step, active Worker version and required bindings.
   For Enter, Gen or Media, run `wrangler secret list --env production`
   from the service directory to check secret names. This cannot verify
   their values. Test each affected service before requesting revocation
   of the previous credential.

If CI fails, stop and report the failed step. Never push directly to
`production` or patch a production Worker or its secrets locally.

## GPU workers

Check the [current fleet](../../../operations/infrastructure/gpu/GPU_INSTANCES.md)
and confirm each host before changing `PLN_GPU_TOKEN`.

Gen and the GPU workers each send the first comma-separated value of
`PLN_GPU_TOKEN` and accept any of them, so rotate with an overlap instead of a
timed cutover:

1. Gen: set `OLD,NEW` in its SOPS files; promote and deploy. Gen still sends `OLD`.
2. Each GPU worker: set `NEW,OLD` and restart, one at a time. Heartbeats now
   send `NEW`; requests with `OLD` still pass. A worker with one instance
   still fails requests while it reloads its model, so restart it at low traffic.
3. Gen: set `NEW`; promote and deploy.
4. Each GPU worker: `NEW`, at its next restart. Until then it still accepts `OLD`.

`verify-vast.sh` and `benchmark-vast.py` send the whole value, so run them
only with a single token.

## SOPS recipient rotation

Moving a private key into the `production` environment leaves existing
copies valid. When replacing a CI key, update the matching environment
secret after verifying the new key and before removing the old recipient.
Check the relevant deploy job, including Economics for `SOPS_AGE_KEY_ECONOMICS`.

Recipients are age public keys declared per path in `.sops.yaml`
`creation_rules` — there is no separate role registry; that file is the source
of truth. A `creation_rules` `path_regex` matches the file sops **reads**,
not where the output goes: `sops -e plaintext.json > secrets/env.json` fails
with "no matching creation rules found". Either copy to the final path first
and encrypt in place (`sops -e -i secrets/env.json`), or pass
`--filename-override <target-path>`. Economics secrets (`operations/dashboards/economics/**/secrets/*`) encrypt to
a single dedicated age key; the repo-wide worker/CI secrets (`*.vars.json`,
`env.json`) encrypt to the team key set. Rotating a recipient means changing the
`age:` list on the relevant `creation_rules` entry, as a two-phase,
overlap-window operation — never a single swap:

1. **Add** the new age public key to that path's `age:` list in `.sops.yaml`,
   `sops updatekeys` every file the rule matches, and merge. The old key stays
   valid.
2. **Verify** the new key decrypts without printing any secret — e.g.
   `sops exec-env <file> 'true'` using only the new private key.
3. **Remove** the old key from `.sops.yaml`, `sops updatekeys` again, merge.

Never drop a key other files or people still depend on to rotate one holder —
check which `creation_rules` paths share it first. Confirm `.sops.yaml` matches
the recipients actually on each file before rotating; drifted recipient sets
have caused a real regression here before.

## Manual-only providers (no rotation automation)

| Provider | Env var(s) | Used by | SOPS file(s) |
|---|---|---|---|
| Alibaba (DashScope) | `DASHSCOPE_API_KEY` | image + text (Wan image, Qwen text) | `gen.pollinations.ai/secrets/{dev,staging,prod}.vars.json` |
| AssemblyAI | `ASSEMBLYAI_API_KEY` | gen worker (speech-to-text) | `gen.pollinations.ai/secrets/{dev,staging,prod}.vars.json` |
| OVHcloud | `OVHCLOUD_API_KEY` | Gen text and audio | `gen.pollinations.ai/secrets/{dev,staging,prod}.vars.json`, unused copy in `enter.pollinations.ai/secrets/dev.vars.json` |

Create and verify the replacement in the provider dashboard, then follow
[Deploy production Worker secrets](#deploy-production-worker-secrets).
Keep the old key valid until live checks pass and revocation is approved.

### Deferred rotations

- `BETTER_AUTH_SECRET` — needs a `secrets: []` multi-secret array in Better
  Auth config first; rotating now invalidates every user session.
- `STRIPE_WEBHOOK_SECRET` — needs a dual-secret verifier in
  `stripe-webhooks.ts` first.

## Rollback

Stop the rollout and identify which consumers switched. If the previous
credential still works, get approval to restore only the affected encrypted
entry through the same PR, promotion and Actions checks. Reverting Git
cannot restore a revoked or refreshed credential. Get approval for a new
replacement in that case.
