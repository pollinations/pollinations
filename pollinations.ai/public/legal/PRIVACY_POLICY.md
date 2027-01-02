# Privacy Policy

**Last updated: 2026-12-28**

## 1) Scope & Roles

This policy covers (a) the paid dashboard/API, (b) the pollinations.ai community website, (c) the Polli Discord bot and its HTTP API, and (d) the Free API Classic at text.pollinations.ai and image.pollinations.ai, which needs no account. For Discord/GitHub/Google use, their policies also apply.

**Roles:** For our websites, accounts, billing, credit balances, app authorization, and abuse-prevention operations, we are controller. When processing Customer Data on your behalf via the API, we act as processor. Our Terms do not currently incorporate a standard DPA; contact **hello@pollinations.ai** before using the Service for processing that requires one. Any separately agreed processing terms remain applicable.

## 2) Data We Process

* **Accounts & auth (commercial):** email, name/handle, org, password hash or SSO IDs (the GitHub or Google account you sign in with). Sign-in sessions can include IP addresses and browser or device details.
* **API keys & app authorization:** key type, key ID, scopes, model restrictions, expiry, budget/cap, app name, redirect URI, GitHub identity shown on consent screens, connected-app records, revocations, and developer-earnings settings.
* **Billing & balances (commercial):** plan, invoices, payment status, VAT ID, company details, top-ups, Quest balance, paid balance, grants, rewards, developer earnings, refunds, chargebacks, and balance adjustments. Card data is handled by our payment provider; we do not store full card numbers.
* **API usage records (commercial):** We record when a request ran, the endpoint, model and provider, and whether it succeeded. A request can be linked to your account, app and API key by their IDs. We measure input and output quantities (such as token counts), costs, credits charged to each balance, app markups and developer earnings. Technical records can include a network prefix and a hash of the IP address, the Polli command-line client version, rate-limit events, safety check results and error messages. Older records may also contain GitHub usernames and full referring URLs. Older diagnostic logs may include stack traces showing where an error occurred.
* **Free API Classic usage (no account):** timestamps, endpoints, request status, IP address and country, and the referring site or app name a request carries. We use the IP address to apply the free limit and prevent abuse. Usage records keep a keyed hash and the network prefix of the IP address instead of the full address; the hash counts distinct callers.
* **Quests & rewards (commercial/community):** quest availability, progress, completions, reward amounts, credited balance bucket, source references, and display/audit metadata such as quest titles, app names/URLs, app-directory approval records, GitHub issue/PR numbers, issue titles/URLs, assignees, labels, and completion timestamps.
* **Prompts/outputs (commercial & demos):** processed transiently to deliver results; not retained beyond what's necessary to run the Service, except configuration you save and short-lived response caches. Generated responses may be cached temporarily for performance, reliability, cost control, and abuse prevention. Generated media cache identifiers and image metadata may include prompt-derived data.
* **Voice recordings:** when you send a recording to clone a voice, we pass it to the provider of the model you chose, which uses it to generate speech in that voice. Where the provider creates a temporary voice for this, we ask it to delete that voice when your request ends. We do not use recordings to identify anyone. Only send a recording if the speaker has given you permission.
* **Media library (commercial):** We associate your account and, where applicable, the connected app with files you upload or receive from image, video and audio generation. This includes results served from cache. Your library lists file links, types, dates and expiry. It does not record your prompt. Anyone with a file link can open it. Tags publish uploads to public galleries.
* **Community identifiers (community):** Discord ID/username (if you link or use our bots); GitHub ID/username and public GitHub profile/repository/activity signals if you link GitHub, contribute, identify an app, or complete GitHub-based quests; email if you contact us.
* **Analytics processing:** we also use the data categories above (account identifiers, email, name, GitHub identity where linked, account balance attributes, API key metadata, session metadata, and payment-provider event records including customer email) for product analytics, billing attribution, abuse prevention, and developer-earnings reporting. We do not use passwords, password hashes, OAuth tokens, API key secrets, session tokens, or IP addresses for these analytics purposes; Free API Classic analytics use only the keyed IP hash described above.
* **Telemetry:** aggregated counters and performance metrics.
* **Support:** emails, tickets, in-app chats.

## 3) Purposes & Lawful Bases (GDPR)

