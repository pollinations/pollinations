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

## Signatures

- **Reply or forward:** Use [email.html](../assets/email.html). End both
  formats with the operator's first name alone. Keep it above quoted history.
  Leave previous messages intact. Do not repeat their logos.
- **New conversation:** Replace the reply sign-off with
  [new-message.html](../assets/new-message.html). Use the operator's name.
  Include the linked bee and wordmark once, without the old outline. Apply
  `mix-blend-mode:difference` only to the white lettering. Keep the plain
  alternative readable with the same closing, name and Pollinations URL.
- **Sending HTML:** Resolve the two local image paths before sending. With
  connected Gmail, use inline PNGs in a `multipart/related` HTML part with
  matching `cid:` references. Use the local PNGs in the preview. For Gmail
  API senders without inline attachments, use verified public HTTPS URLs
  for those same assets. Never send local paths or unresolved placeholders.
- **Gmail web:** Check the selected From address and reuse any correct
  prefilled signature. For setup, open [Gmail signatures](../assets/gmail-signatures.html)
  locally in a browser and copy both versions. Gmail strips the blend mode
  from saved signatures, so this version draws the letters in the current
  text color. In Settings → General → Signature, assign the B1
  signature to new emails and the first name to replies/forwards for each
  sender. Enable insertion before quoted text. API sends supply their own
  signature in the message body.
- **Delivery check:** Google Workspace's Append footer applies to replies too.
  Keep shared branding rules off in both organizations. Preserve unrelated
  compliance rules. If branding is still appended, flag it before sending.
  Check authorized deliveries in a different inbox, since a self-send or Sent
  copy can omit the Workspace footer. Verify one logo on new mail and none
  in the new portion of replies. Test lettering on light and dark backgrounds.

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
