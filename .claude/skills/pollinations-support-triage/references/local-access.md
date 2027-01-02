# Local access

Use existing credentials on this machine. They may live in macOS Keychain, CLI
credential stores or encrypted SOPS files; do not assume they are all in Keychain
or that another operator uses the same account/profile. This skill contains no
credentials and performs no login, token creation or secret mutation itself.
Follow `AGENTS.md` for access, secret and production-operation boundaries.

## Mail coverage

- Use the operator's connected Gmail account. Select the connection explicitly
  by its verified mailbox address. For `gog`, pass both `--client` and
  `--account` on every command. Keep connection IDs and local configuration
  out of the repository.
- Start with `hello@pollinations.ai`, `billing@pollinations.ai`, historical
  `billing@myceli.ai`, and the active operator's current and historical work
  addresses. For Elliot, include `elliot@pollinations.ai` and `elliot@myceli.ai`.
  These are recipient search addresses, not fixed CLI account/client settings.
- Discover additional historical addresses from authorized account/alias
  metadata, forwarding configuration when available, and prior correspondence
  headers. Do not assume the Gmail send-as list includes retired inbound aliases.
  Search confirmed addresses across accessible relevant mailboxes; forwarding
  may put several addresses in one mailbox. Ask the operator about unresolved
  historical coverage while continuing the known scope. Do not invent aliases
  or search unrelated personal accounts. Address history does not widen the
  requested date range to all time.

## Reply tracker

`hello@` and `billing@` are Google Groups delivered to each operator's mailbox,
so a colleague's reply is not in your copy of the thread. The Apps Script
"Pollinations • Hello & Billing replies" runs every minute in Elliot's and
Thomas's Gmail and labels alias threads `Pollinations/Needs reply`,
`Answered by Elliot`, `Answered by Thomas` or `No action needed`. It reads
headers only and shares hashed message IDs between the two accounts. The tracker labels replies. It never chooses the sender or adds a Bcc.

The original tracker counts in-thread replies from the group alias. The
[tracker update](reply-tracker.patch) is for separate review against the
private Apps Script and its offline test. Merging this skill does not install
it. Apply to a copy of the tracker and run `node test.cjs` before rollout.
After installation, it also counts a reply in the operator's Pollinations
Sent mail from their own address with the matching group in Bcc, a matching
message reference and the customer's address among the recipients.

Myceli Sent mail is outside this tracker. A received group copy alone cannot
prove who sent a reply. Before answering a pending thread, check for a later
personal reply to the same customer in the original conversation and available
Sent mail. Skip verified answers unless the customer wrote again. If uncertain,
flag for review. Never assume a pending label proves no one replied.

## Reply identity

- On first use or after changing accounts, check the active operator's Gmail
  profile and that `hello@` and `billing@` are verified send-as addresses
  (display name Pollinations). Each operator needs their own mail access.
- Reply in the original thread from the alias the customer wrote to:
  `hello@pollinations.ai` for Hello, `billing@pollinations.ai` for Billing.
  For forwarded mail check the original recipient in the customer's headers,
  not the forwarding address. If the alias isn't verified, don't send; report
  the missing send-as setup.
- For Pollinations work, default to the shared alias even when signing with
  a personal name. Use Billing for billing and Hello for other work when
  there is no original group. Keep private or confidential correspondence
  in its original mailbox and never forward or copy it to a group.
- Use an individual work address for shared work only when the operator
  explicitly asks for it on that conversation. Verify the sender and Bcc
  the original group once (Billing for billing, otherwise Hello if no group).
  This includes Pollinations work sent from Myceli. Never add a visible team
  Cc. Preserve existing recipients without duplicating a group already in
  To or Cc. Do not copy a group when sending from its own alias. Check the
  entire quoted history and attachments for confidential material first.
  If a group is ambiguous or a copy would expose private information, leave
  the group off and flag the exception before sending.
- Pass From explicitly and show it in chat. If the recipient is
  ambiguous or the sender isn't available, keep triage read-only until
  resolved. Never silently substitute the default account or change Reply-To.
- Sign replies and forwards with the operator's first name alone above
  quoted history in both formats. No logo or closing phrase. For example,
  Thomas answering Billing signs Thomas. Confirm an unclear identity.
- For new conversations, include the signature once. The Gmail API does
  not append it. Reuse only the verified signature block from a message
  the same operator sent from the same address. Exclude quoted history.
  If none is available, use Gmail's composer. Check the name and Pollinations
  logo in the signature. Leave signature settings alone.
- Automated notices use Pollinations alone.
- Preserve read state. Verify sender, recipients, thread and both bodies after
  saving a draft and after sending.

## Support reader

For authorized account investigations, use `tinybird_support_read` in
`pollinations_enter`. It reads `current_d1_user`, `current_d1_account`,
`current_d1_apikey`, `generation_event_v2` (including errors) and `quest_reward`.
On macOS, load it from Keychain for this command only. Run from the repository root.

```bash
set +x
support_query() (
    TINYBIRD_PROD_SQL_READ_TOKEN="$(security find-generic-password -a "$USER" -s tinybird-prod-support-read -w)" || return 1
    export TINYBIRD_PROD_SQL_READ_TOKEN
    enter.pollinations.ai/observability/scripts/tb-prod.sh "$1"
)
support_query "SELECT max(synced_at) AS snapshot_utc FROM current_d1_user FORMAT JSON"
```

Check and report the latest UTC sync for each snapshot used. Limit lookups to
the case IDs and necessary columns. For claimed rewards use `quest_reward FINAL`
with `environment = 'production'` and `claimed_at IS NOT NULL`. If access fails or
data is stale, report the gap. Never use an admin token or query live D1.
The separate `tinybird-staging-support-read` Keychain item is for staging tests only.

## Production evidence

| System | Existing access and checks |
| --- | --- |
| GitHub | `gh auth status`; repository `pollinations/pollinations`. Inspect current refs, full issue/PR discussions and Actions jobs. Do not print tokens. |
| Tinybird | Follow [Production D1 Query Safety](../../../../AGENTS.md#production-d1-query-safety-critical) and the [wallet lookup example](../../../../enter.pollinations.ai/AGENTS.md#lookups-read-only). Use `tb-prod.sh` with existing access to `pollinations_enter`. Never substitute staging data or print or save decrypted credentials. |
| Freshness | Report each snapshot’s UTC export time. `tb-prod.sh --check` checks generation events only. If evidence is insufficient, record what is missing and escalate to a maintainer. Never query production D1 or start a sync. |
| Stripe | Use the local Pollinations Stripe CLI profile, explicitly selected, and `--live`. Read account metadata first and confirm Pollinations/Myceli.AI; another company's default profile may exist. Use email/customer/user IDs to scope results and verify filters actually applied. Never print full card data, client secrets or API keys. |
| Authenticated API | `AGENTS.md` documents existing test-token lookup, including the Keychain service/account where configured. Read directly into the process, not output, arguments or a scratch file. Verify the token is recognized by the intended environment. Do not generate a key just to investigate support. |

Keep outputs small: IDs, timestamps, statuses, totals and relevant error fields.
Never dump credential files or whole provider objects. Access errors require
locating existing access, not rotating secrets. Ask for a secure location or
connection when needed and continue checks that do not depend on it.

Account email and profile names are not secrets. A local credential-like value
is not automatically an external exposure; redact it and follow the repo's
evidence-based secret policy. Do not disable work on keywords alone.
