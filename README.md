<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="packages/ui/src/brand/lockup-stacked-white.svg" />
    <img src="packages/ui/src/brand/lockup-stacked-black.svg" alt="Pollinations.ai" width="128" />
  </picture>
  
  <p><strong>Open-source AI for people who make things.</strong></p>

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
| [🎮 Machine Room](https://machine-room.pollinations.app) | ORACLE-84 is a 1984 mainframe played live by a Pollinations text model. Type commands, read its logs, and watch it insist it is a machine. Connect in one click and pay with your own Pollen. | [@baimoyan2005](https://github.com/baimoyan2005) |
| [🛠️ AI Code Zero: Think, Build & Publish in Minutes.](https://aicodezero.com) | Describe what you want in plain English and watch it build in seconds. Create interactive apps like tools, dashboards and games, or full websites like landing pages and portfolios. | [@techmitten](https://github.com/techmitten) |
| [🛠️ Towers — AI-Run Companies](https://mhmdrizki803-boop.github.io/towers) | A 3D tower where every floor is an AI company. Step into a floor, run its daily shift, and the app books the numbers; then take the result back to the owner for a reinvest / raise / hire decision. | [@mhmdrizki803-boop](https://github.com/mhmdrizki803-boop) |
| [🎮 Minefield Sprint](https://measurerain-hash.github.io/minefield-sprint) | Language models pilot bots across a grid of walls and mines to the flag. Each of the four pilots uses a different free model and a different strategy; the engine decides every rule. | [@measurerain-hash](https://github.com/measurerain-hash) |
| [💼 Skyhive](https://danieljbinns.github.io/skyhive) | A 3D tower of AI-run companies: ride up, step into offices where Pollinations agents research, pitch, build and report for the owner to decide. Lease a floor; you pay from your own balance. | [@danieljbinns](https://github.com/danieljbinns) |
| [✍️ Branching Zine](https://github.com/knu-acc3/pollinations-branching-zine) | An agent skill creates branching interactive fiction using Pollinations and the reader's authorized balance. | [@knu-acc3](https://github.com/knu-acc3) |
| [🖼️ Pocket Field Guide](https://danieljbinns.github.io/pocket-field-guide) | An agent skill that writes a pocket field guide: scientific plates, field notes and a spoken tour, packed as an offline HTML booklet. Read a live sample with no sign-in. | [@danieljbinns](https://github.com/danieljbinns) |
| [🖼️ pollinations-comic](https://github.com/ammarelshaf3y/pollinations-comic) | An agent skill that turns one premise into a lettered comic page: a text model writes the script, image models draw the panels from a locked style bible, and the words are set in HTML. | [@ammarelshaf3y](https://github.com/ammarelshaf3y) |
| [🎬 Motion Manga](https://github.com/Ansatt/motion-manga) | An Agent Skill that turns a Pollinations anime keyframe into a restrained, shareable motion comic with camera movement, atmosphere, title treatment and optional dialogue. | [@Ansatt](https://github.com/Ansatt) |
| [🎮 Polli Game Forge](https://oberoiraz-svg.github.io/polli-game-forge) | Describe your dream game and get a playable HTML5 Canvas game + AI cover art you can remix and share in one link, powered by Pollinations with Bring Your Own Pollen. | [@oberoiraz-svg](https://github.com/oberoiraz-svg) |

[Browse all apps →](https://pollinations.ai/apps)
<!-- recent-apps:end -->

## 🆕 Latest News

<!-- Updated daily by .github/workflows/repo-update-readme.yml from the news index. -->
<!-- news:start -->
- [<img src="https://img.shields.io/badge/Model-8b5cf6?style=flat-square" alt="Model" align="top"> **StepFun Step 5**](https://enter.pollinations.ai/models?q=stepfun/step-5) <sub>Dec 2</sub><br>Use `stepfun/step-5` with text, images, and tools. It has a 1M-token context window and mandatory reasoning, with effort from low to max. The model is for paid users.
- [<img src="https://img.shields.io/badge/Model-8b5cf6?style=flat-square" alt="Model" align="top"> **Liquid for structured decisions**](https://enter.pollinations.ai/models?q=liquid/d1.3-ultra) <sub>Dec 2</sub><br>Use paid-only `liquid/d1.3-ultra` to score yes/no, multiple-choice, or scale questions against text or image context. It returns probabilities through `/alpha/decisions` or the existing chat adapter; it is not a prose or tool-use model.
- [<img src="https://img.shields.io/badge/API-0ea5e9?style=flat-square" alt="API" align="top"> **More useful model listings**](https://enter.pollinations.ai/models) <sub>Dec 2</sub><br>The `/v1/models` list and single-model responses now show pricing variant fields when present. Specialist models also return `is_specialized: true`, so clients can distinguish narrow-purpose models from general-purpose ones.
- [<img src="https://img.shields.io/badge/Feature-f59e0b?style=flat-square" alt="Feature" align="top"> **Loan payments for agents**](https://gen.pollinations.ai/docs#tag/mcp-servers) <sub>Dec 2</sub><br>The Calculators MCP app now has `loan_payment`. Give it a principal, annual rate, term, and payment frequency to get the fixed payment, total paid, and total interest for an amortized loan.
- [<img src="https://img.shields.io/badge/Feature-f59e0b?style=flat-square" alt="Feature" align="top"> **News tools branch out**](https://gen.pollinations.ai/docs#tag/mcp-servers) <sub>Dec 2</sub><br>The News MCP server can discover RSS and Atom feeds, check US and adjacent marine weather alerts, read Lobsters stories, and find Wikipedia's most-read articles for a date and language.
- [<img src="https://img.shields.io/badge/Feature-f59e0b?style=flat-square" alt="Feature" align="top"> **Media jobs for MCP**](https://gen.pollinations.ai/docs#tag/mcp-servers) <sub>Dec 2</sub><br>Set `async=true` on MCP image, video, audio, or 3D generation to get a job ID instead of holding the connection open. Use `getGenerationJob` to check progress and get the media link when it succeeds; cached results come back in the first response.
- [<img src="https://img.shields.io/badge/Feature-f59e0b?style=flat-square" alt="Feature" align="top"> **Split audio into stems**](https://gen.pollinations.ai/docs#tag/mcp-servers) <sub>Dec 2</sub><br>The new MCP `separateStems` tool returns vocal and instrumental stems as a ZIP of MP3 files.
- [<img src="https://img.shields.io/badge/Feature-f59e0b?style=flat-square" alt="Feature" align="top"> **More transcription formats**](https://gen.pollinations.ai/docs#tag/mcp-servers) <sub>Dec 2</sub><br>MCP `transcribeAudio` now passes through `response_format` and `speakers_expected`. Request text, SRT, VTT, `verbose_json`, or `diarized_json` responses.
- [<img src="https://img.shields.io/badge/Feature-f59e0b?style=flat-square" alt="Feature" align="top"> **Profile lookup for agents**](https://gen.pollinations.ai/docs#tag/mcp-servers) <sub>Dec 2</sub><br>The new MCP `getProfile` tool returns the linked GitHub username, profile image, and community model access. Reading name and email requires `account:profile` permission.
- [<img src="https://img.shields.io/badge/Feature-f59e0b?style=flat-square" alt="Feature" align="top"> **Exact math for agents**](https://gen.pollinations.ai/docs#tag/mcp-servers) <sub>Dec 2</sub><br>Calculators MCP added number summaries, unit conversion, expression evaluation, integer factoring, modular powers, and combinatorics. Expressions use exact rational arithmetic, and combinatorics returns exact counts as decimal strings.
<!-- news:end -->

[More news on enter.pollinations.ai →](https://enter.pollinations.ai/news)

## Ecosystem

Try a model in the [playground](https://pollinations.ai/play), build it into an app, or publish your own model or agent. This repository holds the code that runs Pollinations.ai.

| Feature | What you can do |
| --- | --- |
| [Models](https://enter.pollinations.ai/models) | Create text, images, video, audio, and 3D assets. Use embeddings for search or realtime models for live conversations. |
| [Community models](#-community-models) | Bring a model you host to the catalog and set its price. |
| [Community agents](#-community-agents) and [MCP tools](https://gen.pollinations.ai/docs#tag/mcp-servers) | Give an agent instructions and tools, then call it from your app by name. |
| [Sandboxes](https://gen.pollinations.ai/docs#tag/sandboxes) | Run code on a Linux machine. Connect over SSH or VS Code to install packages, test, and preview your app. |
| [Sites](https://gen.pollinations.ai/docs#tag/sites) and [media storage](APIDOCS.md#media-storage) | Publish a static site at `your-name.pollinations.app` and upload media to share by URL. |
| [Pollinations Pay](https://gen.pollinations.ai/docs#tag/pollinations-pay) | Let people set a spending limit and use their own balance in your app. |
| [SDK](./packages/sdk), [CLI](./packages/polli-cli/README.md#first-result), and [coding assistants](./CODING_HARNESSES.md) | Work from your app, terminal, or editor with the same models. |
| [Safety checks](https://gen.pollinations.ai/docs#tag/safety) | Choose which checks run before a prompt reaches the model. |

## Guides

| Guide | Purpose |
| --- | --- |
| [Pollinations Pay](https://gen.pollinations.ai/docs#tag/pollinations-pay) | Let users pay from their own balance |
| [Publish an Agent](https://gen.pollinations.ai/docs#tag/publish-an-agent) | Publish a hosted agent |
| [Publish a Model](https://gen.pollinations.ai/docs#tag/publish-a-model) | Connect your model endpoint |
| [Sandboxes](https://gen.pollinations.ai/docs#tag/sandboxes) | Run code in a virtual machine |
| [Sites](https://gen.pollinations.ai/docs#tag/sites) | Host a static site at <name>.pollinations.app |
| [Coding Harnesses](https://gen.pollinations.ai/docs#tag/coding-harnesses) | Connect a coding assistant |
| [MCP Servers](https://gen.pollinations.ai/docs#tag/mcp-servers) | Give agents access to tools |
| [CLI](https://gen.pollinations.ai/docs#tag/cli) | Use Pollinations from a terminal |

## Get involved

- **Share what you built.** [Submit an app to the gallery](https://github.com/pollinations/pollinations/issues/new?template=app-submission.yml), [publish a model](./BRING_YOUR_OWN_MODEL.md), or [share an agent](./BUILD_YOUR_OWN_AGENT.md).
- **Solve an issue.** Pick an [open issue](https://github.com/pollinations/pollinations/issues), test your fix, and link the issue in your PR with `Fixes #123`. For example, [PR #19797](https://github.com/pollinations/pollinations/pull/19797) fixed [#19792](https://github.com/pollinations/pollinations/issues/19792) so the playground remembers your prompt after sign-in. [Contributor guide](./CONTRIBUTING.md)
- **Meet other builders.** Show your work in **#showcase**, ask a question in **#code-help**, or [report a bug on GitHub](https://github.com/pollinations/pollinations/issues/new/choose). [Join Discord](https://discord.gg/k9F7SyTgqn)

### Earnings and Quests

- **Model publishers** set a price for a public model and receive 75% of what others spend on it as account balance. [Model pricing](https://gen.pollinations.ai/docs#tag/publish-a-model)
- **App developers** can enable earnings on an app key. A request with a $1.00 base cost then costs the user $1.25 and adds $0.25 to the developer’s balance. [App earnings](https://gen.pollinations.ai/docs#tag/pollinations-pay)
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

**Client guides:** [Python and Node.js](APIDOCS.md#-use-any-openai-sdk) · [Vercel AI SDK](APIDOCS.md#-vercel-ai-sdk) · [MCP servers](https://gen.pollinations.ai/docs#tag/mcp-servers) · [Index for agents](https://gen.pollinations.ai/llms.txt)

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
[News & FAQ](https://enter.pollinations.ai/news) ·
[𝕏 Twitter](https://x.com/pollinations_ai) · [Instagram](https://instagram.com/pollinations_ai) · [LinkedIn](https://www.linkedin.com/company/pollinations-ai) · [Facebook](https://facebook.com/pollinations) · [Reddit](https://www.reddit.com/r/pollinations_ai/) · [YouTube](https://www.youtube.com/c/pollinations)

## 📜 License

pollinations.ai is open-source software licensed under the [MIT license](LICENSE).

---

Made with ❤️ by the pollinations.ai team
