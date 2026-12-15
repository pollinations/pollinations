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

Use one sign-off above the quoted conversation. Ignore signatures in
quoted history when checking for duplicates.

1. Check the sending method. Gmail API messages use the submitted body.
   In Gmail's web composer, inspect the actual draft after choosing From.
   Defaults for new mail and replies can differ by address. Count any existing
   signature once and avoid repeating the name or logo.
2. Check Workspace **Gmail → Compliance → Append footer** separately, including
   inherited rules and recipient scope. The October 2026 setup used
   `Pollinations signature — shared wordmark` at the root and disabled the
   Elliot pilot. Verify the effective rules for this sender before adding a
   logo. Check Myceli separately from Pollinations. Another operator's
   settings or a Sent copy cannot establish delivery.
3. Choose the signature below. Keep the first name as text for human replies.

| Branding added elsewhere | What to include |
| --- | --- |
| Workspace adds branding | Omit the inline logo and plain-text brand link. Preview the appended footer separately. |
| Composer or draft already has branding | Keep a single name. Keep the local logo only if Workspace adds none. |
| No automatic branding confirmed | Use the linked bee in [email.html](../assets/email.html) directly below the name. For plain text use `Pollinations — https://pollinations.ai`. |
| Unknown | Use just the first name for human replies. Flag unverified coverage in the preview. |

The [signature PNG](../assets/signature.png) renders the existing Polli bee and
Pollinations lettering without the domain suffix at 3× for a 138 × 32 display.
Keep the alt text for blocked images. The example links to the pinned asset.
If the link fails, use the text sign-off.

Changing Workspace or Gmail settings is a separate rollout. Check all affected
senders before disabling a shared rule. With explicit approval, verify delivery
in an external inbox for each sending method, including a reply with quoted
history. Check for duplicate branding and unrelated compliance text.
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
