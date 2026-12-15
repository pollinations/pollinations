# Pollinations Help

Pollinations is a platform for building AI apps. One account gives you models for text, images, video, audio and 3D, plus sandboxes, site hosting, file storage, user sign-in and payments.

Search for an answer or browse the topics below.

## About

### What is Pollinations?

Pollinations is a platform for building AI apps. With one account and one key, your app can generate text, images, video, audio and 3D from many models, and use sandboxes, site hosting and file storage.

For example, a story app can write a chapter with a text model, illustrate it with an image model and read it aloud with a speech model, all with the same key. You build and host your app. Pollinations provides the models, the sign-in for your users and the billing. Start with the [quick start](https://gen.pollinations.ai/docs/tag/quick-start).

### Is it an app builder or a coding tool? {#is-it-an-app-builder-or-a-coding-tool #is-pollinations-a-coding-tool-or-app-builder}

No. Pollinations does not write your app for you. It gives your app the things it needs to run: models, user sign-in, payments, hosting and storage.

You can connect your own coding assistant to Pollinations models. See [Coding harnesses](#coding-harnesses).

### Is it open source?

Yes. The code is public on [GitHub](https://github.com/pollinations/pollinations) under the MIT licence. The hosted service at pollinations.ai is run on top of that code and is covered by the [Terms](https://pollinations.ai/terms).

### What can I make without coding? {#what-can-i-make-without-coding #what-can-i-create-with-pollen}

You can chat with text models and make images, video and audio in your browser without writing code.

- **[Chat](https://openwebui.pollinations.app):** talk to text models and agents.
- **[Play](https://pollinations.ai/play):** make images, video and audio.
- **[App gallery](https://pollinations.ai/apps):** try apps other people built.

Pollinations is built first for developers who want AI in their app without managing many providers and bills. You must be 16 or older to use the service.

### Who pays when I connect to an app? {#who-pays-when-i-connect-to-an-app}

When you connect your Pollinations account to an app, its approved requests use your balance.

Before you agree, you see how much the app may spend, for how long, on which models and what it may read. Some apps add a developer fee, which is shown on the same screen. You can change or remove the app's access at any time in [Keys](https://enter.pollinations.ai/keys).

The app is made by someone else. Pollinations provides the models behind it and the sign-in. What the app does with your prompts is covered by the app's own privacy policy.

### Can I use it in a commercial product?

Yes. You can build and sell a product that uses Pollinations.

Two things to check first. Each model has its own licence, and some limit commercial use. And the [Terms](https://pollinations.ai/terms) list what is not allowed, for example sexually explicit content.

### Who is behind Pollinations?

Pollinations is operated by Myceli.AI OÜ, a company registered in Estonia. Its details are in the [Terms](https://pollinations.ai/terms).

### How can I contribute or follow what changes?

- **Follow:** the [News](https://enter.pollinations.ai/news) page lists updates and the changelog.
- **Contribute:** pick an open issue or a contribution Quest on [GitHub](https://github.com/pollinations/pollinations) and open a pull request. The [contributor guide](https://github.com/pollinations/pollinations/blob/main/CONTRIBUTING.md) explains how.
- **Talk:** join the community on [Discord](https://discord.gg/k9F7SyTgqn).

## Try and generate

### Text and chat

**What:** chat with text models and agents in your browser, or generate text from your own code. Models cover reasoning, vision, tool calls, structured output, web search and decisions between options.

**Cost:** usually per token. Each model shows its rate.

**Start:** to chat, open [Chat](https://openwebui.pollinations.app) or pick a text model in the [model catalog](https://enter.pollinations.ai/models). Chat runs in Open WebUI and signs in with your Pollinations account. To build, read the [text docs](https://gen.pollinations.ai/docs/tag/text).

### Play

**What:** a page to make images, video and audio in your browser, and to ask a decision model to choose between options. No code needed.

**Cost:** it uses your own balance at the normal model rates.

**Start:** open [Play](https://pollinations.ai/play). To chat with a text model, see [Text and chat](#text-and-chat).

### App gallery

**What:** a public list of apps the community built on Pollinations.

**Cost:** browsing is free. Each app says how it charges.

**Start:** open the [app gallery](https://pollinations.ai/apps). To add yours, see [How do I get my app listed?](#how-do-i-get-my-app-listed)

### Images

**What:** create images from a prompt and edit existing images.

**Cost:** usually per image. Each model shows its rate.

**Start:** the [image docs](https://gen.pollinations.ai/docs/tag/image), or try it in [Play](https://pollinations.ai/play).

### Video

**What:** create video from a prompt or from an image.

**Cost:** usually per second of video. Each model shows its rate.

**Start:** the [video docs](https://gen.pollinations.ai/docs/tag/video). Long videos work best as a background job.

### Audio

**What:** speech from text, transcription of speech, and music.

**Cost:** depends on the model. Each model shows its rate.

**Start:** the [audio docs](https://gen.pollinations.ai/docs/tag/audio).

### Realtime

**What:** live voice conversations and live transcription over one open connection. It follows the OpenAI Realtime API.

**Cost:** depends on the model. Some realtime models use your paid balance only, and the catalog marks them.

**Start:** the [Realtime docs](https://gen.pollinations.ai/docs/tag/realtime).

### Embeddings

**What:** turn content into vectors, for example to find items with a similar meaning. Every model takes text, and some also take images, audio or video.

**Cost:** depends on the model. Each model shows its rate.

**Start:** the [Embeddings docs](https://gen.pollinations.ai/docs/tag/embeddings).

### 3D

**What:** create a 3D model from a prompt or from an image. Some models need an image.

**Cost:** depends on the model. All current 3D models use your paid balance only.

**Start:** the [3D docs](https://gen.pollinations.ai/docs/tag/3d).

## Build and run

### Sandboxes

**What:** a cloud Linux machine for you or your agents. Open it over SSH or in VS Code, install software and run processes. This feature is in alpha.

**Cost:** prepaid, charged per second of CPU and memory while it runs. A paused sandbox costs nothing. You can run up to 8 at once.

**Start:** the [Sandboxes](https://enter.pollinations.ai/sandboxes) page, or `polli sandbox create`.

### Sites

**What:** free hosting for a static site at `<name>.pollinations.app`.

**Cost:** free. Each account can have 5 sites of up to 200 MB each.

**Start:** run `polli sites deploy ./dist --name my-app`. See the [Sites docs](https://gen.pollinations.ai/docs/tag/sites).

### Media storage

**What:** upload an image, audio or video file and get a link back. A file can be up to 400 MiB, or 25 MiB when sent as base64 JSON. Files you generate are stored the same way. Your [Media](https://enter.pollinations.ai/media) page lists both, and only you can see that list.

**Cost:** there is currently no separate upload or storage fee. You need a secret key to upload.

**Good to know:** anyone with a media link can open it. Adding a tag puts an upload in that tag's public gallery. Files expire 30 days after upload or their latest refresh, and you can extend an eligible file. Download anything you want to keep.

**Start:** the [Media storage docs](https://gen.pollinations.ai/docs/tag/media-storage).

### Agents {#agents #can-i-build-my-own-agent}

**What:** a model with your own instructions, saved under one name. A prompt agent is instructions, a base model and optional tools. A code agent runs from a public GitHub repository. You call either like any other model.

**Cost:** the agent itself has no price. The caller pays for the models and tools it uses.

**Start:** link GitHub, then create one in [My listings](https://enter.pollinations.ai/my-models). See [Publish an agent](https://gen.pollinations.ai/docs/tag/publish-an-agent).

### Community models {#community-models #can-i-bring-my-own-model}

**What:** connect a model endpoint that you run and call it through Pollinations. It works for text, images, video, transcription, speech and embeddings.

**Cost:** a private model is free to list. A public model can have a price, and you earn 75% of what people spend on it.

**Start:** link GitHub, then register it in [My listings](https://enter.pollinations.ai/my-models). See [Publish a model](https://gen.pollinations.ai/docs/tag/publish-a-model).

### Pollinations Pay {#pollinations-pay #what-is-pollinations-pay}

**What:** your users sign in with Pollinations and pay for their own requests from their own balance. You do not pay for their usage and you do not handle payments.

**Cost:** free to add. You can turn on developer earnings, which adds 25% to your users' requests and credits it to you.

**Start:** the [Pollinations Pay guide](https://gen.pollinations.ai/docs/tag/pollinations-pay).

### SDK, CLI and MCP server

**What:** three ways to call the platform.

- **SDK:** `@pollinations/sdk` for JavaScript, with React hooks.
- **CLI:** `@pollinations/cli`, the `polli` command, for the terminal and for agents.
- **MCP server:** `https://gen.pollinations.ai/mcp/pollinations`, for assistants that support MCP.

**Cost:** the tools are free. You pay for the generations you run.

**Start:** the [CLI docs](https://gen.pollinations.ai/docs/tag/cli) and the [MCP docs](https://gen.pollinations.ai/docs/tag/mcp-servers).

### Coding harnesses

**What:** use Pollinations models inside a coding assistant such as Claude Code, Codex or OpenCode. One command sets up the login, a dedicated key and the models.

**Cost:** you pay for the model usage.

**Start:** run `polli harness <name> on`. See [Coding harnesses](https://gen.pollinations.ai/docs/tag/coding-harnesses).

### Polli

**What:** the Pollinations bot on Discord. Mention it in a channel and it opens a thread and answers questions about Pollinations.

**Cost:** free to ask, with a limit per person.

**Start:** join the [Discord server](https://discord.gg/k9F7SyTgqn).

## Getting started and keys

### Where do I start building my own app? {#where-do-i-start-building-my-own-app}

1. Sign in at [enter.pollinations.ai](https://enter.pollinations.ai) with GitHub or Google.
2. Create a secret key on the [Keys](https://enter.pollinations.ai/keys) page.
3. Put the key in the `POLLINATIONS_KEY` environment variable and ask a model for a short text:

```bash
curl https://gen.pollinations.ai/v1/chat/completions \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"openai/gpt-5.4-nano","messages":[{"role":"user","content":"Say hello in five words."}]}'
```

Look for the model's reply in `choices[0].message.content`. To check your key without generating anything, send the same `Authorization` header to `GET https://gen.pollinations.ai/account/key` and look for `"valid": true`. The [quick start](https://gen.pollinations.ai/docs/tag/quick-start) continues from there.

### Can I try it without a credit card? {#can-i-try-it-without-a-credit-card #can-i-try-pollinations-without-a-credit-card}

Yes. Create an account and earn credit through [Quests](https://enter.pollinations.ai/quests). The first API key Quest is the one Quest you do not need to claim: it credits your Quest balance as soon as you qualify.

The Classic API at `text.pollinations.ai` and `image.pollinations.ai` also offers free, rate-limited text and images with no account.

### Can I use the OpenAI or Anthropic SDK I already have?

Yes. Change the base URL and use your Pollinations key.

- **OpenAI SDKs:** set the base URL to `https://gen.pollinations.ai/v1`.
- **Anthropic SDKs:** set the base URL to `https://gen.pollinations.ai`.

See [Authentication](https://gen.pollinations.ai/docs/tag/authentication) for examples.

### Which key should I use, and can it go in my website or app? {#which-key-should-i-use #which-api-key-should-i-use}

- **Your personal secret key (`sk_`):** it spends your balance. Keep it on your server. Never put it in a website, a mobile app or a public repository.
- **App Key (`pk_`):** it only identifies your app. It is safe to publish and cannot make requests by itself.

For a website or mobile app, use [Pollinations Pay](https://gen.pollinations.ai/docs/tag/pollinations-pay): each user signs in and your app receives a limited secret key for that user. That key also starts with `sk_`, but it can only spend what that user approved.

### Can I limit what a key can spend or do?

Yes. Each secret key can have:

- **A budget** in dollars. A request already running can go over it.
- **An expiry** in days.
- **Allowed models:** whole types such as image or text, or specific models.
- **Account permissions:** see your profile, see balance and usage, manage keys and listings, or run sandboxes. Generation needs none of them.

Set them on the [Keys](https://enter.pollinations.ai/keys) page.

### Can I get a key without an account?

Yes. An agent or script with a crypto wallet can buy a prepaid key with USDC on the Base network, using the x402 payment standard. No account is needed.

You choose any amount from $0.01 to $10,000 and the key's budget equals what you paid. Each payment creates a new key that is shown once. See [x402 prepaid keys](https://gen.pollinations.ai/docs/tag/x402-prepaid-keys).

## Models and limits

### Which models are available, and how do I choose one?

The [model catalog](https://enter.pollinations.ai/models) lists the models with their type, price and abilities. Your code can read the list from [`GET /v1/models`](https://gen.pollinations.ai/v1/models). A key that is limited to certain models sees only those.

Pick by what you need to make, then compare price and speed. Read the list from the API instead of copying it into your code, because models change.

### What does "paid only" mean on a model?

A paid-only model can only be paid from your paid balance. The catalog marks these models as paid only.

If you call one without enough paid balance, the request is refused with status `402` and a link to top up. A chat app may show that refusal as a chat message. Quest credit stays usable on all other models.

### What limits apply to free models?

On the [Models page](https://enter.pollinations.ai/models), the blue **Free** badge and **∞ / $1** mean requests cost nothing. A sprout means you need a positive Quest or paid balance. A card means you need a positive paid balance. Hover over or tap the badge for details.

All zero-price models except agents share **20 requests per minute** and **2,000 requests per rolling 24 hours** across your account’s API keys. Each request frees up a daily slot 24 hours later. Individual models may have lower rates.

### Are there rate limits, and where do I see them?

Yes, there are three kinds.

- **Per model:** some models allow a set number of requests per minute for each user. The model list shows it as `per_user_rpm`. An empty value means that model has no limit per user. The other limits still apply.
- **Per account:** until you buy a pack of $2 or more, you can run 5 charged requests at the same time. One purchase removes that limit for good. Requests that cost nothing are not counted. Uploads are limited to 100 files per minute.
- **Flood protection:** a high general limit on every key and IP address.

A limited request returns status `429`, usually with a `Retry-After` header that says how long to wait.

### Why did my request fail or run slowly?

The status code says why.

| Status | Meaning | What to do |
| --- | --- | --- |
| `400`, `422` | The request or its content was rejected | Fix the request |
| `401` | The key is missing or not valid | Check the key |
| `402` | Balance or key budget cannot cover it | Top up or edit the key |
| `403` | The key lacks a permission | Edit the key |
| `429` | A rate limit was reached | Wait, then retry |
| `502`, `503` | The provider failed or is busy | Retry the same request |

A slow request has no status yet, because it may still be generating. If your connection times out, send exactly the same request again.

- **Non-streaming text, embedding, image, video, 3D, audio and transcription requests:** the retry joins the generation still running, and it is billed once.
- **Streaming text and requests whose results are not stored:** the retry runs again and can be charged again.

The [model monitor](https://model-monitor.pollinations.ai) shows recent model health. See [Errors](https://gen.pollinations.ai/docs/tag/errors).

### How do I run a long generation without keeping the connection open?

Add the header `Prefer: respond-async` to a normal image, video, audio or 3D request.

- **New generation:** you get status `202` and a job ID at once.
- **Result already stored:** you get the file directly with status `200` and no job ID.

Check a job at `/v1/jobs/{id}` every few seconds and download the result when its status is `succeeded`. Checking is free. A job record is kept for 24 hours after it finishes. See [Jobs](https://gen.pollinations.ai/docs/tag/jobs).

## Caching and reliability

### Why did I get the same result twice?

Pollinations stores results. If you send exactly the same request again (same model, prompt, seed and settings), you usually get the stored result instead of a new one.

To get a new result, change the prompt or the `seed`. Images use seed `0` when you send none, so the same prompt gives the same image until you change the seed. For text, `seed: -1` always asks for a fresh answer.

### Who can see what I upload or generate? {#who-can-see-what-i-upload-or-generate #who-can-see-my-uploaded-files}

Anyone with a media link can open it. Your Media list is private. Adding a tag puts an upload in that tag's public gallery.

- **Uploads:** each one gets a random link, unless you choose your own ID. An ID you choose is easier to guess.
- **Generated files:** the link is derived from the request, so someone who sends exactly the same request can receive the same file.
- **Text answers:** they have no link.
- **Expiry:** files normally expire 30 days after upload or their latest refresh. Download anything you want to keep.

Do not put secrets or personal data in a prompt or an upload. See the [Privacy Policy](https://pollinations.ai/privacy).

### How long are my files kept?

Uploaded and generated files are kept for 30 days. Opening a file in its last 15 days can renew it. In [Media](https://enter.pollinations.ai/media) you can Extend a file for 30 more days once 15 days or less remain. Deleting your account deletes your uploads. Download anything you want to keep.

### Why can't I delete a generated file?

Generated files are shared: anyone who sends the exact same request gets the same file at the same link. Deleting it would break it for them, so you can only remove it from your library. It expires on its own. Requesting it again puts it back in your library. To get a different result, change the seed or the prompt.

### Am I charged again when I repeat a request?

Not when a completed result is served from storage. That is free.

- **Retry while the first request is still running:** an identical, non-streaming request joins that generation, and it is billed once.
- **Streaming text and requests whose results are not stored:** each one runs again and can be charged again.
- **After a failure, or after the stored result expired:** the same request starts a new generation and is charged.

### What happens when a model is down, and can I choose my own backups?

Some models have backup providers. If the first provider fails, the next one answers, and you still pay the price of the model you asked for.

You can also choose your own backups. Set `model` to up to four models of the same type, separated by commas. They are tried in order, failed attempts are free, and you pay the price of the model that answers. The `x-model-used` response header names it. Realtime accepts one model only.

## Balances and Quests

### How do I pay: what are the Quest balance and the paid balance? {#how-do-i-pay #what-are-quest-and-paid-balances #how-does-my-pollen-wallet-work #how-do-i-add-or-earn-credit #how-do-i-get-pollen}

Pollinations is prepaid. Your account holds credit in US dollars, in two balances.

- **Quest balance:** credit you earn from Quests and rewards.
- **Paid balance:** credit you buy with a top-up.

Earnings from your apps and models go to the same balance type the paying user spent from. See both balances on the [Credits](https://enter.pollinations.ai/pollen) page.

### Which balance is spent first?

The Quest balance, when it can cover the whole request. Otherwise the paid balance pays the whole request.

A request is never split across both balances. Paid-only models always use the paid balance.

### What does one image or video cost? {#how-much-does-a-generation-cost #what-is-pollen}

It depends on the model. Models charge per token, per image or per second. The [model catalog](https://enter.pollinations.ai/models) shows every rate in US dollars. An app you connect to can add a developer fee.

From 18 December, [prompt safety checks](https://gen.pollinations.ai/docs/tag/safety) cost $0.10–$0.15 per million characters checked, whether you turn them on with `safe` or a community model requires them.

### Why was my request refused when I still have credit?

One balance must cover the estimated cost by itself before a request can start. Common reasons for a refusal:

- Neither balance covers the estimate alone, even if both together would.
- The model is paid-only and your paid balance is too low.
- The key has a budget and the estimate does not fit what is left of it.
- The key is set to spend Quest balance only.
- Quest balance spending is locked on some new accounts until a first purchase or a review.
- Another request is still running and has set aside part of your balance or key budget. Wait for it to finish, then try again.

The error message says which one applies and links to the fix.

### Why did my balance go below zero?

The cost is estimated before a request starts and the real cost is charged after it ends. If the real cost is higher, for example a much longer answer than expected, the balance can go below zero.

It clears with later credit to the same balance, or with a top-up. There are no late fees.

### Where can I see what I spent?

The [Activity](https://enter.pollinations.ai/activity) page shows your spending by model or by key, per day or per month, and lets you download it as CSV. Its Earnings tab shows what your apps and models earned.

Your code can read it too: `GET /account/usage` for each request, `GET /account/usage/daily` for daily totals and `GET /account/earnings` for earnings.

### What is a Quest, and how do I claim a reward? {#what-is-a-quest #how-do-quests-work}

A Quest is a task that earns you credit. Examples: create your first key, try a model type, get a first user for your app, invite a friend, or get a pull request merged.

Open [Quests](https://enter.pollinations.ai/quests) to see the tasks, the amounts and your progress. When a Quest is complete, press **Claim** there. The reward goes to your Quest balance. Claiming only works in the dashboard.

The first API key Quest is the exception: it is claimed for you, so it has no Claim button.

### How do contribution Quests on GitHub work?

A contribution Quest is a GitHub issue with a stated reward.

1. Link your GitHub account on the [Account](https://enter.pollinations.ai/account) page.
2. Start working. You do not need to reserve the issue, and several people can submit a solution.
3. Open a pull request that links the issue.
4. If your pull request is the one selected and merged, claim the reward in [Quests](https://enter.pollinations.ai/quests).

For a Quest that asks for an app, enter the Quest number on the [app submission form](https://github.com/pollinations/pollinations/issues/new?template=app-submission.yml).

### Why did a Quest change, pause or disappear?

Quests are not permanent. Their availability, rules and amounts can change at any time, and a Quest can be paused or ended. The [Quests](https://enter.pollinations.ai/quests) page always shows what is open now.

Credit you already claimed stays in your balance, unless a reward is reversed because of abuse or a mistake.

## Payment

### Which payment methods can I use? {#which-payment-methods-can-i-use #what-payment-options-are-available}

Payments go through Stripe. The checkout shows the methods available in your country, such as cards and local payment methods, and can show the price in your currency. A crypto checkout is also available.

Pollinations never sees or stores your full card number.

### How do I top up, and is there a subscription?

Open [Credits](https://enter.pollinations.ai/pollen) and choose a pack from $2 to $100. A service fee and any tax are shown before you pay.

There is no subscription. Every top-up is a one-time purchase.

### How does auto top-up work?

When your paid balance drops to $5 or below, auto top-up buys the amount you chose, from $5 to $100, with your saved payment method. The Quest balance does not trigger it.

Turn it on or off in [Credits](https://enter.pollinations.ai/pollen). If your saved payment method stops working, auto top-up switches off and you get an email, unless you unsubscribed from account emails.

### Can I get a refund?

Usually not. Top-ups are final once the credit is added, including credit you did not use.

A refund is reviewed when the law requires it, when a charge was duplicated or not authorized, when paid credit was never added, or when a serious technical fault stopped you from using the service. Email [billing@pollinations.ai](mailto:billing@pollinations.ai) with your order ID. See the [refund policy](https://pollinations.ai/refunds).

### Where are my receipts, and do you charge VAT?

Stripe emails you an invoice for every purchase. You can also open **Edit on Stripe** in the Billing section of [Credits](https://enter.pollinations.ai/pollen) to see past invoices.

Prices are shown without tax. VAT or a similar tax is added at checkout based on your billing details. If you buy for a business, enter your VAT ID at checkout.

### Does my balance expire, and can I transfer it?

- **Expiry:** both balances expire after 12 months without any activity. Signing in, making a request or topping up restarts the 12 months.
- **Transfer:** no. Credit cannot be moved to another account.
- **Cash:** no. Credit cannot be withdrawn or exchanged for money.

## Building and earning

### Which sign-in flow do I use: web or device?

- **Website or web app:** the authorization code flow with PKCE. The `<polli-connect>` button runs it for you.
- **CLI, bot, extension or device with no browser:** the device flow. The user opens a link and enters a code.

In both cases your app receives a limited secret key for that user. See the [Pollinations Pay guide](https://gen.pollinations.ai/docs/tag/pollinations-pay).

### What does the user see and approve, and how do they revoke it?

The user sees your app's name, or its web address if the app is not registered, and chooses:

- **A budget.** The default is $5. Your link can suggest up to $10, and the user can change it.
- **An expiry.** The default is 7 days.
- **The models** your app may use.
- **Extra permissions:** their name and email, or their full balance and usage. Key management and sandboxes can be requested too, but the user has to tick those on purpose.

Without any extra permission, your app can still read its own usage, its remaining budget, and the user's linked GitHub username and picture.

The user can change or remove your app's access at any time in [Keys](https://enter.pollinations.ai/keys). Removal takes effect at once.

### How do I earn from my app or from a model I publish?

- **From an app:** turn on developer earnings on your App Key. Your users then pay 25% more, and that part is yours. A $1.00 request costs the user $1.25 and earns you $0.25.
- **From a model:** publish a community model with a price. You earn 75% of what people spend on it.

Your own usage of your own app or model earns nothing.

### When are earnings credited, and can I withdraw them?

Earnings are added to your balance after each request, in the same balance type the paying user spent from. Track them in the Earnings tab of [Activity](https://enter.pollinations.ai/activity?tab=earnings).

You can spend earnings on Pollinations usage, under the rules of the balance they land in. Earnings have no cash value and cannot be withdrawn.

### How do I get my app listed?

Fill in the [app submission form](https://github.com/pollinations/pollinations/issues/new?template=app-submission.yml). The form lists the current requirements. In short:

- A public app URL, a public repository, or both.
- A real screenshot of your app. A 16:9 image is recommended.
- Credit: the "Made with Pollinations" badge in your README. Without a repository, show the badge or a visible pollinations.ai link on the app page.
- Sign-in through Pollinations. Never ask users to paste a key.

An automatic check runs first, then a maintainer approves it. The app then appears in the [app gallery](https://pollinations.ai/apps).

### How do I publish an agent or a model, and what is publisher access?

Link GitHub, then create the agent or model in [My listings](https://enter.pollinations.ai/my-models). Its ID is `community/<your-github-username>/<name>`.

It starts private, which means only you can call it. Making it public needs publisher access while publishing is in alpha. [Request publisher access](https://github.com/pollinations/pollinations/issues/new?template=community-model-allowlist.yml) on GitHub. Publishing a model, or changing the price of a public model, takes effect after 3 hours.

### What happens if my model's endpoint goes down?

Public lists show a community model or agent only while more than 80% of its last 50 requests in the past seven days succeeded. Below that, it drops out of the lists. A model with no recent requests stays listed.

It is not removed. People can still call it by its exact ID, and it returns to the lists when it recovers. You can name up to 3 fallback models that answer when yours fails.

## Privacy and content

### What data do you collect about me?

- **Account:** your email, name and the GitHub or Google account you sign in with.
- **Keys and apps:** their settings and limits.
- **Billing:** top-ups, balances, invoices and tax details. Not your full card number.
- **Usage:** the time, model and cost of each request, your IP address and your browser or client name.
- **Quests:** your progress and rewards.

Pollinations does not sell personal data and uses no third-party advertising or analytics cookies. The [Privacy Policy](https://pollinations.ai/privacy) has the full list.

### Do you store my prompts and what I generate?

- **Prompts:** they are processed to produce your result and are not kept longer than the service needs. A stored result can carry data derived from its prompt.
- **Results:** they are stored temporarily, typically for up to 30 days. Anyone with a media link can open it. See [Who can see what I upload or generate?](#who-can-see-what-i-upload-or-generate)
- **Chat:** conversations you have in Chat (Open WebUI) are saved in your chat history. This is separate from the temporary storage of API results.
- **Your Media page:** it lists the files you generated or uploaded. It does not record your prompt.
- **Usage records:** the time, model and cost of each request are kept for about 24 months.

### Is my content used to train models?

Pollinations does not use your prompts or results to train models unless you opt in, but the independent providers behind community models set their own rules.

One listed provider may log requests and use them for training, and the [provider list](https://pollinations.ai/subprocessors) says which one. Check a provider before sending sensitive content.

### Which providers receive my requests, and where are they processed?

The model you choose decides which provider receives your request. If that provider fails, a backup provider can receive it. The [provider list](https://pollinations.ai/subprocessors) names the providers Pollinations uses. A community model is run by its own operator, so check that operator's information too.

Some providers process data outside the European Economic Area, including in the United States. The standard service does not promise processing inside the EEA only. If you need that, email [hello@pollinations.ai](mailto:hello@pollinations.ai) before you start.

### What can an app I authorized see about me?

It can spend from your balance inside the limits you set, and read a few things about you. Read the screen before you press **Allow**.

- **Always:** the app can make requests that your balance pays for, inside the budget, expiry and models you set. It can read its own usage and remaining budget, and your linked GitHub username and picture.
- **If you allowed it:** your name and email.
- **If you allowed it:** your full balance, your usage across the account and your Quests.
- **Only if you ticked it yourself:** managing your keys, or running sandboxes.

The app also sees whatever you type into it. That is covered by the app's own privacy policy.

### How do I delete my account and my data?

Open the [Account](https://enter.pollinations.ai/account) page, go to **Delete account** at the bottom and type DELETE to confirm. Your access ends at once.

- **Removed within 30 days:** your profile, keys, balances, agents, community models, sites and your Media list are deleted or de-identified. Remaining credit is not refunded.
- **Kept:** billing and usage records the law requires, and your GitHub or Google ID with the rewards already paid, so the same reward cannot be claimed twice. Backups expire on their own schedule.
- **Shared files:** anyone with a media link can still open it until the file expires, and copies other people made can remain.

The [Privacy Policy](https://pollinations.ai/privacy) has the full timetable.

### Who owns what I generate?

You keep all rights to what you send to Pollinations.

For results, the model's licence decides what you may do with them, and some models limit commercial use. Check the model's licence before you sell or publish a result.

### What am I not allowed to generate, and why was I blocked or suspended?

The [Terms](https://pollinations.ai/terms) do not allow:

- Anything illegal, or anything that infringes someone's rights, likeness or privacy.
- Sexual content involving minors, real or fictional.
- Pornography or other sexually explicit content meant for sexual gratification.
- Deepfakes of real people without their consent.
- Attacking the service, avoiding limits, or abusing Quests and earnings.

A single request can be blocked by a safety check or by the provider's own content rules. An account can be suspended when there are signs of payment fraud, abuse or a security risk. Email [hello@pollinations.ai](mailto:hello@pollinations.ai) if you think it is a mistake.

## Security and help

### How do I sign in, and how do I keep my account safe?

You sign in with GitHub or Google. Pollinations has no password of its own.

- **Turn on two-factor sign-in** on the [Account](https://enter.pollinations.ai/account) page. It is optional. After you sign in with GitHub or Google, you also enter a code from your authenticator app.
- **Save your recovery codes** when you set it up. Each one works once. If you lose both your authenticator and your recovery codes, we may not be able to restore access.
- Turn on two-factor sign-in on your GitHub or Google account as well.
- Give every key a budget and an expiry.
- Use one key per app, so you can remove one without breaking the others.
- Only approve apps you trust.

### My key leaked. What do I do?

1. Delete the key on the [Keys](https://enter.pollinations.ai/keys) page. It stops working at once.
2. Create a new key and put it in your app.
3. Check [Activity](https://enter.pollinations.ai/activity) by key to see what was spent.

If you see spending you did not make, email [hello@pollinations.ai](mailto:hello@pollinations.ai).

### How are my payment details handled?

Stripe handles them. You enter your card on Stripe's form, and Pollinations never sees or stores the full card number.

Stripe also checks payments for fraud. Manage your saved payment method through **Edit on Stripe** in [Credits](https://enter.pollinations.ai/pollen).

### How is my data protected?

- **Keys:** you can limit and delete them, and deletion takes effect at once.
- **Payments:** card data stays with Stripe.
- **Backups:** they are encrypted and expire after 30 to 90 days.
- **Access:** an app only gets the access you approved.

Stored results are different: anyone with a media link can open it, so treat a result link as public. See the [Privacy Policy](https://pollinations.ai/privacy).

### How do I report a security problem?

Report it in private, never in a public issue. Email [hello@pollinations.ai](mailto:hello@pollinations.ai) or message a maintainer on Discord.

The team aims to reply within 72 hours and to credit you after the fix, if you agree. See the [security policy](https://github.com/pollinations/pollinations/blob/main/SECURITY.md).

### Where do I get help, and where can I see if a model is down? {#where-do-i-get-help #where-can-i-get-help}

- **Community:** ask on [Discord](https://discord.gg/k9F7SyTgqn).
- **Support:** email [hello@pollinations.ai](mailto:hello@pollinations.ai).
- **Billing:** email [billing@pollinations.ai](mailto:billing@pollinations.ai).
- **Model health:** the [model monitor](https://model-monitor.pollinations.ai) shows recent model health.

There is no guaranteed uptime or support response time.
