---
name: issue-maker
description: Create or update Pollinations GitHub issues when asked to track work, using current repository conventions.
---

# Issue Maker

- Use `pollinations/pollinations`. Check related open and closed issues/PRs, including the latest discussion and close reason, before creating a duplicate or reviving obsolete work.
- Describe the current problem or requested outcome with a short title and up to three concrete bullets. Link related work; use a checklist when an issue covers several steps. The project manager bot sets area and priority (`services/agents/weaver/system-prompt.md`); don't add labels for them.
- Follow the requester's explicit assignee choices, including for sub-issues. For new issues Elliot requests, default to Elliot (`@ElliotEtag`) as the sole assignee. For other requesters, leave new issues unassigned unless they specify an assignee. Preserve existing assignments on edits unless the requester asks to change them.
- Root `AGENTS.md` defines app-submission states.
- Return the issue link and a concise summary. Use Discord-compatible formatting when requested.
- Do not create or modify local files for issue-only work.
