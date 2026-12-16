<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="packages/ui/src/brand/lockup-stacked-white.svg" />
    <img src="packages/ui/src/brand/lockup-stacked-black.svg" alt="Pollinations.ai" width="128" />
  </picture>
  
  <p><strong>Open-source AI for people who make things.</strong></p>
  <p>Pollinations.ai is an open-source AI platform: one OpenAI-compatible API for image, text, video, audio, 3D, realtime and embedding models, plus a playground, SDK, CLI and MCP server. Pay as you go.</p>

[![Stars](https://img.shields.io/github/stars/pollinations/pollinations?style=for-the-badge&logo=github)](https://github.com/pollinations/pollinations/stargazers)
[![License](https://img.shields.io/github/license/pollinations/pollinations?style=for-the-badge)](LICENSE)
[![Discord](https://img.shields.io/discord/885844321461485618?style=for-the-badge&logo=discord&label=Discord&color=5865F2)](https://discord.gg/k9F7SyTgqn)

[Ecosystem](#ecosystem) · [Get involved](#get-involved) · [Playground](https://pollinations.ai/play) · [Community apps](https://pollinations.ai/apps) · [API docs](https://gen.pollinations.ai/docs) · [Explore the code](#-project-structure)

</div>

<p align="center"><img src="https://media.pollinations.ai/e3273375-166e-49d5-bd78-b6bcc50494cf" alt="Polli sets a flower tile in a tabletop press while Monitor Robot lifts the fresh lime-green print." width="800" /></p>

<!-- recent-apps:start -->
## 🆕 Recent Apps

| Name | Description | Author |
|------|-------------|--------|
| [🖼️ Asuragen](https://asuragen.netlify.app) | **Asuragen — AI Studio** gives you a black-and-white workspace for chatting with AI models and generating images side by side or one at a time. Made with Pollinations ai. | [@red444ytchess-jpg](https://github.com/red444ytchess-jpg) |
| [✍️ Stretch — stretchtext for any web page](https://github.com/agapovpavel387-code/stretchtext-web) | Stretchtext for any web page: click a sentence and a Pollinations model grows it in place, click again to go deeper, click the minus chip to collapse. Readers pay with their own Pollen. | [@agapovpavel387-code](https://github.com/agapovpavel387-code) |
| [🖼️ Design Darbaar](https://izanastfu.github.io/design-darbaar) | Design Darbaar creates AI menu covers, restaurant posters, logos and social creatives with Pollinations image models. Sign in with Pollinations and generate on your own Pollen balance. | [@IzanaStfu](https://github.com/IzanaStfu) |
| [🖼️ Pollinations Creative](https://github.com/1715404020/pollinations-creative-skill) | An agent skill that turns one line of text into a finished comic page: storyboard, consistent character, typeset panels, voice-over, and an AI art director that critiques and fixes the page. | [@1715404020](https://github.com/1715404020) |
| [🛠️ Pollinations Towers](https://1715404020.github.io/pollinations-towers) | A 3D tower where every floor is an AI-run company: ride the elevator, step into an office, run the daily shift and decide what the company does next. | [@1715404020](https://github.com/1715404020) |
| [🎬 Pollen Mixtape](https://github.com/rekty/pollen-mixtape) | Turn one line of mood into an EP: cover art, liner notes, a prompt per track and a playable card, free with the polli CLI; audio renders only when you opt into a paid music model. | [@rekty](https://github.com/rekty) |
| [🎮 Doodle Dungeon](https://polli-doodle-dungeon.surge.sh) | Draw a level on screen, or photograph one on paper, and play it. A pixel reader builds the level and a solver checks it can be won. Optional AI names it and paints a backdrop using your balance. | [@mickymontaz-star](https://github.com/mickymontaz-star) |
| [🖼️ epoch-lens](https://github.com/nicohoshi/epoch-lens) | An Agent Skills skill that locks one camera on a scene and chains image edits across eras (1920 to 2126), vector-verifies the framing, and builds an offline curtain-slider comparison page. | [@nicohoshi](https://github.com/nicohoshi) |
| [🖼️ pollinations-comic](https://github.com/yoshikuro0625-ship-it/pollinations-comic-skill) | One sentence in, a finished 4-panel comic strip out. A text model writes the script and an image model draws the panels via the polli CLI. About $0.01 per strip. | [@kycodeclaude](https://github.com/kycodeclaude) |
| [🎮 Hide in Plain Sight](https://benjaminkincses.github.io/hide-in-plain-sight) | Hide a secret word in an ordinary picture, then read it back with a fresh model call. Type a word, a Pollinations model draws a scene spelling it, and Reveal asks a new model what it finds. | [@benjaminkincses](https://github.com/benjaminkincses) |

[Browse all apps →](https://pollinations.ai/apps)
<!-- recent-apps:end -->

## 🆕 Latest News

<!-- Updated daily by .github/workflows/repo-update-readme.yml from the news index. -->
<!-- news:start -->
- [<img src="https://img.shields.io/badge/Feature-f59e0b?style=flat-square" alt="Feature" align="top"> **Safety checks get a small fee**](https://gen.pollinations.ai/docs/tag/safety) <sub>Dec 18</sub><br>Prompt safety checks start costing a small fee, whether you turn them on with `safe=` or a community model requires them.
  
  - `privacy`, `secrets`: hide personal data, keys and passwords, **$0.10 per million characters**
  - `sexual`, `violence`: block sexual, violent or hateful prompts, **$0.15 per million characters**
  - `shield`: blocks jailbreaks and prompt injection, **$0.15 per million characters**
- [<img src="https://img.shields.io/badge/Feature-f59e0b?style=flat-square" alt="Feature" align="top"> **Agents move into Play**](https://pollinations.ai/play) <sub>Dec 15</sub><br>Play opens on the Agent tab with Floret selected. Chat with agents, attach files, and expand replies to inspect steps and tool calls.
- <img src="https://img.shields.io/badge/Feature-f59e0b?style=flat-square" alt="Feature" align="top"> **Searchable dashboard Help** <sub>Dec 15</sub><br>Search 58 answers across eight Help topics, including models, credits, and Quests. Matching questions open directly from the results.
- [<img src="https://img.shields.io/badge/API-0ea5e9?style=flat-square" alt="API" align="top"> **Model catalogs in Markdown**](https://enter.pollinations.ai/models) <sub>Dec 15</sub><br>Send `Accept: text/markdown` to model-list endpoints for a compact, category-grouped catalog that agents can read. JSON remains the default and is still needed for pricing variants and extra fees.
- [<img src="https://img.shields.io/badge/Feature-f59e0b?style=flat-square" alt="Feature" align="top"> **Responses methods in the SDK**](https://www.npmjs.com/package/@pollinations/sdk) <sub>Dec 15</sub><br>Use `responses()` for a final result or `responsesStream()` for native events and final usage. Both support function-call workflows through the stateless `/v1/responses` API.
- [<img src="https://img.shields.io/badge/Feature-f59e0b?style=flat-square" alt="Feature" align="top"> **Decisions from the CLI**](https://www.npmjs.com/package/@pollinations/cli) <sub>Dec 15</sub><br>Run `polli gen decide` with JSON `state` and `questions` from a file or stdin. It supports `choice`, `score`, and `noul` questions, with `--json` available for answers and usage.
- [<img src="https://img.shields.io/badge/API-0ea5e9?style=flat-square" alt="API" align="top"> **Flat-rate model metadata**](https://enter.pollinations.ai/models) <sub>Dec 15</sub><br>`/v1/models` and `/v1/models/:model` now include `flat_rate` when a model declares it. Clients can distinguish per-generation pricing from usage-unit pricing without assuming every rate is token-based.
- [<img src="https://img.shields.io/badge/Model-8b5cf6?style=flat-square" alt="Model" align="top"> **DeepSeek V4.1 Flash 1214**](https://enter.pollinations.ai/models?q=deepseek/deepseek-v4.1-flash-1214) <sub>Dec 15</sub><br>Try `deepseek/deepseek-v4.1-flash-1214` with text or image inputs, tools, and reasoning. It accepts Quest and paid credit, with a 1,048,576-token context window and a limit of 60 requests per minute per user.
- [<img src="https://img.shields.io/badge/Feature-f59e0b?style=flat-square" alt="Feature" align="top"> **Hosted agent chats in React**](https://github.com/pollinations/pollinations/tree/main/packages/sdk#react-auth-provider) <sub>Dec 15</sub><br>The React SDK transport now streams server-run tool calls and sends image or file attachments as links. `@pollinations/ui` also adds a video player and a links-only media mode.
- [<img src="https://img.shields.io/badge/Feature-f59e0b?style=flat-square" alt="Feature" align="top"> **Video guidance from tools**](https://gen.pollinations.ai/docs/tag/mcp-servers) <sub>Dec 15</sub><br>Give `polli gen video` or MCP `generateVideo` reference images, videos, and audio for models that support guidance. These inputs stay separate from the video's start and end frames.
<!-- news:end -->

[More news on enter.pollinations.ai →](https://enter.pollinations.ai/news)

## Ecosystem

Try a model in the [playground](https://pollinations.ai/play), build it into an app, or publish your own model or agent. This repository holds the code that runs Pollinations.ai.

| Feature | What you can do |
| --- | --- |
| [Models](https://enter.pollinations.ai/models) | Create text, images, video, audio, and 3D assets. Use embeddings for search or realtime models for live conversations. |
| [Community models](#-community-models) | Bring a model you host to the catalog and set its price. |
| [Community agents](#-community-agents) and [MCP tools](https://gen.pollinations.ai/docs/tag/mcp-servers) | Give an agent instructions and tools, then call it from your app by name. |
| [Sandboxes](https://gen.pollinations.ai/docs/tag/sandboxes) | Run code on a Linux machine. Connect over SSH or VS Code to install packages, test, and preview your app. |
| [Sites](https://gen.pollinations.ai/docs/tag/sites) and [media storage](APIDOCS.md#media-storage) | Publish a static site at `your-name.pollinations.app` and upload media to share by URL. |
| [Pollinations Pay](https://gen.pollinations.ai/docs/tag/pollinations-pay) | Let people set a spending limit and use their own balance in your app. |
| [SDK](./packages/sdk), [CLI](./packages/polli-cli/README.md#first-result), and [coding assistants](./CODING_HARNESSES.md) | Work from your app, terminal, or editor with the same models. |
| [Safety checks](https://gen.pollinations.ai/docs/tag/safety) | Choose which checks run before a prompt reaches the model. |

## Guides

| Guide | Purpose |
| --- | --- |
| [Pollinations Pay](https://gen.pollinations.ai/docs/tag/pollinations-pay) | Let users pay from their own balance |
| [Publish an Agent](https://gen.pollinations.ai/docs/tag/publish-an-agent) | Publish a hosted agent |
| [Publish a Model](https://gen.pollinations.ai/docs/tag/publish-a-model) | Connect your model endpoint |
| [Sandboxes](https://gen.pollinations.ai/docs/tag/sandboxes) | Run code in a virtual machine |
| [Sites](https://gen.pollinations.ai/docs/tag/sites) | Host a static site at <name>.pollinations.app |
| [Coding Harnesses](https://gen.pollinations.ai/docs/tag/coding-harnesses) | Connect a coding assistant |
| [MCP Servers](https://gen.pollinations.ai/docs/tag/mcp-servers) | Give agents access to tools |
| [CLI](https://gen.pollinations.ai/docs/tag/cli) | Use Pollinations from a terminal |

## Get involved

- **Share what you built.** [Submit an app to the gallery](https://github.com/pollinations/pollinations/issues/new?template=app-submission.yml), [publish a model](./BRING_YOUR_OWN_MODEL.md), or [share an agent](./BUILD_YOUR_OWN_AGENT.md).
- **Solve an issue.** Pick an [open issue](https://github.com/pollinations/pollinations/issues), test your fix, and link the issue in your PR with `Fixes #123`. For example, [PR #19797](https://github.com/pollinations/pollinations/pull/19797) fixed [#19792](https://github.com/pollinations/pollinations/issues/19792) so the playground remembers your prompt after sign-in. [Contributor guide](./CONTRIBUTING.md)
- **Meet other builders.** Show your work in **#showcase**, ask a question in **#code-help**, or [report a bug on GitHub](https://github.com/pollinations/pollinations/issues/new/choose). [Join Discord](https://discord.gg/k9F7SyTgqn)

### Earnings and Quests

- **Model publishers** set a price for a public model and receive 75% of what others spend on it as account balance. [Model pricing](https://gen.pollinations.ai/docs/tag/publish-a-model)
- **App developers** can enable earnings on an app key. A request with a $1.00 base cost then costs the user $1.25 and adds $0.25 to the developer’s balance. [App earnings](https://gen.pollinations.ai/docs/tag/pollinations-pay)
- **Contributors** can claim Quest balance for completing a listed task. For a coding Quest, link your PR to the issue. Once maintainers select and merge it, claim the reward in the [Quests dashboard](https://enter.pollinations.ai/quests).

## 🧩 Community Models

[Try a model hosted by another builder](https://enter.pollinations.ai/models?q=source%3Acommunity), or [connect your own endpoint](./BRING_YOUR_OWN_MODEL.md). You run the model. Pollinations handles discovery, authentication, and billing.

Keep your endpoint private or publish it to the catalog. Choose up to three compatible backups and track uptime on the [model monitor](https://model-monitor.pollinations.ai).

<p align="center"><img src="https://media.pollinations.ai/3326fe8f-ffea-441d-9895-222947ff5ec1" alt="Polli plugs a lime cable into a lavender patch bay as Monitor Robot steadies it. A flower-shaped light turns on." width="800" /></p>

## 🤖 Community Agents

Give an agent instructions, a base model, and tools, or write it in a single `agent.ts` file. Pollinations can run it for you, or you can connect an agent you host. Call any [published agent](https://enter.pollinations.ai/agents) as `owner/agent-name`.

Start private in [My listings](https://enter.pollinations.ai/my-models). With publisher access, you can share your agent. Managed agents charge callers only for the models and tools they use. [Publish an agent](./BUILD_YOUR_OWN_AGENT.md)

## 🖥️ Playground

Try a prompt in the [playground](https://pollinations.ai/play). Switch models or adjust the settings to see how the result changes.

<p align="center"><img src="https://media.pollinations.ai/14821b94-5ac3-45f1-85f4-f6540117d92f" alt="Polli turns the pages of a flipbook showing a bud opening into a flower while Nomnom watches." width="800" /></p>

## Try the API

Use one secret key for official models, community models, and agents. [Create a key](https://enter.pollinations.ai/keys), set it as `POLLINATIONS_API_KEY` in your shell, then save your first image:

```bash
curl --fail -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  'https://gen.pollinations.ai/image/a%20garden%20at%20dusk' -o garden.jpg
```

Keep your `sk_` key on your server or in your shell. A public `pk_` key identifies your app during sign-in. [Authentication](APIDOCS.md#-authentication)

**More examples:** [Text](APIDOCS.md#text) · [Video](APIDOCS.md#video) · [Speech](APIDOCS.md#audio) · [Transcription](APIDOCS.md#-multipart-uploads-in-depth) · [3D](APIDOCS.md#3d) · [Embeddings](APIDOCS.md#embeddings) · [Realtime](APIDOCS.md#realtime)

**Client guides:** [Python and Node.js](APIDOCS.md#-use-any-openai-sdk) · [Vercel AI SDK](APIDOCS.md#-vercel-ai-sdk) · [MCP servers](https://gen.pollinations.ai/docs/tag/mcp-servers) · [Index for agents](https://gen.pollinations.ai/llms.txt)

## 🗂️ Project Structure

- [`pollinations.ai/`](./pollinations.ai/) — React website.
- [`gen.pollinations.ai/`](./gen.pollinations.ai/) — API routing, generation, and caching.
- [`enter.pollinations.ai/`](./enter.pollinations.ai/) — Authentication, keys, balances, and checkout.
- [`shared/`](./shared/) — Model registries and shared service utilities.
- [`apps/`](./apps/) — Applications maintained here.
- [`operations/`](./operations/) — Dashboards, monitoring, and the [GPU fleet](./operations/infrastructure/gpu/GPU_INSTANCES.md).
- [`media.pollinations.ai/`](./media.pollinations.ai/) — Media uploads and public galleries.
- [`operations/news/`](./operations/news/) — News and social publishing.
- [`packages/polli-cli/`](./packages/polli-cli/) — Command-line tools.
- [`packages/sdk/`](./packages/sdk/) — Client library and React hooks.
- [`packages/mcp/`](./packages/mcp/) — Hosted MCP server handlers.

[@fkom13’s OpenCode plugin](https://github.com/fkom13/opencode-pollinations-plugin) connects OpenCode to Pollinations models.

For development setup and environment management, see [DEVELOP.md](./DEVELOP.md).

[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/pollinations/pollinations)

## Architecture

```mermaid
%%{init: {'theme': 'dark', 'themeVariables': { 'background': '#1a1a1a', 'primaryColor': '#2a2a2a', 'primaryBorderColor': '#555555', 'primaryTextColor': '#eeeeee', 'lineColor': '#00e5ff', 'clusterBkg': 'transparent', 'clusterBorder': '#888888', 'fontSize': '13px', 'fontFamily': 'Inter, system-ui, sans-serif'}}}%%

graph LR
    subgraph CLIENTS["Clients / Apps"]
        Q[Bots - Discord, Telegram, WhatsApp]
        N[Community mobile and web apps]
        A[pollinations.ai Web Frontend]
        R[AI Agents - Qwen, Sillytavern, ...]
        AI[AI Assistants - Claude]
        MCP[MCP Server]
    end

    AI --> MCP
    Q --> GEN
    N --> GEN
    A --> GEN
    R --> GEN
    MCP --> GEN

    GEN["gen.pollinations.ai: Edge Router + Generation Worker"]:::cfWorker -->|auth and billing| ENTER["enter.pollinations.ai: Auth Gateway + Billing"]:::cfWorker

    GEN --> IMG["Image: gen Worker dispatch to providers / GPU backends"]:::cfWorkerLight
    IMG --> D["Flux, Z-Image, Seedream, ...: GPU VMs"]:::gpuNode

    GEN --> TXT["Text: Portkey multi-provider"]:::provider
    GEN --> VID["Video: Wan / Veo / Seedance"]:::provider
    GEN --> AUD["Audio: ElevenLabs / OVH (Whisper)"]:::provider

    style CLIENTS fill:none,stroke:#888,stroke-width:2px,stroke-dasharray: 5 5

    linkStyle default stroke-width:3px,stroke:#00E5FF

    classDef cfWorker fill:#E65100,color:#fff,stroke:#FFB300,stroke-width:2px,font-weight:bold
    classDef cfWorkerLight fill:#BF360C,color:#fff,stroke:#FFB300,stroke-width:1px
    classDef gpuNode fill:#064E3B,stroke:#34D399,color:#ECFDF5,stroke-width:2px
    classDef provider fill:#1E3A8A,stroke:#60A5FA,color:#EFF6FF,stroke-width:1px
```

## 🌍 Our Vision

We want AI tools to be:

- **Open & Accessible**: Explore apps made by the community and use the [contributor guide](./CONTRIBUTING.md) to get involved

- **Transparent & Ethical**: Inspect our code and discuss how the platform works

- **Community-Driven**: Build tools with other developers, creators, and AI enthusiasts

- **Interconnected**: Combine models and services through shared APIs

- **Evolving**: Add new capabilities while keeping the platform open and accessible

<!-- Updated daily by .github/workflows/repo-update-readme.yml.
     Regenerate locally with:
     GITHUB_TOKEN=$(gh auth token) node .github/scripts/star-history-chart.mjs -->
<a href="https://star-history.com/#pollinations/pollinations&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset=".github/assets/star-history-dark.svg" width="600" />
   <source media="(prefers-color-scheme: light)" srcset=".github/assets/star-history-light.svg" width="600" />
   <img alt="Star History Chart" src=".github/assets/star-history-light.svg" width="600" />
 </picture>
</a>

## 🏢 Supported By

<p align="center"><img src="https://media.pollinations.ai/afe478c5-96af-4353-ad69-2acb0dc075bb" alt="Polli and Monitor Robot tend a garden waterwheel connected to two small servers." width="800" /></p>

<!-- website-supporters:start -->
[Alibaba Cloud](https://www.alibabacloud.com/) · [Anthropic](https://www.anthropic.com/) · [AssemblyAI](https://www.assemblyai.com/) · [AWS](https://aws.amazon.com/) · [BytePlus](https://www.byteplus.com/) · [Cloudflare](https://developers.cloudflare.com/workers-ai/) · [Daytona](https://www.daytona.io/) · [DigitalOcean](https://www.digitalocean.com/) · [E2B](https://e2b.dev/) · [ElevenLabs](https://elevenlabs.io/) · [Exa](https://exa.ai/) · [Fireworks AI](https://fireworks.ai/) · [Google Cloud](https://cloud.google.com/) · [InferencePort AI](https://inferenceport.ai/) · [io.net](https://io.net/) · [Lambda](https://lambda.ai/) · [Microsoft Azure](https://azure.microsoft.com/) · [Modal](https://modal.com/) · [Nebius](https://nebius.com/) · [NVIDIA](https://www.nvidia.com/en-us/deep-learning-ai/startups/) · [OpenAI](https://openai.com/) · [OpenRouter](https://openrouter.ai/) · [OVHcloud](https://www.ovhcloud.com/) · [Perplexity](https://www.perplexity.ai/) · [RunPod](https://www.runpod.io/) · [Scaleway](https://www.scaleway.com/)
<!-- website-supporters:end -->

## 📣 Stay Connected
[Status](https://model-monitor.pollinations.ai) ·
[News](https://enter.pollinations.ai/news) ·
[Help](https://enter.pollinations.ai/help) ·
[𝕏 Twitter](https://x.com/pollinations_ai) · [Instagram](https://instagram.com/pollinations_ai) · [LinkedIn](https://www.linkedin.com/company/pollinations-ai) · [Facebook](https://facebook.com/pollinations) · [Reddit](https://www.reddit.com/r/pollinations_ai/) · [YouTube](https://www.youtube.com/c/pollinations)

## 📜 License

pollinations.ai is open-source software licensed under the [MIT license](LICENSE).

---

Made with ❤️ by the pollinations.ai team
