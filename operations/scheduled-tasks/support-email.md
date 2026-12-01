# Support email

Follow the [scheduled review scope](README.md#scheduled-review-scope).

The scheduled briefing is a read-only scan of the connected Pollinations Gmail
inbox specified by the operator in Codex. Use the
[email support skill](../../.claude/skills/pollinations-support-triage/SKILL.md)
for reading threads, triage and reply wording only. Keep requested drafts as
text in the scheduled chat.

- At scan start, capture the current UTC time as the end of the window. Review
  incoming messages since the last complete scan's recorded cutoff in this chat.
  For the first scan, look back 24 hours. Include relevant read and archived
  threads, paginate, deduplicate by thread, and check the latest replies.
- Record the UTC cutoff in the briefing once the full window has been scanned,
  including on quiet days. After a partial scan, report the gap and retry from
  the previous complete cutoff. If the first scan is incomplete, include its
  start boundary in the gap report so the next run can cover the same window.
- Report requests needing a reply, deadlines and follow-ups in the active chat.
  Link to Gmail threads when available. Skip routine promotions and automated
  notifications unless they require attention. If nothing needs action, say so
  in one line. Report access or scan gaps when they affect coverage.
- Preserve mailbox state. The chat briefing is the only output.
