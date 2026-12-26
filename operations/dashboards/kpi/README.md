# KPI Dashboard

Weekly KPIs for pollinations.ai — `kpi.pollinations.ai` (origin
`kpi.myceli.ai`), Worker `myceli-kpi` on the Myceli Cloudflare account.

The public app shell shows “Sign in with Pollinations.” The app uses OAuth
with PKCE to check identity and admin access, then creates its own signed,
HttpOnly session cookie. All Tinybird and GitHub reads require that app session;
no provider token reaches the browser. This identity login does not grant
access to account balances or generation keys.

“Sign out” clears only KPI's session. Enter and other apps stay signed in.
Sessions expire after 12 hours. Protected requests recheck current admin
status with Enter at most once per 60-second cookie window. Demotion, bans and
token revocation take effect at the next check. Temporary Enter failures return
503 without clearing the app session or an already open dashboard.
The identity token is encrypted inside the HttpOnly session cookie.

## Data

| Source   | Metrics                                            |
| -------- | -------------------------------------------------- |
| Tinybird | WAU, usage, retention, segments, health      |
| D1       | Registrations, total accounts, D7 activations (via Tinybird) |
| Stripe   | Pack purchases and revenue (via Tinybird)           |
| GitHub   | Stars, app submissions                              |
| Discord  | Members and online count, from the public invite (daily snapshot); estimated Monday totals from Sep 2024 to Dec 2026 were added once to the same file (`scripts/discord-members-estimated.json`, marked `"estimated": true`) |

North star: weekly active paying customers.

Weekly queries use the local edge cache first. One day after a week ends,
locations can also share its results through `KPI_FINISHED_WEEKS` for seven
days. Bump `TINYBIRD_CACHE_VERSION` when a query or traffic classification
change invalidates saved results.

On a miss, all locations use the same `KpiTinybirdQueue` Durable Object.
It runs one Tinybird request at a time and reuses successful results in
memory for 60 seconds while KV updates propagate. The 15-second timeout
starts when each fetch begins. A queue failure or timeout makes the affected
source unavailable. Other dashboard sources can still load.

[Cloudflare blocks rollbacks across a Durable Object class migration](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/).
To undo the first rollout, deploy a follow-up restoring the previous fetch
path while keeping the class export, binding and migration.

## Run

```bash
npm ci --prefix ../../.. && npm ci
npm run dev  # http://localhost:3457
```

Run Enter locally on port 3000. Set `POLLINATIONS_AUTH_BASE_URL` to
`http://localhost:3000` in the ignored `.dev.vars` file and register
`http://localhost:3457/auth/callback` on the local KPI OAuth client.
The production callback registration stays HTTPS-only.

The Worker needs its own `POLLINATIONS_AUTH_SESSION_SECRET` (at least 32
characters) and a staging-only `TINYBIRD_READ_TOKEN`. GitHub metrics use public
reads cached for 30 minutes and do not require a GitHub token. Adding or copying credentials requires separate approval
under the repository's secret rules. Never reuse Enter's session signing secret.
Private reads use same-origin `/api/kpi/*`; cookies are separated by port locally.

## Deploy

Through GitHub Actions only: `Deploy / Applications` runs on pushes to
`production` that touch `operations/**`, discovers this folder via `deploy.json`
and runs `npm run build` before deployment credentials are available.
The deploy step takes `TINYBIRD_KPI_READ_TOKEN` from GitHub's `production`
environment. It checks the production reader's fingerprint and reads
`kpi_registrations` before uploading only `TINYBIRD_READ_TOKEN` with the Worker.
KPI deployment does not use SOPS.
The `KPI_FINISHED_WEEKS` binding points to the dedicated
`myceli-kpi-finished-weeks` namespace. Local development uses local KV.
Provision the app's session signing secret separately with approval. The deploy
preserves the live value. Deploy Enter's KPI OAuth client registration first.
Use `workflow_dispatch` with `operations/dashboards/kpi` to force a deploy.
