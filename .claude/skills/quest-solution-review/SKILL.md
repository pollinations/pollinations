---
name: quest-solution-review
description: Compare competing pull requests for a Pollinations community quest and select the smallest correct solution. Use when reviewing multiple implementations linked to a community quest.
---

# Quest Solution Review

Choose the implementation that fully solves the quest with the least ongoing
complexity. Do not reward being first, large, or already up to date with `main`.

## Review

1. Read the quest, acceptance criteria, and relevant current code.
2. Find every linked implementation from the issue timeline, closing keywords,
   cross-references, and PR search. Include closed and draft PRs when they are
   genuine submissions.
3. Inspect each complete diff and checks. Separate branch-age conflicts from the
   quality of the proposed change.
4. Verify changing external contracts against current primary documentation.
5. Apply the gates below, then test the strongest candidates in proportion to
   risk. Prefer focused tests of real code and a practical smoke test when one is
   feasible. Run candidate code only in a sandbox without secrets.

### Correctness gate

A candidate must:

- Meet the quest's observable acceptance criteria.
- Use the real provider/API contract and the repository's existing architecture.
- Preserve required auth, permissions, security, accounting, and tracking.
- Bill from the provider's reported usage when the route reports it, not from
  a price formula rebuilt from request parameters.
- Handle failure modes that users can realistically encounter.

Reject a candidate that only appears to work, silently changes the public
contract, or requires speculative fallback behavior to cover a defect.

### Simplicity comparison

Among correct candidates, prefer:

- The smallest focused diff and fewest new concepts.
- Existing shared utilities and established data flow.
- Clear ownership and direct code over wrappers or generic frameworks for one
  use case.
- Focused tests that exercise the production implementation.
- Registry, schema, and documentation changes only when the public contract
  requires them.

Treat unrelated edits, generated noise, lockfile churn, duplicated helpers,
hard-coded copies of dynamic data, mock infrastructure, and contaminated commit
history as costs. Line count is evidence, not the decision by itself.
Consider meaningful effort separately from the final diff: real testing,
investigating failures, responding to feedback, and iterations that simplify
the solution all count. Do not use lines of code or commit count as proxies;
effort does not replace correctness or maintainability.

## Report

Give a concise comparison containing:

- Candidate PRs reviewed and any submissions excluded, with the reason.
- Blocking correctness findings.
- Relative complexity and useful ideas found in alternatives.
- Tests, checks, and smoke tests actually run.
- A verdict: merge, request a small follow-up, combine a specific idea, or accept
  none.

Do not comment, close, edit, or merge contributor PRs unless the user asks. If a
maintainer follow-up is authorized, keep it minimal and preserve contributor
attribution. When you pick a winner, check what the other entries bring and
fold their best parts (a feature, a test, a fix) into it with `Co-authored-by`
credit. Reward each author whose work lands, not only the winner; the trailer
alone pays nothing, so record each extra reward as its own quest grant. Since
#23643, rewards follow only GitHub-recorded closing merges or maintainer
Development links, so link every extra winner's PR (and any hand-closed fix) to
the quest in the issue's Development sidebar before merging it. State the
actual reason; do not invent inspiration that did not occur.