* **Provide and improve services/sites** (contract; legitimate interests).
* **Run API keys, app authorization, account balances, quests, rewards, and developer-earnings features** (contract; legitimate interests).
* **Verify quest eligibility, credit rewards, and prevent duplicate or abusive reward claims** (contract; legitimate interests).
* **Security, abuse prevention, fraud prevention, and spending-control enforcement** (legitimate interests).
* **Billing/tax/compliance** (legal obligations).
* **Analytics & product research** using aggregated/pseudonymised metrics and the analytics processing described in §2 (legitimate interests).
* **Service communications** (contract; legitimate interests). Service-related notifications are delivered in-product. We also email you about your own account through Cloudflare: when your paid balance is running low (once per top-up you buy) and when we switch auto top-up off because your saved payment details can't be used. These emails contain no tracking pixels, and each has an unsubscribe link; once you use it we send you no more emails, including these balance warnings. Purchase invoices for top-ups are sent by email through our payment provider (Stripe). We send no marketing email.

## 4) Authorized Apps

When you authorize a third-party app, we show you the app identity we have, the requested access, expiry, budget, and developer share where applicable. If you approve, the app receives an API key or token that lets it use your Pollinations account within the approved limits.

The app may process prompts, outputs, and other data you provide to that app under its own terms and privacy policy. Only authorize apps you trust. You can revoke app access or adjust app spending caps in the dashboard.

## 5) Community Models & Managed Agents

Externally hosted community models run on independent providers' infrastructure, not Pollinations. When you use one, your request is sent to that provider and any configured community fallback providers. A request may include prompts, messages, instructions, files or media, tool definitions and results, and generation settings. We do not send your Pollinations API key.

Community providers are responsible for how they store, share, secure, train on, or otherwise use your request. Their terms and privacy policies apply; Pollinations does not control or verify those practices. Check the provider information before sending credentials, confidential information, or sensitive personal data.

Managed agents run on Pollinations infrastructure. Publishing one does not give its creator access to caller requests, but its selected models and tools may process them. If a selected model is externally hosted, the rules above apply. Public agent instructions may be inferred or extracted, so creators should not include credentials or confidential data.

## 6) Model Training & Content Use

Pollinations does not use your prompts or outputs to train or fine-tune models without explicit opt-in. Community providers may follow different practices under their own policies.

## 7) Cookies & SDKs

We use essential cookies and similar storage needed for login, session, security, and service operation.

On the pollinations.ai website and the paid dashboard we also keep a first-party usage measurement. It sets no cookie and gives your browser no identifier. We record the page viewed, the country your connection comes from as determined by our network provider (the IP address itself is not stored), the referring website's hostname, any campaign tags in the link you arrived from, and the identifier of the app that sent you to us. The referring hostname and campaign tags are kept in your tab's session storage so they survive a sign-in redirect, and are discarded when the tab closes. Links from the website to the dashboard carry the referring hostname and campaign tags, so a sign-up is credited to where you came from. While you are signed in to the dashboard, views on either are linked to your account. We use this to see which pages and sources lead to sign-ups and purchases, and where people abandon a flow (legitimate interests, §3). It is processed on our own systems and by our analytics sub-processor, contains no name, email, IP address, or page content, and is not shared with advertisers.

We do not use third-party analytics or marketing cookies/SDKs.

