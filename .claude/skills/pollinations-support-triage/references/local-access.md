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

## Reply identity

- On first use or after changing accounts, check the active operator's Gmail
  profile and verified send-as addresses. Each operator needs their own mail
  access. Check Hello and Billing independently.
- Reply from the original recipient unless the operator explicitly chooses a
  different verified sender. Use `hello@pollinations.ai` for Hello and
  `billing@pollinations.ai` for Billing. For forwarded mail check the original
  recipient in the customer's headers, not the forwarding address.
- Keep direct replies in the original mailbox. For Elliot, mail to
  `elliot@pollinations.ai` stays on that account and mail to
  `elliot@myceli.ai` stays on Myceli. For every operator, verify their own
  addresses. Never infer access to a colleague's mailbox.
- Pass From explicitly and show it in the preview. If the recipient is
  ambiguous or the sender isn't available, keep triage read-only until
  resolved. Never silently substitute the default account or change Reply-To.
- Sign human replies with the actual operator's first name in both formats,
  including replies from shared aliases. For example, Thomas answering Billing
  sends from `billing@pollinations.ai` and signs Thomas. Confirm an unclear
  identity before sending. Replace `{{first_name}}` in the example and check
  that no placeholders remain. Automated notices use Pollinations alone.
- Preserve read state. Verify sender, recipients, thread and both bodies after
  saving a draft and after sending.

## Footer delivery

Workspace owns the shared logo. The skill writes the first name above quoted
history. Never insert a second logo, brand link or team sign-off into the
outgoing body. Ignore signatures inside earlier quoted messages.

- Gmail API sends use the submitted body. In the web composer, inspect the
  draft after selecting From. New mail and replies may have different defaults.
  Reuse one sign-off and avoid duplicating a prefilled signature.
- Check **Gmail → Compliance → Append footer** for the sender's organizational
  unit, inherited rules and recipient scope. Check Myceli separately from
  Pollinations. On 15 December 2026 both workspaces had the root rule
  `Pollinations signature — shared wordmark` enabled for outbound and
  internal mail. The Pollinations pilot was disabled. Verify current coverage
  from settings or a delivered copy. Another operator's settings or a Sent
  copy alone cannot establish delivery.
- In the review page, show the confirmed footer separately, in its actual
  position. Google can append it after quoted history. If coverage is unknown
  or missing, keep the first name and flag the gap in the preview.

### Workspace rollout

The [bee artwork](../assets/signature.png) is for Workspace setup and preview
only. It uses the Polli bee and Pollinations lettering without the domain
suffix. [Pinned PNG](https://raw.githubusercontent.com/pollinations/pollinations/2fde6b6c6a9059910f6baee94ed71079c88724ba/.claude/skills/pollinations-support-triage/assets/signature.png)
for a 138 × 32 display, linked to https://pollinations.ai with alt text
`Pollinations` where supported.

With separate admin approval, update the existing branding rule in place.
Check for competing rules and preserve unrelated compliance text. Test
authorized deliveries from each sender using new mail and replies. Check
the recipient's HTML and plain text for duplicate names, logos and links.
See [Google's footer documentation](https://knowledge.workspace.google.com/admin/gmail/advanced/add-a-standard-footer-to-outgoing-emails).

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
