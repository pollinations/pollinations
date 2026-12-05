## Public Stats

Anonymous, read-only platform statistics served directly from Tinybird. No
account or API key is needed. Pass the shared public read token as a query param.

Base URL: `https://api.europe-west2.gcp.tinybird.co`

Fetch the current public read JWT from
[Pollinations public read credentials](https://pollinations.ai/data/tinybird-public-read.json)
and use the JSON `token` field. The seven public endpoints share a limit of
20 requests per second across callers. Cache responses, respect HTTP 429,
and fetch the current JWT again when the cached JWT expires.

| Endpoint | Params | Returns |
|----------|--------|---------|
| `GET /v0/pipes/public_model_stats.json` | `limit` (50) | Per-model usage over seven days, refreshed hourly: request count, typical (median) cost, avg response time |
| `GET https://gen.pollinations.ai/models/status` | `minutes` (60, max 10080) | Per-model and per-route health in a recent window: 2xx/4xx/5xx counts, fallback rescues, latency p50/p95. A 60-second edge cache in front of the `model_route_health` pipe; prefer it over calling Tinybird directly. |
| `GET /v0/pipes/weekly_health_stats.json` | `weeks_back` (default and maximum 12), or `start_date` for one historical week | Weekly service availability (`2xx / (2xx + 5xx)`, cache excluded) and latency |
| `GET /v0/pipes/app_top_weekly.json` | `limit` (10) | Listed apps ranked by successful, billable requests made through Pollinations Pay over the rolling last 7 days, refreshed hourly. Credits each registered App Key to the owner's catalog listing whose URL covers its redirect URI, or to the owner's only listing; excludes failed/unbilled requests and banned users. Returns catalog `app_url`, `app_name`, `owner`, `request_count`, and `last_seen` |
| `GET /v0/pipes/app_directory_public.json` | `category`, `platform`, `limit` (1000) | The community app directory ([app.json](https://github.com/pollinations/pollinations/blob/main/operations/app-management/app.json)) |

Tinybird responses are JSON: a `data` array of rows plus a `meta` array typing
each column. Append `&token=<public-read-token>` to authenticate them. The
model status gateway has the same response shape and does not require the
Tinybird token.

```bash
PUBLIC_READ_TOKEN=$(curl -fsS https://pollinations.ai/data/tinybird-public-read.json | jq -r .token)
curl -fsS -H "Authorization: Bearer $PUBLIC_READ_TOKEN" \
  "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json?limit=5"
```
