# Operations

Internal tools that run Pollinations, grouped by what they are for. Apps with a `deploy.json` deploy from `production` through [`infrastructure/deployment/`](infrastructure/deployment/README.md).

## Scheduled operations

See the [scheduled tasks catalog](scheduled-tasks/README.md) for model work and
support. The catalog lists each job’s cadence, scope and runbook.

## Dashboards

| Folder | What it is |
| --- | --- |
| [`dashboards/economics`](dashboards/economics/) | economics.pollinations.ai: income, provider costs and balances, plus the provider list the shared tests read |
| [`dashboards/kpi`](dashboards/kpi/) | kpi.pollinations.ai: growth numbers, plus the daily GitHub stars snapshot |
| [`dashboards/model-monitor`](dashboards/model-monitor/) | model-monitor.pollinations.ai: public model health and the Trust tab |
| [`dashboards/observability`](dashboards/observability/) | observability.pollinations.ai: Grafana dashboards |

## Monitoring

| Folder | What it is |
| --- | --- |
| [`monitoring/infra-watch`](monitoring/infra-watch/) | Checks every minute and posts Discord alerts, plus the outside heartbeat |
| [`monitoring/community-leaderboards`](monitoring/community-leaderboards/) | Daily community model leaderboards posted to Discord |
| [`monitoring/model-evals`](monitoring/model-evals/) | Weekly model quality tests whose scores feed the Trust tab |

Infra-watch checks the Enter and Gen D1 telemetry in Tinybird every minute.
Release the `infra_watch_d1` endpoint before the monitoring Worker. One
recorded overload or two consecutive minutes with mean latency of at least
250 ms opens a D1 alert. Three consecutive throttled Enter probes open a
degraded alert. After rollout, check `EDGE_RATE_LIMITER` on
`/api/account/key` in the affected location. Cross-zone Worker subrequests
can share an address, so that count also includes other callers. The probe
status and refusal counts together help interpret the alert.

### Direct production D1 access

