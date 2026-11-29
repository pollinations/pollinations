# FAQ

## Getting started

### What can I make, and where should I start? {#what-can-i-create-with-pollen}

- **Make something in Play** Try [Play](https://pollinations.ai/play) for images, video, audio, and decision models, or explore the [community apps](https://pollinations.ai/apps).
- **Build with the API** Generate text, edit images, transcribe speech, use realtime voice, or create embeddings and 3D models. [Browse models](https://enter.pollinations.ai/models) or [make your first request](https://gen.pollinations.ai/docs#tag/quick-start).

### Can I try Pollinations without a credit card?

Yes. Create an account and earn credit through [Quests](https://enter.pollinations.ai/quests). The first API key quest adds credit automatically once you qualify.

The [Classic API](https://github.com/pollinations/pollinations/blob/master/APIDOCS.md) offers free, rate-limited text and image generation without an account.

## Credits & billing {#credits-billing}

### How do Quests work?

1. **Pick a Quest** See tasks, rewards, and progress in [Quests](https://enter.pollinations.ai/quests).
2. **Complete the task** Contribution and app quests require a qualifying pull request to merge.
3. **Claim your credit** Select **Ready to claim** in Quests.

[GitHub contribution quests](https://github.com/pollinations/pollinations/blob/main/CONTRIBUTING.md) accept multiple submissions and need no reservation. For an app quest, include the quest number on the [app submission form](https://github.com/pollinations/pollinations/issues/new?template=app-submission.yml).

### How do I add or earn credit? {#how-do-i-add-or-earn-credit #how-do-i-get-pollen}

- **Top up** Buy credit in [Credits](https://enter.pollinations.ai/pollen).
- **Complete Quests** Earn credit for [tasks and contributions](https://enter.pollinations.ai/quests).
- **Build an app** Enable developer earnings on your [App Key](https://enter.pollinations.ai/keys?tab=app).
- **Publish a model** [Set a price](https://gen.pollinations.ai/docs#tag/publish-a-model) and earn from usage.

### What does it cost, and where can I see what I spent? {#how-much-does-a-generation-cost #what-is-pollen #what-payment-options-are-available}

- **Check rates** [Models](https://enter.pollinations.ai/models) lists prices in US dollars. Billing units vary by model, such as tokens, images, or seconds.
- **Track spending** [Activity](https://enter.pollinations.ai/activity) shows what you spent by model or API key.

Top-ups are one-time purchases. See payment options in Stripe Checkout. Enable auto top-ups in [Credits](https://enter.pollinations.ai/pollen) with a supported saved payment method.

### What are Quest and Paid balances? {#what-are-quest-and-paid-balances #how-does-my-pollen-wallet-work}

- **Quest balance** Earned by completing Quests.
- **Paid balance** Added through top-ups. Pays for paid-only models.

**One balance covers the full cost.** For most models, Quest balance pays if it covers the final cost. Otherwise, available Paid balance pays.

App and model earnings go to the same balance type the caller used. Credit is for use on Pollinations and stays with your account.

### Why was my request refused when I still have credit?

Both checks must pass before a request starts.

1. **Eligible balance** One balance must cover the estimate. A **Quest balance only** key can use only Quest credit.
2. **Key budget** The estimate must fit any remaining key budget.

Follow the error link to [edit your key](https://enter.pollinations.ai/keys) or [top up](https://enter.pollinations.ai/pollen). The final charge can exceed the estimate or budget and leave a negative balance.

## Build & publish {#build-publish}

### Which API key should I use?

- **Your own server** Keep your personal Secret Key (`sk_`) on the server.
- **Browser or mobile app** Use [Pollinations Connect](https://gen.pollinations.ai/docs#tag/pollinations-pay). Users approve the budget, expiry, models, and permissions. Your app receives a scoped `sk_` for their requests.
- **Optional App Key** A publishable `pk_` names your app at consent, tracks its usage, and lets you enable developer earnings.

Users can edit or revoke access in [Keys](https://enter.pollinations.ai/keys).

### Who pays when someone uses my app? {#what-is-pollinations-pay}

With [Pollinations Pay](https://gen.pollinations.ai/docs#tag/pollinations-pay) (BYOP), users authorize payments from their own balance. Here’s a $1 request with developer earnings enabled on your App Key.

- **$1.00** Base model cost
- **$0.25** Your earnings
- **$1.25** Total the user pays

Your earnings go to the same balance type the user paid from. Track them in [Activity](https://enter.pollinations.ai/activity?tab=earnings) and spend them on Pollinations.

### Can I host my app or run code here? {#is-pollinations-a-coding-tool-or-app-builder}

- **Host a static site** Publish for free at `<name>.pollinations.app` with [Sites](https://gen.pollinations.ai/docs#tag/sites).
- **Run code on Linux** Open a [Sandbox](https://enter.pollinations.ai/sandboxes) over SSH or in VS Code. Runtime is prepaid. Pause it to stop runtime charges.

### Can I build an agent, bring my own model, or list my app? {#can-i-build-my-own-agent #can-i-bring-my-own-model}

Start in [My listings](https://enter.pollinations.ai/my-models).

- **Agent** [Create a prompt or code agent](https://gen.pollinations.ai/docs#tag/publish-an-agent), then call it by model ID. Callers pay for the models and tools it uses.
- **Model** [Register your endpoint](https://gen.pollinations.ai/docs#tag/publish-a-model) for text, images, video, transcription, speech, or embeddings. Earn 75% of what users spend on your priced public model as Pollinations credit.
- **App** Submit your app for review to appear in the [app catalog](https://pollinations.ai/apps).

Link GitHub to create an agent or model listing. Keep it private or [request publisher access](https://github.com/pollinations/pollinations/issues/new?template=community-model-allowlist.yml) to make it public.

## Privacy & support {#privacy-support}

### Who can see my uploaded files?

- **File link** Anyone with the URL can open the file.
- **Public galleries** A tag publishes the file to its gallery. Untagged files stay out of galleries.
- **External models** An external community model’s operator receives any file you send it.
- **Storage** Uploads are temporary. Download anything you want to keep.

See [Media storage](https://gen.pollinations.ai/docs#tag/media-storage) and the [Privacy Policy](https://pollinations.ai/privacy).

### Where can I get help?

- **General help** Ask on [Discord](https://discord.gg/k9F7SyTgqn) or email [hello@pollinations.ai](mailto:hello@pollinations.ai).
- **Purchases and refunds** Email [billing@pollinations.ai](mailto:billing@pollinations.ai) or check the [refund policy](https://pollinations.ai/refunds).