**Stripe Radar.** We share transaction details, such as the payment amount, with Stripe to screen payments for fraud. In our top-up panel and on Stripe-hosted checkout pages, Stripe’s software can collect information about your device (such as browser type and screen size) and your activity (such as time spent on the payment form). We use Stripe’s risk assessments to review suspicious payments. Stripe acts as a data controller when it uses these signals to prevent fraud across its platform. It may share fraud indicators with other businesses that use Stripe to help them detect and block suspected fraud. See [Stripe’s Privacy Policy](https://stripe.com/privacy).

## 8) Sharing & Recipients

* **Service providers (sub-processors):** see [Service Providers](/subprocessors).

**Depending on your selected model, tool, and fallback route, request content and outputs may be sent to inference, search, connector, or sandbox services (see [Service Providers](/subprocessors)).** Provider retention and any abuse review depend on the service and account settings; transmission is not necessarily transient. Hosted connectors may also process the content and credentials of accounts you connect.

* **Community providers:** when you use an externally hosted community model, your request is sent to its provider and any configured community fallback providers. These independent providers are responsible for their own endpoints and data practices.
* **Authorized apps:** when you approve an app connection, we share the approved API key/token and authorization details with that app.
* **Affiliates:** internal operations under this policy.
* **Authorities:** when required by law or to protect rights/safety.

We do not sell personal data.

## 9) International Transfers

Processing locations depend on the service, route, and any fallback. Transfers outside the EEA require applicable GDPR safeguards, such as an adequacy decision or the appropriate EU Standard Contractual Clauses and supplementary measures. Contact **hello@pollinations.ai** for information about the applicable arrangements and how to obtain a copy of any relevant safeguards before using a route with specific transfer requirements.

Community providers may process data in other countries. Before sending personal data, check that the provider meets any residency or transfer requirements that apply to you.

## 10) Retention

* **Account and profile data:** while the account is active. When an account is deleted, access is revoked immediately and its profile, credentials, connected-app access, balances, and user-owned resources are deleted or de-identified from active systems within 30 days.
* **Reward-protection records:** We keep the ID assigned by GitHub or Google and a record of rewards already issued for as long as needed to prevent duplicate claims. The ID alone cannot be used to sign in. We review this retention while the reward programmes remain available.
* **Sign-up checks:** when an account is created with a private email domain (not a public provider such as Gmail), we record that domain with the sign-up in our product analytics, kept as long as other product events, to detect bulk account creation. Domains associated with bulk sign-ups or disposable email may cause their accounts' Quest balance spending to be restricted, including existing accounts. Quests can still earn rewards, balances are preserved, and the paid balance remains usable. A first purchase or a team member's approval clears the restriction. Contact **hello@pollinations.ai** if you believe a restriction is a mistake. Domain detection and account restriction records are kept while Quest rewards are offered. Earlier in-app review requests are no longer processed by an AI model; their records, including previous approvals, follow that retention period.
* **Billing, account balance, and tax records:** account term + 7 years where needed for accounting, tax, fraud, disputes, and legal proof.
* **API usage records:** We typically keep individual request and cost records for 24 months from the request date to check charges, investigate fraud, plan capacity and calculate developer earnings. Account deletion does not erase these records. Separate retention periods apply to financial records, rewards and cached content.
* **Website and dashboard analytics:** We keep page views and referral information described in §7 for 24 months to understand how people find and use the service.
* **Quest and reward records:** reward ledger records follow the retention periods for account balances and accounting records where needed for balance, audit, fraud, and dispute purposes. Synced public GitHub quest issue records are retained while needed to display, process, and audit quest rewards.
* **Generated response caches (text, image, audio, video):** typically up to 30 days, plus any downstream public/browser caches.
* **Voice recordings and cloned speech:** we do not keep a voice for reuse. We cache the speech we generate like other generated responses, for the period above. A recording you upload to media.pollinations.ai follows the retention period for uploaded files. Providers may keep request data under their own terms.
* **Temporary media inputs:** For large requests, we may replace inline attachments with temporary Media links so providers can read them. Anyone with a link can open it. We may also copy a video you link to, so that we can check its length and send that same copy to the provider. These files stay outside your media library and are scheduled for deletion two days after the latest upload of the same file.
* **Personal media library:** Recent generation records have a 30-day retention period. Extending an eligible file renews its storage for 30 days and keeps it available in your list. Opening the dashboard table does not renew files. Qualifying reads of a public file can also refresh its storage. Removing a generated file from your list creates a removal record (account, app and file IDs) with a 90-day retention period, so the file stays hidden for as long as its earlier extension can last. On account deletion, access to the private list ends, upload and extension associations are removed, and recent generation and removal records expire on their normal schedule. Shared files and downstream caches may remain available through existing links.
* **Community providers:** each provider sets its own retention policy. Review it before sending sensitive content.
* **Uploaded media files (media.pollinations.ai):** a 30-day lifecycle applies from upload or the latest refresh. Retrieving the file body refreshes the lifecycle only when the file is at least 15 days old, so actively accessed uploads can remain longer. Uploads made with your account are listed in your Media library with their file names, so you can search and delete them. When you delete your account, we queue the files you uploaded for deletion. Removing a generated file from your library hides it from your list; the shared file stays until it expires.
* **App authorization records:** while active. Related usage, billing, security, and dispute records may be retained under the retention periods above.
* **Support conversations:** we don't run a proprietary ticket system. Support happens on third-party channels (GitHub Issues, Discord) and email. GitHub Issues are public and retained by GitHub; Discord and email retention follows those platforms' own policies. Don't share sensitive data in public channels.
* **Account database backups:** Cloudflare D1 keeps an encrypted recovery history so we can restore the account database after an error or data loss. For up to 30 days after we remove a record, a recovery copy can still contain it. Examples include your name, email address, sign-in credentials and credit balance.
* **Other backups:** Other services we use may keep temporary recovery copies on their own schedules. The 30-day recovery window above applies only to our account database. See the separate entries above for uploaded files, generated content and API usage.

**Account deletion:** Open [Account settings](https://enter.pollinations.ai/account), select **Delete account**, then type **DELETE** and confirm. If you cannot sign in, contact **hello@pollinations.ai**. Access to your Pollinations account ends immediately. Deleting it does not delete your Google or GitHub account. Personal data is deleted or de-identified from active systems within 30 days except for the reward-protection, billing, usage, fraud-prevention, and legal records described above. Signing up again with the same GitHub or Google account does not restore your balance or reward history. You cannot earn the same one-time rewards again.

## 11) Your Rights (GDPR)

Access, correction, deletion, restriction, portability, objection to legitimate-interest processing, and withdrawal of consent where applicable.

You can complain to your local authority or the Estonian Data Protection Inspectorate (AKI). **Contact:** hello@pollinations.ai.

## 12) Security

We protect personal data with appropriate technical and organisational measures.

## 13) Children

Services are for users 16+. If under-16 data was provided, contact us for removal.

## 14) Automated Decision-Making

No decisions producing legal or similarly significant effects. Rate-limiting, abuse prevention, key-budget checks, app authorization checks, balance checks, and fraud controls may be automated.

## 15) Changes

We may update this policy; we'll post the new date and, for material changes, give reasonable in-app or email notice.

## 16) Polli Discord Bot

**Effective date: 2026-09-04**

Polli is the Pollinations.ai Discord bot and related assistant service operated by **Myceli.AI OÜ**. This section supplements the rest of this Privacy Policy.

### Information Polli Processes

Depending on the feature used, Polli may process:

- Discord user, server, channel, thread, message, and role identifiers, including usernames, display names, permissions, and role membership.
- Messages directed to Polli, recent conversation context, and Discord content retrieved when a user requests a search.
- Attachments, images, videos, links, embeds, and related metadata.
- Public GitHub profiles, repositories, issues, pull requests, comments, projects, and records of requested GitHub actions.
- GitHub issue subscriptions, including Discord user, channel, and server IDs; issue numbers; notification state; and timestamps. These records remain until the user unsubscribes.
- API prompts, conversation history, model parameters, authorization results, and technical request metadata.
- Limited operational data such as timestamps, request status, errors, latency, tool activity, and rate-limit events.

Do not send Polli passwords, tokens, API keys, or unnecessary sensitive information.

### Use and Access Controls

We use this information to respond, maintain relevant context, perform requested searches and authorized GitHub actions, process attachments, enforce permissions, prevent abuse, and troubleshoot the service.

Discord search availability and results depend on the identity and permission context available to Polli, the bot's permissions, server configuration, and Discord indexing. Public API callers have no Discord member identity, so Discord search through that interface may be unavailable.

### Providers and Retention

Requests may be processed by Discord, GitHub, Pollinations.ai, model providers routed through Pollinations.ai, infrastructure providers needed to operate Polli, and web-content services such as Jina AI and FxTwitter when a user asks Polli to read a URL. Their terms and privacy policies may also apply.

Polli holds active conversation context temporarily in memory. Issue-subscription records remain until the user unsubscribes. Limited logs and caches follow the retention periods described elsewhere in this Policy. Discord messages, GitHub content, and attachments remain subject to those platforms' retention, deletion, and visibility controls.

### Rights and Contact

The rights and safeguards described elsewhere in this Policy apply to Polli. Some requests must be handled by Discord, GitHub, or a server administrator because they control the original content. For privacy or data requests, contact **hello@pollinations.ai**.

---

**Data Controller:**\
Myceli.AI OÜ\
Registry code: 17186693\
VAT number: EE102877908\
Registered address: Harju maakond, Tallinn, Kesklinna linnaosa, Tornimäe tn 5, 10145, Estonia\
Email: hello@pollinations.ai
