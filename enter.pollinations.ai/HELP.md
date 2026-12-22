# Help

## Start Here {#start-here}

### Where should I start? {#where-should-i-start #play}
<!-- search: play, first image, get started, beginner, getting started -->

1. Open [Play](https://pollinations.ai/play) and select **Connect**. Your first API key adds **$0.25** to your Quest balance automatically.
2. Pick an image model with the sprout icon.
3. Try “a tiny greenhouse on the moon” and select **Generate**.

### Is Pollinations free? {#can-i-try-it-without-a-credit-card #can-i-try-pollinations-without-a-credit-card}
<!-- search: free models, credit card, no card, free tier, trial -->

You can start without a credit card. Earn credit through [Quests](/quests) or look for the **Free** badge in [Models](/models).

Free models have [usage limits](#what-limits-apply-to-free-models) and still require a positive eligible balance.

### How do I earn more credit? {#what-is-a-quest #how-do-quests-work}
<!-- search: free credits, get free credits, earn credits, rewards, quest, quests -->

Open [Quests](/quests) to see what you can earn. Try a task in **Setup**, then select **Claim** to collect your reward.

You can also [invite friends](#invite-friends) or [contribute on GitHub](#how-can-i-contribute-or-follow-what-changes).

### Who pays when I connect to an app? {#who-pays-when-i-connect-to-an-app}
<!-- search: who pays, app charges, connect, connect wallet -->

You pay from your Pollinations balance. Check the models, budget, expiry and any developer fee before you approve.

A request can finish above its estimate. You can [change or revoke access](/keys) at any time.

### How do I start building an app? {#where-do-i-start-building-my-own-app #can-i-use-the-openai-or-anthropic-sdk-i-already-have}
<!-- search: quick start, first request, python, openai, anthropic, sdk, curl -->

Create a [secret key](/keys) and keep it on your server. Follow the [API quick start](https://gen.pollinations.ai/docs/tag/quick-start) to send your first request.

Already using the OpenAI or Anthropic SDK? See the [text examples](https://gen.pollinations.ai/docs/tag/text).

### What is Pollinations? {#what-is-pollinations #is-it-open-source #who-is-behind-pollinations}
<!-- search: about, company, operator, open source, who runs pollinations, who is behind pollinations -->

Pollinations lets you try AI models in [Play](https://pollinations.ai/play) or use them in your own app. You also get sandboxes, site hosting, file storage, user sign-in and payments.

[Myceli.AI OÜ](https://pollinations.ai/terms) runs the service. The code is [open source](https://github.com/pollinations/pollinations).

## Troubleshooting {#something-went-wrong}

### Why was my request refused? {#why-was-my-request-refused-when-i-still-have-credit}
<!-- search: 402, insufficient balance, insufficient funds, out of credits, payment required, still have credit -->

One eligible balance must cover the entire estimate. Check [Credits](/pollen), then check the key’s remaining budget and balance restrictions in [Keys](/keys).

A Quest-only key can’t use Paid credit. A paid-only model can’t use Quest credit.

If your Quest balance is locked, make your first purchase or [ask support to review your account](mailto:hello@pollinations.ai).

### Why is my request slow or failing? {#why-did-my-request-fail-or-run-slowly #how-do-i-run-a-long-generation-without-keeping-the-connection-open}
<!-- search: errors, timeout, 401, 403, 500, 502, 503, jobs, async, stuck, failed -->

Check the [model monitor](https://model-monitor.pollinations.ai) for delays. If you got an error code, [look it up](https://gen.pollinations.ai/docs/tag/errors) before retrying.

For longer generations, [background jobs](https://gen.pollinations.ai/docs/tag/jobs) let you check progress later.

### Why did I hit a rate limit? {#are-there-rate-limits-and-where-do-i-see-them #what-limits-apply-to-free-models}
<!-- search: rate limit, free model limits, 429, too many requests, rpm, quota, concurrent requests -->

- **Free models** (except agents) share 20 requests per minute and 2,000 per rolling 24 hours across all your keys.
- **Billable requests** are limited to five at a time until you make a top-up of $2 or more.

Some models have lower limits. For a 429 error, wait as long as `Retry-After` suggests before trying again.

### Why did I get the same result twice? {#why-did-i-get-the-same-result-twice #am-i-charged-again-when-i-repeat-a-request}
<!-- search: cache, cached, caching, duplicate, retry, charged twice for a request, same image, seed -->

Repeating a request can return a saved result, even for a completed stream. You don’t pay again for a saved generation.

If there’s no saved result, a retry can start a new generation and cost more. Change the prompt or seed when you want a different result.

### Why is my balance negative? {#why-did-my-balance-go-below-zero}
<!-- search: debt, overdraft, negative credit, over budget -->

A request starts with an estimate. If the final charge is higher, it can take the balance below zero or exceed your key’s budget.

Check [Activity](/activity) for the charge. A [top-up](/pollen) adds Paid credit only.

### I paid. Where is my credit? {#payment-missing}
<!-- search: missing payment, paid but no credits, payment missing, billing, purchase failed, top up missing -->

Check that you’re signed in to the account you used at checkout. Look for the purchase in [Credits](/pollen#billing).

If you were charged and the credit is missing, email [billing@pollinations.ai](mailto:billing@pollinations.ai) with your order ID and account email.

### Why was my request blocked? {#what-am-i-not-allowed-to-generate-and-why-was-i-blocked-or-suspended}
<!-- search: nsfw, adult, banned, moderation, suspended, content filter, unsafe, safety, appeal -->

A safety check or usage rule may have blocked the request. The [Terms](https://pollinations.ai/terms) prohibit illegal content, sexually explicit material intended for sexual gratification and nonconsensual deepfakes.

If you think there’s a mistake, email [hello@pollinations.ai](mailto:hello@pollinations.ai) with the error message.

### Is a model down? {#what-happens-when-a-model-is-down-and-can-i-choose-my-own-backups}
<!-- search: status, outage, fallback, backup, model offline, deprecated, unavailable -->

Check the [model monitor](https://model-monitor.pollinations.ai) for recent failures. If a model is down or retired, try another in [Models](/models) or [configure a fallback](https://gen.pollinations.ai/docs/tag/errors).

### Where can I get help? {#where-do-i-get-help #where-can-i-get-help}
<!-- search: contact, support, email, discord, polli, help -->

Ask the community or mention **Polli** on [Discord](https://discord.gg/k9F7SyTgqn). For account questions, email [hello@pollinations.ai](mailto:hello@pollinations.ai). For payments, use [billing@pollinations.ai](mailto:billing@pollinations.ai).

Keep keys and personal information out of public messages.

## Create {#what-can-i-make}

### What can I create without coding? {#what-can-i-make-without-coding #what-can-i-create-with-pollen #app-gallery #polli}
<!-- search: no code, gallery, apps, chat, open webui -->

Use [Play](https://pollinations.ai/play) to make images, videos and audio or ask a decision model to choose between options. Talk to a model in [Chat](https://openwebui.pollinations.app), or try a [community app](https://pollinations.ai/apps).

### What can I generate with the API? {#text-and-chat #images #video #audio #realtime #embeddings #3d}
<!-- search: text, image, video, audio, tts, speech, music, transcribe, transcription, realtime, embeddings, 3d, svg -->

Choose a task to see examples and supported models.

- Write or chat with [text models](https://gen.pollinations.ai/docs/tag/text).
- Create or edit [images](https://gen.pollinations.ai/docs/tag/image), including SVG with supported models.
- Make [videos](https://gen.pollinations.ai/docs/tag/video) or generate [3D objects](https://gen.pollinations.ai/docs/tag/3d).
- Make music, read text aloud or transcribe [audio](https://gen.pollinations.ai/docs/tag/audio).
- Have a [live voice conversation](https://gen.pollinations.ai/docs/tag/realtime).
- Find similar content with [embeddings](https://gen.pollinations.ai/docs/tag/embeddings).

### How do I choose a model? {#which-models-are-available-and-how-do-i-choose-one #what-does-paid-only-mean-on-a-model}
<!-- search: paid only, sprout, badge, model list, model catalog, choose model, watermark -->

In [Models](/models), filter by what you want to make, then compare price and speed. Output formats and watermarks vary by model.

- **Sprout** — accepts Quest or Paid credit.
- **Card** — requires Paid credit.
- **Free** — the model charges nothing for generation. Safety checks you turn on still cost extra.

### Which tools can I use to build my app? {#is-it-an-app-builder-or-a-coding-tool #is-pollinations-a-coding-tool-or-app-builder #sites #sdk-cli-and-mcp-server #coding-harnesses}
<!-- search: developer tools, command line, cli, mcp, coding harnesses, sites, hosting, domain, app builder -->

Build locally or run your project on Pollinations.

- Run commands with the [CLI](https://gen.pollinations.ai/docs/tag/cli) or connect a [coding assistant](https://gen.pollinations.ai/docs/tag/coding-harnesses).
- Give an assistant access to [MCP tools](https://gen.pollinations.ai/docs/tag/mcp-servers).
- Publish a static site for free with [Sites](https://gen.pollinations.ai/docs/tag/sites).
- Run code in a [sandbox](#sandboxes).

## Credits & Quests {#credits-and-quests}

### How do Quest and Paid balances work? {#how-do-i-pay #what-are-quest-and-paid-balances #how-does-my-pollen-wallet-work #how-do-i-add-or-earn-credit #how-do-i-get-pollen #which-balance-is-spent-first}
<!-- search: pollen, balance, wallet, quest balance, paid balance, add credit, transfer -->

Quests add **Quest credit**. Top-ups add **Paid credit**. See both in [Credits](/pollen).

For most models, Quest credit pays first if it covers the amount set aside when the request starts. Otherwise, Paid credit covers the whole charge. One charge can’t be split between balances. Safety checks and generation are separate charges, so each can come from a different balance.

### How much does a request cost? {#how-much-does-a-generation-cost #what-is-pollen}
<!-- search: prices, pricing, price, rates, cost, fees, safety fee, image cost, video cost -->

Check [Models](/models) for rates per token, image or second. Connected apps may add a developer fee.

Safety checks cost extra, on top of the model price, from $0.10 per million characters checked. You pay whether you turn them on with `safe` or the model requires them, even when a check blocks the prompt. See the **Safety** tab in [Models](/models?category=safety) and the [safety docs](https://gen.pollinations.ai/docs/tag/safety).

### Where can I see what I spent? {#where-can-i-see-what-i-spent}
<!-- search: charges, spending, usage, billing history, unexpected charge, transactions -->

Open [Activity](/activity) to review charges. Filter by model or API key to see what used your credit.

### How do I claim a Quest reward? {#why-did-a-quest-change-pause-or-disappear #how-do-contribution-quests-on-github-work}
<!-- search: claim, quest rewards, missing quest, contribution quest -->

Select **Claim** beside a completed task in [Quests](/quests). Your first API key reward arrives automatically.

Tasks can change or close. For a [GitHub Quest](https://github.com/pollinations/pollinations/blob/main/CONTRIBUTING.md), the contributor whose solution gets merged can claim the reward.

### Where do I enter a code? {#redeem-code}
<!-- search: promo, coupon, voucher, redeem, event codes, promo code -->

Open [Quests](/quests), choose **Community**, then enter your code under **Event codes** and select **Claim**. You can claim once per event with a linked GitHub account.

### How do I invite a friend? {#invite-friends}
<!-- search: referral, referral link, invite link, referrals -->

Link GitHub, then copy your link from **Invite friends** in the **Community** tab of [Quests](/quests).

You can claim **$2 in Quest credit** once per eligible new friend after their top-ups total more than $2.

### How do I link GitHub or Discord? {#link-accounts}
<!-- search: connect discord, link github, community accounts -->

Open **Community** in [Settings](/account) and select **Connect GitHub** or **Connect Discord**. Choose your GitHub account carefully. It stays linked.

### Does my credit expire? {#does-my-balance-expire-and-can-i-transfer-it}
<!-- search: expiry, expiration, inactive, inactivity -->

Both balances expire after 12 consecutive months of inactivity. Signing in, making an API request or topping up restarts the clock. See the [Terms](https://pollinations.ai/terms).

## Payments & Refunds {#payments-and-refunds}

### How do I top up? {#how-do-i-top-up-and-is-there-a-subscription}
<!-- search: buy credit, buy credits, subscription, cancel subscription, pack, add money, recharge -->

Top-ups are one-time purchases. There’s no subscription to cancel. Choose an amount in [Credits](/pollen) and review the fees and tax before paying.

To stop automatic purchases, [turn off auto top-up](#how-does-auto-top-up-work).

### Which payment methods can I use? {#which-payment-methods-can-i-use #what-payment-options-are-available #how-are-my-payment-details-handled}
<!-- search: card details, stripe, billing, crypto, payment options, change card -->

Stripe Checkout shows the payment methods available to you, including crypto where supported. Stripe handles card details. Pollinations doesn’t store your full card number.

To manage saved payment methods, open [Billing](/pollen#billing) and select **Edit on Stripe**.

### How does auto top-up work? {#how-does-auto-top-up-work}
<!-- search: automatic top up, auto recharge, auto refill, cancel auto top-up, stop automatic payments -->

Choose an amount and enable **Auto top-up** in [Credits](/pollen). When a charge leaves your Paid balance at $5 or less, Stripe charges your default saved card for that amount.

Turn off **Auto top-up** in Credits to stop automatic purchases.

### How do I stop low-balance emails? {#low-balance-emails}
<!-- search: unsubscribe, notifications, low balance alerts -->

Select **Unsubscribe** in a low-balance email and confirm on the next page.

### Where can I find my receipts? {#where-are-my-receipts-and-do-you-charge-vat}
<!-- search: invoice, invoices, taxes, vat, receipts -->

Open [Billing](/pollen#billing) and select **Edit on Stripe** to find past invoices. Checkout shows any tax due. For business purchases, enter your VAT ID at checkout.

### Can I get a refund? {#can-i-get-a-refund}
<!-- search: refunds, double charge, duplicate payment, unauthorized payment, charged twice, charged twice for top up -->

Top-ups are usually final. For a duplicate, unauthorized or missing payment, email [billing@pollinations.ai](mailto:billing@pollinations.ai) with the order ID, account email and a short description.

See the [refund policy](https://pollinations.ai/refunds) and [Terms](https://pollinations.ai/terms) for exceptions and your rights.

## Keys & Apps {#keys-and-connected-apps}

### How do I sign in safely? {#how-do-i-sign-in-and-how-do-i-keep-my-account-safe}
<!-- search: login, log in, sign in, password, 2fa, two factor, minimum age, how old -->

Sign in with GitHub or Google. Enable two-factor authentication on that account to protect your sign-in. You must be at least 16 to use Pollinations.

### Which API key should I use? {#which-key-should-i-use #which-api-key-should-i-use #can-i-get-a-key-without-an-account}
<!-- search: api key, api keys, secret key, app key, pk, sk, prepaid, x402 -->

- **Secret Key** (`sk_`) pays for requests. Keep your personal key on your server.
- **App Key** (`pk_`) identifies your app. It’s safe to publish and can’t authorize requests on its own.

Create keys in [Keys](/keys). For prepaid access without an account, see [x402 keys](https://gen.pollinations.ai/docs/tag/x402-prepaid-keys).

### How do I limit an API key? {#can-i-limit-what-a-key-can-spend-or-do}
<!-- search: budget, spending limit, key permissions, expiration date, edit key -->

In [Keys](/keys), edit the secret key to set its budget, expiry, allowed models and permissions.

The budget is checked against the estimate before a request starts. The final charge can exceed it.

### What if my key leaks? {#my-key-leaked-what-do-i-do}
<!-- search: rotate, key rotation, my key leaked, compromised, stolen key, replace key -->

In [Keys](/keys), select **Rotate secret key** on the active key and confirm. Copy the replacement immediately and update every app or script that uses it.

Rotation preserves the key’s settings and history. Check [Activity](/activity) for unexpected charges.

### What can an app access? {#what-can-an-app-i-authorized-see-about-me #what-does-the-user-see-and-approve-and-how-do-they-revoke-it}
<!-- search: permissions, consent, data sharing, app privacy, scopes -->

The app sees what you send it, its own usage and budget, and your linked GitHub username and picture. Review requests for extra access, such as your email or account usage.

Only a device flow or a local app on your computer can ask to manage keys. You must explicitly allow it.

### How do I stop an app from spending my credit? {#revoke-access}
<!-- search: revoke, cancel app, remove app, delete key, revoke app -->

Open [Keys](/keys) and find the secret key for the app. Choose **Delete secret key** to revoke access, or edit the key to change what it can do.

### How do I disconnect a service? {#connected-apps}
<!-- search: connected apps, connectors, disconnect app, integrations -->

Open [Settings](/account#connectors), find the service under **Connected apps** and select **Disconnect**. To stop an app spending your credit, [revoke its key](#revoke-access).

## Build & Earn {#build-publish-and-earn}

### How much does a sandbox cost? {#sandboxes}
<!-- search: sandbox, sandbox price, sandbox pricing, pause, ssh, vs code, linux, webhook -->

A sandbox is a Linux computer in the cloud. You prepay for runtime. Compare hourly rates by template in [Sandboxes](/sandboxes).

[Pause your sandbox](https://gen.pollinations.ai/docs/tag/sandboxes) to stop new charges and keep your files. Unused prepaid time isn’t refunded.

### How do I let users pay for their requests? {#pollinations-pay #what-is-pollinations-pay #which-sign-in-flow-do-i-use-web-or-device}
<!-- search: pollinations pay, byop, connect, oauth, device flow, app payments, client id -->

Add [Pollinations Pay](https://gen.pollinations.ai/docs/tag/pollinations-pay). Users sign in, approve access and pay for requests from their own balance.

An [App Key](/keys?tab=app) is optional. It shows your app’s name, tracks usage and lets you enable developer earnings.

### How do I list my app? {#how-do-i-get-my-app-listed}
<!-- search: submit app, publish app, app gallery, app submission -->

Use the [app submission form](https://github.com/pollinations/pollinations/issues/new?template=app-submission.yml) and include a screenshot. We recommend 16:9.

Add the **Made with Pollinations** badge to your README. If you don’t have a repository, show the badge or a visible link to [pollinations.ai](https://pollinations.ai) on the app page.

### How do I publish an agent? {#agents #can-i-build-my-own-agent #how-do-i-publish-an-agent-or-a-model-and-what-is-publisher-access}
<!-- search: create agent, prompt agent, code agent, build a bot -->

Link GitHub and open [My listings](/my-models). Create a [prompt or code agent](https://gen.pollinations.ai/docs/tag/publish-an-agent), then try it using its model ID.

The caller pays for the models and tools your agent uses. You need [publisher access](https://github.com/pollinations/pollinations/issues/new?template=community-model-allowlist.yml) to make it public.

### How do I publish a model? {#community-models #can-i-bring-my-own-model}
<!-- search: bring my own model, community models, register endpoint, publisher access -->

Link GitHub and [register your endpoint](https://gen.pollinations.ai/docs/tag/publish-a-model) in [My listings](/my-models). Test it privately, then [request publisher access](https://github.com/pollinations/pollinations/issues/new?template=community-model-allowlist.yml) to make it public.

### Why did my model disappear? {#what-happens-if-my-models-endpoint-goes-down}
<!-- search: unlisted, delisted, hidden, model health, endpoint down -->

Repeated failures can hide a model from search until it recovers. A public endpoint that keeps failing can also become private.

Check its status in [My listings](/my-models), fix the endpoint and test a request. See the [publishing guide](https://gen.pollinations.ai/docs/tag/publish-a-model).

### How much can I earn? {#how-do-i-earn-from-my-app-or-from-a-model-i-publish}
<!-- search: developer earnings, markup, commission, revenue, fee, profit -->

- **App** — Enable earnings on your App Key. A $1 model request costs the user $1.25 and earns you $0.25.
- **Model** — Earn 75% of eligible generation spending by others on your priced public model.

Safety fees earn nothing. Your own usage earns nothing. When your own endpoint serves your request, Pollinations doesn’t charge you for generation, but safety checks you require still cost you.

### Can I withdraw my earnings? {#when-are-earnings-credited-and-can-i-withdraw-them}
<!-- search: payout, payout date, cash, transfer, withdraw money -->

Earnings are credit you can spend on Pollinations. They can’t be transferred or cashed out.

Earnings go to the same balance type the user paid from. Track them in [Activity](/activity?tab=earnings).

### How do I contribute to Pollinations? {#how-can-i-contribute-or-follow-what-changes}
<!-- search: repository, news, changelog, community, pull request -->

Find an open issue or Quest on [GitHub](https://github.com/pollinations/pollinations) and follow the [contributor guide](https://github.com/pollinations/pollinations/blob/main/CONTRIBUTING.md).

Follow [News](/news) for updates and the changelog.

## Privacy & Safety {#privacy-and-safety}

### Who can see my files? {#who-can-see-what-i-upload-or-generate #who-can-see-my-uploaded-files}
<!-- search: uploaded files, media privacy, public link, private files, who can see my files -->

Anyone with a file link can open it. Your [Media](/media) list is private. Tagging an upload publishes it in that tag’s public gallery.

Avoid uploading sensitive material. A model provider can also receive files you include in requests.

### How long are my files kept? {#how-long-are-my-files-kept #media-storage}
<!-- search: expiration, storage, media storage, retention, extend file, downloads -->

Files last 30 days from upload, generation or renewal. Opening a file during its last 15 days can renew it. You can also select **Extend** in [Media](/media) during that time.

Download anything you want to keep. See [media storage](https://gen.pollinations.ai/docs/tag/media-storage).

### How do I delete a file? {#why-cant-i-delete-a-generated-file}
<!-- search: delete file, delete image, delete upload, remove generated file, remove photo -->

You can delete uploads in [Media](/media). Generated files are shared.

Removing a generated file hides it from your library. Its link still works until the file expires because identical requests can return the same file.

### What data does Pollinations keep? {#what-data-do-you-collect-about-me #do-you-store-my-prompts-and-what-i-generate #how-is-my-data-protected}
<!-- search: privacy, gdpr, prompts, logs, backups, history, personal data -->

Pollinations keeps account, billing and usage records. The service processes prompts to generate results and can temporarily store responses. Image metadata can include details from your prompt.

Account database recovery copies last up to 30 days. See [retention periods](https://pollinations.ai/privacy) for each type of data.

### Who processes my requests? {#which-providers-receive-my-requests-and-where-are-they-processed}
<!-- search: providers, subprocessors, europe, eea, data location, data residency -->

Your chosen model, tools and any backup providers determine who receives your request. Processing can take place outside the European Economic Area.

Check the [provider list](https://pollinations.ai/subprocessors) and the operator’s policy for any community model you use.

### Is my content used for training? {#is-my-content-used-to-train-models}
<!-- search: training, train on my data, opt out -->

Pollinations requires your explicit consent to train models on your prompts or results. [Service providers](https://pollinations.ai/subprocessors) and community model operators may have different rules. Review them before sharing sensitive data.

### Can I use the images I generate? {#who-owns-what-i-generate #can-i-use-it-in-a-commercial-product}
<!-- search: copyright, license, licence, ownership, own images, sell, commercial use, rights, use my results commercially -->

Before publishing or selling a generated image, check the model’s license and your rights to the source material. Under our [Terms](https://pollinations.ai/terms), you keep your rights to what you submit.

### How do I delete my account? {#how-do-i-delete-my-account-and-my-data}
<!-- search: delete account, close account, erase account -->

In [Settings](/account), choose **Delete account** and type **DELETE** to confirm. Access ends immediately and you lose your remaining credit.

Pollinations deletes or de-identifies account data in active systems within 30 days. Exceptions include billing, usage, reward protection, fraud prevention and legal records. See the [Privacy Policy](https://pollinations.ai/privacy).

### How do I report a security issue? {#how-do-i-report-a-security-problem}
<!-- search: security, vulnerability, bug bounty, report exploit -->

Use [GitHub’s private reporting form](https://github.com/pollinations/pollinations/security/advisories/new). Include what happened, how to reproduce it and the potential impact. Leave out credentials and personal data. See the [security policy](https://github.com/pollinations/pollinations/blob/main/SECURITY.md).
