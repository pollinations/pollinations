---
name: model-debugging
description: Diagnose Pollinations model failures, error spikes, timeouts, and incorrect output using current gen/enter logs and Tinybird data. Use for incidents or specific failed requests; use model-management for catalog, routing, or pricing changes.
---

# Model debugging

Read the repository `AGENTS.md` and inspect the current route before diagnosing a live issue. Treat a reported cause as a hypothesis. Establish the affected model, request shape, environment, time window, and user-visible symptom first.

## Trace the failure

1. Check the [Model Monitor](https://model-monitor.pollinations.ai) or [model status API](https://gen.pollinations.ai/models/status) for aggregate health. Private community models are excluded.
2. Trace a request ID through the enter and gen Workers, then the provider. Use the relevant Worker's logs or `wrangler tail` for live events. Verify the target environment before querying it.
3. Supply `tinybird_developer_read` for `pollinations_enter` as `TINYBIRD_PROD_SQL_READ_TOKEN` from your secret manager. Run `enter.pollinations.ai/observability/scripts/tb-prod.sh --check` to verify access and inspect event freshness. The token reads only `generation_event_v2` and `generation_usage_hourly`. Bound queries by time and row count.
4. For authorized identity, balance or key checks, use the [support reader](../pollinations-support-triage/references/local-access.md#support-reader). Compare the affected user's requests with other users of the same model and route. Group by status, upstream status, provider, request shape, and time. Reproduce the exact request with an existing authorized test credential when needed; use a unique prompt to avoid mistaking a cached response for a healthy upstream.
5. Report the evidence, impact, remaining uncertainty, and smallest fix. If a code fix is requested, follow the relevant repository skill and testing instructions.

## Interpret the data

- `generation_event_v2` contains authenticated, non-cached requests. Check its current [datasource definition](../../../enter.pollinations.ai/observability/datasources/generation_event_v2.datasource) before writing SQL. It can contain several upstream-attempt rows per request; `is_final` identifies the user-visible result. A successful fallback can hide a broken primary if you only count final responses.
- In [model status](../../../enter.pollinations.ai/observability/endpoints/model_route_health.pipe), compare final results (`is_rollup = 1`) with route attempts (`is_rollup = 0`). Check `fallback_rescues` for retries that succeeded.
- A 401, 402, 403, 400, or 429 can originate at different layers. Check `error_source` and `error_response_code` in `generation_event_v2`. Use the request ID to find upstream details in Worker logs.
- A server-side 200 can still arrive after the client's timeout. Inspect the latency tail per user and request shape, not just status rates or p95.
- For streaming failures or missing usage, inspect the final SSE chunks and the original transport error across provider, adapter, and validator before blaming the provider.
- A provider 500 can originate from invalid caller input, such as a seed above signed INT32 range. Compare failures by request shape before declaring an upstream outage.
- Azure Content Safety returns a safe result when its configuration is missing or its request fails. If image moderation appears absent, check the current configuration and gen logs; a successful image response does not prove the safety check ran.
- An immediate queue-full or rate-limit error can come from limiter state or many clients sharing one proxy IP while the backend is idle. Compare limiter and backend counters before restarting a worker.
- If a suspected deploy or proxy caused timeouts, compare the symptom before and after the change and inspect the outermost hop. Use sequential direct-versus-proxy probes from a relevant region; parallel bursts can create misleading client failures.

## Targeted helpers

The scripts in `scripts/` query production Tinybird through the repository's read-only helper. They accept bounded numeric windows and should be run from the repository root:

```bash
.claude/skills/model-debugging/scripts/find-402-users.sh 24 10
.claude/skills/model-debugging/scripts/find-403-users.sh 24 10
.claude/skills/model-debugging/scripts/find-500-errors.sh 24
.claude/skills/model-debugging/scripts/check-user-errors.sh USER_ID 24
```

These reports contain user identifiers and error details. Inspect only the rows needed for the task and keep sensitive values out of shared output.

Secret changes and production deployments follow the approval and CI rules in `AGENTS.md`; an incident diagnosis does not authorize either operation.
