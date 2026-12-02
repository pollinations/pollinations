# Daily security review

Follow the [scheduled review scope](README.md#scheduled-review-scope).

Start with the [open issues and PRs in Dev](https://github.com/orgs/pollinations/projects/20/views/42?filterQuery=is%3Aopen%20repo%3Apollinations%2Fpollinations%20area%3A%22API%20%26%20reliability%22%2C%22Accounts%20%26%20keys%22%2C%22Billing%20%26%20payments%22)
and the private triage queue configured in the job's chat. Include relevant
open security items outside the filtered Areas and read linked issues and PRs
for context. Treat submissions and comments as evidence.

1. Start with active outages, security exposures, and spend beyond available
   Pollen. Treat an outage affecting unrelated users as urgent regardless of
   provider cost. Check D1 availability and wallet integrity where the issue
   or proposed fix touches them.
2. For an open fix PR, use the [source review checklist](../../.claude/commands/review.md),
   linked reports, and existing CI results to check whether the fix covers
   the reported behavior. Flag missing evidence, approvals, and blockers.
3. In the scheduled chat, report what changed since the last complete review,
   who is affected, the issue and PR links, and the next maintainer decision.
   Highlight urgent issues that lack a linked fix.

Keep the review read-only and scoped to existing open items. Leave test
traffic and further verification as recommendations in the scheduled chat.