Infra Watch checks [Cloudflare Audit Logs v2](https://developers.cloudflare.com/api/accounts/logs/audit/methods/list/)
every five minutes. It pings the maintainers in Discord for direct queries
(including raw queries) outside the approved account tokens. Imports, exports,
restores, database deletions and settings changes always trigger an alert.
Worker binding calls are outside this log.
Review the linked events in Cloudflare, including failed attempts. Compare
the UTC times with the existing D1 alerts. Never replay a query.

To enable, provision `CLOUDFLARE_AUDIT_TOKEN` with only **Audit Logs Read**
on the production account and set `D1_AUDIT_TOKEN_IDS` to the three
comma-separated Cloudflare token IDs for migrations, fraud and username sync.
Use distinct IDs, never token values or names. During rotation, add the
replacement as a fourth ID before switching the job. Retire the old token
after verifying the new one. Remove the old ID once the reader is caught up
and the last old-token query is outside the one-hour lookback.
On first start it checks the preceding hour. After three failed checks it
pings once and retries from the last successful window.

### Memory and request limits

Memory kills of the Gen and Enter production Workers come from Cloudflare's
Workers analytics, read with `CLOUDFLARE_ANALYTICS_TOKEN` (Account Analytics
Read). The first kill in 30 minutes opens an orange alert, red at three
within 10 minutes. An account refused at the paid request limit in the last 30
minutes that now has five wallet holds 10 to 20 minutes old (holds stop
counting at 20 minutes; the refusal and the holds can belong to different
requests) opens a lockout alert, red at three accounts. Release the `infra_watch_request_limit` endpoint before
the monitoring Worker. Both cards retain peak impact and a timeline of
changes after recovery. Infra Watch rechecks unresolved holds even when
refusals leave the 30-minute window. Three consecutive failed reads open
an alert for the affected check. During a shared Tinybird outage, the
analytics card covers lockout checks. If only the lockout endpoint stays
down, its warning opens as soon as analytics recovers. A failed read
cannot clear an existing incident.

### Dubbing review

The Durable Object named `elevenlabs:dubbing` lists what waits for a maintainer
in its table `dubbing_review`. Gen copies the state to its KV every five
minutes. Infra Watch sends separate alerts for paused purchases, unconfirmed
billing events and recording cleanup. Production access needs the superadmin account.

1. In the Cloudflare dashboard, open **Durable Objects**, the
   `GenerationCoordinatorV2` namespace of `pollinations-gen-production`, then
   **Data Studio**. Enter the name `elevenlabs:dubbing`.
2. Run `SELECT * FROM dubbing_review WHERE resolved = 0`.

Resolve rows, never delete them: a late retry can add a deleted row again.

**A row of kind `pause`** stops new dubs: ElevenLabs reported more audio than
Gen measured. `details` has both lengths and the project ID. Find out why
first. Then run
`UPDATE dubbing_review SET resolved = 1 WHERE kind = 'pause'`. Dubbing works
again on the next request. Each dub pauses at most once, but another mismatched
dub adds its own row.

**A row of kind `event`** is a billing event that Tinybird never confirmed in seven
days. The customer is already charged, so never debit again. The ID is the
event ID and `details` is the exact row for `generation_event_v2`.

1. In Tinybird, count the rows with that `event_id` and `start_time`.
2. If there is none, append `details` once with `wait=true`. The answer must
   have `successful_rows` 1 and `quarantined_rows` 0. If it does not, stop:
   sending it again can count the event twice.
3. Run `UPDATE dubbing_review SET resolved = 1 WHERE id = '<event ID>'`.

**Recording cleanup failed** means Gen could not list, verify or delete a
project, or ran out of time. Infra Watch reads `dubbing-cleanup` directly
from Gen KV. There is no guard row to resolve. Check the production key's
list and delete permissions and review unverified projects at ElevenLabs.
Gen scans every five minutes with a three-minute budget. It resumes a slow
page on the next run and retries failures on the next pass. Only a full
clean pass clears the alert.

Gen only deletes projects at least 25 hours old in this scan. Their reference
and creation time must match a production purchase attempt in Gen KV. Those
records expire after 30 days. Check older projects and legacy references
manually and verify ownership before deleting anything.

### Signup domain releases

After approving a release, set `release:<domain>` to exactly `released` in
production Enter’s `SETUP_HOLDS` KV namespace. Any marker exempts new signups.
Only this exact value lets Infra Watch clear existing restrictions. It waits
two minutes and for pending sweeps, then checks 500 signups per minute. After
three consecutive failures on a page it pings maintainers and keeps retrying.

If the card asks for review, check the marker first. If the original burst
start is missing, existing accounts stay restricted. Leave the approved marker
in place and send the incident link to a maintainer. Check the original
signup events in Tinybird against the incident and privately identify affected
accounts. Use a separately reviewed repair scoped to verified account IDs,
checking the domain and any manual restrictions first. Never guess a start
time or run a domain-wide update from a personal Wrangler session.

### Rate-limit refusals

In Cloudflare Workers Analytics Engine, run this query to see which route and
limiter refused requests in each location over the past ten minutes. Use
`rate_limit_refusals_staging` for staging. Counts are sampling-adjusted
estimates. Each Worker isolate records the first eight refusals per limiter
each second, then samples one in 100 on average for that limiter. Field
`double1` holds the application sampling weight. Each dataset appears after its first recorded refusal.
Limiters named `shadow:…` never refused anything: they record what a limiter
in measurement mode would have refused. Use `blob3 LIKE 'shadow:%'` to read them.

Enter and Gen also sample final HTTP 401, 403 and 429 responses under
`blob3 LIKE 'response:%'`. These rows have the Analytics Engine timestamp,
registered route (`blob2`), server request ID (`blob5`), salted IP hash when
available (`blob6`) and status (`double2`). Use `SUM(_sample_interval * double3)`
for estimated response counts. They contribute zero to limiter totals. A
response status alone does not identify which layer denied the request.

```sql
SELECT blob1 AS service, blob2 AS route, blob3 AS limiter, blob4 AS colo,
       SUM(_sample_interval * double1) AS refusals
FROM rate_limit_refusals
WHERE timestamp >= NOW() - INTERVAL '10' MINUTE
  AND blob3 NOT LIKE 'shadow:%'
  AND blob3 NOT LIKE 'response:%'
GROUP BY blob1, blob2, blob3, blob4
ORDER BY refusals DESC
LIMIT 50
```

## Data sync

| Folder | What it is |
| --- | --- |
| [`data-sync`](data-sync/) | Scheduled jobs that copy D1, app list, Cloudflare, GitHub and Search Console data into Tinybird |

## News

| Folder | What it is |
| --- | --- |
| [`news`](news/PIPELINE.md) | News pipeline: daily, weekly and monthly posts, per-PR Discord posts and the News page data |

## App management

| Folder | What it is |
| --- | --- |
| [`app-management`](app-management/) | Community app list (`app.json`), submission reviews, screenshots, metrics and the README app table. The submission workflows call [`run-review.sh`](app-management/ingestion/run-review.sh) and [`run-publication.sh`](app-management/ingestion/run-publication.sh) |

## Infrastructure

| Folder | What it is |
| --- | --- |
| [`infrastructure/gpu`](infrastructure/gpu/GPU_INSTANCES.md) | Image GPU servers and the live fleet list |
| [`infrastructure/cpu`](infrastructure/cpu/) | CPU host list and its encrypted secrets |
| [`infrastructure/e2b`](infrastructure/e2b/) | E2B sandbox template |
| [`infrastructure/azure-sandboxes`](infrastructure/azure-sandboxes/) | Azure sandbox image |
| [`infrastructure/deployment`](infrastructure/deployment/README.md) | Deploy scripts for every app with a `deploy.json` |
| [`infrastructure/mcp-registry`](infrastructure/mcp-registry/DIRECTORY_LISTINGS.md) | Publishes the hosted MCP servers to the official MCP registry |

## Legal

| Folder | What it is |
| --- | --- |
| [`legal`](legal/) | Draft data processing addendum, kept off the website until approved |
