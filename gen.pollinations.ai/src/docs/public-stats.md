## Public Stats

Anonymous, read-only platform statistics. No account, API key or token is
needed.

Base URL: `https://gen.pollinations.ai`

| Endpoint | Params | Returns |
|----------|--------|---------|
| `GET /models/stats` | — | Per-model usage over seven days, refreshed hourly: request count, median cost in USD for successful priced requests (`avg_cost_usd`, reported as `0` until there are three such requests), avg response time |
| `GET /models/status` | `minutes` (60, max 10080) | Per-model and per-route health in a recent window: 2xx/4xx/5xx counts, fallback rescues, latency p50/p95. Cached for 60 seconds. |
| `GET /stats/weekly_health_stats` | `weeks_back` (default and maximum 12), or `start_date` for one historical week | Weekly service availability (`2xx / (2xx + 5xx)`, cache excluded) and latency |
| `GET /stats/app_top_weekly` | `limit` (10) | Listed apps ranked by successful, billable requests made through Pollinations Pay over the rolling last 7 days, refreshed hourly. Credits each registered App Key to the owner's catalog listing whose URL covers its redirect URI, or to the owner's only listing; excludes failed/unbilled requests and banned users. Returns catalog `app_url`, `app_name`, `owner`, `request_count`, and `last_seen` |
| `GET /stats/app_directory_public` | `category`, `platform`, `limit` (1000) | The community app directory ([app.json](https://github.com/pollinations/pollinations/blob/main/operations/app-management/app.json)) |

The catalog’s requests-per-$1 estimate includes the safety fee of each successful priced generation. A separate safety fee receipt does not count as another model or app request.

Responses are JSON: a `data` array of rows plus a `meta` array typing each
column. `/stats/*` responses are cached for 5 minutes.

```bash
curl "https://gen.pollinations.ai/stats/app_top_weekly?limit=5"
```

Calling these pipes directly on Tinybird (`api.europe-west2.gcp.tinybird.co`)
is deprecated and stops working on 2026-12-30. Use the endpoints above.
