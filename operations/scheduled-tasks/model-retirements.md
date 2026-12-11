# Model retirements

Follow the [scheduled review scope](README.md#scheduled-review-scope).

Run this review read-only using the [catalog lifecycle policy](../../.claude/skills/model-management/references/operating-policy.md#catalog-scope-and-lifecycle).
Use current `origin/production` for configured routes and `origin/main` for
upcoming changes. Fetch refs if needed and read them with Git without switching
the user's checkout.

Start with open PRs in the [Models · Retire queue](https://github.com/orgs/pollinations/projects/20/views/42?filterQuery=is%3Aopen%20is%3Apr%20area%3A%22Models%20%C2%B7%20Retire%22). Read linked issues for context and check for existing work before proposing another retirement.

## Usage

Use the live public catalog at `https://gen.pollinations.ai/models?community=false`.
At the end of the last complete UTC day, include only Pollinations-managed models
whose `added_date` was at least **15 complete days** earlier. Measure usage over
the **14 complete UTC days** ending at that boundary, excluding today.

Check production freshness with `enter.pollinations.ai/observability/scripts/tb-prod.sh --check`.
Verify customer traffic in all 336 hours of the window in `generation_usage_hourly`
for production, using the regular and legacy traffic groups. Withhold the shortlist
if the catalog, freshness or coverage check fails.

From the repository root, run the query below with the existing traffic
classification from this revision. Count each recorded final customer request once,
including fallback rescues, server failures, rate limits and recognized policy
blocks. The selected status and error codes exclude malformed inputs, authentication,
permission and balance or budget errors. Exact-response cache hits are outside
this telemetry.

```bash
observability=enter.pollinations.ai/observability
classified_sql=$(sed '1,/^SQL >$/d' "$observability/pipes/generation_events_classified.pipe")
"$observability/scripts/tb-prod.sh" "
WITH toStartOfDay(now('UTC')) AS window_end
SELECT resolved_model_requested AS model, count() AS requests
FROM ($classified_sql)
WHERE environment = 'production' AND traffic_group IN ('regular', 'legacy')
  AND is_final AND NOT private_model
  AND start_time >= window_end - INTERVAL 14 DAY AND start_time < window_end
  AND (response_status BETWEEN 200 AND 399 OR response_status >= 500
       OR response_status IN (408, 424, 429, 451)
       OR error_response_code IN ('content_blocked', 'content_policy_violation', 'data_inspection_failed'))
GROUP BY model
FORMAT JSON"
```

Left-join counts to eligible catalog IDs so a model with no recorded requests
counts as zero. Check renames and aliases against Git history before combining
counts. Hold models with uncertain identity or launch date. In the scheduled
chat, list only models with **0–13 requests**, lowest count first, with their
canonical IDs, counts and the UTC window. Before recommending removal, check
recurring integrations, failures, defaults, fallback use and known allowlists.

## Provider cutoffs and next steps

Check for upstream shutdowns within 60 days and past-due routes still
configured. Start with the production registry route notes, official provider
lifecycle notices and tracked GitHub issues and PRs, including held
drafts with dated or `DATE TBD` titles. Verify the date and exact deployment or
checkpoint. Compare primary and fallback routes with main and open work. Flag deadlines without a
verified plan regardless of demand. Prefer preserving the public ID when an
equivalent route is available.

For voluntary retirement, propose the canonical ID, affected aliases and
integrations, usage and rationale, compatible replacement or gaps, and a date
at least 30 days after customer notice. A maintainer approves the specific model change under the
[model contract](../../.claude/skills/model-management/references/change-approval.md#model-contract).
Report the status of the notice and [dated merge hold](../../.claude/skills/model-management/references/verification-and-prs.md#scheduled-merges-and-holds).
Check the evidence for usage, dependencies and the replacement before recommending
release of the hold. After deployment, review the catalog and existing route telemetry.

Keep the report and all recommendations in the scheduled chat, including any
proposed notice, hold or route change. Keep individual account identities out
of the report.
Report actionable changes, upcoming deadlines and data failures. Keep an
unchanged update to one line.
