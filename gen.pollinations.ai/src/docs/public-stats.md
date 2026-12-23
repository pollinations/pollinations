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

`/models/status` windows longer than 24 hours (`minutes > 1440`) and all
`/stats/weekly_health_stats` requests share a limit of **5 requests per minute**
per IPv4 address or IPv6 /64 at each edge location. On HTTP 429, wait for the number of
seconds in the `Retry-After` header before retrying.

```bash
curl "https://gen.pollinations.ai/stats/app_top_weekly?limit=5"
```

The shared public Tinybird token has been retired. Use the endpoints above
without a token. For model route health, use `/models/status?minutes=5`.
