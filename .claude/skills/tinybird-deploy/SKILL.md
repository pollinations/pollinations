---
name: tinybird-deploy
description: "Deploy Tinybird pipes and datasources for enter.pollinations.ai observability with the Tinybird Forward CLI."
---

# Tinybird Deployment Skill

Deploy observability pipes and datasources to Tinybird Cloud.

## Requirements

- **Preflight:** `which -a tb && tb --version`. If `tb` is missing or resolves to a pyenv/pip shim instead of `~/.local/bin/tb`, PATH is wrong or the Forward CLI isn't installed — fix PATH or point the user at the install docs; don't curl-pipe an installer.
- Use the **Tinybird Forward CLI** as `tb`. On this machine it should resolve to `~/.local/bin/tb` and list `deployment` in `tb --help`.
- Do **not** install or update this workflow with `pip install tinybird-cli`; that can put the Classic CLI first on PATH.
- If `tb --cloud` is missing, or Tinybird says this is a Forward workspace but the CLI is Classic, fix PATH so `~/.local/bin` wins. The Classic CLI is kept only as `tb-classic`.
- Run commands from `enter.pollinations.ai/observability`.
- Set `TB_TOKEN` explicitly to a token with `WORKSPACE:DEPLOY` for the target workspace, and pass `--host` on every deploy command. Do not rely on `.tinyb` or `tb workspace use` for workspace selection.
- `SELECT 1` cannot verify a token's grants. Test the operation the consumer actually uses.

## Protect the local token cache

Use this function in Bash or Zsh for every authenticated deployment command,
including checks and listings. Start in a private checkout with no inherited
access grants. Keep shell tracing off. Forward 5.0.4 can persist `TB_TOKEN`
when passed an explicit `--host`. The wrapper validates that argument and
supplies the same host through `TB_HOST` so Forward skips that save path.

```bash
tb_private() (
    umask 077
    if [ -e .tinyb ] || [ -L .tinyb ]; then
        echo "Existing .tinyb. Use a clean private checkout." >&2
        exit 1
    fi
    if [ -z "${TB_TOKEN:-}" ] || [ "${1:-}" != --cloud ] ||
       [ "${2:-}" != --host ] || [ "${3:-}" != https://api.europe-west2.gcp.tinybird.co ]; then
        echo "Expected TB_TOKEN and --cloud --host for europe-west2." >&2
        exit 1
    fi
    unset TB_USER_TOKEN TB_CWD
    export TB_TOKEN TB_HOST="$3"
    shift 3
    for arg in "$@"; do
        case "$arg" in
            login|logout|--host*|--token*|--user-token*|--show-tokens|--debug|--local|--branch*)
                echo "Unsafe Tinybird option." >&2
                exit 1 ;;
        esac
    done
    rc=0
    command tb --cloud "$@" || rc=$?
    if [ -e .tinyb ] || [ -L .tinyb ]; then
        echo "Unexpected .tinyb created. Stop and report it." >&2
        exit 1
    fi
    exit "$rc"
)
```

If a cache appears, do not print or reuse it. Check ownership and permissions,
then obtain approval before removing a verified duplicate. Retest after CLI upgrades.

## Workspaces

Two workspaces, same region (`gcp-europe-west2`). Pipes and datasources must be kept in sync across both.

| Workspace | Receives traffic from | UI |
|-----------|-----------------------|----|
| `pollinations_enter` | production Workers and GitHub Actions | https://cloud.tinybird.co/gcp/europe-west2/pollinations_enter |
| `pollinations_enter_staging` | staging worker + dev worker + local `npm run dev` | https://cloud.tinybird.co/gcp/europe-west2/pollinations_enter_staging |

Workspace routing is token-scoped: the same regional host serves both workspaces, and the token selects the workspace.

The local `.tinyb` is gitignored and must not be trusted for prod/staging selection. Set `TB_TOKEN` from the macOS Keychain, not from Enter runtime SOPS files (those only hold read/ingest tokens for the Worker). Use a staging-workspace deploy token for staging and a prod-workspace deploy token for prod. Keep tokens out of logs.

Select one workspace per shell. Use the staging example below. For an approved production deployment, start a fresh shell and substitute `tinybird-prod-deploy` for `tinybird-staging-deploy`.

## Directory Structure

```
enter.pollinations.ai/observability/
├── datasources/       # Data source definitions (.datasource)
│   ├── generation_event_v2.datasource
│   ├── polar_event.datasource
│   ├── stripe_event.datasource
│   └── ...
└── endpoints/         # Pipe definitions (.pipe)
    ├── weekly_usage_stats.pipe
    ├── weekly_active_users.pipe
    ├── daily_stripe_revenue.pipe
    └── ...
```

---

# Commands

Set the region once per shell session and pull the staging deploy token from
the Keychain:

```bash
set +x
unset TB_TOKEN
TB_HOST="https://api.europe-west2.gcp.tinybird.co"
TB_TOKEN="$(security find-generic-password -a "$USER" -s tinybird-staging-deploy -w)"
printf 'Authorization: Bearer %s\n' "$TB_TOKEN" |
  curl -qfsS -H @- "$TB_HOST/v1/workspace" | jq -er '.name'
```

Stop unless the returned name is exactly the intended workspace. Run `unset TB_TOKEN` when done.

## Step 0: Deploy From a Clean origin/main

A deployment makes the workspace match the local folder, so deploy only from a clean checkout of `origin/main`. A `--check` on a feature branch is fine for validating a PR. To test an unmerged PR end to end, staging may run a feature branch that is rebased on current `origin/main` and whose check table shows only that PR's changes; redeploy staging from `origin/main` after the merge.

