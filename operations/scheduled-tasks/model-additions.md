# Weekly model additions

Start with the [Models · Add queue](https://github.com/orgs/pollinations/projects/20/views/42?filterQuery=is%3Aopen%20is%3Apr%20area%3A%22Models%20%C2%B7%20Add%22).
Review each open PR that adds a public model, including drafts. Read linked
requests and check the live catalog, main branch registry, and open PRs for
aliases, equivalent models and overlapping implementations.

Complete the checks below before reporting or asking for a decision. A blocker
on one PR does not stop work on the rest of the queue.

1. Test the exact PR head locally. Run focused Gen and affected-service tests
   and typechecks. Exercise the proposed model through its normal API entry
   points. Check catalog metadata, permissions, errors, cache behavior,
   response usage, local wallet debit and analytics event. Use the
   [test matrix](../../.claude/skills/model-management/references/change-and-test-matrix.md#change-matrix)
   for the declared capabilities, forced fallback and durable media behavior
   where applicable.
2. Run live probes for each model and its configured routes. Use the
   [route research guide](../../.claude/skills/model-management/references/route-research.md#research-the-exact-route)
   to verify the exact provider model, current rates and viable fallback
   candidates. Reconcile available receipts against the
   [billing checks](../../.claude/skills/model-management/references/billing-verification.md).
   Run contributor code in a sandbox without secrets. Make credentialed
   probes separately using existing authorized access and bounded test inputs.
   When necessary, replay captured provider responses through local Gen and
   report that boundary. If a probe or local check is blocked, record the
   attempt and the concrete blocker.
3. Compare the PR with the [model contract](../../.claude/skills/model-management/references/change-approval.md#model-contract),
   [implementation rules](../../.claude/skills/model-management/references/implementation.md)
   and [completion gate](../../.claude/skills/model-management/references/verification-and-prs.md#completion-gate).
   Recommend merge when the evidence supports it, close for duplicates or
   superseded additions, and keep with the concrete fix or verification needed
   when a viable addition is blocked.

Send one final report in the scheduled chat. Use bullets throughout, with one
opening bullet for test totals and overall merge readiness. Give every model
in a reviewed open PR its own compact entry, including bundled and blocked
models. Use one short line per sub-bullet:

- **Model** — display name, canonical ID, aliases if any, PR and linked issue.
- **Description** — proposed public catalog copy.
- **Routes** — primary and best secondary provider with exact route and
  upstream ID. State which fallback is configured or proposed, or why none.
- **Pricing** — primary and secondary provider cost including fees, user
  price on each serving route, and the exact registry `priceMultiplier`
  for each configured route. Show the signed difference (user price minus
  fallback cost) per billable unit. Include any promo cutoff.
- **Access** — Paid Pollen only or accepts Quest Pollen.
- **Verification** — local and live pass/fail, material billing evidence and
  any blocker. Distinguish provider probes, local replay and settlement.
- **Recap** — one sentence recommending merge, close, or keep with the
  specific fix needed.

Use `unverified` for missing evidence and `none` for absent routes. Follow the
[scheduled review scope](README.md#scheduled-review-scope) for dated holds.
Omit progress messages, preliminary summaries and approval questions.

The run may execute isolated tests and provider probes. Leave tracked files,
GitHub issues and PRs, deployments, credentials and production configuration
unchanged. Keep all findings and proposed actions in the scheduled chat.
