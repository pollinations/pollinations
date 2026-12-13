# Scheduled tasks

Use one dedicated chat per job. Times are local to Europe/Berlin. Support
reviews run every day. Each model review has its own weekday at 11:00 and
a dedicated chat. Proposed jobs await activation.

| Job | Status | Cadence | Scope and result | Runbook |
| --- | --- | --- | --- | --- |
| Support Git | Active | Daily at 09:00 | Review open Community issues at Urgent or High priority and surface the next reply or action. Keep suggested replies in the scheduled chat. | [Git support runbook](support-git.md) |
| Support email | Active | Daily at 18:00 | Review the connected inbox since the last complete scan and surface replies, deadlines and follow-ups. Draft replies in chat on request. | [Email support runbook](support-email.md) |
| [Security review](https://github.com/orgs/pollinations/projects/20/views/42?filterQuery=is%3Aopen%20repo%3Apollinations%2Fpollinations%20area%3A%22API%20%26%20reliability%22%2C%22Accounts%20%26%20keys%22%2C%22Billing%20%26%20payments%22) | Proposed | Daily at 10:00 | Review open security, availability and wallet-integrity issues and PRs. Surface blockers and maintainer decisions in the scheduled chat. | [Security runbook](security-review.md) |
| [Model repairs](https://github.com/orgs/pollinations/projects/20/views/42?filterQuery=is%3Aopen%20is%3Apr%20area%3A%22Models%20%C2%B7%20Repair%22) | Proposed | Mondays at 11:00 | Review open repair PRs and verify the proposed fix against production health and linked reports. | [Repair runbook](model-repairs.md) |
| [Model updates](https://github.com/orgs/pollinations/projects/20/views/42?filterQuery=is%3Aopen%20is%3Apr%20area%3A%22Models%20%C2%B7%20Update%22) | Proposed | Tuesdays at 11:00 | Review open PRs for planned upgrades, pricing, capability or routing changes. | [Update runbook](model-updates.md) |
| [Model additions](https://github.com/orgs/pollinations/projects/20/views/42?filterQuery=is%3Aopen%20is%3Apr%20area%3A%22Models%20%C2%B7%20Add%22) | Proposed | Wednesdays at 11:00 | Test each open addition locally, probe its provider routes, and deliver one report with merge or close recommendations. | [Addition runbook](model-additions.md) |
| [Model retirements](https://github.com/orgs/pollinations/projects/20/views/42?filterQuery=is%3Aopen%20is%3Apr%20area%3A%22Models%20%C2%B7%20Retire%22) | Active | Thursdays at 11:00 | Find low-use models and upstream shutdowns. Propose a dated removal or route migration. Report the notice and hold status of approved retirements. | [Retirement runbook](model-retirements.md) |

## Scheduled review scope

Keep findings, draft replies and recommendations in the job's scheduled chat.
Use the linked skills for review criteria. Reviews are read-only by default.
When verification needs a new generation, test run or other action, recommend
it in chat. The [Model additions runbook](model-additions.md) authorizes
isolated local tests and live provider probes during that review. The same
scope applies to on-demand runs.

Start each weekly model review from its linked queue of open PRs. Use linked issues
for context and production telemetry to judge impact. The
[Weaver](../../services/agents/weaver/README.md) assigns
the Models area when a PR opens. Report any recommended Area correction,
missing test evidence, approval or merge hold in the scheduled chat. List held
drafts with a `🕒 YYYY-MM-DD |` prefix oldest first and flag passed dates.
Include `🕒 DATE TBD |` drafts separately. Link related issues and PRs there.
The Retirement job reports provider-announced shutdowns and the status of any migration or removal.

## Maintain the schedules

This directory holds the schedule catalog and runbooks for active and proposed jobs.

- Edit cadence, status and scope here. Edit the linked runbook for procedure
  changes. Point each active Codex task to its Git runbook on `origin/main`.
- In Codex Scheduled, apply cadence or status changes to the existing task and
  verify its next run. Keep each task's chat binding and authenticated inbox
  selection in Codex.
- For a manual run, open the linked runbook in the job's chat and use the same
  scope. The Model additions trigger should delegate its testing scope to the
  runbook. Keep cases, account data and drafts in the private chat.