```bash
git fetch origin && test -z "$(git status --porcelain)" && test "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)"
```

Then run Step 1 and read its change table: every `new` and `deleted` resource must map to a merged PR. If one does not, stop and find out why before deploying.

For production, also check every `deleted` row against the code production runs, which lags `main`: `git grep -w <name> origin/production` must find no caller, or the production deploy waits until `main` is promoted. New resources can go first.

## Step 1: Validate (Dry Run)

Always validate before deploying. This is safe to run against staging.

```bash
tb_private --cloud --host "$TB_HOST" deployment create --check --no-allow-destructive-operations
```

Example output:
```
| status   | name                  | type     | path                                 |
|----------|-----------------------|----------|--------------------------------------|
| modified | weekly_usage_stats    | endpoint | endpoints/weekly_usage_stats.pipe    |
```

## Step 2: Deploy

If validation passes, deploy to staging first. `deployment create --wait` creates a staging deployment and waits for it to be ready. It does not promote unless `--auto` is passed.

```bash
tb_private --cloud --host "$TB_HOST" deployment create --wait --no-allow-destructive-operations
```

Never pass `--auto` or run `deployment promote` unless the user explicitly asks for promotion.

Prod deploys use the same command shape after explicitly replacing `TB_TOKEN` with the `tinybird-prod-deploy` Keychain token, but only after staging validation and verification. Deploying to both workspaces is still manual until #11127 is resolved.

Staging and prod are separate approvals — don't batch them into one command, since the user may want to look at staging first. But if the instruction already names both ("deploy to staging and prod"), that is both approvals; don't re-ask in between.

## Step 3: Verify

Check the deployment with the target workspace's deploy token. Omit `--staging` when checking live endpoints.
Forward 5.0.4 also reads token metadata during `endpoint ls`. If it returns 403 or
an empty list, use existing authorized access to compare endpoint names in
`/v0/pipes?__tb__deployment=staging` and `/v0/pipes`. Do not widen deploy grants.

```bash
tb_private --cloud --host "$TB_HOST" deployment ls
tb_private --cloud --host "$TB_HOST" --staging endpoint ls
```

Verify each changed reader with its [own token](../enter-services/token-rotation.md#tinybird)
in that workspace. These jobs have READ only on the listed endpoints.

| Job | Allowed endpoints |
|---|---|
| App metrics | `app_byop_hostnames`, `app_request_counts`, `app_byop_request_counts` |
| Weaver | `paid_customers` |
| Username sync | `github_username_sync` |
| Community leaderboards | `infra_watch_image_leaderboard`, `infra_watch_text_leaderboard` |

Check the response shape and row count. For username sync, require a nonempty
response matching `expected` and a snapshot at most six hours old. Confirm unrelated
endpoints and raw tables deny access. Report only status and counts. For append-only tokens,
verify ingestion on staging and check the next normal production run.

---

# Safety Features

| Flag | Description |
|------|-------------|
| `--check` | Validates without making changes (dry run) |
| `--wait` | Waits for deployment to complete |
| `--no-allow-destructive-operations` | Prevents removing datasources (default) |
| `--allow-destructive-operations` | Required to delete datasources |
| `--auto` | Auto-promotes a ready deployment; do not use unless explicitly requested |

---

# Common Tasks

## Add a New Pipe

1. Create `.pipe` file in `endpoints/`
2. Validate against staging
3. After merge, deploy to staging from `origin/main` (Step 0), verify, then prod only when requested

## Modify Existing Pipe

Same as above: edit, validate staging, merge, deploy staging from `origin/main`, verify, then prod only when requested.

## View Pipe in UI

- Prod: https://cloud.tinybird.co/gcp/europe-west2/pollinations_enter/pipes
- Staging: https://cloud.tinybird.co/gcp/europe-west2/pollinations_enter_staging/pipes

---

# Troubleshooting

## "tb: command not found"

Ensure `~/.local/bin` is on PATH, then open a new shell. Do not install the Classic CLI with `pip install tinybird-cli` for this workflow.

## "This is a Tinybird Forward workspace" / Classic CLI errors

```bash
which -a tb
tb --version
tb --help | rg "deployment"
```

`tb` should be the Forward CLI. If the first `tb` path is under `/Library/Frameworks/Python.framework/...`, PATH is wrong; use `~/.local/bin/tb` or fix PATH.

## Validation Reports Datasource or Pipe Deletion

Investigate the deletion. Restore accidentally missing definitions from a staging pull in `temp/`. For an intentional staging migration/reset within the task, verify the workspace and rerun with `--allow-destructive-operations` under root `AGENTS.md`'s disposable-staging rule. Production deletions require explicit permission.

## Pipe Timeout Issues

If a pipe times out with large `weeks_back`:
- Use `uniq()` instead of `uniqExact()` for user counts (~10x faster)
- Avoid CTE + JOIN patterns - use single-pass queries
- Consider materialized views for expensive aggregations

## Materialized View Validation Issues

- Forward materialized views cannot use `UNION`; split sources into separate materialized pipes that write to the same datasource.
- Validate with `deployment create --check`; older local checks are not enough.
- Query-time dedup can fail validation in some endpoint pipes. Prefer dedup in the materialization when possible.

---

# Important Notes

- **Always use `--cloud`**: Without it, CLI tries to use Tinybird Local.
- **Do NOT use `tb push`**: It is deprecated for this workflow.
- **Avoid `tb deploy`**: Use explicit `deployment create` commands so promotion is never accidental.
- **Destructive operations**: Follow root `AGENTS.md`'s staging and production rules; the commands above default to non-destructive validation and deployment.
- **Run from observability directory**: Not from repo root.
