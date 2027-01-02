<picture>
  <source media="(prefers-color-scheme: dark)" srcset="packages/ui/src/brand/lockup-horizontal-white.svg">
  <img alt="Pollinations" src="packages/ui/src/brand/lockup-horizontal-black.svg" width="420">
</picture>

> Generate text, images, video, audio, realtime voice, and embeddings with a single API. Use an OpenAI SDK by changing its base URL.

# API docs

Also available at [https://gen.pollinations.ai/docs](https://gen.pollinations.ai/docs)

**Version:** `0.3.0` · **OpenAPI:** `3.1.0` · **Base URL:** `https://gen.pollinations.ai`

## 🚀 Getting Started

**1. Get an API key** at [enter.pollinations.ai](https://enter.pollinations.ai/keys). Use the key type for your environment:

- `sk_*` — secret key for backend use. Never ship it in a browser, mobile app, or repository.
- `pk_*` App Key — public OAuth client ID for Pollinations Pay. Use it to obtain a scoped user `sk_*`; a `pk_*` sent as a key gets `401`.

**2. Send the key** in the `Authorization` header (or as `?key=` query param for GET endpoints):

```bash
curl https://gen.pollinations.ai/v1/models \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

**3. Pick an endpoint** from the [📑 Contents](#-contents) below.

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

## 📑 Contents

- [🚀 Getting Started](#-getting-started)
- [Guides](#guides)
- [🔐 Authentication](#-authentication)
- [🔓 Pollinations Pay (OAuth 2.1)](#-pollinations-pay-oauth-21)
- [🧪 Use any OpenAI SDK](#-use-any-openai-sdk)
- [▲ Vercel AI SDK](#-vercel-ai-sdk)
- [🌊 Streaming chat completions](#-streaming-chat-completions)
- [⏳ Asynchronous media jobs](#-asynchronous-media-jobs)
- [🖼️ Vision: passing images into chat](#-vision-passing-images-into-chat)
- [📤 Multipart uploads in depth](#-multipart-uploads-in-depth)
- [💡 Tips](#-tips)
- [🛠️ Endpoints](#-endpoints)
  - [Text](#text)
  - [Image](#image)
  - [Video](#video)
  - [Audio](#audio)
  - [Realtime](#realtime)
  - [Embeddings](#embeddings)
  - [Models](#models)
  - [Community Models](#community-models)
  - [Community Agents](#community-agents)
  - [Media Storage](#media-storage)
  - [Sandboxes API](#sandboxes-api)
  - [Account](#account)
  - [x402 Prepaid Keys](#x402-prepaid-keys)
  - [Quests](#quests)
  - [Jobs](#jobs)
  - [Safety](#safety)
  - [3D](#3d)
- [⚠️ Error Responses](#-error-responses)
- [🧩 Schemas](#-schemas)

## 🔐 Authentication

Pollinations recognises two prefixes. Only `sk_` keys authenticate requests; a `pk_` key only identifies your app.

| Key type | Prefix | Where it goes | What it can do |
|---|---|---|---|
| Secret key | `sk_` | Personal secret keys stay out of browser code. Browser apps use a user-authorized secret key (`sk_`) from [Pollinations Pay](https://gen.pollinations.ai/docs/tag/pollinations-pay). | Secret keys have configurable model permissions, account permissions, and budgets. |
| App key | `pk_` | OAuth `client_id` for web/mobile/CLI consent | Users authorize your app; you receive a scoped user secret key (`sk_`). Create at [enter.pollinations.ai/keys](https://enter.pollinations.ai/keys). A `pk_` sent as a key gets `401`. |

Authenticate generation requests with a secret key:

```http
Authorization: Bearer <key>
```

```http
GET /image/cat?key=<key>
```

Use the header whenever you can. `?key=` is for clients that can't set headers (image/audio `GET` URLs and WebSocket realtime sessions), and anyone who sees the URL can copy the key: page visitors, logs and search engines. Never publish a URL that contains your own secret key. Generate on your server and serve the saved file, or have each user authorize their own key with [Pollinations Pay](https://gen.pollinations.ai/docs/tag/pollinations-pay).

**Endpoints with relaxed auth requirements**

| Endpoint | Auth |
|---|---|
| `GET /{id}`, `GET /{id}/metadata`, `HEAD /{id}` | None. Media URLs are public reads |
| `GET /models`, `GET /v1/models`, `GET /image/models`, `GET /text/models`, `GET /audio/models`, `GET /embeddings/models` | None. The model catalogue is public. With a bearer key, the list is filtered by the key’s model permissions. Models marked `paid_only` are hidden when the account has no paid balance or the key can spend only Quest balance. Catalogs that include community models can also show the owner’s private models. |
| Everything else | Bearer key required unless the endpoint documents `?key=` support |

`401` means the key is missing or invalid. For a generation `402`, check `error.code` to see which budget or balance blocked the request. See [Error Responses](#-error-responses).

<a name="-pollinations-connect-oauth-21"></a>

## 🔓 Pollinations Pay (OAuth 2.1)

Third-party apps can obtain a secret key on behalf of a Pollinations user. Use the OAuth 2.1 authorization-code flow with PKCE (S256) for web apps, or the device flow (RFC 8628) for CLIs. Optionally register a **publishable App Key** (`pk_…`) with your redirect URIs at [enter.pollinations.ai](https://enter.pollinations.ai/keys); the `pk_` key is your `client_id` (public client, no secret) and puts your app's name on the consent screen. Without one, omit `client_id` and the consent screen shows the redirect hostname. The issued access token is an opaque `sk_` key bound to the budget, expiry, and scopes the user approved.

Endpoints are discoverable via RFC 8414 metadata. Resolve them from there:

```
GET https://enter.pollinations.ai/.well-known/oauth-authorization-server
```

[Pollinations Pay](https://gen.pollinations.ai/docs/tag/pollinations-pay) covers authorization requests, token exchange, device flow, userinfo, scopes, and revocation.

## 🧪 Use any OpenAI SDK

Pollinations speaks the OpenAI Chat Completions, Images, Embeddings, Audio, and Realtime APIs. Point the SDK at `https://gen.pollinations.ai/v1` and pass your `sk_…` key as the OpenAI key.

**Python**

```python
from openai import OpenAI

client = OpenAI(
    base_url="https://gen.pollinations.ai/v1",
    api_key="sk_your_secret_key",
)

response = client.chat.completions.create(
    model="openai/gpt-5.4-nano",
    messages=[{"role": "user", "content": "Summarise the theory of relativity in one sentence."}],
)
print(response.choices[0].message.content)
```

**Node.js / TypeScript**

```ts
import OpenAI from "openai";

const client = new OpenAI({
    baseURL: "https://gen.pollinations.ai/v1",
    apiKey: process.env.POLLINATIONS_KEY,
});

const response = await client.chat.completions.create({
    model: "openai/gpt-5.4-nano",
    messages: [{ role: "user", content: "Summarise the theory of relativity in one sentence." }],
});
console.log(response.choices[0].message.content);
```

Model IDs come from `GET /v1/models`. IDs such as `openai/gpt-5.4-nano`, `anthropic/claude-sonnet-4.6`, `mistralai/mistral-small-4`, and `deepseek/deepseek-v4.1-flash-1017` route to the corresponding provider on our side. You don't need separate keys per provider.

## ▲ Vercel AI SDK

The [AI SDK](https://ai-sdk.dev) connects through its OpenAI-compatible provider. Keep the `sk_…` key on the server.

```bash
npm install ai @ai-sdk/openai-compatible
```

```ts
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, streamText } from "ai";

const pollinations = createOpenAICompatible({
    name: "pollinations",
    baseURL: "https://gen.pollinations.ai/v1",
    apiKey: process.env.POLLINATIONS_KEY,
    includeUsage: true,
});

const { text } = await generateText({
    model: pollinations.chatModel("openai/gpt-5.4-nano"),
    prompt: "Summarise the theory of relativity in one sentence.",
});
console.log(text);

const result = streamText({
    model: pollinations.chatModel("openai/gpt-5.4-nano"),
    prompt: "Count to five, one word per line.",
});
for await (const delta of result.textStream) {
    process.stdout.write(delta);
}
```

The same provider creates image and embedding models:

```ts
import { embed, generateImage } from "ai";

const { image } = await generateImage({
    model: pollinations.imageModel("black-forest-labs/flux.1-schnell"),
    prompt: "A lighthouse at dusk, watercolor",
    size: "1024x1024",
});

const { embedding } = await embed({
    model: pollinations.embeddingModel("openai/text-embedding-3-small"),
    value: "Sunny day at the beach",
});
```

Chat, image, and embedding model IDs come from `GET /v1/models`.

## 🌊 Streaming chat completions

Set `stream: true` to receive Server-Sent Events (SSE) deltas as the model writes. The wire format is byte-for-byte the OpenAI streaming format, so any OpenAI SDK that supports streaming works unchanged.

**cURL**

```bash
curl -N "https://gen.pollinations.ai/v1/chat/completions" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"openai/gpt-5.4-nano","stream":true,"messages":[{"role":"user","content":"Count to five, one word per line."}]}'
```

`-N` disables curl's output buffering so deltas appear as they arrive. Each event is a line of the form `data: {…}` terminated by `data: [DONE]`.

**Python (OpenAI SDK)**

```python
stream = client.chat.completions.create(
    model="openai/gpt-5.4-nano",
    stream=True,
    messages=[{"role": "user", "content": "Count to five, one word per line."}],
)
for chunk in stream:
    delta = chunk.choices[0].delta.content
    if delta:
        print(delta, end="", flush=True)
```

When `stream: true` is set, usage info still arrives on the final chunk (`stream_options: { include_usage: true }` if your SDK requires opting in).

## ⏳ Asynchronous media jobs

For long image, video, audio or 3D generations, add `Prefer: respond-async` to the normal generation request. An uncached request returns `202 Accepted` with `id`, `status: "pending"`, `status_url`, `Location`, and `Retry-After: 5` without waiting for the provider. For example:

```bash
job=$(curl -sS "https://gen.pollinations.ai/video/a%20paper%20boat%20on%20a%20river?model=google/veo-3.1-fast" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Prefer: respond-async" | jq -r '.id')
curl -sS "https://gen.pollinations.ai/v1/jobs/$job" -H "Authorization: Bearer $POLLINATIONS_KEY"
curl -fsS "https://gen.pollinations.ai/v1/jobs/$job/result" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" -o boat.mp4
```

Wait for `status: "succeeded"` before downloading; the result endpoint returns 409 while pending or failed. Another account sees 404, even if it knows the job id. Resubmitting the identical request with the same API key joins one durable generation and one generation charge, though each submission may pay its own safety fee; an already cached result may return directly as HTTP 200 without an id. Job status records expire 24 hours after completion; media files keep their normal cache lifetime. Polling never charges again. The `Prefer` option is ignored for streaming and non-media routes.

## 🖼️ Vision: passing images into chat

Models that accept image input (`openai/gpt-5.4-nano`, `anthropic/claude-sonnet-4.6`, `google/gemini-3.7-flash`, …) use the standard OpenAI multimodal `content` shape: an array of typed parts instead of a plain string.

```bash
curl "https://gen.pollinations.ai/v1/chat/completions" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "openai/gpt-5.4-nano",
    "messages": [{
      "role": "user",
      "content": [
        {"type": "text", "text": "What is in this image?"},
        {"type": "image_url", "image_url": {"url": "https://example.com/cat.jpg"}}
      ]
    }]
  }'
```

`image_url.url` accepts either a public URL or a `data:image/...;base64,…` data URI. Use `detail: "high"` for fine-grained reasoning and `"low"` for quick takes. See the [`MessageContentPart`](#messagecontentpart) schema for every supported part.

For audio or video input, swap in `input_audio` or `video_url` parts on models that advertise the matching capability in their `/v1/models` entry. `video_url.url` accepts a public `https://` URL or a `data:video/...;base64,...` data URI; Gemini models additionally accept YouTube and `gs://` URLs.

## 📤 Multipart uploads in depth

Three endpoints accept `multipart/form-data` request bodies. Each has its own field set.

**Transcribe an audio file** (Whisper-compatible).

```bash
curl -X POST "https://gen.pollinations.ai/v1/audio/transcriptions" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -F "file=@./recording.mp3" \
  -F "model=openai/whisper-large-v3" \
  -F "response_format=verbose_json" \
  -F "temperature=0"
```

`response_format` accepts `json` (default), `verbose_json` (adds segment timings), `diarized_json` (speaker labels, on diarization-capable models), `text`, `srt`, `vtt`, depending on the model. `srt` and `vtt` are only supported by the `assemblyai/*` and `whisper` models; an unsupported combination returns 400 naming the formats that model accepts. Transcription models are the `GET /v1/models` entries whose `supported_endpoints` include `/v1/audio/transcriptions`. Max file size 50 MB.

**Edit an image with a prompt** (OpenAI Images Edits-compatible).

```bash
curl -X POST "https://gen.pollinations.ai/v1/images/edits" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -F "image=@./photo.png" \
  -F "prompt=replace the sky with a sunset" \
  -F "model=black-forest-labs/flux.1-kontext-pro" \
  -F "size=1024x1024"
```

Repeat `-F "image=@…"` to pass multiple reference images on models that accept them (`bytedance/seedream-4.0`, `google/gemini-2.5-flash-image`, `black-forest-labs/flux.2-klein-4b`).

**Upload arbitrary media** to the media store (a separate host: `media.pollinations.ai`). Returns a `https://media.pollinations.ai/<id>` URL you can pass anywhere a remote image, audio, or video URL is accepted.

```bash
curl -X POST "https://media.pollinations.ai/upload" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -F "file=@./asset.png"
```

Each upload gets its own unique id. Re-uploading the same bytes yields a new URL. Files use a 30-day lifecycle from upload or the latest refresh. Retrieving the file body refreshes that lifecycle only when the object is at least 15 days old; metadata and HEAD requests do not refresh it. An optional `-F "tags=..."` field publishes the upload to those tags' public galleries (`GET https://media.pollinations.ai/media?tag=...`); untagged uploads stay unlisted.

## 💡 Tips

- **`pk_` keys don't authenticate requests.** For client apps, use [Pollinations Pay](https://gen.pollinations.ai/docs/tag/pollinations-pay) so users authorize a scoped `sk_`.
- **One key per app.** Child keys have independent budgets and permissions. You can audit and revoke them without touching production.
- **Retry the same request after a timeout.** Keep the endpoint, body, query parameters, and seed unchanged. Your retry waits for the generation already in progress or receives the completed cached result instead of starting another generation.
- **Watch `429` and `503`.** A `Retry-After` header tells you how long to back off. `502` indicates an upstream provider error, which is usually transient.

## 🛠️ Endpoints

### Text

Generate text using OpenAI-compatible Chat Completions and stateless Responses APIs. Use an OpenAI SDK by changing its base URL.

| Endpoint | Best for |
|----------|----------|
| `POST /v1/chat/completions` | OpenAI compatibility: streaming, tools, vision, structured outputs |
| `POST /v1/responses` | Stateless Responses input/output items, semantic streaming events, and function tools |
| `POST /v1/messages` | Anthropic Messages API for Claude Code and the Anthropic SDKs |
| `GET /text/{prompt}` | Simple GET for prototyping; returns plain text |

**Available models:** openai/gpt-5.4-nano, openai/gpt-5-nano, openai/gpt-oss-20b, openai/gpt-4o-mini, openai/gpt-5.3-codex, openai/gpt-5.4, openai/gpt-5.4-mini, openai/gpt-5.5, openai/gpt-5.6-sol, openai/gpt-6.1-terra, openai/gpt-5.6-terra, openai/gpt-5.6-luna, openai/gpt-6-astra, openai/gpt-6-sol, openai/gpt-6.3-astra, openai/gpt-6.2-astra, openai/gpt-6.2-sol, openai/gpt-6.1-sol, openai/gpt-6-luna, cohere/command-a-plus, qwen/qwen3-coder-30b-a3b-instruct, mistralai/mistral-small-3.2, mistralai/mistral-small-4, mistralai/mistral-5-flash, mistralai/mistral-5-nano, openai/gpt-audio-mini, openai/gpt-audio-1.5, google/gemini-3-flash-preview, google/gemini-3.7-flash, google/gemini-3.8-flash, google/gemini-4-hydrogen, google/gemini-helium, google/gemini-4-carbon, google/gemini-4-neon, google/gemini-4-argon, google/gemini-3.5-flash-lite, google/gemini-2.5-flash-lite, deepseek/deepseek-v4.1-flash-1017, deepseek/deepseek-v4.1-flash-1214, deepseek/deepseek-v4-flash-vision-exp, google/gemma-4-26b-a4b-it, google/gemma-4-31b-it, deepseek/deepseek-v4-pro, x-ai/grok-4.20, x-ai/grok-4.3, x-ai/grok-4.6, x-ai/grok-4.7, google/gemini-2.5-flash-lite:search, respan/span-01-lite, typesafe/jev-1.14, typesafe/jev-1.16, baseten/bison-1, baseten/groundhog-1, jaredpalmer/kev-4b, perplexity/pplx-decider-v1.3, cloudflare/clef-2, nace-ai/drex-max-v2, liquid/d1.3-ultra, liquid/d1.2, inferenceport-ai/ipai-3-flash, inferenceport-ai/ipai-3-pro, inferenceport-ai/ipai-3-max, inferenceport-ai/ipai-3-ultra, inferenceport-ai/lightning-text-v2.1, inferenceport-ai/lightning-text-v2, microsoft/microsoft-decision-1.1, heygen/heygen-decision-1, microsoft/microsoft-decision-1, openai/gpt-6-luna-decisions, google/gemini-decision-1, google/gemini-decision-2, pollinations/midijourney, pollinations/midijourney-large, anthropic/claude-haiku-4.5, anthropic/claude-haiku-5.5, anthropic/claude-sonnet-4.6, anthropic/claude-sonnet-5, anthropic/claude-sonnet-5.5, anthropic/claude-sonnet-5.6, anthropic/claude-opus-4.6, anthropic/claude-opus-4.7, anthropic/claude-opus-5, anthropic/claude-opus-5.5, anthropic/claude-opus-5.5:fast, anthropic/claude-opus-5.6, anthropic/claude-fable-5, anthropic/claude-fable-5.2, anthropic/claude-fable-5.1, perplexity/sonar, moonshotai/kimi-k2.6, moonshotai/kimi-k2.7-code, moonshotai/kimi-k3.1-pro, moonshotai/kimi-k3.2-flash, moonshotai/kimi-k3, moonshotai/kimi-k3.1-pro-highspeed, tencent/hy4.1-flash, tencent/hy4-flash, tencent/hy4, tencent/hy3, inclusionai/ling-3.2-flash, inclusionai/ling-3.2-air, inclusionai/lingsante-3.1-air-vl, inclusionai/ling-3.1-flash, inclusionai/ling-3.0-flash-vl, reflection/beam-1.0, upstage/solar-mini-4-5, thinkingmachines/inkling-2-mini, thinkingmachines/inkling-2-small, thinkingmachines/inkling-small, nvidia/nemotron-3-ultra, nvidia/nemotron-3.5-lightning, nvidia/nemotron-3.5-super-vl, xiaomi/mimo-v2.6-flash, xiaomi/mimo-v2.6-pro, google/gemini-3.1-pro-preview, subquadratic/subq-savant-1.4, amazon/ergo-1.0, amazon/nova-micro-v1, amazon/nova-2-lite-v1, z-ai/glm-5.2, z-ai/glm-5.4, z-ai/glm-5.3, z-ai/glm-5.3-flash, z-ai/glm-5.3-flashx, meta/llama-3.3-70b-instruct, meta/llama-4-maverick, meta/llama-4-scout, minimax/minimax-m2.7, minimax/minimax-m4, minimax/minimax-m3, minimax/minimax-m3.1-flash, meta/muse-ember, meta/muse-ember-1.1, meta/muse-glimmer-30b, meta/muse-spark-1.2, meta/muse-spark-1.3, meta/muse-spark-open, meta/muse-wonder-1.0, mistralai/mistral-large-4, mistralai/mistral-large-3, qwen/qwen3-coder-next, qwen/qwen3.7-plus, qwen/qwen3.7-max, qwen/qwen3.8-2.4t-a95b, qwen/qwen3.8-27b, qwen/qwen4-35b-a3b, qwen/qwen4-max, qwen/qwen3.8-max, qwen/qwen3.8-max-0902, qwen/qwen3.8-flash, qwen/qwen3.7-flash, qwen/qwen3-vl-30b-a3b-instruct, stepfun/step-5, stepfun/step-3.7-flash, qwen/qwen3guard-gen-8b

### Caller-selected fallbacks

Set `model` to a comma-separated list of up to four models, such as `"openai/gpt-5.4-nano,deepseek/deepseek-v4.1-flash-1017"`, to try them in order. Each model is charged at its own price, and only the model that answers is charged. See Model lists under [Errors](https://gen.pollinations.ai/docs/tag/errors) for when the next model is tried and when the list stops.

### Responses API

Every text model that lists `/v1/chat/completions` in `supported_endpoints` from [`GET /v1/models`](https://gen.pollinations.ai/v1/models) or [`GET /text/models`](https://gen.pollinations.ai/text/models) also lists `/v1/responses`. Models with a Responses upstream (configured built-in providers, community models and endpoint agents registered with a Responses URL, managed prompt agents) call it directly. All other text models, including community models registered with Chat Completions, run each Responses request through the Chat Completions pipeline and translate the answer back, with the same billing, key permissions, safety, rate limits, caching and fallback as Chat Completions.

```bash
curl https://gen.pollinations.ai/v1/responses \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -d '{
    "model": "openai/gpt-5.4-nano",
    "input": "Explain why the sky is blue in two sentences.",
    "store": false
  }'
```

The endpoint is deliberately stateless. `store` must be `false`; `previous_response_id`, `conversation`, and `prompt` must be null or omitted; `background` must be false or omitted; and `item_reference` input items are rejected. To keep reasoning across turns, request `include: ["reasoning.encrypted_content"]` and send the returned reasoning items back in `input`; models without a Responses upstream ignore them. Streaming uses Responses event names and terminal usage events. Direct models preserve the provider's terminal marker; managed-agent streams add one `data: [DONE]` marker. For text models, missing or malformed usage on a completed or incomplete response fails the request. Failed responses may report null usage. Failed text responses incur no generation charge. Safety fees, completed child model calls, and charged MCP operations within an agent run remain billable.

The stateless surface follows the OpenAI Responses API and OpenResponses item/event vocabulary. It does not claim full OpenResponses conformance: persisted continuation, conversations, compaction, background jobs, Responses WebSocket transport, and normalization of every direct provider stream are outside this subset.

Community text models and endpoint agents declare one upstream API and one exact URL. A Responses registration accepts both public APIs: Responses requests use the selected endpoint directly, while Chat Completions requests use the shared stateless adapter. A Chat Completions registration accepts both too: Responses requests run through its Chat Completions URL. Built-in models can have separate routes for the two public APIs; advertising Responses does not mean their Chat requests use the adapter.

On models served through Chat Completions, Responses supports text and image input, function tools and their outputs, `tool_choice`, `text.format` (JSON object and JSON schema), `reasoning.effort`, and streaming. Provider reasoning returns as `reasoning` items with `reasoning_text` content. `max_tool_calls`, `truncation: "auto"`, `top_logprobs`, logprob includes and hosted tools return HTTP 400. Streams end with `data: [DONE]` after the terminal event; a provider error or missing usage ends the stream with `error` and `response.failed`.

Managed prompt agents run configured MCP tools on the server. Send previous response items back to continue a conversation; completed tools are not run again.

Managed agents accept `input_text`, `input_image` and `input_file` user content. An `input_file` part needs a public `https` `file_url`. The file is not fetched: the agent receives the complete URL as text, so it can pass the link to its tools. A `filename` is added as a hint of the file's type, reduced to letters, digits, dots, dashes and underscores. Do not send a URL that carries a secret, such as a signed query string. An `input_image` reaches the model as an image only; send the same link as an `input_file` as well when the agent's tools need it.

Managed prompt agents accept `reasoning.effort` (Responses) and `reasoning_effort` (Chat Completions). Reasoning summaries are not supported: a non-null `reasoning.summary` returns HTTP 400.

### Anthropic Messages API

Every text model that supports Chat Completions also accepts Anthropic Messages requests and lists `/v1/messages` in `supported_endpoints`. Point Claude Code or an Anthropic SDK at `https://gen.pollinations.ai` and authenticate with a bearer token:

```bash
export ANTHROPIC_BASE_URL=https://gen.pollinations.ai
export ANTHROPIC_AUTH_TOKEN=$POLLINATIONS_API_KEY
export ANTHROPIC_MODEL=openai/gpt-5.4-nano
claude
```

```python
import os

import anthropic

client = anthropic.Anthropic(
    base_url="https://gen.pollinations.ai",
    auth_token=os.environ["POLLINATIONS_API_KEY"],
)
message = client.messages.create(
    model="openai/gpt-5.4-nano",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Hello"}],
)
```

```typescript
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({
    baseURL: "https://gen.pollinations.ai",
    authToken: process.env.POLLINATIONS_API_KEY,
});
const message = await client.messages.create({
    model: "openai/gpt-5.4-nano",
    max_tokens: 1024,
    messages: [{ role: "user", content: "Hello" }],
});
```

Requests run as Chat Completions requests: balance checks, key permissions, rate limits, caching and billing are the same. Streaming, tools, images, PDF documents (base64 `document` blocks, sent as Chat `file` parts), system prompts and stop sequences depend on the selected model's capabilities; see [`/text/models`](https://gen.pollinations.ai/text/models). `cache_control` uses the same provider support as Chat Completions (see Prompt caching below); custom cache TTLs are not supported. `thinking` sets `reasoning_effort` (`output_config.effort` for adaptive thinking or when `thinking` is omitted), and provider reasoning returns as `thinking` blocks. Usage reports `input_tokens`, `output_tokens`, `cache_read_input_tokens` and `cache_creation_input_tokens`; a response without provider usage fails, and a stream ends with an `error` event. Errors use Anthropic's error shape. Authenticate with a bearer token or `x-api-key`; `/v1/messages/count_tokens`, batches, files and server tools are not supported.

Claude Code sends `cache_control` automatically. Fireworks-hosted models that reject this field cannot currently be used with Claude Code; see [the compatibility issue](https://github.com/pollinations/pollinations/issues/15682).

### Media models in conversations

Image, video, audio and 3D models that advertise these endpoints in [`/models`](https://gen.pollinations.ai/models) accept a text prompt. Only the last user message is used; history, instructions and text-generation settings are ignored. Its text parts (or a string Responses `input`) form the prompt. Image parts (`image_url` in Chat, `input_image` in Responses, as URLs or data URIs) are the source images of image models and the start frame of video models that list `image` under `input_modalities`, exactly as `/v1/images/edits` does; other models, including 3D, return HTTP 400 for them, and any other attachment type returns HTTP 400. Use the native media endpoints for generation settings.

Base64 PDFs go in a Chat `file` part: `file.file_data` as a `data:application/pdf;base64,...` URI, or raw base64 with `file.mime_type: "application/pdf"`. Claude models on Bedrock, OpenAI models on Azure/OpenAI (including those served through the Responses API) and Gemini models read them; an optional `file.filename` (or `file.file_name`) is passed to OpenAI as the filename. Models without `image` under `input_modalities` return HTTP 400 for file parts, except on OpenRouter, which parses PDFs to text for any model. A `/v1/messages` base64 `document` block takes the same path.

Text models with `video` under `input_modalities` (for example `inclusionai/ling-3.0-flash-vl`) accept `video_url` parts the same way they accept `image_url`: a public `https://` URL or a `data:video/...;base64,...` data URI (Gemini models also accept YouTube and `gs://` URLs). Video usage is metered from the provider's reported `video_tokens` detail and billed against the model's video prompt rate.

Empty prompts, malformed Unicode and prompts consisting only of `.` or `..` return HTTP 400. Reference-required models return their normal missing-input error.

Dialogue models expect one `<voice>: <text>` turn per line, just like `/audio`. Community speech models available only through `/v1/audio/speech` are not included.

```bash
curl https://gen.pollinations.ai/v1/responses \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"black-forest-labs/flux.1-schnell","input":"A lighthouse at dawn"}'

curl https://gen.pollinations.ai/v1/chat/completions \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"black-forest-labs/flux.1-schnell","messages":[{"role":"user","content":"A lighthouse at dawn"}]}'
```

Both return assistant text: a Markdown image embed for images, or a Markdown link for audio, video and 3D, followed by the plain public file URL. The URL is also in the `Link` header. With `stream: true`, events arrive after generation finishes.

Media uses its normal billing units, not text tokens: Responses returns `usage: null`; Chat JSON omits `usage`. Chat streaming chunks contain `usage: null`, with no final usage chunk. Video uses the native model or provider's default duration.

### Reasoning

Use `reasoning_effort` to control reasoning on models that advertise reasoning support.

DeepSeek V4.1 Flash 1017 (`deepseek`) defaults to `"high"`. Reasoning shares the output token budget with the answer. If reasoning uses up the budget before an answer appears, raise `max_tokens` or set `"reasoning_effort": "none"` to skip reasoning. A low `max_tokens` value does not disable reasoning automatically.

For billed Chat requests, including Messages and Responses routed through Chat, `/account/usage` and `/account/key/usage` report `warning: "reasoning_exhausted"` when the output limit is reached with reasoning tokens and no answer or tool call. Native Responses calls lack this Chat diagnostic. The warning leaves retries and billing unchanged. Raising the limit can increase cost. For simple tasks, disabling reasoning where supported can save tokens but reduce accuracy.

Activity flags a repeat after three earlier occurrences within 24 hours on the same API key and model with the same total of `output_reasoning_tokens` and `output_text_tokens`. Providers may count text tokens even for an empty answer. The requested limit may differ. Daily usage reports `reasoning_exhaustions` and `repeated_reasoning_exhaustions` for newly recorded events.

Hy4.1 Flash (`tencent/hy4.1-flash`) does not reason by default. Set `"reasoning_effort": "high"` to turn reasoning on; it has no other level and no reasoning token budget. With reasoning on, it can return parallel tool calls as text instead of `tool_calls`.

```bash
# POST /v1/chat/completions — OpenAI-compatible response
curl https://gen.pollinations.ai/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -d '{
    "model": "openai/gpt-5.4-nano",
    "reasoning_effort": "high",
    "messages": [
      { "role": "user", "content": "Prove that there are infinitely many prime numbers." }
    ]
  }'
```

```bash
# POST /text — plain-text response
curl https://gen.pollinations.ai/text \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -d '{
    "model": "openai/gpt-5.4-nano",
    "reasoning_effort": "medium",
    "messages": [
      { "role": "user", "content": "Design a URL shortener. Outline the key tradeoffs." }
    ]
  }'
```

### Prompt caching

On Gemini, Claude, and Nova models, a large static prompt prefix can be cached so repeat requests bill it at a fraction of the input rate. Mark the end of the static prefix with `cache_control` on a content block (not on the message); everything before the marker must be byte-identical across requests, everything dynamic goes after. The first request creates the cache (`usage` reports `cache_creation_input_tokens`); repeat requests within the TTL report `prompt_tokens_details.cached_tokens` at the discounted rate.

```json
{
  "model": "google/gemini-2.5-flash-lite",
  "messages": [
    {
      "role": "system",
      "content": [
        {
          "type": "text",
          "text": "<large static prompt>",
          "cache_control": { "type": "ephemeral" }
        }
      ]
    },
    { "role": "user", "content": "<dynamic message>" }
  ]
}
```

**Gemini:** The prefix must be at least ~2,048 tokens (~4,096 on Gemini 3 models). Requests with tools, including built-in tools, are not cached. This means `google/gemini-3.7-flash`, `google/gemini-3-flash-preview`, `google/gemini-3.1-pro-preview`, and the search variants only cache when tools are disabled (`"tools": []`) or a JSON `response_format` is set; `google/gemini-2.5-flash-lite` and `google/gemini-3.5-flash-lite` cache by default. Cache creates bill at the standard input rate plus a storage fee for the 1-hour TTL ($1 per 1M cached tokens on Flash models, $4.50 on Pro); hits bill at ~10% of input. The storage fee means caching pays off only when the prefix is reused often: roughly a dozen reuses per hour on the cheapest models.

**Claude:** All Claude models cache. The prefix minimum varies by model: 512 tokens on `anthropic/claude-fable-5`, `anthropic/claude-fable-5.1`, and `anthropic/claude-opus-5`, and 1,024 on `anthropic/claude-sonnet-4.6`; other models have higher minimums. Tool definitions are cacheable. `anthropic/claude-fable-5.1` accepts only automatic or disabled tool choice; forcing any or a named tool returns a 400. Cache creates bill at 1.25× the input rate (no storage fee); hits bill at 10% of input, or 2.5% on `anthropic/claude-fable-5.1`. The cache lives ~5 minutes, refreshed on each hit.

**Nova:** `amazon/nova-2-lite-v1` and `amazon/nova-micro-v1` cache. The prefix must be at least ~1,000 tokens (up to 20K tokens cacheable). Cache creates are free; hits bill at 25% of input. ~5-minute TTL.

Models that advertise `/v1/responses` also accept OpenAI's cache controls. Set `prompt_cache_options.mode` to `explicit` and place `prompt_cache_breakpoint: { "mode": "explicit" }` on the content block ending each stable prefix (up to four). Chat requests adapted to Responses preserve these markers; the existing `cache_control: { "type": "ephemeral" }` marker is translated to the same explicit breakpoint. Managed prompt agents apply an explicit request without caller markers to their configured static prompt.

### Typed decisions (`typesafe/jev-1.14`)

`typesafe/jev-1.14` (aliases `jev`, `typesafe/jev`, and `typesafe/jev-1.13`) returns calibrated judgments instead of free text. Post `state` and a map of `questions` to `POST /alpha/decisions`; each question is a `choice`, `score`, or `noul`, and each is answered independently under the key you supplied. `model` defaults to `jev`. `POST /v1/systemone`, TypeSafe's own path, takes the same request and returns the same response, so clients that append `/v1/systemone` to a base URL work with `https://gen.pollinations.ai`.

Requests specifying `liquid/d1` or `d1.2` resolve to `liquid/d1.2`. Liquid deprecated the original d1 checkpoint. Existing `liquid/d1` clients now receive d1.2 decisions, so scores and probabilities can differ.

```json
{
  "state": "My payouts have been failing for 3 days.",
  "questions": {
    "department": {
      "type": "choice",
      "instructions": "Which team should handle this?",
      "criteria": { "billing": "Payment issues", "technical": "Product failures" }
    },
    "is_urgent": { "type": "noul", "instructions": "Does this convey urgency?" }
  }
}
```

The response carries `answers`, one field per question, each with `type` and its native fields (`choice` + `confidence` + `probabilities`, `score` + `legend` + `confidence` + `probabilities`, or `noul`), plus `usage` with `input_tokens` and `output_tokens`. See the [TypeSafe API reference](https://docs.typesafe.ai/api) for the native request and answer shapes.

```json
{
  "id": "dec-…",
  "model": "typesafe/jev-1.14",
  "provider": "TypeSafe",
  "answers": {
    "department": {
      "type": "choice",
      "choice": "billing",
      "confidence": 0.82,
      "probabilities": { "billing": 0.91, "technical": 0.09 }
    },
    "is_urgent": { "type": "noul", "noul": 0.87 }
  },
  "usage": { "input_tokens": 312, "output_tokens": 48 }
}
```

`state`, `instructions`, and criteria values accept a string or arbitrary JSON. There is no streaming; the answers arrive in one response.

The same model is also reachable from an OpenAI client on `/v1/chat/completions`: put the identical request JSON in the last `user` message as a string, and the answers come back as `message.content`. Earlier turns, system instructions, and text-generation settings are ignored. With `stream: true` the finished answers arrive as one content chunk followed by the usage chunk. Prefer `/alpha/decisions` where you can post the native shape.

Supply relevant facts in `state`; Jev can be confident even when facts are missing. Interpret scores using `legend`, and handle counting, arithmetic, and date comparisons in code. Questions are evaluated independently.

The context limit is 64k tokens for `state` and all questions together, and 32k for `state` plus the longest question.

#### `POST` `/v1/messages` — Create Message (Anthropic-compatible)

Anthropic Messages API for Claude Code, the Anthropic SDKs, and other Messages clients. Point the client's base URL at `https://gen.pollinations.ai` and authenticate with `Authorization: Bearer`.
JSON request bodies may be up to 32 MiB, including inline images.

Runs every model that lists `/v1/messages` in `supported_endpoints`. These are the same text models as Chat Completions, with the same balance checks, key permissions, rate limits, caching, and billing. Supports streaming, tools, images, PDF documents (base64), system prompts, stop sequences (ignored by models that reject them), `cache_control`, and thinking. Thinking maps to `reasoning_effort`; provider reasoning returns as `thinking` blocks.

When a conversation holds more images than the model's `max_reference_images`, the oldest images, including those in tool results, are each replaced with the text `[image omitted: over the N-image limit]`. Images are replaced in blocks of one fifth of the limit (at most 10), so the prompt prefix stays the same between cuts and prompt caching keeps working. Images after the last assistant message are replaced only when they alone exceed the limit.

Errors use Anthropic's error shape. Authenticate with a bearer token or `x-api-key`; `count_tokens`, batches, files, and server tools are not supported.

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `model` * | `string` | Pollinations text model. Models that support this endpoint list `/v1/messages` in `supported_endpoints`. |
| `max_tokens` * | `integer` | Maximum generated tokens, including reasoning for reasoning models. Grok models apply it to the visible answer only: their reasoning is billed on top and is set by thinking effort. An answer that reaches the limit returns stop_reason max_tokens, even with no text, and is billed from reported usage, including reasoning tokens. Increase the limit or reduce thinking effort. · min: `1` |
| `messages` * | `object`[] | — |
| `messages[].role` * | `"user"` \| `"assistant"` \| `"system"` | — |
| `messages[].content` * | `string` \| `object`[] | — |
| `system` | `string` \| `object`[] | — |
| `stream` | `boolean` | — |
| `stop_sequences` | `string`[] | Custom text sequences that stop generation (up to 4). |
| `temperature` | `number` | — |
| `top_p` | `number` | — |
| `safe` | `any` | Safety features: comma-separated list of privacy, secrets, sexual, violence, shield, true, nsfw. true enables privacy,secrets; nsfw enables sexual,violence. Also accepted in the Pollinations-Safe header. Omitting safe, or sending false or the string "0", adds no optional checks; checks a model or agent requires still apply. Enabled checks add a safety fee, paid by the caller. |
| `tools` | `object`[] | — |
| `tools[].type` | `string` | — |
| `tools[].name` * | `string` | — |
| `tools[].description` | `string` | — |
| `tools[].input_schema` | `object` | — |
| `tool_choice` | `object` | — |
| `tool_choice.type` * | `"auto"` \| `"any"` \| `"tool"` \| `"none"` | — |
| `tool_choice.name` | `string` | — |
| `tool_choice.disable_parallel_tool_use` | `boolean` | — |
| `thinking` | `object` | — |
| `thinking.type` * | `string` | — |
| `thinking.budget_tokens` | `integer` | min: `1024` |
| `output_config` | `object` | — |
| `output_config.effort` | `string` | — |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json`, `text/event-stream` — Message JSON or Messages SSE stream

Returns [`CreateMessageResponse`](#createmessageresponse).

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/v1/messages" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"openai/gpt-5.4-nano","max_tokens":1024,"messages":[{"role":"user","content":"Hello"}]}'
```

```json
{
  "id": "string",
  "type": "message",
  "role": "assistant",
  "model": "string",
  "content": [
    {
      "type": "text",
      "text": "string"
    }
  ],
  "stop_reason": "string",
  "stop_sequence": "string"
}
```

---

#### `POST` `/v1/chat/completions` — Chat Completions

Generate text responses using AI models. Fully compatible with the OpenAI Chat Completions API. Use an OpenAI SDK by pointing it to `https://gen.pollinations.ai/v1`.

Supports streaming, function calling, vision (image input), structured outputs, and reasoning/thinking modes depending on the model.
JSON request bodies may be up to 100 MiB when inline media use image_url.url, video_url.url, or file.file_url data URIs. Larger requests also accept PDF file_data on OpenRouter models (a PDF data URI or raw base64 with mime_type application/pdf). For requests over 16 MiB, each inline media item may be up to 20 MiB and the chat JSON must shrink below 16 MiB after media are replaced with URLs. Temporary Media links are unlisted and readable by anyone with the URL. Inputs are scheduled for deletion after two days.

Successful text JSON responses contain usage. Text streams contain a usage chunk before `[DONE]`; missing text-provider usage fails the response.

Metadata is passed unchanged to endpoint agents; see the agent’s documentation for supported keys.

Identical requests may be answered from a shared cache. Change the prompt or `seed` to get a new answer.

Media models that advertise this endpoint in `/models` also accept text prompts. Only the last user message's text is used (or a string `input` on Responses); history, instructions and text-generation settings are ignored. Empty prompts, malformed Unicode and prompts consisting only of `.` or `..` return HTTP 400. Attachments are not supported; reference-required models return their normal missing-input error. Dialogue models expect one `<voice>: <text>` turn per line. Images return a Markdown image embed; audio, video and 3D return a Markdown link. Both include the plain public URL. With `stream: true`, events are emitted after generation finishes. Media is billed normally, without text-token usage: Responses returns `usage: null`; Chat JSON omits `usage`, while Chat streaming chunks contain `usage: null` and have no final usage chunk. Use the native media endpoints for generation settings.

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `messages` * | `object`[] | — |
| `model` | `string` | AI model for text generation. See /v1/models for full list. A comma-separated list of up to four models of the same category is tried in order; each is charged at its own price, and only the model that answers is charged. · default: `"openai/gpt-5.4-nano"` |
| `system` | `any` | Optional system prompt prepended before `messages` (same extension as GET /text). |
| `metadata` | `object` \| `null` | Passed unchanged to endpoint agents. Each agent documents the metadata keys it accepts. |
| `modalities` | `"text"` \| `"audio"`[] | — |
| `audio` | `object` | — |
| `audio.voice` * | enum (13) — `"alloy"`, `"echo"`, `"fable"`, … | — |
| `audio.format` * | `"wav"` \| `"mp3"` \| `"flac"` \| `"opus"` \| `"pcm16"` | — |
| `frequency_penalty` | `number` \| `null` | — |
| `repetition_penalty` | `number` \| `null` | — |
| `logit_bias` | `object` \| `null` | default: `null` |
| `logprobs` | `any` | — |
| `top_logprobs` | `integer` \| `null` | — |
| `max_tokens` | `integer` \| `null` | Maximum generated tokens, including reasoning. Grok models apply it to the visible answer only: their reasoning is billed on top and is set by reasoning effort. An answer that reaches the limit is returned with finish_reason length, even with no text, and billed from provider-reported usage, including reasoning tokens. Increase the limit or reduce reasoning effort. Some Astra and Sol routes raise positive limits below 16 to 16. Usage up to that limit is billable. Other routes may reject limits below their minimum with 400 output_token_limit_exceeded without charge. |
| `max_completion_tokens` | `integer` \| `null` | Maximum generated tokens, including reasoning. Grok models apply it to the visible answer only: their reasoning is billed on top and is set by reasoning effort. An answer that reaches the limit is returned with finish_reason length, even with no text, and billed from provider-reported usage, including reasoning tokens. Increase the limit or reduce reasoning effort. Some Astra and Sol routes raise positive limits below 16 to 16. Usage up to that limit is billable. Other routes may reject limits below their minimum with 400 output_token_limit_exceeded without charge. |
| `presence_penalty` | `number` \| `null` | — |
| `response_format` | `object` | — |
| `seed` | `integer` \| `null` | Seed for reproducible text generation on supported models. -1 requests a fresh random seed and generation for each request. |
| `stop` | `any` \| `string`[] | — |
| `stream` | `any` | default: `false` |
| `stream_options` | `object` \| `null` | — |
| `safe` | `any` | Safety features: comma-separated list of privacy, secrets, sexual, violence, shield, true, nsfw. true enables privacy,secrets; nsfw enables sexual,violence. Also accepted in the Pollinations-Safe header. Omitting safe, or sending false or the string "0", adds no optional checks; checks a model or agent requires still apply. Enabled checks add a safety fee, paid by the caller. |
| `reasoning_effort` | enum (7) — `"none"`, `"minimal"`, `"low"`, … | Requests reasoning depth for models that support adjustable reasoning. "none" requests no reasoning. |
| `web_search_options` | `object` | Perplexity Sonar search context size: how much page content each web search reads. Larger sizes use more input tokens. |
| `web_search_options.search_context_size` * | `"low"` \| `"medium"` \| `"high"` | — |
| `temperature` | `number` \| `null` | Sampling controls are ignored for model families that do not consistently support them, regardless of reasoning mode. |
| `top_p` | `number` \| `null` | — |
| `tools` | `object`[] | — |
| `tool_choice` | `"none"` \| `"auto"` \| `"required"` \| `object` | — |
| `parallel_tool_calls` | `boolean` | — |
| `user` | `string` | — |
| `prompt_cache_key` | `string` | — |
| `prompt_cache_options` | [`PromptCacheOptions`](#promptcacheoptions) | — |
| `prompt_cache_retention` | `"in_memory"` \| `"24h"` | — |
| `function_call` | `"none"` \| `"auto"` \| `object` | — |
| `functions` | `object`[] | — |
| `functions[].description` | `string` | — |
| `functions[].name` * | `string` | — |
| `functions[].parameters` | `object` | — |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json`, `text/event-stream` — Chat completion JSON or SSE stream

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/v1/chat/completions" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"openai/gpt-5.4-nano","messages":[{"role":"user","content":"Hello!"}]}'
```

```json
{
  "id": "chatcmpl-abc123",
  "object": "chat.completion",
  "created": 1700000000,
  "model": "openai/gpt-5.4-nano",
  "choices": [
    {
      "index": 0,
      "message": {
        "role": "assistant",
        "content": "Hello! How can I help you today?"
      },
      "finish_reason": "stop"
    }
  ],
  "usage": {
    "prompt_tokens": 10,
    "completion_tokens": 12,
    "total_tokens": 22
  }
}
```

---

#### `POST` `/alpha/decisions` — Create Decision

Answer typed questions about a state and get calibrated probabilities instead of free text. Request-compatible with the OpenRouter decisions API.

Each question is one of three types. `choice` selects among named options and returns the chosen key with per-option probabilities. `score` rates on an ordered scale and returns a fractional position plus a `legend` mapping each index back to its rung. Read the legend before interpreting the score. `noul` returns the probability that a yes/no proposition is true.

Questions are answered independently and returned under the keys you supplied. `state`, `instructions`, and criteria values accept a string or arbitrary JSON.

Confidence can stay high when facts are missing, so supply the facts that matter. Counting, arithmetic, and date comparisons belong in your code, not in a question.

Models that support this endpoint list `/alpha/decisions` in `supported_endpoints`. The response is JSON only; there is no streaming.

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `model` | `string` | Decision model to use. Defaults to `jev`. See the `/models` endpoint for models that list `/alpha/decisions` in `supported_endpoints`. |
| `state` * | `string` \| `object` \| `any`[] | The facts to decide on. Confidence can stay high when facts are missing, so supply what is relevant rather than everything. |
| `questions` * | `object` | Questions to answer about the state, keyed by a name you choose. Each question is evaluated independently and answered under the same key. |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Decision answers with token usage

| Field | Type | Description |
|---|---|---|
| `id` * | `string` | — |
| `model` * | `string` | The model that answered. |
| `provider` * | `string` | Publisher of the model that answered. |
| `answers` * | `object` | One answer per question, under the same key. |
| `usage` * | `object` | Token usage for the decision. Jev bills input tokens only. |
| `usage.input_tokens` * | `number` | — |
| `usage.output_tokens` * | `number` | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/alpha/decisions" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"state":"My payouts have been failing for 3 days.","questions":{"is_urgent":{"type":"noul","instructions":"Does this convey urgency?"}}}'
```

```json
{
  "id": "string",
  "model": "string",
  "provider": "TypeSafe"
}
```

---

#### `POST` `/v1/systemone` — Create Decision (System One path)

TypeSafe's System One path for clients that append `/v1/systemone` to a base URL. Same request, response, models, and billing as `POST /alpha/decisions`.

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `model` | `string` | Decision model to use. Defaults to `jev`. See the `/models` endpoint for models that list `/alpha/decisions` in `supported_endpoints`. |
| `state` * | `string` \| `object` \| `any`[] | The facts to decide on. Confidence can stay high when facts are missing, so supply what is relevant rather than everything. |
| `questions` * | `object` | Questions to answer about the state, keyed by a name you choose. Each question is evaluated independently and answered under the same key. |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Decision answers with token usage

| Field | Type | Description |
|---|---|---|
| `id` * | `string` | — |
| `model` * | `string` | The model that answered. |
| `provider` * | `string` | Publisher of the model that answered. |
| `answers` * | `object` | One answer per question, under the same key. |
| `usage` * | `object` | Token usage for the decision. Jev bills input tokens only. |
| `usage.input_tokens` * | `number` | — |
| `usage.output_tokens` * | `number` | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/v1/systemone" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"state":"My payouts have been failing for 3 days.","questions":{"is_urgent":{"type":"noul","instructions":"Does this convey urgency?"}}}'
```

```json
{
  "id": "string",
  "model": "string",
  "provider": "TypeSafe"
}
```

---

#### `POST` `/v1/responses` — Create Response

Generate a stateless OpenAI-compatible Response through a model that advertises `/v1/responses` in `supported_endpoints`.
JSON bodies up to 32 MiB are accepted inline. Authenticated requests with Content-Length may reach 100 MiB when inline media can be replaced with URLs. Above 32 MiB, each encoded item is limited to 20 MiB and the remaining JSON to 16 MiB. Supported fields are `input_image.image_url`, `input_video.video_url` where supported, and PDF `input_file.file_url` or `input_file.file_data` (data URI or raw base64 with a .pdf filename). Model and provider limits still apply. Routes requiring inline conversion accept up to 20 MiB of decoded media in total. Image conversion defaults to eight images unless the model declares its own limit.
Temporary Media links are unlisted and readable by anyone with the URL. Inputs are excluded from your library and scheduled for deletion after two days.

Built-in models use their configured Responses URL. Community text models and endpoint agents registered with the Responses API use their selected URL for both Responses and adapted Chat requests. Managed prompt agents serialize Responses JSON and SSE around their configured prompt and MCP tool loop. Every other text model, including community models registered with Chat Completions, runs through the Chat Completions pipeline with the same billing, key permissions, safety, rate limits, caching and fallback; `max_tool_calls`, automatic `truncation`, `top_logprobs` and hosted tools return 400 on these models.

OpenAI prompt_cache_options and prompt_cache_breakpoint controls pass through direct Responses requests and Chat requests adapted to Responses. Omit the cache TTL or set it to 30m. Managed prompt agents preserve caller breakpoints or apply an explicit breakpoint after their configured static prompt.

Response storage, previous response IDs, conversations, background execution, and item references are not supported; encrypted reasoning items may be replayed in input. Prompt and code agents execute their own tools on the server and return caller-supplied function calls for the client to execute. Replay output items with matching function_call_output results to continue. Completed MCP pairs are history, not client tool requests. Caller tool names must not start with mcp__; tool_choice supports only auto.

When a conversation holds more images than the model's `max_reference_images`, the oldest images, including those in tool results, are each replaced with the text `[image omitted: over the N-image limit]`. Images are replaced in blocks of one fifth of the limit (at most 10), so the prompt prefix stays the same between cuts and prompt caching keeps working. Images after the last model output are never replaced; if they alone exceed the limit, the request returns HTTP 400.

Successful text JSON responses and terminal streaming events contain usage; missing text-provider usage fails the response.

Metadata is passed unchanged to endpoint agents; see the agent’s documentation for supported keys.

Media models that advertise this endpoint in `/models` also accept text prompts. Only the last user message's text is used (or a string `input` on Responses); history, instructions and text-generation settings are ignored. Empty prompts, malformed Unicode and prompts consisting only of `.` or `..` return HTTP 400. Attachments are not supported; reference-required models return their normal missing-input error. Dialogue models expect one `<voice>: <text>` turn per line. Images return a Markdown image embed; audio, video and 3D return a Markdown link. Both include the plain public URL. With `stream: true`, events are emitted after generation finishes. Media is billed normally, without text-token usage: Responses returns `usage: null`; Chat JSON omits `usage`, while Chat streaming chunks contain `usage: null` and have no final usage chunk. Use the native media endpoints for generation settings.

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `model` | `string` | default: `"openai/gpt-5.4-nano"` |
| `input` * | `string` \| `any`[] | — |
| `instructions` | `any` | — |
| `reasoning` | `object` \| `null` | — |
| `max_output_tokens` | `integer` \| `null` | Maximum generated tokens, including reasoning. Grok models apply it to the visible answer only: their reasoning is billed on top and is set by reasoning effort. A response that reaches the limit returns status incomplete with reason max_output_tokens, even with no text, and is billed from reported usage, including reasoning tokens. Increase the limit or reduce reasoning effort. Some Astra and Sol routes raise positive limits below 16 to 16. Usage up to that limit is billable. Other routes may reject limits below their minimum with 400 output_token_limit_exceeded without charge. |
| `max_tool_calls` | `integer` \| `null` | — |
| `stream` | `boolean` | default: `false` |
| `stream_options` | `object` \| `null` | — |
| `store` | `"false"` | default: `false` |
| `previous_response_id` | `null` | — |
| `conversation` | `null` | — |
| `background` | `"false"` \| `null` | — |
| `include` | enum (7) — `"reasoning.encrypted_content"`, `"web_search_call.action.sources"`, `"code_interpreter_call.outputs"`, …[] \| `null` | — |
| `context_management` | `any`[] \| `null` | — |
| `prompt` | `null` | — |
| `text` | `object` | — |
| `tools` | `object`[] | — |
| `tools[].type` * | `"function"` | — |
| `tools[].name` * | `string` | — |
| `tools[].description` | `any` | — |
| `tools[].parameters` | `object` \| `null` | — |
| `tools[].strict` | `any` | — |
| `tool_choice` | `any` | — |
| `parallel_tool_calls` | `boolean` | — |
| `metadata` | `object` \| `null` | — |
| `client_metadata` | `object` \| `null` | — |
| `user` | `string` | — |
| `safety_identifier` | `string` | max length: `64` |
| `prompt_cache_key` | `string` | — |
| `prompt_cache_options` | [`PromptCacheOptions`](#promptcacheoptions) | — |
| `prompt_cache_retention` | `"in_memory"` \| `"24h"` | — |
| `service_tier` | `string` | — |
| `temperature` | `number` \| `null` | — |
| `top_p` | `number` \| `null` | — |
| `top_logprobs` | `integer` \| `null` | — |
| `frequency_penalty` | `number` \| `null` | — |
| `presence_penalty` | `number` \| `null` | — |
| `truncation` | `"auto"` \| `"disabled"` \| `null` | — |
| `safe` | `any` | Safety features: comma-separated list of privacy, secrets, sexual, violence, shield, true, nsfw. true enables privacy,secrets; nsfw enables sexual,violence. Also accepted in the Pollinations-Safe header. Omitting safe, or sending false or the string "0", adds no optional checks; checks a model or agent requires still apply. Enabled checks add a safety fee, paid by the caller. |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json`, `text/event-stream` — Responses JSON or semantic Responses SSE

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/v1/responses" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"openai/gpt-5.4-nano","input":"Hello!"}'
```

```json
{
  "id": "string",
  "object": "response",
  "model": "string",
  "status": "completed",
  "output": [
    {
      "type": "string"
    }
  ]
}
```

---

#### `POST` `/text` — Text Generation With Messages

Generate text from an OpenAI-style messages array and return the assistant content directly.

Use `/v1/chat/completions` when you need the full OpenAI-compatible JSON response.

Identical requests may be answered from a shared cache. Change the prompt or `seed` to get a new answer.

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `messages` * | `object`[] | — |
| `model` | `string` | AI model for text generation. See /v1/models for full list. A comma-separated list of up to four models of the same category is tried in order; each is charged at its own price, and only the model that answers is charged. · default: `"openai/gpt-5.4-nano"` |
| `system` | `any` | Optional system prompt prepended before `messages` (same extension as GET /text). |
| `metadata` | `object` \| `null` | Passed unchanged to endpoint agents. Each agent documents the metadata keys it accepts. |
| `modalities` | `"text"` \| `"audio"`[] | — |
| `audio` | `object` | — |
| `audio.voice` * | enum (13) — `"alloy"`, `"echo"`, `"fable"`, … | — |
| `audio.format` * | `"wav"` \| `"mp3"` \| `"flac"` \| `"opus"` \| `"pcm16"` | — |
| `frequency_penalty` | `number` \| `null` | — |
| `repetition_penalty` | `number` \| `null` | — |
| `logit_bias` | `object` \| `null` | default: `null` |
| `logprobs` | `any` | — |
| `top_logprobs` | `integer` \| `null` | — |
| `max_tokens` | `integer` \| `null` | Maximum generated tokens, including reasoning. Grok models apply it to the visible answer only: their reasoning is billed on top and is set by reasoning effort. An answer that reaches the limit is returned with finish_reason length, even with no text, and billed from provider-reported usage, including reasoning tokens. Increase the limit or reduce reasoning effort. Some Astra and Sol routes raise positive limits below 16 to 16. Usage up to that limit is billable. Other routes may reject limits below their minimum with 400 output_token_limit_exceeded without charge. |
| `max_completion_tokens` | `integer` \| `null` | Maximum generated tokens, including reasoning. Grok models apply it to the visible answer only: their reasoning is billed on top and is set by reasoning effort. An answer that reaches the limit is returned with finish_reason length, even with no text, and billed from provider-reported usage, including reasoning tokens. Increase the limit or reduce reasoning effort. Some Astra and Sol routes raise positive limits below 16 to 16. Usage up to that limit is billable. Other routes may reject limits below their minimum with 400 output_token_limit_exceeded without charge. |
| `presence_penalty` | `number` \| `null` | — |
| `response_format` | `object` | — |
| `seed` | `integer` \| `null` | Seed for reproducible text generation on supported models. -1 requests a fresh random seed and generation for each request. |
| `stop` | `any` \| `string`[] | — |
| `stream` | `any` | default: `false` |
| `stream_options` | `object` \| `null` | — |
| `safe` | `any` | Safety features: comma-separated list of privacy, secrets, sexual, violence, shield, true, nsfw. true enables privacy,secrets; nsfw enables sexual,violence. Also accepted in the Pollinations-Safe header. Omitting safe, or sending false or the string "0", adds no optional checks; checks a model or agent requires still apply. Enabled checks add a safety fee, paid by the caller. |
| `reasoning_effort` | enum (7) — `"none"`, `"minimal"`, `"low"`, … | Requests reasoning depth for models that support adjustable reasoning. "none" requests no reasoning. |
| `web_search_options` | `object` | Perplexity Sonar search context size: how much page content each web search reads. Larger sizes use more input tokens. |
| `web_search_options.search_context_size` * | `"low"` \| `"medium"` \| `"high"` | — |
| `temperature` | `number` \| `null` | Sampling controls are ignored for model families that do not consistently support them, regardless of reasoning mode. |
| `top_p` | `number` \| `null` | — |
| `tools` | `object`[] | — |
| `tool_choice` | `"none"` \| `"auto"` \| `"required"` \| `object` | — |
| `parallel_tool_calls` | `boolean` | — |
| `user` | `string` | — |
| `prompt_cache_key` | `string` | — |
| `prompt_cache_options` | [`PromptCacheOptions`](#promptcacheoptions) | — |
| `prompt_cache_retention` | `"in_memory"` \| `"24h"` | — |
| `function_call` | `"none"` \| `"auto"` \| `object` | — |
| `functions` | `object`[] | — |
| `functions[].description` | `string` | — |
| `functions[].name` * | `string` | — |
| `functions[].parameters` | `object` | — |

<sub>`*` = required field</sub>

📤 **Response** · `200` — Generated text response, audio bytes, JSON message object, or SSE when stream=true

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/text" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"Hello!"}],"model":"openai/gpt-5.4-nano"}'
```

---

#### `GET` `/text/{prompt}` — Simple Text Generation

Generate text from a prompt via a simple GET request. Returns plain text.

This is a simplified alternative to the OpenAI-compatible `/v1/chat/completions` endpoint for quick prototyping or simple integrations.

Identical requests may be answered from a shared cache. Change the prompt or `seed` to get a new answer.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `prompt` * | `path` | `string` | Text prompt for generation |
| `model` | `query` | `string` | Text model to use. See /v1/models or /text/models for the full list of available models. · default: `"openai/gpt-5.4-nano"` |
| `seed` | `query` | `integer` | Optional seed for reproducible results on models that support it. Omitted by default. -1 requests a fresh random seed and generation for each request. · min: `-1` |
| `system` | `query` | `string` | System prompt to set the model's behavior and context. Acts as initial instructions before the user prompt. |
| `json` | `query` | `boolean` | When true, the model returns valid JSON. Useful for structured data extraction. |
| `temperature` | `query` | `number` | Controls randomness. Lower values (e.g. 0.2) produce more focused output, higher values (e.g. 1.5) produce more creative output. Range: 0.0 to 2.0. Sampling controls are ignored for model families that do not consistently support them, regardless of reasoning mode. |
| `top_p` | `query` | `number` | — |
| `presence_penalty` | `query` | `number` | — |
| `frequency_penalty` | `query` | `number` | — |
| `repetition_penalty` | `query` | `number` | — |
| `max_tokens` | `query` | `integer` | — |
| `max_completion_tokens` | `query` | `integer` | — |
| `reasoning_effort` | `query` | `string` | — |
| `voice` | `query` | `string` | — |
| `stream` | `query` | `boolean` | Stream the response as it's generated, using Server-Sent Events (SSE). Each chunk contains partial text. |
| `safe` | `query` | `any` | Safety features: comma-separated list of privacy, secrets, sexual, violence, shield, true, nsfw. true enables privacy,secrets; nsfw enables sexual,violence. Also accepted in the Pollinations-Safe header. Omitting safe, or sending false or the string "0", adds no optional checks; checks a model or agent requires still apply. Enabled checks add a safety fee, paid by the caller. |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `text/plain` — Generated text response

💻 **Example**

```bash
curl "https://gen.pollinations.ai/text/Write%20a%20haiku%20about%20coding?model=openai%2Fgpt-5.4-nano" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

### Image

Generate images from text prompts via a simple GET request. Returns JPEG, PNG, or SVG depending on the selected model.

```
https://gen.pollinations.ai/image/a%20cat%20in%20space?model=black-forest-labs/flux.1-schnell
```

Without a key, only an already cached URL returns an image. Generating a new
image needs `Authorization: Bearer YOUR_API_KEY`.

**Available models:** hotshotco/hotshot-xl, stability-ai/stable-diffusion-3.5-large, stability-ai/stable-image-core, krea/krea-2-medium, black-forest-labs/flux.1-kontext-pro, black-forest-labs/flux.1.1-pro, black-forest-labs/flux.2-pro, black-forest-labs/flux-3-image, black-forest-labs/flux-3-1-image, black-forest-labs/flux-3-image-klein, black-forest-labs/flux.2-flex, black-forest-labs/flux.2-max, microsoft/mai-image-2.6-flash, microsoft/mai-image-2.6, microsoft/mai-image-2.7, microsoft/mai-image-2.7-flash, google/gemini-2.5-flash-image, google/gemini-3.1-flash-image, google/gemini-3.1-flash-lite-image, google/gemini-nano-banana-3, google/gemini-nano-banana-2.1, google/gemini-3-pro-image, bytedance/seedream-5.0-lite, bytedance-seed/seedream-5-5, bytedance/seedream-5.0-flash, bytedance/seedream-5.0-pro, bytedance/seedream-4.0, bytedance/seedream-4.5, ideogram-ai/ideogram-v4-turbo, ideogram-ai/ideogram-vector-1, ideogram-ai/ideogram-v4-balanced, ideogram-ai/ideogram-v4-quality, openai/gpt-image-1-mini, openai/gpt-image-1.5, openai/gpt-image-2, openai/gpt-image-2.5-flare, openai/gpt-image-2.5-sunburst, openai/gpt-image-2.6-flare, openai/gpt-image-2.6-sunburst, black-forest-labs/flux.1-schnell, meta/muse-image-2, tongyi-mai/z-image-turbo, openmoss/moss-image, alibaba/wan-2.7-image, alibaba/wan-2.7-image-pro, qwen/qwen-image, qwen/qwen-image-2.1, qwen/qwen-image-2.1-turbo, qwen/qwen-image-2.1-pro, qwen/qwen-image-3, x-ai/grok-imagine-image, x-ai/grok-imagine-image-2.0, recraft/recraft-v4.1-pro-vector, sourceful/riverflow-v2.7-pro, recraft/recraft-v4.1-vector, quiverai/arrow-2, recraft/recraft-v4.1-flash, minimax/minimax-h3-image, minimax/minimax-h3-image-highspeed, black-forest-labs/flux.2-klein-4b, prunaai/p-image, prunaai/p-image-edit, inferenceport-ai/lightning-image-turbo

### Community image models

Community image models use a `community/owner/model` id and support generation through `/image/{prompt}` and `/v1/images/generations`. The registration test adds image input and `/v1/images/edits` metadata when the registrant's edit endpoint succeeds. OpenAI-compatible responses default to `b64_json`; set `response_format: "url"` for a stored media URL. See `/image/models` for the live model list and supported endpoints.

#### `GET` `/image/{prompt}` — Generate Image

Generate an image from a text prompt. Returns JPEG, PNG, WebP, GIF, or SVG depending on the selected model.

Identical requests may be answered from a shared cache. Change the prompt or `seed` to get a new image.

**Available models:** `hotshotco/hotshot-xl`, `stability-ai/stable-diffusion-3.5-large`, `stability-ai/stable-image-core`, `krea/krea-2-medium`, `black-forest-labs/flux.1-kontext-pro`, `black-forest-labs/flux.1.1-pro`, `black-forest-labs/flux.2-pro`, `black-forest-labs/flux-3-image`, `black-forest-labs/flux-3-1-image`, `black-forest-labs/flux-3-image-klein`, `black-forest-labs/flux.2-flex`, `black-forest-labs/flux.2-max`, `microsoft/mai-image-2.6-flash`, `microsoft/mai-image-2.6`, `microsoft/mai-image-2.7`, `microsoft/mai-image-2.7-flash`, `google/gemini-2.5-flash-image`, `google/gemini-3.1-flash-image`, `google/gemini-3.1-flash-lite-image`, `google/gemini-nano-banana-3`, `google/gemini-nano-banana-2.1`, `google/gemini-3-pro-image`, `bytedance/seedream-5.0-lite`, `bytedance-seed/seedream-5-5`, `bytedance/seedream-5.0-flash`, `bytedance/seedream-5.0-pro`, `bytedance/seedream-4.0`, `bytedance/seedream-4.5`, `ideogram-ai/ideogram-v4-turbo`, `ideogram-ai/ideogram-vector-1`, `ideogram-ai/ideogram-v4-balanced`, `ideogram-ai/ideogram-v4-quality`, `openai/gpt-image-1-mini`, `openai/gpt-image-1.5`, `openai/gpt-image-2`, `openai/gpt-image-2.5-flare`, `openai/gpt-image-2.5-sunburst`, `openai/gpt-image-2.6-flare`, `openai/gpt-image-2.6-sunburst`, `black-forest-labs/flux.1-schnell`, `meta/muse-image-2`, `tongyi-mai/z-image-turbo`, `openmoss/moss-image`, `alibaba/wan-2.7-image`, `alibaba/wan-2.7-image-pro`, `qwen/qwen-image`, `qwen/qwen-image-2.1`, `qwen/qwen-image-2.1-turbo`, `qwen/qwen-image-2.1-pro`, `qwen/qwen-image-3`, `x-ai/grok-imagine-image`, `x-ai/grok-imagine-image-2.0`, `recraft/recraft-v4.1-pro-vector`, `sourceful/riverflow-v2.7-pro`, `recraft/recraft-v4.1-vector`, `quiverai/arrow-2`, `recraft/recraft-v4.1-flash`, `minimax/minimax-h3-image`, `minimax/minimax-h3-image-highspeed`, `black-forest-labs/flux.2-klein-4b`, `prunaai/p-image`, `prunaai/p-image-edit`, `inferenceport-ai/lightning-image-turbo`. `tongyi-mai/z-image-turbo` is the default.

Browse all available models and their capabilities at [`/image/models`](https://gen.pollinations.ai/image/models).

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `prompt` * | `path` | `string` | Text description of the image to generate |
| `model` | `query` | `string` | Model to use. See /image/models for the current canonical IDs and aliases. A comma-separated list of up to four models of the same category is tried in order; each is charged at its own price, and only the model that answers is charged. · default: `"tongyi-mai/z-image-turbo"` |
| `width` | `query` | `integer` | Width in pixels. For images, model-specific constraints apply. `black-forest-labs/flux.1-schnell` (`flux`) accepts 64–8192 px per side on its primary backend. It scales oversized requests down proportionally to the backend cap (810,000 or 1,048,576 pixels), then snaps to a size within the cap with sides divisible by 8 and a pixel count divisible by 65,536. Aspect ratios within 5% of the target are treated as equally close. Among equally close ratios it chooses the smallest size at or above the target pixel count, or the largest below it if none fits. The `X-Image-Dimensions` response header reports the produced size when available. `flux-2-pro`, `flux-2-flex`, and the `microsoft/mai-image-*` models require multiples of 16 (MAI also needs at least 768 px per side and at most 2,359,296 total pixels). `tongyi-mai/z-image-turbo` and `black-forest-labs/flux.2-klein-4b` need at least 256 px per side and at most 2,359,296 total pixels. `openmoss/moss-image` needs at least 256 px per side (rounded to multiples of 16) and at most 2,097,152 total pixels. `black-forest-labs/flux.1.1-pro` requires 256–1440 px per side in multiples of 32 and at most 1.6 megapixels. For video models, used for aspect ratio; use `resolution` to select a resolution tier. · default: `1024` |
| `height` | `query` | `integer` | Height in pixels. For images, model-specific constraints apply. `black-forest-labs/flux.1-schnell` (`flux`) accepts 64–8192 px per side on its primary backend. It scales oversized requests down proportionally to the backend cap (810,000 or 1,048,576 pixels), then snaps to a size within the cap with sides divisible by 8 and a pixel count divisible by 65,536. Aspect ratios within 5% of the target are treated as equally close. Among equally close ratios it chooses the smallest size at or above the target pixel count, or the largest below it if none fits. The `X-Image-Dimensions` response header reports the produced size when available. `flux-2-pro`, `flux-2-flex`, and the `microsoft/mai-image-*` models require multiples of 16 (MAI also needs at least 768 px per side and at most 2,359,296 total pixels). `tongyi-mai/z-image-turbo` and `black-forest-labs/flux.2-klein-4b` need at least 256 px per side and at most 2,359,296 total pixels. `openmoss/moss-image` needs at least 256 px per side (rounded to multiples of 16) and at most 2,097,152 total pixels. `black-forest-labs/flux.1.1-pro` requires 256–1440 px per side in multiples of 32 and at most 1.6 megapixels. For video models, used for aspect ratio; use `resolution` to select a resolution tier. · default: `1024` |
| `seed` | `query` | `integer` | Seed for reproducible results. Identical requests return the cached result; -1 maps to a fixed seed, not a random one, so pass a new seed for a new result. Supported by: black-forest-labs/flux.1-schnell, black-forest-labs/flux.1.1-pro, tongyi-mai/z-image-turbo, openmoss/moss-image, black-forest-labs/flux.2-klein-4b, bytedance/seedance-2.0, google/veo-3.1-fast, google/gemini-omni-1.2-flash. Other models ignore this parameter. · default: `0` · range: `-1…2147483647` |
| `safe` | `query` | `any` | Safety features: comma-separated list of privacy, secrets, sexual, violence, shield, true, nsfw. true enables privacy,secrets; nsfw enables sexual,violence. Also accepted in the Pollinations-Safe header. Omitting safe, or sending false or the string "0", adds no optional checks; checks a model or agent requires still apply. Enabled checks add a safety fee, paid by the caller. |
| `quality` | `query` | `"low"` \| `"medium"` \| `"high"` \| `"hd"` \| `"auto"` | Image quality level. Supported by GPT Image models and `grok-imagine-image-2.0`. For `prunaai/p-video-edit`, `high` or `hd` selects full quality; other values use the cheaper draft quality. · default: `"medium"` |
| `image` | `query` | `string` | Reference image URL(s) for image editing or video generation. Separate multiple URLs with `\|` or `,`. **Image models:** Used for editing or style reference. **Video models:** `image[0]` is the starting frame; `image[1]` is the optional ending frame. Check `start_frame` and `end_frame` in `video_capabilities` on `/video/models`. Each accepts one image. |
| `reference_images` | `query` | `string` | Video models only: public HTTP(S) image URLs for visual guidance, separate from first/last-frame controls. Separate multiple URLs with `\|`; commas inside URLs are preserved. See `video_capabilities`, `max_reference_images` and `frame_conflicts` on `/video/models`. |
| `reference_videos` | `query` | `string` | Video models only: public HTTP(S) video URLs for motion or style guidance. For Seedance motion transfer, send one continuous shot without scene cuts and start the prompt with the motion instruction, naming the clip `@Video1` (2.5) or `[Video1]` (2.0), for example `Transfer the exact movement and timing from @Video1: ...`. For `prunaai/p-video-upscale`, supply one source video. The returned resolution sets the billed rate, including if the source is larger than the requested resolution. Separate multiple URLs with `\|`; commas inside URLs are preserved. See `video_capabilities`, `max_reference_videos` and `frame_conflicts` on `/video/models`. |
| `reference_audios` | `query` | `string` | Video models only: public HTTP(S) audio URLs for audio-driven generation. For `prunaai/p-video-2-pro-lipsync`, supply one source video and one replacement audio URL on `/video/lip-sync`. The output follows the shorter input up to 60 seconds. Omit duration, resolution, and aspect ratio. Separate multiple URLs with `\|`; commas inside URLs are preserved. See `video_capabilities`, `max_reference_audios` and `frame_conflicts` on `/video/models`. |
| `transparent` | `query` | `boolean` | Generate an image with a transparent background. Unsupported models return 400. |
| `output_format` | `query` | `"png"` \| `"webp"` \| `"gif"` | Animated GIF generation is supported by GPT Image 2.6 Flare and Sunburst. WebP is supported by Flare. |
| `frame_count` | `query` | `integer` | Required for GIF output; 2 to 16 frames. · range: `2…16` |
| `frame_duration_ms` | `query` | `integer` | Required for GIF output; 20 to 2000 ms per frame, with a 10-second total duration limit. · range: `20…2000` |
| `background` | `query` | `"auto"` \| `"opaque"` \| `"transparent"` | `transparent` is the same as `transparent=true`; GIF cannot have a transparent background. `auto` and `opaque` apply to GPT Image. |
| `resolution` | `query` | enum (8) — `"1k"`, `"2k"`, `"360p"`, … | Output resolution for image and video models that advertise `resolutions` in `/models`. The first advertised resolution is the default; requested tiers bill at their listed rate. |
| `task_type` | `query` | `"auto"` \| `"reference"` \| `"edit"` \| `"extend"` | How to use the reference media. Each model lists the values it accepts in `video_tasks` on `/video/models`; other values and models are rejected. `auto` (default) lets the model decide. `reference` makes a new clip guided by the media and needs at least one `reference_images`, `reference_videos` or `reference_audios` URL. `edit` changes the first reference video and follows its motion; the model description says how long the output is. `extend` continues the first reference video. Some models read `duration` as the length of the new part, others as the total length; the model description says which, and whether extend returns the whole clip or only the new part. Input video seconds are billed where the provider bills them. |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `image/jpeg`, `image/png`, `image/webp`, `image/gif`, `image/svg+xml` — Success - Returns the generated image

💻 **Example**

```bash
curl "https://gen.pollinations.ai/image/a%20beautiful%20sunset%20over%20mountains?model=tongyi-mai%2Fz-image-turbo&width=1024" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `POST` `/v1/images/generations` — Generate Image (OpenAI-compatible)

OpenAI-compatible image generation endpoint.

Generate images from text prompts. Supports `response_format: "url"` (returns the stored media URL; fetching it never generates an image) or `"b64_json"` (returns base64-encoded image data, default).
`hotshotco/hotshot-xl` returns a 512×512 animated GIF when selected. Omit `output_format` for this model.

`black-forest-labs/flux.1-schnell` (`flux`) accepts 64–8192 px per side on its primary backend. It scales oversized requests down proportionally to the backend cap (810,000 or 1,048,576 pixels), then snaps to a size within the cap with sides divisible by 8 and a pixel count divisible by 65,536. Aspect ratios within 5% of the target are treated as equally close. Among equally close ratios it chooses the smallest size at or above the target pixel count, or the largest below it if none fits. The `X-Image-Dimensions` response header reports the produced size when available.

**Authentication:** Include your secret key as `Authorization: Bearer YOUR_API_KEY`.

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `prompt` * | `string` | A text description of the desired image(s) · length: `1…32000` |
| `model` | `string` | The model to use for image generation · default: `"black-forest-labs/flux.1-schnell"` |
| `n` | `integer` | Number of images to generate (currently max 1) · default: `1` · range: `1…1` |
| `size` | `string` | Image size as WIDTHxHEIGHT (e.g., 1024x1024, 512x512), or `auto` for the model default · default: `"1024x1024"` |
| `aspect_ratio` | enum (7) — `"16:9"`, `"9:16"`, `"1:1"`, … | Optional aspect ratio when size is omitted or defaulted. Supported by GPT Image 2.6 Flare and by Sunburst for GIF generation. |
| `quality` | enum (6) — `"standard"`, `"hd"`, `"low"`, … | Image quality. OpenAI 'standard'/'hd' mapped to Pollinations equivalents · default: `"medium"` |
| `output_format` | `"png"` \| `"webp"` \| `"gif"` | GIF generation is supported by GPT Image 2.6 Flare and Sunburst and requires frame_count and frame_duration_ms. WebP is supported by Flare. |
| `frame_count` | `integer` | range: `2…16` |
| `frame_duration_ms` | `integer` | range: `20…2000` |
| `background` | `"auto"` \| `"opaque"` \| `"transparent"` | — |
| `seed` | `integer` \| `null` | Seed for reproducible results. Identical requests return the cached result; -1 maps to a fixed seed, not a random one, so pass a new seed for a new result. |
| `response_format` | `"url"` \| `"b64_json"` | Return format. "url" returns a stored media.pollinations.ai URL, "b64_json" returns base64-encoded image data · default: `"b64_json"` |
| `user` | `string` | End-user identifier for abuse tracking |
| `image` | `string` \| `string`[] | Reference image URL(s) for image-to-image generation (Pollinations extension) |
| `reference_images` | `any` | — |
| `reference_videos` | `any` | — |
| `reference_audios` | `any` | — |
| `task_type` | `any` | — |
| `resolution` | enum (8) — `"1k"`, `"2k"`, `"360p"`, … | Output resolution for resolution-priced image and video models (Pollinations extension) |
| `safe` | `any` | Safety features: comma-separated list of privacy, secrets, sexual, violence, shield, true, nsfw. true enables privacy,secrets; nsfw enables sexual,violence. Also accepted in the Pollinations-Safe header. Omitting safe, or sending false or the string "0", adds no optional checks; checks a model or agent requires still apply. Enabled checks add a safety fee, paid by the caller. |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Success

Returns [`CreateImageResponse`](#createimageresponse).

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/v1/images/generations" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"a serene mountain landscape at sunset","model":"black-forest-labs/flux.1-schnell","size":"1024x1024"}'
```

---

#### `POST` `/v1/images/edits` — Edit Image (OpenAI-compatible)

OpenAI-compatible image editing endpoint.

Edit images using a text prompt and one or more source images.
Accepts JSON with image URLs or multipart/form-data with file uploads.
Uploaded files, and base64 data URIs in JSON bodies over 1 MiB, (up to 20 MiB each) are stored at an unlisted media URL for about two days, as described under Media Storage.
Video models that advertise this endpoint in `/models` use the images as frame inputs. The Pollinations extensions `duration` (seconds) and `audio` (boolean) are forwarded in both JSON and multipart requests; supported values depend on the model.
Set response_format to "url" for a stored media URL, or "b64_json" for base64 image data (default).
Community image models forward edits to the registrant's OpenAI-compatible endpoint as multipart form data.

**Authentication:** Include your secret key as `Authorization: Bearer YOUR_API_KEY`.

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `prompt` * | `string` | A text description of the desired edit · length: `1…32000` |
| `image` * | `string` \| `object`[] | Source image(s). A URL string, or an array of {image_url} objects (OpenAI format) |
| `model` | `string` | The model to use for image editing. It must list image in input_modalities. · default: `"openai/gpt-image-1-mini"` |
| `n` | `integer` | Number of images to generate (currently max 1) · default: `1` · range: `1…1` |
| `size` | `string` | Image size as WIDTHxHEIGHT (e.g., 1024x1024, 512x512), or `auto` for the model default |
| `quality` | enum (6) — `"standard"`, `"hd"`, `"low"`, … | Image quality. OpenAI 'standard'/'hd' mapped to Pollinations equivalents · default: `"medium"` |
| `output_format` | `"png"` \| `"webp"` \| `"gif"` | GIF generation is supported by GPT Image 2.6 Flare and Sunburst and requires frame_count and frame_duration_ms. WebP is supported by Flare. |
| `frame_count` | `integer` | range: `2…16` |
| `frame_duration_ms` | `integer` | range: `20…2000` |
| `background` | `"auto"` \| `"opaque"` \| `"transparent"` | — |
| `seed` | `integer` \| `null` | Seed for reproducible results. Identical requests return the cached result; -1 maps to a fixed seed, not a random one, so pass a new seed for a new result. |
| `response_format` | `"url"` \| `"b64_json"` | Return format. "url" returns a stored media.pollinations.ai URL, "b64_json" returns base64-encoded image data · default: `"b64_json"` |
| `resolution` | enum (8) — `"1k"`, `"2k"`, `"360p"`, … | Output resolution for resolution-priced image and video models (Pollinations extension) |
| `safe` | `any` | Safety features: comma-separated list of privacy, secrets, sexual, violence, shield, true, nsfw. true enables privacy,secrets; nsfw enables sexual,violence. Also accepted in the Pollinations-Safe header. Omitting safe, or sending false or the string "0", adds no optional checks; checks a model or agent requires still apply. Enabled checks add a safety fee, paid by the caller. |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Success

Returns [`CreateImageResponse`](#createimageresponse).

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/v1/images/edits" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -F "image=@./input.png" \
  -F "prompt=make the sky a vivid sunset" \
  -F "model=black-forest-labs/flux.1-kontext-pro"
```

### Video

Generate videos from text prompts or reference images. Returns MP4.

```
https://gen.pollinations.ai/video/sunset%20timelapse?model=google/veo-3.1-fast&duration=4
```

**Available models:** google/veo-3.1-fast, google/gemini-omni-1.2-flash, bytedance/seedance-1-pro-fast, bytedance/seedance-2.0, bytedance/seedance-2.0-mini, bytedance/seedance-2.0-fast, alibaba/wan-2.6, alibaba/wan-2.2-fast, alibaba/wan-2.7, alibaba/wan-3.0, alibaba/happywan, alibaba/happywan-prime, x-ai/grok-imagine-video, x-ai/grok-imagine-video-1.5, x-ai/grok-imagine-video-1.5-lite, bytedance/seedance-2.5-flash, bytedance/seedance-2.5, bytedance/seedance-2.6, bytedance/seedance-2.6-flash, alibaba/happyhorse-1.1, kwaivgi/kling-v3.0-std, kwaivgi/kling-v3.0-pro, kwaivgi/kling-v4.0-flash, lightricks/ltx-2.5-fast, lightricks/ltx-2.5-pro, black-forest-labs/flux-3-max, black-forest-labs/flux-3.1-video, heygen/heygen-avatar-6, heygen/heygen-avatar-6-turbo, heygen/heygen-video-1, meta/muse-video-2, minimax/minimax-h3, minimax/minimax-h3-max, minimax/minimax-h3-max-turbo, prunaai/p-video, prunaai/p-video-2-pro-replace, prunaai/p-video-edit, prunaai/p-video-2-pro-lipsync, prunaai/p-video-upscale, mirelo/sfx-2.0

### Community video models

Community video models use a `community/owner/model` id and work on `/video/{prompt}`, `/image/{prompt}`, and `/v1/images/generations`. See `/video/models` for the live catalog and [Publish a Model](https://github.com/pollinations/pollinations/blob/main/BRING_YOUR_OWN_MODEL.md) for the synchronous publisher contract.

#### `GET` `/video/{prompt}` — Generate Video

Generate a video from a text prompt. Returns MP4.

**Available models:** `google/veo-3.1-fast`, `google/gemini-omni-1.2-flash`, `bytedance/seedance-1-pro-fast`, `bytedance/seedance-2.0`, `bytedance/seedance-2.0-mini`, `bytedance/seedance-2.0-fast`, `alibaba/wan-2.6`, `alibaba/wan-2.2-fast`, `alibaba/wan-2.7`, `alibaba/wan-3.0`, `alibaba/happywan`, `alibaba/happywan-prime`, `x-ai/grok-imagine-video`, `x-ai/grok-imagine-video-1.5`, `x-ai/grok-imagine-video-1.5-lite`, `bytedance/seedance-2.5-flash`, `bytedance/seedance-2.5`, `bytedance/seedance-2.6`, `bytedance/seedance-2.6-flash`, `alibaba/happyhorse-1.1`, `kwaivgi/kling-v3.0-std`, `kwaivgi/kling-v3.0-pro`, `kwaivgi/kling-v4.0-flash`, `lightricks/ltx-2.5-fast`, `lightricks/ltx-2.5-pro`, `black-forest-labs/flux-3-max`, `black-forest-labs/flux-3.1-video`, `heygen/heygen-avatar-6`, `heygen/heygen-avatar-6-turbo`, `heygen/heygen-video-1`, `meta/muse-video-2`, `minimax/minimax-h3`, `minimax/minimax-h3-max`, `minimax/minimax-h3-max-turbo`, `prunaai/p-video`, `prunaai/p-video-2-pro-replace`, `prunaai/p-video-edit`, `prunaai/p-video-2-pro-lipsync`, `prunaai/p-video-upscale`, `mirelo/sfx-2.0`.

Use `duration` to set video length, `aspectRatio` for orientation, and `audio` where the selected model supports audio output.

You can pass reference images via the `image` parameter: `image[0]` is the start frame, and `image[1]` is the end frame for models with `end_frame` in `video_capabilities`.

Models with `reference_images`, `reference_videos` or `reference_audios` in `video_capabilities` accept those URLs for guidance distinct from frame controls. Separate URLs with `|`; commas inside URLs are preserved.

Models with `video_tasks` take `task_type` to choose how the reference media is used: `edit` changes the first reference video, `extend` continues it. The model description says how long the output is and whether extend returns the whole clip or only the new part.

HappyWan and HappyWan Prime accept the same reference media. Set `task_type=edit` to restyle the first reference video at its own length, or `task_type=extend` to continue it.

`mirelo/sfx-2.0` adds sound effects to an existing video: pass exactly one `reference_videos` URL and describe the sound in the prompt. The output keeps the source dimensions. It covers the first 120 seconds, or the whole video if shorter; set `duration` to cover less. Billing is per returned second.

Browse all available models and their `video_capabilities` at [`/image/models`](https://gen.pollinations.ai/image/models).

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `prompt` * | `path` | `string` | Text description of the video to generate |
| `model` | `query` | `string` | Model to use. See /image/models for the current canonical IDs and aliases. A comma-separated list of up to four models of the same category is tried in order; each is charged at its own price, and only the model that answers is charged. · default: `"google/veo-3.1-fast"` |
| `width` | `query` | `integer` | Width in pixels. For images, model-specific constraints apply. `black-forest-labs/flux.1-schnell` (`flux`) accepts 64–8192 px per side on its primary backend. It scales oversized requests down proportionally to the backend cap (810,000 or 1,048,576 pixels), then snaps to a size within the cap with sides divisible by 8 and a pixel count divisible by 65,536. Aspect ratios within 5% of the target are treated as equally close. Among equally close ratios it chooses the smallest size at or above the target pixel count, or the largest below it if none fits. The `X-Image-Dimensions` response header reports the produced size when available. `flux-2-pro`, `flux-2-flex`, and the `microsoft/mai-image-*` models require multiples of 16 (MAI also needs at least 768 px per side and at most 2,359,296 total pixels). `tongyi-mai/z-image-turbo` and `black-forest-labs/flux.2-klein-4b` need at least 256 px per side and at most 2,359,296 total pixels. `openmoss/moss-image` needs at least 256 px per side (rounded to multiples of 16) and at most 2,097,152 total pixels. `black-forest-labs/flux.1.1-pro` requires 256–1440 px per side in multiples of 32 and at most 1.6 megapixels. For video models, used for aspect ratio; use `resolution` to select a resolution tier. · default: `1024` |
| `height` | `query` | `integer` | Height in pixels. For images, model-specific constraints apply. `black-forest-labs/flux.1-schnell` (`flux`) accepts 64–8192 px per side on its primary backend. It scales oversized requests down proportionally to the backend cap (810,000 or 1,048,576 pixels), then snaps to a size within the cap with sides divisible by 8 and a pixel count divisible by 65,536. Aspect ratios within 5% of the target are treated as equally close. Among equally close ratios it chooses the smallest size at or above the target pixel count, or the largest below it if none fits. The `X-Image-Dimensions` response header reports the produced size when available. `flux-2-pro`, `flux-2-flex`, and the `microsoft/mai-image-*` models require multiples of 16 (MAI also needs at least 768 px per side and at most 2,359,296 total pixels). `tongyi-mai/z-image-turbo` and `black-forest-labs/flux.2-klein-4b` need at least 256 px per side and at most 2,359,296 total pixels. `openmoss/moss-image` needs at least 256 px per side (rounded to multiples of 16) and at most 2,097,152 total pixels. `black-forest-labs/flux.1.1-pro` requires 256–1440 px per side in multiples of 32 and at most 1.6 megapixels. For video models, used for aspect ratio; use `resolution` to select a resolution tier. · default: `1024` |
| `seed` | `query` | `integer` | Seed for reproducible results. Identical requests return the cached result; -1 maps to a fixed seed, not a random one, so pass a new seed for a new result. Supported by: black-forest-labs/flux.1-schnell, black-forest-labs/flux.1.1-pro, tongyi-mai/z-image-turbo, openmoss/moss-image, black-forest-labs/flux.2-klein-4b, bytedance/seedance-2.0, google/veo-3.1-fast, google/gemini-omni-1.2-flash. Other models ignore this parameter. · default: `0` · range: `-1…2147483647` |
| `safe` | `query` | `any` | Safety features: comma-separated list of privacy, secrets, sexual, violence, shield, true, nsfw. true enables privacy,secrets; nsfw enables sexual,violence. Also accepted in the Pollinations-Safe header. Omitting safe, or sending false or the string "0", adds no optional checks; checks a model or agent requires still apply. Enabled checks add a safety fee, paid by the caller. |
| `image` | `query` | `string` | Reference image URL(s) for image editing or video generation. Separate multiple URLs with `\|` or `,`. **Image models:** Used for editing or style reference. **Video models:** `image[0]` is the starting frame; `image[1]` is the optional ending frame. Check `start_frame` and `end_frame` in `video_capabilities` on `/video/models`. Each accepts one image. |
| `reference_images` | `query` | `string` | Video models only: public HTTP(S) image URLs for visual guidance, separate from first/last-frame controls. Separate multiple URLs with `\|`; commas inside URLs are preserved. See `video_capabilities`, `max_reference_images` and `frame_conflicts` on `/video/models`. |
| `reference_videos` | `query` | `string` | Video models only: public HTTP(S) video URLs for motion or style guidance. For Seedance motion transfer, send one continuous shot without scene cuts and start the prompt with the motion instruction, naming the clip `@Video1` (2.5) or `[Video1]` (2.0), for example `Transfer the exact movement and timing from @Video1: ...`. For `prunaai/p-video-upscale`, supply one source video. The returned resolution sets the billed rate, including if the source is larger than the requested resolution. Separate multiple URLs with `\|`; commas inside URLs are preserved. See `video_capabilities`, `max_reference_videos` and `frame_conflicts` on `/video/models`. |
| `reference_audios` | `query` | `string` | Video models only: public HTTP(S) audio URLs for audio-driven generation. For `prunaai/p-video-2-pro-lipsync`, supply one source video and one replacement audio URL on `/video/lip-sync`. The output follows the shorter input up to 60 seconds. Omit duration, resolution, and aspect ratio. Separate multiple URLs with `\|`; commas inside URLs are preserved. See `video_capabilities`, `max_reference_audios` and `frame_conflicts` on `/video/models`. |
| `output_format` | `query` | `"png"` \| `"webp"` \| `"gif"` | Animated GIF generation is supported by GPT Image 2.6 Flare and Sunburst. WebP is supported by Flare. |
| `frame_count` | `query` | `integer` | Required for GIF output; 2 to 16 frames. · range: `2…16` |
| `frame_duration_ms` | `query` | `integer` | Required for GIF output; 20 to 2000 ms per frame, with a 10-second total duration limit. · range: `20…2000` |
| `background` | `query` | `"auto"` \| `"opaque"` \| `"transparent"` | `transparent` is the same as `transparent=true`; GIF cannot have a transparent background. `auto` and `opaque` apply to GPT Image. |
| `resolution` | `query` | enum (8) — `"1k"`, `"2k"`, `"360p"`, … | Output resolution for image and video models that advertise `resolutions` in `/models`. The first advertised resolution is the default; requested tiers bill at their listed rate. |
| `duration` | `query` | `integer` | Video duration in seconds. Only applies to video models. Community models may omit this if the provider reports generated seconds; billing prefers reported duration and otherwise uses this value. `google/gemini-omni-1.2-flash`: 3-15s, or 3-10s with a start and end frame. `veo`: 4, 6, or 8s. `seedance-pro`: 2-10s. `seedance-2.0`: 4-15s. With `reference_videos` and an adaptive aspect ratio, omit `duration` to let Replicate choose the length. Each reported output second is billed at the video-input rate. Mini: 4-10s; Fast: 4-5s. `seedance-2.5`: exactly 4s; with `reference_videos` (edit, extension or motion transfer) and `aspectRatio` unset or `adaptive`, omit `duration` or pass 4; the model picks the output length (up to 30s), and each output second is billed at the video-input rate. `minimax-h3`: exactly 5s. `minimax/minimax-h3-max` and `minimax/minimax-h3-max-turbo`: 5, 10, or 15s. `wan`: 5, 10, or 15s. `wan-3.0`: 2-15s. `black-forest-labs/flux-3-max` and `black-forest-labs/flux-3.1-video`: 5-20s. `meta/muse-video-2`: 4-30s. `seedance-2.6` and `bytedance/seedance-2.6-flash`: 4-30s; with `reference_videos` and no `duration`, the model chooses the length. `mirelo/sfx-2.0`: 1-120s of the source video, 120 by default. · range: `1…120` |
| `aspectRatio` | `query` | `string` | Aspect ratio. For `bytedance/seedream-5.0-flash`, overrides width/height; `adaptive` lets the provider choose. For video models, if not set, determined by explicit width/height; `veo`, `google/gemini-omni-1.2-flash`, `seedance-2.5`, `minimax/minimax-h3-max`, and `minimax/minimax-h3-max-turbo` otherwise default to `16:9`. With `reference_videos`, `seedance-2.0` defaults to `adaptive` when `aspectRatio`, `width`, `height`, and `duration` are all omitted. With `reference_videos`, `seedance-2.5` defaults to `adaptive` to edit or extend the video, and the model picks the length (see `duration`). Most video models support `16:9` or `9:16`; `minimax-h3` supports only `16:9`, while `minimax/minimax-h3-max` and `minimax/minimax-h3-max-turbo` also support `21:9`, `4:3`, `1:1`, and `3:4`. `black-forest-labs/flux-3-max` supports `21:9`, `16:9`, `4:3`, `1:1`, `3:4`, and `9:16`; `meta/muse-video-2`, `seedance-2.6`, and `bytedance/seedance-2.6-flash` support the same ratios (`adaptive` lets the Seedance models follow their reference video); `black-forest-labs/flux-3.1-video` also supports `2:1` and `9:21`. `kwaivgi/kling-v4.0-flash` supports the same ratios for text-to-video. Image-to-video follows the aspect ratio of the start frame. |
| `task_type` | `query` | `"auto"` \| `"reference"` \| `"edit"` \| `"extend"` | How to use the reference media. Each model lists the values it accepts in `video_tasks` on `/video/models`; other values and models are rejected. `auto` (default) lets the model decide. `reference` makes a new clip guided by the media and needs at least one `reference_images`, `reference_videos` or `reference_audios` URL. `edit` changes the first reference video and follows its motion; the model description says how long the output is. `extend` continues the first reference video. Some models read `duration` as the length of the new part, others as the total length; the model description says which, and whether extend returns the whole clip or only the new part. Input video seconds are billed where the provider bills them. |
| `audio` | `query` | `boolean` | Generate audio for the video. Only applies to video models. `veo` generates and bills audio only when set to `true`. `seedance-2.0`, `seedance-2.0-mini`, `seedance-2.0-fast`, `seedance-2.5`, `seedance-2.6`, `bytedance/seedance-2.6-flash`, and `wan-3.0` generate audio unless set to `false`. `black-forest-labs/flux-3-max` generates audio unless set to `false`. `wan2.6`, `wan-2.7`, `grok-imagine-video-1.5`, `google/gemini-omni-1.2-flash`, `minimax-h3`, `minimax/minimax-h3-max`, `minimax/minimax-h3-max-turbo`, `kwaivgi/kling-v4.0-flash`, `black-forest-labs/flux-3.1-video`, and `meta/muse-video-2` always generate audio regardless of this flag. |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `video/mp4` — Success - Returns the generated video

💻 **Example**

```bash
curl "https://gen.pollinations.ai/video/a%20sunset%20timelapse%20over%20the%20ocean?model=google%2Fveo-3.1-fast&width=1024" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

### Audio

Text-to-speech, music generation, and audio transcription.

| Endpoint | Description |
|----------|-------------|
| `GET /audio/{text}` | Simple URL-based TTS or music generation |
| `POST /v1/audio/speech` | OpenAI-compatible TTS |
| `POST /v1/audio/transcriptions` | Speech-to-text transcription |
| `POST /alpha/audio/stem-separation` | Split uploaded audio into stems; returns a ZIP of MP3s (alpha) |

**Audio models:** microsoft/mai-transcribe-2, microsoft/mai-transcribe-2.5, elevenlabs/eleven-v4, elevenlabs/eleven-v4-turbo, elevenlabs/eleven-v3, elevenlabs/eleven-v3-conversational, elevenlabs/eleven-flash-v2.5, elevenlabs/eleven-flash-v2, elevenlabs/eleven-multilingual-v2, elevenlabs/eleven-v3:dialogue, elevenlabs/eleven-multilingual-sts-v2, elevenlabs/eleven-voice-changer-v2, elevenlabs/voice-design-v4, elevenlabs/voice-isolator, elevenlabs/stem-separation, elevenlabs/music-v2, elevenlabs/music-v2.5, google/lyria-3.5, google/lyria-3-clip-preview, elevenlabs/eleven-text-to-sound-v3, elevenlabs/eleven-text-to-sound-v2, sonilo/sonilo-1.1-sfx, openai/whisper-large-v3, openai/whisper-large-v3-turbo, openai/gpt-transcribe, elevenlabs/scribe-v3, elevenlabs/scribe-v2, x-ai/grok-transcribe, google/gemini-3.5-transcribe, x-ai/grok-tts, openai/tts-1, openai/tts-1-hd, google/gemini-3.8-flash-tts, google/gemini-3.8-flash-lite-tts, assemblyai/universal-2, assemblyai/universal-3.5-pro, stability-ai/stable-audio-3-medium, stability-ai/stable-audio-3, zyphra/zonos3-mini, fish-audio/s2.1-pro, microsoft/mai-voice-2.1, microsoft/mai-voice-2.1-flash, qwen/qwen3-tts-flash, qwen/qwen-audio-3.0-tts-flash, qwen/qwen-audio-3.1-tts-flash, qwen/qwen-audio-3.1-tts-plus, sesame/csm-1b, hexgrad/kokoro-82m

**Available voices:** alloy, echo, fable, onyx, nova, shimmer, ash, ballad, coral, sage, verse, rachel, domi, bella, elli, charlotte, dorothy, sarah, emily, lily, matilda, adam, antoni, arnold, josh, sam, daniel, charlie, james, fin, callum, liam, george, brian, bill

Each model's `voices` field in [`GET /audio/models`](https://gen.pollinations.ai/audio/models) lists the voices it accepts. For example, `openai/tts-1` accepts `alloy`, `echo`, `fable`, `onyx`, `nova`, and `shimmer`.

#### `POST` `/v1/audio/voice-changer` — Transform a Voice

Transform the speaker identity in an audio file while preserving its words, timing, emotion, and delivery. Accepts preset voice names or custom ElevenLabs voice IDs.

📥 **Request body** · `multipart/form-data`

| Field | Type | Description |
|---|---|---|
| `model` | `string` | default: `"elevenlabs/eleven-multilingual-sts-v2"` |
| `file` * | `string · binary` | Source audio, up to 50 MB. ElevenLabs supports clips up to five minutes. `audio` is accepted as an alias. |
| `voice` | `string` | Target preset voice name or custom ElevenLabs voice ID. · default: `"alloy"` |
| `mode` | `"speech"` \| `"singing"` | `singing` keeps the melody of a sung recording and requires `elevenlabs/eleven-voice-changer-v2`. Upload vocals without accompaniment; copyrighted music is refused with a 400 error. `elevenlabs/eleven-multilingual-sts-v2` (the default model) returns a 400 error for `singing` and ignores any other value; `elevenlabs/eleven-voice-changer-v2` returns a 400 error for an unknown value. · default: `"speech"` |
| `response_format` | `"mp3"` \| `"opus"` \| `"aac"` \| `"wav"` \| `"pcm"` | default: `"mp3"` |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `audio/mpeg`, `audio/opus`, `audio/aac`, `audio/wav`, `audio/pcm` — Success - Returns transformed speech

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/v1/audio/voice-changer" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -F "file=@./input.bin"
```

---

#### `POST` `/v1/audio/voice-isolator` — Isolate Speech

Remove music, ambient sound, and other background noise from an audio or video file while preserving spoken audio.

📥 **Request body** · `multipart/form-data`

| Field | Type | Description |
|---|---|---|
| `model` | `string` | default: `"elevenlabs/voice-isolator"` |
| `file` * | `string · binary` | Source audio or video, up to 50 MB and at least 4.6 seconds long. `audio` is accepted as an alias. |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `audio/mpeg` — Success - Returns isolated speech as MP3 audio

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/v1/audio/voice-isolator" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -F "file=@./input.bin"
```

---

#### `POST` `/v1/audio/speech` — Generate Audio (OpenAI-compatible)

Generate speech, music, sound effects, or dialogue from text. Compatible with the OpenAI TTS API for JSON requests.

Set `model` to `elevenlabs/music-v2`, `elevenlabs/music-v2.5`, `google/lyria-3-clip-preview`, `google/lyria-3.5`, `stability-ai/stable-audio-3-medium`, or `stability-ai/stable-audio-3` to generate music. Lyria Clip returns one fixed 30-second MP3 clip. For `google/lyria-3.5`, describe song structure and approximate length in the prompt; the output is MP3 and the `duration` parameter is not supported. Pass any publicly accessible audio URL as `reference_audio` to run audio-to-audio (style transfer) on `stability-ai/stable-audio-3-medium` or `stability-ai/stable-audio-3` (`strength` 0-1 sets how far the output may depart from it), or reference-audio conditioning on either ElevenLabs Music model; for ElevenLabs inpainting, pass a `composition_plan`.

**`zyphra/zonos3-mini`** — Read text aloud in the Alloy voice or clone a voice from a reference recording. Pass a public HTTP(S) audio URL in `reference_audio`. Accepted formats are WAV, MP3, FLAC, Ogg, AAC, M4A/MP4 audio, and WebM audio. References can be up to 20 MiB. Only the first 60 seconds are used. Start with 5–10 seconds of clear speech from one speaker. Output is mono 24 kHz MP3 or raw signed 16-bit little-endian PCM. Output length follows the text. Reuse the same reference URL with new text for another generation.

**`qwen/qwen-audio-3.1-tts-flash`** and **`qwen/qwen-audio-3.1-tts-plus`** — Use a preset voice, or pass a public HTTP(S) audio URL in `reference_audio` to clone a voice; `voice` is then ignored. Send 10–20 seconds of clear speech from one speaker as WAV, MP3, M4A, Ogg, or FLAC, up to 10 MB. The cloned voice is deleted after the request. A cloning request usually takes 20–30 seconds.

You need the speaker's permission to clone their voice.

**`elevenlabs/voice-design-v4`** — Creates a new voice from a description and returns one audio file in that voice. Put the voice description in `instructions` (20-1000 characters) and the text to read in `input` (100-1000 characters). Billed per character of `input`. Supports mp3, opus, or pcm output. An identical request returns the same cached audio; change `seed` for another voice. A seed does not reproduce a voice exactly. `voice` is not supported.

For multi-speaker audio, set `model` to `elevenlabs/eleven-v3:dialogue` and put one turn per line in `input` as `<voice>: <text>`. Voice labels may be preset names or ElevenLabs voice IDs; the top-level `voice` field is ignored for this model. Dialogue supports up to 10 unique voices and 2,000 total text characters.

**Available voices:** alloy, echo, fable, onyx, nova, shimmer, ash, ballad, coral, sage, verse, rachel, domi, bella, elli, charlotte, dorothy, sarah, emily, lily, matilda, adam, antoni, arnold, josh, sam, daniel, charlie, james, fin, callum, liam, george, brian, bill, conversational_a, conversational_b, read_speech_a, read_speech_b, read_speech_c, read_speech_d, af_alloy, af_aoede, af_bella, af_heart, af_jessica, af_kore, af_nicole, af_nova, af_river, af_sarah, af_sky, am_adam, am_echo, am_eric, am_fenrir, am_liam, am_michael, am_onyx, am_puck, am_santa, bf_alice, bf_emma, bf_isabella, bf_lily, bm_daniel, bm_fable, bm_george, bm_lewis, ef_dora, em_alex, em_santa, ff_siwis, hf_alpha, hf_beta, hm_omega, hm_psi, if_sara, im_nicola, jf_alpha, jf_gongitsune, jf_nezumi, jf_tebukuro, jm_kumo, pf_dora, pm_alex, pm_santa, zf_xiaobei, zf_xiaoni, zf_xiaoxiao, zf_xiaoyi, zm_yunjian, zm_yunxi, zm_yunxia, zm_yunyang, altair, ara, atlas, aurora, carina, castor, celeste, cosmo, eve, helios, helix, iris, kepler, leo, liora, lumen, luna, lux, naksh, orion, perseus, rex, rigel, sal, sirius, ursa, zagan, zenith, Zephyr, Puck, Charon, Kore, Fenrir, Leda, Orus, Aoede, Callirrhoe, Autonoe, Enceladus, Iapetus, Umbriel, Algieba, Despina, Erinome, Algenib, Rasalgethi, Laomedeia, Achernar, Alnilam, Schedar, Gacrux, Pulcherrima, Achird, Zubenelgenubi, Vindemiatrix, Sadachbia, Sadaltager, Sulafat, cs-CZ-Grant, cs-CZ-Harper, da-DK-Grant, da-DK-Harper, de-DE-Grant, de-DE-Harper, de-DE-Klaus, de-DE-Mia, en-AU-Isla, en-GB-Emily, en-GB-Harry, en-IN-Dhruv, en-IN-Priya, en-US-Ethan, en-US-Grant, en-US-Harper, en-US-Iris, en-US-Jasper, en-US-Olivia, en-US-Sage, es-ES-Marta, es-MX-Alejo, es-MX-Grant, es-MX-Harper, es-MX-Valeria, fi-FI-Grant, fi-FI-Harper, fr-FR-Grant, fr-FR-Harper, fr-FR-Marc, fr-FR-Soleil, hi-IN-Arjun, hi-IN-Dhruv, hi-IN-Grant, hi-IN-Harper, hi-IN-Kavya, hi-IN-Priya, hu-HU-Bence, hu-HU-Grant, hu-HU-Harper, hu-HU-Levente, hu-HU-Lilla, hu-HU-Reka, id-ID-Grant, id-ID-Harper, it-IT-Grant, it-IT-Harper, it-IT-Luca, it-IT-Rosa, ko-KR-Grant, ko-KR-Haena, ko-KR-Harper, ko-KR-Junho, nb-NO-Grant, nb-NO-Harper, nl-NL-Grant, nl-NL-Harper, nl-NL-Sander, pl-PL-Grant, pl-PL-Harper, pt-BR-Caio, pt-BR-Grant, pt-BR-Harper, pt-BR-Luana, pt-BR-Pedro, pt-BR-Rafael, pt-PT-Grant, pt-PT-Harper, pt-PT-Rui, ro-RO-Andrei, ro-RO-Elena, ro-RO-Grant, ro-RO-Harper, ro-RO-Ioana, ro-RO-Radu, ru-RU-Grant, ru-RU-Harper, ru-RU-Lev, ru-RU-Masha, sv-SE-Grant, sv-SE-Harper, th-TH-Grant, th-TH-Harper, th-TH-Krit, th-TH-Nattapong, tr-TR-Aydin, tr-TR-Elif, tr-TR-Grant, tr-TR-Harper, vi-VN-Grant, vi-VN-Harper, zh-CN-Bo, zh-CN-Grant, zh-CN-Harper, zh-CN-Lan, zh-CN-Mei, zh-CN-Wei, loongeva_v3.6, loongjohn, loongmary, longanfengyue, longanyuanfei, longanlingxi, longanxiaoxin, longanhuan_v3.6, longjielidou_v3.6, longpaopao_v3.6, longhuohuo_v3.6, longchuanshu_v3.6, Abby_v3.1, Andy_v3.1, Ava_v3.1, Beth_v3.1, Brian_v3.1, David_v3.1, Donna_v3.1, Emily_v3.1, Eric_v3.1, Luca_v3.1, Luna_v3.1, longanhuan_v3.1, longanlingxin_v3.1, longanfengyue_v3.1, xunanchuan_v3.1

**Output formats:** mp3 (default), opus, aac, flac, wav, pcm

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `model` | `string` | — |
| `input` * | `string` | Text or prompt to generate. The `elevenlabs/eleven-v3:dialogue` model expects one `voice: text` turn per line. · length: `1…10000` |
| `safe` | `string` \| `boolean` | Optional safety features; accepts a comma-separated string or boolean shorthand. |
| `voice` | `string` | default: `"alloy"` |
| `response_format` | enum (6) — `"mp3"`, `"opus"`, `"aac"`, … | Defaults to mp3 except Gemini TTS (wav). Gemini TTS supports wav or raw 24 kHz pcm and rejects other explicit formats. |
| `duration` | `number` | range: `0.5…380` |
| `seconds` | `number` | range: `0.5…380` |
| `steps` | `integer` | range: `1…100` |
| `negative_prompt` | `string` | — |
| `instrumental` | `boolean` | — |
| `store_for_inpainting` | `boolean` | — |
| `reference_audio` | `string · uri` | Public HTTP(S) audio URL for voice cloning on zyphra/zonos3-mini, qwen/qwen-audio-3.1-tts-flash, or qwen/qwen-audio-3.1-tts-plus, music conditioning, or audio-to-audio generation. |
| `strength` | `number` | How much the output may depart from reference_audio: 0 keeps the input, 1 ignores it (Stable Audio 3 audio-to-audio only). Omit for the provider default. · max: `1` |
| `conditioning_ref` | `object` | — |
| `composition_plan` | `object` | — |
| `seed` | `integer` | Same seed + params return the same cached result. -1 maps to the stable compatibility seed. · range: `-1…4294967295` |
| `instructions` | `string` | Emotion/style instruction for Gemini TTS and Qwen instruct speech, or the voice description for `elevenlabs/voice-design-v4`. |
| `loop` | `boolean` | — |
| `prompt_influence` | `number` | max: `1` |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `audio/mpeg`, `audio/opus`, `audio/ogg`, `audio/aac`, `audio/flac`, `audio/wav`, `audio/pcm` — Success - Returns audio data

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/v1/audio/speech" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"input":"Hello world","voice":"nova"}'
```

---

#### `POST` `/v1/audio/speech/with-timestamps` — Generate Speech with Timestamps

Generate base64-encoded speech with character-level timing for the original and normalized text. See `/audio/models` for models advertising this endpoint.

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `model` | enum (7) — `"elevenlabs/eleven-v4"`, `"elevenlabs/eleven-v4-turbo"`, `"elevenlabs/eleven-v3"`, … | default: `"elevenlabs/eleven-v3"` |
| `input` * | `string` | Text to synthesize and align. · max length: `10000` |
| `voice` | `string` | Preset voice name or custom ElevenLabs voice ID. · default: `"alloy"` |
| `response_format` | `"mp3"` \| `"opus"` \| `"aac"` \| `"wav"` \| `"pcm"` | Encoding used for audio_base64. · default: `"mp3"` |
| `seed` | `integer` | Same seed + params return the same cached result. -1 maps to the stable compatibility seed. · range: `-1…4294967295` |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Success - Returns base64 audio and character timings

| Field | Type | Description |
|---|---|---|
| `audio_base64` * | `string` | — |
| `alignment` * | `object` | — |
| `alignment.characters` | `string`[] | — |
| `alignment.character_start_times_seconds` | `number`[] | — |
| `alignment.character_end_times_seconds` | `number`[] | — |
| `normalized_alignment` * | `object` | — |
| `normalized_alignment.characters` | `string`[] | — |
| `normalized_alignment.character_start_times_seconds` | `number`[] | — |
| `normalized_alignment.character_end_times_seconds` | `number`[] | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/v1/audio/speech/with-timestamps" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"input":"Hello world","voice":"nova"}'
```

---

#### `POST` `/v1/audio/transcriptions` — Transcribe Audio

Transcribe audio files to text. Compatible with the OpenAI Whisper API.

**Supported audio formats:** mp3, mp4, mpeg, mpga, m4a, wav, webm

See `/audio/models` for current transcription models, capabilities, and prices.
Optional controls and response formats depend on the model. Unsupported combinations return 400.

📥 **Request body** · `multipart/form-data`

| Field | Type | Description |
|---|---|---|
| `file` * | `string · binary` | The audio file to transcribe. Supported formats: mp3, mp4, mpeg, mpga, m4a, wav, webm. |
| `model` | `string` | Transcription model ID. See `/audio/models` for current models advertising `/v1/audio/transcriptions`. · default: `"openai/whisper-large-v3"` |
| `language` | `string` | Language of the audio in ISO-639-1 format (e.g. `en`, `fr`). Improves accuracy. |
| `prompt` | `string` | Optional text to guide the model's style or continue a previous segment. |
| `response_format` | enum (6) — `"json"`, `"text"`, `"srt"`, … | The format of the transcript output. Support is model-dependent: `srt` and `vtt` are only supported by the `assemblyai/*` and `whisper` models, and `diarized_json` requires a diarization-capable one. Unsupported combinations return 400 naming the formats that model accepts. · default: `"json"` |
| `temperature` | `number` | Sampling temperature between 0 and 1. Lower is more deterministic. |
| `speakers_expected` | `integer` | Optional provider hint for the number of speakers. Only honored with `response_format=diarized_json`. · min: `1` |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Success - Returns transcription

| Field | Type | Description |
|---|---|---|
| `text` | `string` | — |
| `segments` | `object`[] | OpenAI-compatible diarized segments. Present when `response_format=diarized_json`. |
| `segments[].type` | `"transcript.text.segment"` | — |
| `segments[].id` | `string` | — |
| `segments[].speaker` | `string` | — |
| `segments[].text` | `string` | — |
| `segments[].start` | `number` | — |
| `segments[].end` | `number` | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/v1/audio/transcriptions" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -F "file=@./audio.mp3" \
  -F "model=openai/whisper-large-v3"
```

---

#### `POST` `/alpha/audio/stem-separation` — Separate Audio Stems

Separate an uploaded audio file into vocals and instrumental, or vocals, drums, bass, guitar, piano, and other. Returns a ZIP of stereo 44.1 kHz MP3 files at 128 kbps. Pricing uses input duration and the selected stem variation; see /audio/models. This native alpha endpoint has no OpenAI-compatible equivalent; its request and response may change.

📥 **Request body** · `multipart/form-data`

| Field | Type | Description |
|---|---|---|
| `model` | `string` | default: `"elevenlabs/stem-separation"` |
| `file` * | `string · binary` | Source audio, up to 50 MB, with a readable duration. |
| `stem_variation_id` | `"two_stems_v1"` \| `"six_stems_v1"` | default: `"six_stems_v1"` |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/zip` — ZIP containing the separated MP3 tracks

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/alpha/audio/stem-separation" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -F "file=@./input.bin"
```

---

#### `GET` `/audio/{text}` — Generate Audio

Generate speech, dialogue, music, or sound effects from text via a simple GET request.

**Text-to-speech (default):** Returns spoken audio in the selected voice and format.

**Known voice presets:** alloy, echo, fable, onyx, nova, shimmer, ash, ballad, coral, sage, verse, rachel, domi, bella, elli, charlotte, dorothy, sarah, emily, lily, matilda, adam, antoni, arnold, josh, sam, daniel, charlie, james, fin, callum, liam, george, brian, bill, conversational_a, conversational_b, read_speech_a, read_speech_b, read_speech_c, read_speech_d, af_alloy, af_aoede, af_bella, af_heart, af_jessica, af_kore, af_nicole, af_nova, af_river, af_sarah, af_sky, am_adam, am_echo, am_eric, am_fenrir, am_liam, am_michael, am_onyx, am_puck, am_santa, bf_alice, bf_emma, bf_isabella, bf_lily, bm_daniel, bm_fable, bm_george, bm_lewis, ef_dora, em_alex, em_santa, ff_siwis, hf_alpha, hf_beta, hm_omega, hm_psi, if_sara, im_nicola, jf_alpha, jf_gongitsune, jf_nezumi, jf_tebukuro, jm_kumo, pf_dora, pm_alex, pm_santa, zf_xiaobei, zf_xiaoni, zf_xiaoxiao, zf_xiaoyi, zm_yunjian, zm_yunxi, zm_yunxia, zm_yunyang, altair, ara, atlas, aurora, carina, castor, celeste, cosmo, eve, helios, helix, iris, kepler, leo, liora, lumen, luna, lux, naksh, orion, perseus, rex, rigel, sal, sirius, ursa, zagan, zenith, Zephyr, Puck, Charon, Kore, Fenrir, Leda, Orus, Aoede, Callirrhoe, Autonoe, Enceladus, Iapetus, Umbriel, Algieba, Despina, Erinome, Algenib, Rasalgethi, Laomedeia, Achernar, Alnilam, Schedar, Gacrux, Pulcherrima, Achird, Zubenelgenubi, Vindemiatrix, Sadachbia, Sadaltager, Sulafat, cs-CZ-Grant, cs-CZ-Harper, da-DK-Grant, da-DK-Harper, de-DE-Grant, de-DE-Harper, de-DE-Klaus, de-DE-Mia, en-AU-Isla, en-GB-Emily, en-GB-Harry, en-IN-Dhruv, en-IN-Priya, en-US-Ethan, en-US-Grant, en-US-Harper, en-US-Iris, en-US-Jasper, en-US-Olivia, en-US-Sage, es-ES-Marta, es-MX-Alejo, es-MX-Grant, es-MX-Harper, es-MX-Valeria, fi-FI-Grant, fi-FI-Harper, fr-FR-Grant, fr-FR-Harper, fr-FR-Marc, fr-FR-Soleil, hi-IN-Arjun, hi-IN-Dhruv, hi-IN-Grant, hi-IN-Harper, hi-IN-Kavya, hi-IN-Priya, hu-HU-Bence, hu-HU-Grant, hu-HU-Harper, hu-HU-Levente, hu-HU-Lilla, hu-HU-Reka, id-ID-Grant, id-ID-Harper, it-IT-Grant, it-IT-Harper, it-IT-Luca, it-IT-Rosa, ko-KR-Grant, ko-KR-Haena, ko-KR-Harper, ko-KR-Junho, nb-NO-Grant, nb-NO-Harper, nl-NL-Grant, nl-NL-Harper, nl-NL-Sander, pl-PL-Grant, pl-PL-Harper, pt-BR-Caio, pt-BR-Grant, pt-BR-Harper, pt-BR-Luana, pt-BR-Pedro, pt-BR-Rafael, pt-PT-Grant, pt-PT-Harper, pt-PT-Rui, ro-RO-Andrei, ro-RO-Elena, ro-RO-Grant, ro-RO-Harper, ro-RO-Ioana, ro-RO-Radu, ru-RU-Grant, ru-RU-Harper, ru-RU-Lev, ru-RU-Masha, sv-SE-Grant, sv-SE-Harper, th-TH-Grant, th-TH-Harper, th-TH-Krit, th-TH-Nattapong, tr-TR-Aydin, tr-TR-Elif, tr-TR-Grant, tr-TR-Harper, vi-VN-Grant, vi-VN-Harper, zh-CN-Bo, zh-CN-Grant, zh-CN-Harper, zh-CN-Lan, zh-CN-Mei, zh-CN-Wei, loongeva_v3.6, loongjohn, loongmary, longanfengyue, longanyuanfei, longanlingxi, longanxiaoxin, longanhuan_v3.6, longjielidou_v3.6, longpaopao_v3.6, longhuohuo_v3.6, longchuanshu_v3.6, Abby_v3.1, Andy_v3.1, Ava_v3.1, Beth_v3.1, Brian_v3.1, David_v3.1, Donna_v3.1, Emily_v3.1, Eric_v3.1, Luca_v3.1, Luna_v3.1, longanhuan_v3.1, longanlingxin_v3.1, longanfengyue_v3.1, xunanchuan_v3.1. ElevenLabs models also accept a custom voice ID.

**Output formats:** Model-dependent. Defaults to mp3 except Gemini TTS (wav); Gemini TTS supports wav and raw 24 kHz pcm and rejects other explicit formats. Other available formats include opus, aac, and flac.

**Voice design:** Set `model=elevenlabs/voice-design-v4` and describe the voice in `instructions` (20-1000 characters). The text (100-1000 characters) is read in the new voice.

**Dialogue:** Set `model=elevenlabs/eleven-v3:dialogue`; provide one `<voice>: <text>` turn per line.

**Music generation:** Set `model=elevenlabs/music-v2`, `elevenlabs/music-v2.5`, `google/lyria-3-clip-preview`, `google/lyria-3.5`, `stability-ai/stable-audio-3-medium`, or `stability-ai/stable-audio-3` to generate music instead of speech. `google/lyria-3.5` returns MP3 songs with approximate length described in the prompt and does not accept `duration`; `google/lyria-3-clip-preview` returns a fixed 30-second MP3 clip; the ElevenLabs Music models support `duration` (3-300 seconds) and `instrumental` mode; the Stable Audio models support `seconds` (1-380), `steps`, `seed`, and `negative_prompt`. Pass any publicly accessible audio URL as `reference_audio` to `POST /v1/audio/speech`.

**Sound effects for a video:** Set `model=sonilo/sonilo-1.1-sfx` and pass the video's public URL as `reference_video`; describe the sound in the prompt. Returns one MP3 track timed to the whole video, billed per second of video.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `text` * | `path` | `string` | Text or prompt to generate. Maximum 10000 characters. Dialogue operation expects one `voice: text` turn per line. |
| `voice` | `query` | `string` | Voice preset or custom provider voice ID. Dialogue voices come from labels in the text. · default: `"alloy"` |
| `response_format` | `query` | enum (6) — `"mp3"`, `"opus"`, `"aac"`, … | Audio output format. Defaults to mp3 except Gemini TTS (wav). Gemini TTS supports wav and raw 24 kHz pcm; other explicit formats are rejected. Grok TTS supports mp3, wav, and pcm; Fish Audio supports mp3 and pcm; CSM and Kokoro support mp3, opus, flac, wav, and pcm; Qwen-Audio 3.1 supports mp3, opus, wav, and pcm; other Qwen TTS models return WAV regardless of this setting; `google/lyria-3.5`, `google/lyria-3-clip-preview`, ElevenLabs sound effects, and `sonilo/sonilo-1.1-sfx` support mp3 only; `elevenlabs/voice-design-v4` supports mp3, opus, and pcm. |
| `model` | `query` | `string` | Audio model for speech, dialogue, music, or sound-effect generation |
| `duration` | `query` | `string` | Output duration in seconds for music and sound effects. Each model lists its range as `min_duration` and `max_duration`, or `allowed_durations`, in `/audio/models`. |
| `seconds` | `query` | `number` | Alias for `duration`. · range: `0.5…380` |
| `steps` | `query` | `integer` | Sampling steps (`stability-ai/stable-audio-3-medium` 1-100, `stability-ai/stable-audio-3` 4-8) · range: `1…100` |
| `negative_prompt` | `query` | `string` | Negative prompt for `stability-ai/stable-audio-3` |
| `instrumental` | `query` | `"true"` \| `"false"` | If true, guarantees instrumental output (`elevenlabs/music-v2` and `elevenlabs/music-v2.5` only) · default: `"false"` |
| `instructions` | `query` | `string` | Emotion/style instruction (Gemini TTS and Qwen-Audio 3.0 and 3.1). For `elevenlabs/voice-design-v4`, the required voice description, 20-1000 characters. |
| `loop` | `query` | `"true"` \| `"false"` | Loop the generated sound effect (ElevenLabs sound effects only) |
| `prompt_influence` | `query` | `string` | How strictly to follow the prompt, 0-1 (ElevenLabs sound effects only) |
| `seed` | `query` | `integer` | Seed passed to the model. Same seed + parameters return the same cached result while available. · range: `-1…4294967295` |
| `reference_video` | `query` | `string · uri` | Public HTTP(S) URL of the video to create sound effects for (`sonilo/sonilo-1.1-sfx` only). |
| `key` | `query` | `string` | API key (alternative to Authorization header) |
| `safe` | `query` | `any` | Safety features: comma-separated list of privacy, secrets, sexual, violence, shield, true, nsfw. true enables privacy,secrets; nsfw enables sexual,violence. Also accepted in the Pollinations-Safe header. Omitting safe, or sending false or the string "0", adds no optional checks; checks a model or agent requires still apply. Enabled checks add a safety fee, paid by the caller. |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `audio/mpeg` — Success - Returns audio data

💻 **Example**

```bash
curl "https://gen.pollinations.ai/audio/Hello%2C%20welcome%20to%20Pollinations!?voice=nova&response_format=mp3" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

### Realtime

OpenAI-compatible Realtime WebSocket for voice, multimodal, and transcription sessions.

| Endpoint | Description |
|----------|-------------|
| `GET /realtime` | Pollinations Realtime session (`model=openai/gpt-realtime-2.1`) |
| `GET /v1/realtime` | WebSocket Realtime session (`model=openai/gpt-realtime-2.1`) |

Server clients can authenticate with `Authorization: Bearer <key>`. Browser WebSocket clients pass their user-authorized secret key (`sk_`) in `?key=`.

The handshake checks the account balance and key budget. For token-priced models, the estimate uses the model’s seven-day median price for successful billed sessions when available, plus any applicable app markup. A budgeted key reserves the estimate until the session closes. Only actual usage is charged.

Selecting `elevenlabs/scribe-v2-realtime`, `elevenlabs/scribe-v3-live`, or `google/gemini-3.5-transcribe-live` opens a transcription session automatically.

With `google/gemini-3.5-transcribe-live`, append mono PCM16 audio (24 kHz by default, or configure 16 kHz before streaming) and commit each utterance. The default language is en-US. Set `session.audio.input.transcription.languages` before the first append for other languages. Read interim transcription deltas and use the completed transcript as authoritative. Wait for the completed or failed event before starting the next utterance. Disconnecting after audio reaches the provider finalizes the pending utterance and settles reported usage. Only manual turn detection is supported.

With `google/gemini-3.8-live`, send text, base64 JPEG frames, or mono 24 kHz PCM16 audio. Responses stream audio and a transcript. Manual audio turns use `input_audio_buffer.commit` followed by `response.create`. Only manual turn detection is supported. Configure instructions and function tools with `session.update` before the first `response.create`. Later changes return a client error and the socket stays open. Send `response.cancel` to interrupt generation. Cancelling before input reaches Vertex incurs no charge for that turn. After dispatch, the response includes usage incurred through the interruption. A response that finished first reports completion. Output arriving after cancellation is suppressed, so the client may receive only part of a completed response. Continue on the same socket. A text or camera turn immediately following an interruption includes 20 ms of silence in the provider input.

With `elevenlabs/eleven-realtime-v1-mini` and `elevenlabs/eleven-realtime-v1-max`, send text or mono 24 kHz PCM16 audio. Image input closes the session. Billing covers connected time from the first input until the session closes, including silence, plus tokens. Sessions whose `output_modalities` is `["text"]` are billed per reply plus tokens instead. Sessions close after 10 minutes; set `session.max_duration_seconds` (60 to 7200) before the first input to change this. Set `session.audio.output.voice` to a voice listed for the model.

Events sent and received over both routes use the OpenAI Realtime protocol. See OpenAI's [Realtime conversations guide](https://developers.openai.com/api/docs/guides/realtime-conversations).

```js
import WebSocket from "ws";

const ws = new WebSocket(
    "wss://gen.pollinations.ai/v1/realtime?model=openai/gpt-realtime-2.1",
    { headers: { Authorization: `Bearer ${process.env.POLLINATIONS_API_KEY}` } },
);

ws.on("open", () => ws.send(JSON.stringify({
    type: "session.update",
    session: { type: "realtime", instructions: "Be concise." },
})));
ws.on("message", (m) => console.log(JSON.parse(m.toString())));
```

**Browser audio:** play the model's audio through an `<audio>` element (e.g. a Web Audio `MediaStreamDestination` set as the element's `srcObject`), not straight to the Web Audio output. The browser only uses audio-element output as the echo-cancellation reference, so without it the mic re-captures the model's voice and it starts replying to itself.

**Realtime models:** google/gemini-3.8-live, google/gemini-3.5-transcribe-live, openai/gpt-realtime-2.1, openai/gpt-realtime-2.1-mini, elevenlabs/eleven-realtime-v1-mini, elevenlabs/eleven-realtime-v1-max, elevenlabs/scribe-v3-live, elevenlabs/scribe-v2-realtime, openai/gpt-live-transcribe

#### `GET` `/realtime` — Realtime WebSocket

OpenAI-compatible Realtime WebSocket for voice, multimodal, and transcription sessions.

Connect with `wss://gen.pollinations.ai/realtime?model=openai/gpt-realtime-2.1` and send/receive OpenAI Realtime JSON events over the socket. Selecting `elevenlabs/scribe-v2-realtime`, `elevenlabs/scribe-v3-live`, or `google/gemini-3.5-transcribe-live` opens a transcription session automatically.
Server clients can authenticate with `Authorization: Bearer <key>`. Browser WebSocket clients pass their user-authorized secret key (`sk_`) in `?key=`.

**Models:** `google/gemini-3.8-live`, `google/gemini-3.5-transcribe-live`, `openai/gpt-realtime-2.1`, `openai/gpt-realtime-2.1-mini`, `elevenlabs/eleven-realtime-v1-mini`, `elevenlabs/eleven-realtime-v1-max`, `elevenlabs/scribe-v3-live`, `elevenlabs/scribe-v2-realtime`, `openai/gpt-live-transcribe`.

The handshake checks the account balance and key budget. A budgeted key reserves the estimate until the session closes. Billing is based on actual usage. A budget refusal returns HTTP 402 without a charge.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `model` | `query` | enum (14) — `"google/gemini-3.8-live"`, `"google/gemini-3.5-transcribe-live"`, `"openai/gpt-realtime-2.1"`, … | Realtime model to use. Supported models: google/gemini-3.8-live, google/gemini-3.5-transcribe-live, openai/gpt-realtime-2.1, openai/gpt-realtime-2.1-mini, elevenlabs/eleven-realtime-v1-mini, elevenlabs/eleven-realtime-v1-max, elevenlabs/scribe-v3-live, elevenlabs/scribe-v2-realtime, openai/gpt-live-transcribe. |
| `key` | `query` | `string` | Pollinations API key. Useful for browser WebSocket clients that cannot set custom Authorization headers. |

<sub>`*` = required parameter</sub>

📤 **Response** · `101` — WebSocket connection established

💻 **Example**

```bash
curl "https://gen.pollinations.ai/realtime?model=google%2Fgemini-3.8-live" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `GET` `/v1/realtime` — Realtime WebSocket

OpenAI-compatible Realtime WebSocket for voice, multimodal, and transcription sessions.

Connect with `wss://gen.pollinations.ai/v1/realtime?model=openai/gpt-realtime-2.1` and send/receive OpenAI Realtime JSON events over the socket. Selecting `elevenlabs/scribe-v2-realtime`, `elevenlabs/scribe-v3-live`, or `google/gemini-3.5-transcribe-live` opens a transcription session automatically.
Server clients can authenticate with `Authorization: Bearer <key>`. Browser WebSocket clients pass their user-authorized secret key (`sk_`) in `?key=`.

**Models:** `google/gemini-3.8-live`, `google/gemini-3.5-transcribe-live`, `openai/gpt-realtime-2.1`, `openai/gpt-realtime-2.1-mini`, `elevenlabs/eleven-realtime-v1-mini`, `elevenlabs/eleven-realtime-v1-max`, `elevenlabs/scribe-v3-live`, `elevenlabs/scribe-v2-realtime`, `openai/gpt-live-transcribe`.

The handshake checks the account balance and key budget. A budgeted key reserves the estimate until the session closes. Billing is based on actual usage. A budget refusal returns HTTP 402 without a charge.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `model` | `query` | enum (14) — `"google/gemini-3.8-live"`, `"google/gemini-3.5-transcribe-live"`, `"openai/gpt-realtime-2.1"`, … | Realtime model to use. Supported models: google/gemini-3.8-live, google/gemini-3.5-transcribe-live, openai/gpt-realtime-2.1, openai/gpt-realtime-2.1-mini, elevenlabs/eleven-realtime-v1-mini, elevenlabs/eleven-realtime-v1-max, elevenlabs/scribe-v3-live, elevenlabs/scribe-v2-realtime, openai/gpt-live-transcribe. |
| `key` | `query` | `string` | Pollinations API key. Useful for browser WebSocket clients that cannot set custom Authorization headers. |

<sub>`*` = required parameter</sub>

📤 **Response** · `101` — WebSocket connection established

💻 **Example**

```bash
curl "https://gen.pollinations.ai/v1/realtime?model=google%2Fgemini-3.8-live" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

### Embeddings

Generate vector embeddings with an OpenAI-compatible response format.

| Endpoint | Description |
|----------|-------------|
| `POST /v1/embeddings` | OpenAI-compatible embeddings endpoint |
| `GET /embeddings/models` | Embedding models with pricing and modalities |

`google/gemini-embedding-2` supports text, image, audio, and video inputs. `cohere/embed-v4.0`, `cohere/embed-v5.0-fast`, and `cohere/embed-v5.0-pro` support text and one image per input. The OpenAI and Qwen embedding models are text-only.

String batch input supports up to 32 items. For retrieval, use `task_type` with Gemini text input (it is converted to the recommended prompt instruction) or `input_type` (`query` or `document`) with Cohere. Dimensions are model-specific: Cohere Embed 4 supports 256, 512, 1024, or 1536; Embed 5 Fast and Pro support 256, 512, 768, 1024, 1536, or 2048; `openai/text-embedding-3-small` supports up to 1536; `google/gemini-embedding-2` and `openai/text-embedding-3-large` support up to 3072; `qwen/qwen3-embedding-8b` supports up to 4096.

Gemini task instructions count toward prompt token usage. Cohere Embed 5 bills text and image tokens at their respective rates. Cohere Embed 4 bills the combined usage for requests containing an image at the image-input rate.

**Gemini GA migration:** `google/gemini-embedding-2` now uses the GA embedding space. Do not mix preview-era and GA vectors; re-embed stored `google/gemini-embedding-2` data before comparing it with new results.

**Embedding models:** google/gemini-embedding-2, openai/text-embedding-3-small, openai/text-embedding-3-small:openai, openai/text-embedding-3-large, openai/text-embedding-3-large:openai, cohere/embed-v4.0, cohere/embed-v4.0:aws, cohere/embed-v5.0-fast, cohere/embed-v5.0-fast:vercel, cohere/embed-v5.0-fast:openrouter, cohere/embed-v5.0-pro, cohere/embed-v5.0-pro:vercel, cohere/embed-v5.0-pro:openrouter, qwen/qwen3-embedding-8b, qwen/qwen3-embedding-8b:fireworks

## Community embedding endpoints

Owners can publish their own embedding backend as a community endpoint. A community embedding endpoint proxies `POST /v1/embeddings` to the owner's OpenAI-compatible upstream (`/embeddings` appended to the endpoint base URL) and is listed alongside the hosted models in `/embeddings/models` and `/v1/models`.

- **Input:** text (`input` as a string or array of strings, up to the embedding batch limit), with optional dimensions and float or base64 output encoding.
- **Billing:** community embedding models are token-only. `promptTextPrice` sets the price per input token, displayed in dollars per 1M tokens, and billing uses the upstream `usage.prompt_tokens`. Usage is emitted through the standard `x-usage-*` headers.
- **Response:** the upstream returns an OpenAI embeddings object with positive `usage.prompt_tokens` and matching `total_tokens`.

#### `GET` `/embeddings/models` — List Embedding Models

Returns available embedding models with pricing, capabilities, and supported input modalities. When authenticated: models are filtered by key permissions, and `paid_only` models are hidden if the account has no paid balance or the key only spends the Quest balance. Each entry includes a `health` field (`status`, `success_rate`, `requests`, `listed`) summarizing the last 50 eligible final requests within seven days for community models and agents and the last 24 hours for other models, refreshed roughly every 60s. Public community models and agents with at least 5 requests at or below 80% success, and agents whose base model no longer exists, are omitted from lists; a hidden model returns only above 85%; official models and models with fewer than 5 requests remain listed. Use `?reliability=all` to bypass this reliability filter. Pass `?community=false` to exclude community models or `?community=true` to return only community models.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `reliability` | `query` | `"reliable"` \| `"all"` | Defaults to reliable: public community models and agents need more than 80% success across the last 50 eligible requests within seven days, or fewer than 5 such requests; once hidden, they return above 85%. An agent whose base model no longer exists is hidden. Official, private and unlisted models are unaffected. Fallback rescues count as successes. Use all to bypass only this discovery filter; permissions and visibility still apply. Exact-ID calls and fallback routing are unaffected. |
| `source` | `query` | `"official"` \| `"community"` | Filter by source. Omit for both official and community models. |
| `community` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | Legacy source filter: `true`/`1` for community, `false`/`0` for official. |
| `query` | `query` | `string` | Search the canonical name, aliases, title, description and publisher. Case-insensitive; every whitespace-separated word must match. |
| `category` | `query` | enum (9) — `"text"`, `"image"`, `"audio"`, … | Filter by model category. |
| `type` | `query` | enum (9) — `"text"`, `"image"`, `"audio"`, … | Alias for `category`. |
| `capabilities` | `query` | `string` | Comma-separated capabilities (tool_calling, reasoning, web_search, code_execution, pollinations_models). A model must have all of them. |
| `agent` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | `true`/`1` returns only agents, `false`/`0` excludes agents. Omit for both. |
| `free` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | `true`/`1` returns only free models. Every price must be zero, with no surcharge. The filter excludes agents and paid-only models. Generation requires a positive Quest or paid balance. Zero-price paid-only models require a positive paid balance and share the same limits. Each account gets 20 requests per minute and 2,000 in any 24 hours across all free models. `false`/`0` returns the rest. Prices can change before a request is made. |
| `min_success_rate` | `query` | `number` | Minimum success rate (0-100) for public community models and agents, replacing the default reliable cutoff. Entries without a measured success rate are excluded. Official, private and unlisted models are unaffected. · max: `100` |
| `limit` | `query` | `integer` | Return at most this many models (1-500), after every other filter and in catalog order. · range: `1…500` |
| `pollinations-model-source` | `header` | `"official"` \| `"community"` | Filter by source. Omit for both official and community models. |
| `pollinations-model-reliability` | `header` | `"reliable"` \| `"all"` | Defaults to reliable: public community models and agents need more than 80% success across the last 50 eligible requests within seven days, or fewer than 5 such requests; once hidden, they return above 85%. An agent whose base model no longer exists is hidden. Official, private and unlisted models are unaffected. Fallback rescues count as successes. Use all to bypass only this discovery filter; permissions and visibility still apply. Exact-ID calls and fallback routing are unaffected. |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Success

💻 **Example**

```bash
curl "https://gen.pollinations.ai/embeddings/models?reliability=reliable&source=official"
```

```json
[
  {
    "name": "string",
    "aliases": [
      "string"
    ],
    "category": "text",
    "publisher": "string",
    "title": "string",
    "capabilities": [
      "tool_calling"
    ]
  }
]
```

---

#### `POST` `/v1/embeddings` — Create Embeddings

Generate vector embeddings with an OpenAI-compatible response format.

**Models:** `google/gemini-embedding-2` supports text, image, audio, and video. `cohere/embed-v4.0` and `cohere/embed-v5.0-fast` support text and one image per input. OpenAI and Qwen embedding models are text-only.

**Input:** Pass a string, an array of up to 32 strings, or supported multimodal content parts (`text`, `image_url`, `input_audio`, `video_url`) in the `input` field.

**Retrieval roles:** Use `task_type` with Gemini text input; it is converted to the model's recommended prompt instruction. Use `input_type` (`query` or `document`) with Cohere.

**Billing:** Gemini task instructions count toward prompt token usage. Cohere Embed 5 Fast bills text and image tokens at their respective rates. Cohere Embed 4 bills the combined usage for requests containing an image at the image-input rate.

**Gemini migration:** `google/gemini-embedding-2` uses the GA embedding space. Do not mix preview-era and GA vectors; re-embed stored `google/gemini-embedding-2` data before comparing it with new results.

**Dimensions:** Defaults are model-specific. Qwen supports up to 4096; Gemini and OpenAI large up to 3072; OpenAI small up to 1536; Cohere Embed 4 supports 256, 512, 1024, or 1536. Embed 5 Fast also supports 768 and 2048.

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `model` | `string` | Embedding model to use · default: `"openai/text-embedding-3-small"` |
| `input` * | `string` \| `string`[] \| `object` \| `object`[] | Input text or content parts to embed. Supports strings, arrays of strings (max 32 inputs), or multimodal content parts (text, image_url, input_audio, video_url). Gemini supports every listed modality; Cohere Embed 4 and Embed 5 Fast and Pro support text and one image per input. |
| `dimensions` | `integer` | Output embedding dimensions (128-4096). Model-specific limits apply; Cohere Embed 4 supports 256, 512, 1024, or 1536; Embed 5 Fast and Pro support 256, 512, 768, 1024, 1536, or 2048. · range: `128…4096` |
| `task_type` | enum (8) — `"SEMANTIC_SIMILARITY"`, `"CLASSIFICATION"`, `"CLUSTERING"`, … | Gemini text-specific task hint, converted to the model's recommended prompt instruction |
| `input_type` | `"query"` \| `"document"` | Cohere-specific input role for retrieval. Use document when indexing and query when searching. |
| `encoding_format` | `"float"` \| `"base64"` | Output encoding for the embedding vector. `base64` packs Float32 little-endian like OpenAI. · default: `"float"` |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Success

Returns [`CreateEmbeddingResponse`](#createembeddingresponse).

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/v1/embeddings" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"input":"Hello world"}'
```

```json
{
  "object": "list",
  "data": [
    {
      "object": "embedding",
      "embedding": "string"
    }
  ],
  "model": "string"
}
```

### Models

Discover available models with pricing, capabilities, and metadata. No authentication required.

| Endpoint | Returns |
|----------|---------|
| `GET /models` | All models with pricing, capabilities, and metadata |
| `GET /v1/models` | All models in OpenAI-compatible format (`{object: "list", data: [...]}`) |
| `GET /text/models` | Text models with pricing, context window, tool support |
| `GET /image/models` | Image & video models with capabilities and pricing |
| `GET /video/models` | Video models with capabilities and pricing |
| `GET /audio/models` | Audio models with supported voices |
| `GET /embeddings/models` | Embedding models with supported modalities |
| `GET /3d/models` | 3D Generation models with supported modalities |

### Filters

All model list endpoints above accept the same optional `source` filter:
`official` or `community`. Omit it for both. `community=true|false|1|0`
remains available as a legacy source filter. The query overrides the
connection-wide header; `source` overrides `community`. Invalid values return
**400 Bad Request**. The filter combines with the caller's access restrictions;
it does not change generation permissions.

```bash
curl 'https://gen.pollinations.ai/v1/models?source=official'
```

To search or narrow a list instead of fetching the whole catalog, add any of:

| Parameter | Effect |
|-----------|--------|
| `query` | Case-insensitive search of the name, aliases, title, description and publisher; every word must match |
| `category` | Model category (`text`, `image`, `audio`, `video`, `3d`, `embedding`, `realtime`, `decision`, `safety`); `type` is an alias |
| `capabilities` | Comma-separated list (`tool_calling`, `reasoning`, `web_search`, `code_execution`, `pollinations_models`); a model needs all of them |
| `agent` | `true`/`1` for agents only, `false`/`0` to exclude agents |
| `free` | `true`/`1` for zero-price models that accept a Quest balance and have no surcharges. Excludes agents. |
| `limit` | At most this many models (1-500), in catalog order |

They apply after the access, source and reliability rules above, so `limit`
never counts a model the caller cannot see. Unknown capabilities and values
outside these ranges return **400 Bad Request**.

```bash
curl 'https://gen.pollinations.ai/text/models?query=gpt&capabilities=reasoning,tool_calling&limit=5'
```

OpenAI-compatible clients that append `/models` to their base URL can use the
equivalent header instead of the query parameter:

```text
Pollinations-Model-Source: official
```

This header works with Open WebUI and Cline custom OpenAI connections.
LibreChat administrators can set it in the custom endpoint's `headers` map.
The client can use any returned model ID for generation without forwarding the
catalog header.

Lists default to `reliability=reliable`: public community models and agents need more than
80% success across the last 50 eligible final requests within seven days.
Once hidden, a model returns only above 85%, so sample noise near 80% does
not move it in and out of lists.
Official, private and unlisted models are unaffected. An agent whose base
model no longer exists is hidden. Models with fewer than 5 recent requests,
including models without observations, remain listed. Successful fallbacks count as successes
for the requested model; final 4xx are excluded, while owner requests and
monitor probes count. A text answer that reports prompt tokens but no output
tokens counts as a failure. Each entry includes `health` with `status`,
`success_rate` (null without observations), `requests` (at most 50 for
community models and agents) and `listed`, whether default lists include it. Other models keep their 24-hour health window. Health
refreshes roughly every 60 seconds and `listed` every 5 minutes; unavailable analytics fails open.

Use `?reliability=all` or `Pollinations-Model-Reliability: all` to see all
otherwise accessible models. The query takes precedence over the header.
This only affects discovery: exact-ID calls, retrieval and fallback routing
remain available. Authentication, key permissions, paid access and manual
hiding still apply. Owners can manage all their models in My listings.

Time-windowed traffic, latency and fallback breakdowns are served separately by
`/models/status`, described in [Public Stats](https://gen.pollinations.ai/docs/tag/public-stats).

Rich model endpoints include `capabilities` for agentic/model traits:
`tool_calling`, `reasoning`, `web_search`, and `code_execution`.
Modalities, video frame controls, voices, and context length remain separate
structured fields.

Use `supported_endpoints` to discover which public API routes accept each
model. `/v1/responses` identifies built-in models with a configured native
Responses route, community text models and endpoint agents whose owner supplied
the Responses API and one exact URL, and managed prompt agents. These community
models and agents also accept `/v1/chat/completions` through the shared adapter.
Built-in models may use separate upstream routes for Chat and Responses.
Supported media models also advertise both endpoints and return generated-file
links as assistant text. Reference-required models return their normal missing-input
error; use their native endpoint until attachments are supported here.

### Chat parameters

Official Chat models include `supported_parameters`: verified generation
controls honored through `/v1/chat/completions` on the model's primary route.

This field describes Pollinations' Chat behavior, not the native
`/v1/responses` API. Unverified controls are omitted; inclusion does not mean
every value or combination is supported. Provider fallback routes can have
different controls. Community models omit this field.
For example,
`openai/gpt-5.4` omits sampling controls because its Chat transform removes
them, while `openai/gpt-oss-20b` forwards `temperature` and `top_p`.
On `anthropic/claude-sonnet-4.6`, those two controls are mutually exclusive
(`temperature` wins), and both are disabled when `reasoning_effort` is enabled.
Newer Claude and Gemini models may omit sampling controls entirely. On
Sonnet 4.6, `response_format` supports `json_schema`, not `json_object`.
Reasoning effort levels and forced-tool restrictions remain model-specific.

## Community model discovery

Community models and agents use a canonical `community/owner/model` id and appear in the same discovery responses as Pollinations-operated models. Use `community=true` to return only community models or `community=false` to exclude them.

The old `owner/model` IDs remain generation aliases in each model's `aliases` array.

API key model permissions list model categories and model IDs. A category (`text`, `image`, `video`, `audio`, `3d`, `embedding`, `realtime`, `decision` or `safety`) allows every model in it, including models added later. Decision models need `decision` on `/alpha/decisions`; on chat endpoints `text` also allows them. `text` also allows every safety model. A model ID or alias allows only that model and is stored as its canonical ID. Fallback models configured by a community publisher are skipped unless the key also allows them. Internal provider routes use the public model’s permission.

The `source=community` and `source=official` filters are equivalent source filters
for discovery. Source, access, and status filters combine with AND semantics.

For a listing with publisher-selected safety checks, `required_safety` lists the checks it runs, including those of its configured fallbacks. Callers pay the safety fee on top of the model price, even when the generation price is $0, at the rates listed under [Safety](https://gen.pollinations.ai/docs/tag/safety). Checks a caller enables with `safe` cost the same.

For registration, publishing, pricing, fallbacks, and health monitoring, see [Publish a Model](https://gen.pollinations.ai/docs/tag/publish-a-model). For ownership endpoints and schemas, see [Community Models](https://gen.pollinations.ai/docs/tag/community-models) under Resources.

## Pollinations-imposed limits

Models matching [`GET /models?free=true`](https://gen.pollinations.ai/models?free=true)
require a **positive Quest or paid balance** that the API key can use.
The filter excludes paid-only models, which require a positive paid balance
even at zero price. Free requests do not reserve or deduct credit, except for
safety checks enabled with `safe`.

All zero-price models, including paid-only models, share two limits per account
across all API keys. Agents are excluded because they can bill for delegated work.

- **20 requests per minute**. An account can start up to 20 requests at once and regains one slot every 3 seconds.
- **2,000 requests per rolling 24 hours**. Each admitted request counts for exactly 24 hours. There is no midnight reset.

Individual models can have lower rates. Switching keys or models does not
reset the shared limits. On `429`, wait for the delay in `Retry-After`.

## How to read limits from the API

On `GET /models`, `GET /image/models`, `GET /text/models`, and related lists:

| Field | Meaning |
| --- | --- |
| `max_duration` / `min_duration` / `allowed_durations` | Video length caps in seconds |
| `resolutions` | Allowed output resolutions when Pollinations restricts them |
| `aspect_ratios` | Selectable shapes. An empty list means the source determines the shape. Omission means unspecified. Some models also accept `adaptive` or map other inputs to a supported shape. |
| `per_user_rpm` | Maximum requests per minute per account for this model, including the shared ceiling for free models |
| `video_capabilities` | `start_frame` and `end_frame` each allow one image in the `image` parameter, in that order. |
| `max_reference_images` | Maximum input images. For video, this limits guidance images in `reference_images` only. Omitted when unspecified. |
| `frame_conflicts` | With a first or last frame, `all` excludes all reference inputs and `images` excludes only `reference_images`. See [`GET /video/models`](https://gen.pollinations.ai/video/models). |

Use the catalog values when building a form. A provider may expose different
options on its own endpoints.

For current per-model values, read the live [`GET /models`](https://gen.pollinations.ai/models) response instead of a copied table.

#### `GET` `/models/status` — Model Health Status

Pollinations-specific diagnostics, not part of the OpenAI-compatible surface. Returns the response of the public Tinybird `model_route_health` pipe without private or unlisted community models: a `data` array of rows plus a `meta` array typing each column.

Each model has one rollup row (`is_rollup` 1) counting the final outcome of every request, plus one row per execution route (`is_rollup` 0): the model's own primary and every fallback it fell through to, counting every attempt so a primary rescued by fallbacks cannot read as healthy. Routes that never fired have no row.

Cached for 60 seconds per window, time basis and traffic scope.

Requests to /models/status with minutes > 1440 and all /stats/weekly_health_stats requests share a limit of 5 per minute per IPv4 address or IPv6 /64 at each edge location.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `traffic` | `query` | `"all"` \| `"regular"` | Traffic population: all requests (default), or regular usage excluding legacy APIs and Pollinations-internal traffic. · default: `"all"` |
| `window_by` | `query` | `"start"` \| `"end"` | Use start or completion time for the window and last activity timestamps. Completion windows look back up to two hours before the window for requests already in progress. · default: `"start"` |
| `minutes` | `query` | `integer` | Rolling window in minutes (default 60, maximum 10080). · default: `60` · range: `1…10080` |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` — Raw Tinybird pipe response; upstream errors pass through with their status.

💻 **Example**

```bash
curl "https://gen.pollinations.ai/models/status?traffic=all&window_by=start"
```

---

#### `GET` `/models/stats` — Model Usage Stats

Pollinations-specific usage statistics for the last 7 days, from the public Tinybird `public_model_stats` pipe: a `data` array with one row per model.

`avg_cost_usd` is the median cost in US dollars of successful priced requests, 0 until a model has three. `user_count` counts distinct callers with a successful request. Models appear once they have three successful requests from at least two callers. Private and unlisted community models are never listed.

Refreshed hourly.

📤 **Response** · `200` — Raw Tinybird pipe rows

💻 **Example**

```bash
curl "https://gen.pollinations.ai/models/stats"
```

---

#### `GET` `/stats/{pipe}` — Public Stats

Anonymous, read-only platform statistics: the response of a public Tinybird pipe, a `data` array of rows plus a `meta` array typing each column.

Pipes and their params: `weekly_health_stats` (`weeks_back` 1-12, `start_date` YYYY-MM-DD), `app_top_weekly` (`limit` 1-255), `app_directory_public` (`category`, `platform`, `limit` 1-5000). Other params are ignored; invalid values return 400.

Successful responses are cached for 5 minutes.

Requests to /models/status with minutes > 1440 and all /stats/weekly_health_stats requests share a limit of 5 per minute per IPv4 address or IPv6 /64 at each edge location.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `pipe` * | `path` | `"weekly_health_stats"` \| `"app_top_weekly"` \| `"app_directory_public"` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` — Raw Tinybird pipe response; upstream errors pass through with their status.

💻 **Example**

```bash
curl "https://gen.pollinations.ai/stats/weekly_health_stats"
```

---

#### `GET` `/v1/models` — List Models (OpenAI-compatible)

Returns available models in the OpenAI-compatible format (`{object: "list", data: [...]}`), with Pollinations pricing and capability extensions. Official models are ordered by modality (text, decision, image, video, 3D, audio, realtime, embedding, safety), with each configured default first, followed by stable and then alpha/preview models from newest to oldest. Community models follow from newest to oldest. Use `/models`, `/text/models`, `/image/models`, `/audio/models`, or `/embeddings/models` for richer metadata. When authenticated: the owner's private and unlisted community models are included, models are filtered by key permissions, and `paid_only` models are hidden if the account has no paid balance or the key only spends the Quest balance. Each entry includes a `health` field (`status`, `success_rate`, `requests`, `listed`) summarizing the last 50 eligible final requests within seven days for community models and agents and the last 24 hours for other models, refreshed roughly every 60s. Public community models and agents with at least 5 requests at or below 80% success, and agents whose base model no longer exists, are omitted from lists; a hidden model returns only above 85%; official models and models with fewer than 5 requests remain listed. Use `?reliability=all` to bypass this reliability filter. Pass `?community=false` to exclude community models or `?community=true` to return only community models.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `reliability` | `query` | `"reliable"` \| `"all"` | Defaults to reliable: public community models and agents need more than 80% success across the last 50 eligible requests within seven days, or fewer than 5 such requests; once hidden, they return above 85%. An agent whose base model no longer exists is hidden. Official, private and unlisted models are unaffected. Fallback rescues count as successes. Use all to bypass only this discovery filter; permissions and visibility still apply. Exact-ID calls and fallback routing are unaffected. |
| `source` | `query` | `"official"` \| `"community"` | Filter by source. Omit for both official and community models. |
| `community` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | Legacy source filter: `true`/`1` for community, `false`/`0` for official. |
| `query` | `query` | `string` | Search the canonical name, aliases, title, description and publisher. Case-insensitive; every whitespace-separated word must match. |
| `category` | `query` | enum (9) — `"text"`, `"image"`, `"audio"`, … | Filter by model category. |
| `type` | `query` | enum (9) — `"text"`, `"image"`, `"audio"`, … | Alias for `category`. |
| `capabilities` | `query` | `string` | Comma-separated capabilities (tool_calling, reasoning, web_search, code_execution, pollinations_models). A model must have all of them. |
| `agent` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | `true`/`1` returns only agents, `false`/`0` excludes agents. Omit for both. |
| `free` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | `true`/`1` returns only free models. Every price must be zero, with no surcharge. The filter excludes agents and paid-only models. Generation requires a positive Quest or paid balance. Zero-price paid-only models require a positive paid balance and share the same limits. Each account gets 20 requests per minute and 2,000 in any 24 hours across all free models. `false`/`0` returns the rest. Prices can change before a request is made. |
| `min_success_rate` | `query` | `number` | Minimum success rate (0-100) for public community models and agents, replacing the default reliable cutoff. Entries without a measured success rate are excluded. Official, private and unlisted models are unaffected. · max: `100` |
| `limit` | `query` | `integer` | Return at most this many models (1-500), after every other filter and in catalog order. · range: `1…500` |
| `pollinations-model-source` | `header` | `"official"` \| `"community"` | Filter by source. Omit for both official and community models. |
| `pollinations-model-reliability` | `header` | `"reliable"` \| `"all"` | Defaults to reliable: public community models and agents need more than 80% success across the last 50 eligible requests within seven days, or fewer than 5 such requests; once hidden, they return above 85%. An agent whose base model no longer exists is hidden. Official, private and unlisted models are unaffected. Fallback rescues count as successes. Use all to bypass only this discovery filter; permissions and visibility still apply. Exact-ID calls and fallback routing are unaffected. |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Success

| Field | Type | Description |
|---|---|---|
| `object` * | `"list"` | — |
| `data` * | `object`[] | — |
| `data[].id` * | `string` | — |
| `data[].object` * | `"model"` | — |
| `data[].created` * | `number` | — |
| `data[].owned_by` * | `string` | — |
| `data[].aliases` * | `string`[] | — |
| `data[].category` * | enum (9) — `"text"`, `"image"`, `"audio"`, … | — |
| `data[].community` * | `boolean` | — |
| `data[].tags` * | `object`[] | Filter tags in Open WebUI's model tag format: the model category, plus `community` for community models and `agent` for agents. |
| `data[].title` * | `string` | — |
| `data[].description` | `string` | — |
| `data[].input_modalities` | `string`[] | — |
| `data[].output_formats` | `object` | Verified format-specific generation options, keyed by output format. Omission means unspecified. Other formats may be available. |
| `data[].output_modalities` | `string`[] | — |
| `data[].required_safety` | `"privacy"` \| `"secrets"` \| `"sexual"` \| `"violence"` \| `"shield"`[] | Safety checks the gateway always applies to text input for this model; callers cannot disable them. |
| `data[].supported_endpoints` | `string`[] | — |
| `data[].agent` | `boolean` | True for agents. An agent's charges are the model and tool calls it makes, billed to the caller under those models. |
| `data[].base_model` | `string` | Model a prompt agent runs on; `pricing` shows its rates. Absent when Gen cannot see which models an agent calls, or when its base model is not publicly listed. |
| `data[].mcp_servers` | enum (15) — `"pollinations"`, `"ask-jev"`, `"ffmpeg"`, …[] | MCP servers a prompt agent can call tools on, by server id. Absent when Gen cannot see an agent's tools. |
| `data[].paid_only` * | `boolean` | True when the model needs the paid balance; the Quest balance can't pay for it. Same field as on `/models`. |
| `data[].pricing` | `object` | Rates in US dollars per billed unit; `currency` is always `"pollen"`, the API's name for US dollars. Cached, cache-write and image input tokens without a listed rate bill at `promptTextTokens`; a listed `"0"` means free. Paid tool calls an agent makes are billed on top. An agent without `base_model` lists only `currency`: its charges depend on the calls it makes. |
| `data[].pricing_units` | `object` | Billed unit for pricing fields whose name does not describe it, keyed by pricing field. Rate per unit = pricing[field] × quantity, with quantity defaulting to 1. Example: qwen/qwen-image-2.1 bills completionImageTokens in millionths of a megapixel, so pricing.completionImageTokens 0.00000002 with { unit: megapixel, quantity: 1000000 } is $0.02 per megapixel. |
| `data[].pricing_variants` | `object`[] | Conditional pricing that replaces the base `pricing` rates when the variant applies — e.g. higher rates above a context threshold. Each variant names the condition and its own rates; `pricing_dimensions` says when each applies and `pricing_default_label` says what the base `pricing` covers. Omitted for models with a single price. |
| `data[].pricing_default_label` | `string` | What the base `pricing` rates cover, e.g. the context range they apply to. Present only when `pricing_variants` exists. |
| `data[].pricing_dimensions` | `object`[] | Request facts that select a pricing variant, e.g. prompt context size. Each dimension maps variant names to display values; the empty key is base pricing. Omitted for models with a single price. |
| `data[].pricing_adjustments` | `object`[] | Per-use surcharges on top of the token price, such as Gemini search queries or cache storage; omitted for models with no surcharges. |
| `data[].is_specialized` | `boolean` | True when the model is a specialist (decision, guard, or other narrow-purpose model) rather than a general-purpose model. Omitted when the model is not marked specialized. |
| `data[].top_provider` * | `object` | — |
| `data[].capabilities` | `string`[] | — |
| `data[].supported_parameters` | `string`[] | Controls honored by this model through `/v1/chat/completions`; omitted when unverified and not applicable to `/v1/responses`. |
| `data[].tools` | `boolean` | — |
| `data[].reasoning` | `boolean` | — |
| `data[].alpha` | `boolean` | True for experimental models with potential instability; omitted for stable models. |
| `data[].supports_streaming` | `boolean` | False when the upstream does not stream. `stream: true` still returns a valid event stream, but the whole answer arrives at once when generation finishes. Omitted when the model streams. |
| `data[].context_length` | `number` | — |
| `data[].video_capabilities` | enum (7) — `"start_frame"`, `"end_frame"`, `"keyframes"`, …[] | Video controls the model accepts, such as `start_frame`, `end_frame` or `audio_output`. Omitted for models that generate no video. |
| `data[].min_duration` | `number` | Shortest accepted video or audio `duration` in seconds. |
| `data[].max_duration` | `number` | Longest accepted video or audio `duration` in seconds. |
| `data[].default_duration` | `number` | Video length in seconds when the request omits `duration`. |
| `data[].allowed_durations` | `number`[] | Exact `duration` values in seconds when the model accepts a fixed set instead of a range. |
| `data[].flat_rate` | `boolean` | True when `pricing` rates are charged per generation, false when they are metered per usage unit. A `pricing_units` entry overrides the unit for its field. Omitted when undeclared, as on text models. |
| `data[].resolutions` | `string`[] | Output resolutions the model accepts for the `resolution` parameter, such as `1k`, `2k` or `1080p`. The first entry is the default. Omitted when the model declares none. |
| `data[].aspect_ratios` | enum (9) — `"16:9"`, `"4:3"`, `"1:1"`, …[] | Selectable `aspectRatio` values. An empty list means the source sets the ratio. An omitted list means unspecified. A start frame can override the selection. Some models also accept adaptive or map other ratios to a supported shape. |
| `data[].sizes` | `string`[] | The only width×height values the model accepts, as `WxH`; others are rejected. The first entry is the default. Omitted when the model declares none. |
| `data[].per_user_rpm` | `number` \| `null` | — |
| `data[].max_reference_images` | `integer` | Maximum input images. For video this limits reference_images only. Use start_frame and end_frame in video_capabilities for keyframes. Omitted when unspecified. |
| `data[].max_reference_videos` | `integer` | Most reference or input videos one request accepts. Omitted when the model declares none. |
| `data[].max_reference_audios` | `integer` | Most reference or input audio clips one request accepts. Omitted when the model declares none. |
| `data[].audio_input_constraints` | `object` | Verified provider limits on input audio. Omission means unspecified; providers may apply further checks. |
| `data[].transcription_options` | `"language"` \| `"prompt"`[] | Optional transcription inputs the model uses. Omission means unspecified. An empty array means it accepts neither language nor prompt. |
| `data[].health` | `object` | Recent gateway reliability: last 50 eligible final requests within seven days for community models and agents, last 24 hours for other models. Refreshed roughly every 60s. Final 4xx are excluded; owner requests, monitor probes, and successful fallback rescues count. Not individual upstream health. |
| `data[].voices` | `string`[] | Preset voice names for the `voice` parameter. Omitted when the model lists none. |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/v1/models?reliability=reliable&source=official"
```

```json
{
  "object": "list",
  "data": [
    {
      "id": "openai/gpt-5.4-nano",
      "object": "model",
      "created": 1700000000,
      "owned_by": "pollinations",
      "aliases": [],
      "category": "text",
      "community": false,
      "tags": [
        {
          "name": "text"
        }
      ],
      "title": "OpenAI"
    },
    {
      "id": "anthropic/claude-sonnet-4.6",
      "object": "model",
      "created": 1700000000,
      "owned_by": "pollinations",
      "aliases": [],
      "category": "text",
      "community": false,
      "tags": [
        {
          "name": "text"
        }
      ],
      "title": "Claude"
    },
    {
      "id": "google/gemini-3.7-flash",
      "object": "model",
      "created": 1700000000,
      "owned_by": "pollinations",
      "aliases": [],
      "category": "text",
      "community": false,
      "tags": [
        {
          "name": "text"
        }
      ],
      "title": "Gemini"
    }
  ]
}
```

---

#### `GET` `/v1/models/{model}` — Retrieve Model (OpenAI-compatible)

Returns a single model by ID or alias in the OpenAI-compatible format, resolved to its canonical ID with stable created timestamps and Pollinations pricing and capability extensions. API-key model permissions and paid-only rules match the list endpoint. Unlisted community models resolve for any caller; private ones only for their owner. Retrieval does not apply the automatic reliability filter. Metadata matches the `/v1/models?reliability=all` entry, including `health`. Returns 404 when the model does not exist or is not accessible to the caller.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `model` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Success

| Field | Type | Description |
|---|---|---|
| `id` * | `string` | — |
| `object` * | `"model"` | — |
| `created` * | `number` | — |
| `owned_by` * | `string` | — |
| `aliases` * | `string`[] | — |
| `category` * | enum (9) — `"text"`, `"image"`, `"audio"`, … | — |
| `community` * | `boolean` | — |
| `tags` * | `object`[] | Filter tags in Open WebUI's model tag format: the model category, plus `community` for community models and `agent` for agents. |
| `tags[].name` * | `string` | — |
| `title` * | `string` | — |
| `description` | `string` | — |
| `input_modalities` | `string`[] | — |
| `output_formats` | `object` | Verified format-specific generation options, keyed by output format. Omission means unspecified. Other formats may be available. |
| `output_modalities` | `string`[] | — |
| `required_safety` | `"privacy"` \| `"secrets"` \| `"sexual"` \| `"violence"` \| `"shield"`[] | Safety checks the gateway always applies to text input for this model; callers cannot disable them. |
| `supported_endpoints` | `string`[] | — |
| `agent` | `boolean` | True for agents. An agent's charges are the model and tool calls it makes, billed to the caller under those models. |
| `base_model` | `string` | Model a prompt agent runs on; `pricing` shows its rates. Absent when Gen cannot see which models an agent calls, or when its base model is not publicly listed. |
| `mcp_servers` | enum (15) — `"pollinations"`, `"ask-jev"`, `"ffmpeg"`, …[] | MCP servers a prompt agent can call tools on, by server id. Absent when Gen cannot see an agent's tools. |
| `paid_only` * | `boolean` | True when the model needs the paid balance; the Quest balance can't pay for it. Same field as on `/models`. |
| `pricing` | `object` | Rates in US dollars per billed unit; `currency` is always `"pollen"`, the API's name for US dollars. Cached, cache-write and image input tokens without a listed rate bill at `promptTextTokens`; a listed `"0"` means free. Paid tool calls an agent makes are billed on top. An agent without `base_model` lists only `currency`: its charges depend on the calls it makes. |
| `pricing_units` | `object` | Billed unit for pricing fields whose name does not describe it, keyed by pricing field. Rate per unit = pricing[field] × quantity, with quantity defaulting to 1. Example: qwen/qwen-image-2.1 bills completionImageTokens in millionths of a megapixel, so pricing.completionImageTokens 0.00000002 with { unit: megapixel, quantity: 1000000 } is $0.02 per megapixel. |
| `pricing_variants` | `object`[] | Conditional pricing that replaces the base `pricing` rates when the variant applies — e.g. higher rates above a context threshold. Each variant names the condition and its own rates; `pricing_dimensions` says when each applies and `pricing_default_label` says what the base `pricing` covers. Omitted for models with a single price. |
| `pricing_variants[].name` * | `string` | — |
| `pricing_variants[].label` * | `string` | — |
| `pricing_variants[].description` * | `string` | — |
| `pricing_variants[].pricing` * | `any` | — |
| `pricing_default_label` | `string` | What the base `pricing` rates cover, e.g. the context range they apply to. Present only when `pricing_variants` exists. |
| `pricing_dimensions` | `object`[] | Request facts that select a pricing variant, e.g. prompt context size. Each dimension maps variant names to display values; the empty key is base pricing. Omitted for models with a single price. |
| `pricing_dimensions[].key` * | `string` | — |
| `pricing_dimensions[].label` * | `string` | — |
| `pricing_dimensions[].unit` | `string` | — |
| `pricing_dimensions[].values` * | `object` | Display values keyed by pricing variant name; the empty key is base pricing. |
| `pricing_adjustments` | `object`[] | Per-use surcharges on top of the token price, such as Gemini search queries or cache storage; omitted for models with no surcharges. |
| `pricing_adjustments[].name` * | `string` | — |
| `pricing_adjustments[].label` * | `string` | — |
| `pricing_adjustments[].kind` * | `string` | — |
| `pricing_adjustments[].price` * | `string` | — |
| `pricing_adjustments[].currency` * | `"pollen"` | — |
| `pricing_adjustments[].quantity` * | `number` | — |
| `pricing_adjustments[].unit` * | `string` | — |
| `pricing_adjustments[].suffix` | `string` | — |
| `pricing_adjustments[].option` | `object` | — |
| `is_specialized` | `boolean` | True when the model is a specialist (decision, guard, or other narrow-purpose model) rather than a general-purpose model. Omitted when the model is not marked specialized. |
| `top_provider` * | `object` | — |
| `top_provider.max_completion_tokens` * | `integer` \| `null` | Maximum output tokens; null when no limit is declared. |
| `capabilities` | `string`[] | — |
| `supported_parameters` | `string`[] | Controls honored by this model through `/v1/chat/completions`; omitted when unverified and not applicable to `/v1/responses`. |
| `tools` | `boolean` | — |
| `reasoning` | `boolean` | — |
| `alpha` | `boolean` | True for experimental models with potential instability; omitted for stable models. |
| `supports_streaming` | `boolean` | False when the upstream does not stream. `stream: true` still returns a valid event stream, but the whole answer arrives at once when generation finishes. Omitted when the model streams. |
| `context_length` | `number` | — |
| `video_capabilities` | enum (7) — `"start_frame"`, `"end_frame"`, `"keyframes"`, …[] | Video controls the model accepts, such as `start_frame`, `end_frame` or `audio_output`. Omitted for models that generate no video. |
| `min_duration` | `number` | Shortest accepted video or audio `duration` in seconds. |
| `max_duration` | `number` | Longest accepted video or audio `duration` in seconds. |
| `default_duration` | `number` | Video length in seconds when the request omits `duration`. |
| `allowed_durations` | `number`[] | Exact `duration` values in seconds when the model accepts a fixed set instead of a range. |
| `flat_rate` | `boolean` | True when `pricing` rates are charged per generation, false when they are metered per usage unit. A `pricing_units` entry overrides the unit for its field. Omitted when undeclared, as on text models. |
| `resolutions` | `string`[] | Output resolutions the model accepts for the `resolution` parameter, such as `1k`, `2k` or `1080p`. The first entry is the default. Omitted when the model declares none. |
| `aspect_ratios` | enum (9) — `"16:9"`, `"4:3"`, `"1:1"`, …[] | Selectable `aspectRatio` values. An empty list means the source sets the ratio. An omitted list means unspecified. A start frame can override the selection. Some models also accept adaptive or map other ratios to a supported shape. |
| `sizes` | `string`[] | The only width×height values the model accepts, as `WxH`; others are rejected. The first entry is the default. Omitted when the model declares none. |
| `per_user_rpm` | `number` \| `null` | — |
| `max_reference_images` | `integer` | Maximum input images. For video this limits reference_images only. Use start_frame and end_frame in video_capabilities for keyframes. Omitted when unspecified. |
| `max_reference_videos` | `integer` | Most reference or input videos one request accepts. Omitted when the model declares none. |
| `max_reference_audios` | `integer` | Most reference or input audio clips one request accepts. Omitted when the model declares none. |
| `audio_input_constraints` | `object` | Verified provider limits on input audio. Omission means unspecified; providers may apply further checks. |
| `audio_input_constraints.min_seconds` | `number` | Minimum length of each input audio clip, in seconds. |
| `audio_input_constraints.max_seconds` | `number` | Maximum length of each input audio clip, in seconds. |
| `audio_input_constraints.max_total_seconds` | `number` | Maximum combined length of all input audio clips, in seconds. |
| `audio_input_constraints.requires_reference_visual` | `boolean` | Whether reference audio must come with a reference image or video. |
| `transcription_options` | `"language"` \| `"prompt"`[] | Optional transcription inputs the model uses. Omission means unspecified. An empty array means it accepts neither language nor prompt. |
| `health` | `object` | Recent gateway reliability: last 50 eligible final requests within seven days for community models and agents, last 24 hours for other models. Refreshed roughly every 60s. Final 4xx are excluded; owner requests, monitor probes, and successful fallback rescues count. Not individual upstream health. |
| `health.status` * | `"healthy"` \| `"degraded"` \| `"down"` \| `"unknown"` | Healthy above 95% success, degraded above 80% through 95%, down at 80% or below, unknown with fewer than 10 measured requests. An agent whose base model is no longer available is down, with no measured requests. |
| `health.success_rate` * | `number` \| `null` | Success across the last 50 eligible final requests within seven days for community models and agents, or the last 24 hours for other models; null with no measured requests, except 0 for an agent whose base model is no longer available. |
| `health.requests` * | `integer` | Number of eligible final responses in the health sample (at most 50 for community models and agents). |
| `health.listed` * | `boolean` | Whether default model lists include this model. Public community models need more than 80% success; once hidden, they return above 85%. Always true for official and private models. |
| `voices` | `string`[] | Preset voice names for the `voice` parameter. Omitted when the model lists none. |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/v1/models/openai%2Fgpt-5.4-nano"
```

```json
{
  "id": "string",
  "object": "model",
  "owned_by": "string",
  "aliases": [
    "string"
  ],
  "category": "text",
  "tags": [
    {
      "name": "string"
    }
  ],
  "title": "string"
}
```

---

#### `GET` `/models` — List Models

Returns all available models with pricing, capabilities, and metadata. Official models are ordered by modality (text, decision, image, video, 3D, audio, realtime, embedding, safety), with each configured default first, followed by stable and then alpha/preview models from newest to oldest. Community models follow from newest to oldest. When authenticated: the owner's private and unlisted community models are included, models are filtered by key permissions, and `paid_only` models are hidden if the account has no paid balance or the key only spends the Quest balance. Each entry includes a `health` field (`status`, `success_rate`, `requests`, `listed`) summarizing the last 50 eligible final requests within seven days for community models and agents and the last 24 hours for other models, refreshed roughly every 60s. Public community models and agents with at least 5 requests at or below 80% success, and agents whose base model no longer exists, are omitted from lists; a hidden model returns only above 85%; official models and models with fewer than 5 requests remain listed. Use `?reliability=all` to bypass this reliability filter. Pass `?community=false` to exclude community models or `?community=true` to return only community models.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `reliability` | `query` | `"reliable"` \| `"all"` | Defaults to reliable: public community models and agents need more than 80% success across the last 50 eligible requests within seven days, or fewer than 5 such requests; once hidden, they return above 85%. An agent whose base model no longer exists is hidden. Official, private and unlisted models are unaffected. Fallback rescues count as successes. Use all to bypass only this discovery filter; permissions and visibility still apply. Exact-ID calls and fallback routing are unaffected. |
| `source` | `query` | `"official"` \| `"community"` | Filter by source. Omit for both official and community models. |
| `community` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | Legacy source filter: `true`/`1` for community, `false`/`0` for official. |
| `query` | `query` | `string` | Search the canonical name, aliases, title, description and publisher. Case-insensitive; every whitespace-separated word must match. |
| `category` | `query` | enum (9) — `"text"`, `"image"`, `"audio"`, … | Filter by model category. |
| `type` | `query` | enum (9) — `"text"`, `"image"`, `"audio"`, … | Alias for `category`. |
| `capabilities` | `query` | `string` | Comma-separated capabilities (tool_calling, reasoning, web_search, code_execution, pollinations_models). A model must have all of them. |
| `agent` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | `true`/`1` returns only agents, `false`/`0` excludes agents. Omit for both. |
| `free` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | `true`/`1` returns only free models. Every price must be zero, with no surcharge. The filter excludes agents and paid-only models. Generation requires a positive Quest or paid balance. Zero-price paid-only models require a positive paid balance and share the same limits. Each account gets 20 requests per minute and 2,000 in any 24 hours across all free models. `false`/`0` returns the rest. Prices can change before a request is made. |
| `min_success_rate` | `query` | `number` | Minimum success rate (0-100) for public community models and agents, replacing the default reliable cutoff. Entries without a measured success rate are excluded. Official, private and unlisted models are unaffected. · max: `100` |
| `limit` | `query` | `integer` | Return at most this many models (1-500), after every other filter and in catalog order. · range: `1…500` |
| `pollinations-model-source` | `header` | `"official"` \| `"community"` | Filter by source. Omit for both official and community models. |
| `pollinations-model-reliability` | `header` | `"reliable"` \| `"all"` | Defaults to reliable: public community models and agents need more than 80% success across the last 50 eligible requests within seven days, or fewer than 5 such requests; once hidden, they return above 85%. An agent whose base model no longer exists is hidden. Official, private and unlisted models are unaffected. Fallback rescues count as successes. Use all to bypass only this discovery filter; permissions and visibility still apply. Exact-ID calls and fallback routing are unaffected. |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Success

💻 **Example**

```bash
curl "https://gen.pollinations.ai/models?reliability=reliable&source=official"
```

```json
[
  {
    "name": "string",
    "aliases": [
      "string"
    ],
    "category": "text",
    "publisher": "string",
    "title": "string",
    "capabilities": [
      "tool_calling"
    ]
  }
]
```

---

#### `GET` `/3d/models` — List 3D Models

Returns all available 3D model generation models with pricing, capabilities, and metadata. When authenticated: models are filtered by key permissions, and `paid_only` models are hidden if the account has no paid balance or the key only spends the Quest balance. Each entry includes a `health` field (`status`, `success_rate`, `requests`, `listed`) summarizing the last 50 eligible final requests within seven days for community models and agents and the last 24 hours for other models, refreshed roughly every 60s. Public community models and agents with at least 5 requests at or below 80% success, and agents whose base model no longer exists, are omitted from lists; a hidden model returns only above 85%; official models and models with fewer than 5 requests remain listed. Use `?reliability=all` to bypass this reliability filter. Pass `?community=false` to exclude community models or `?community=true` to return only community models.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `reliability` | `query` | `"reliable"` \| `"all"` | Defaults to reliable: public community models and agents need more than 80% success across the last 50 eligible requests within seven days, or fewer than 5 such requests; once hidden, they return above 85%. An agent whose base model no longer exists is hidden. Official, private and unlisted models are unaffected. Fallback rescues count as successes. Use all to bypass only this discovery filter; permissions and visibility still apply. Exact-ID calls and fallback routing are unaffected. |
| `source` | `query` | `"official"` \| `"community"` | Filter by source. Omit for both official and community models. |
| `community` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | Legacy source filter: `true`/`1` for community, `false`/`0` for official. |
| `query` | `query` | `string` | Search the canonical name, aliases, title, description and publisher. Case-insensitive; every whitespace-separated word must match. |
| `category` | `query` | enum (9) — `"text"`, `"image"`, `"audio"`, … | Filter by model category. |
| `type` | `query` | enum (9) — `"text"`, `"image"`, `"audio"`, … | Alias for `category`. |
| `capabilities` | `query` | `string` | Comma-separated capabilities (tool_calling, reasoning, web_search, code_execution, pollinations_models). A model must have all of them. |
| `agent` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | `true`/`1` returns only agents, `false`/`0` excludes agents. Omit for both. |
| `free` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | `true`/`1` returns only free models. Every price must be zero, with no surcharge. The filter excludes agents and paid-only models. Generation requires a positive Quest or paid balance. Zero-price paid-only models require a positive paid balance and share the same limits. Each account gets 20 requests per minute and 2,000 in any 24 hours across all free models. `false`/`0` returns the rest. Prices can change before a request is made. |
| `min_success_rate` | `query` | `number` | Minimum success rate (0-100) for public community models and agents, replacing the default reliable cutoff. Entries without a measured success rate are excluded. Official, private and unlisted models are unaffected. · max: `100` |
| `limit` | `query` | `integer` | Return at most this many models (1-500), after every other filter and in catalog order. · range: `1…500` |
| `pollinations-model-source` | `header` | `"official"` \| `"community"` | Filter by source. Omit for both official and community models. |
| `pollinations-model-reliability` | `header` | `"reliable"` \| `"all"` | Defaults to reliable: public community models and agents need more than 80% success across the last 50 eligible requests within seven days, or fewer than 5 such requests; once hidden, they return above 85%. An agent whose base model no longer exists is hidden. Official, private and unlisted models are unaffected. Fallback rescues count as successes. Use all to bypass only this discovery filter; permissions and visibility still apply. Exact-ID calls and fallback routing are unaffected. |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Success

💻 **Example**

```bash
curl "https://gen.pollinations.ai/3d/models?reliability=reliable&source=official"
```

```json
[
  {
    "name": "string",
    "aliases": [
      "string"
    ],
    "category": "text",
    "publisher": "string",
    "title": "string",
    "capabilities": [
      "tool_calling"
    ]
  }
]
```

---

#### `GET` `/image/models` — List Image & Video Models

Returns all available image and video generation models with pricing, capabilities, and metadata. Video models are included here. Check the `output_modalities` field to distinguish image vs video models. When authenticated: models are filtered by key permissions, and `paid_only` models are hidden if the account has no paid balance or the key only spends the Quest balance. Each entry includes a `health` field (`status`, `success_rate`, `requests`, `listed`) summarizing the last 50 eligible final requests within seven days for community models and agents and the last 24 hours for other models, refreshed roughly every 60s. Public community models and agents with at least 5 requests at or below 80% success, and agents whose base model no longer exists, are omitted from lists; a hidden model returns only above 85%; official models and models with fewer than 5 requests remain listed. Use `?reliability=all` to bypass this reliability filter. Pass `?community=false` to exclude community models or `?community=true` to return only community models.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `reliability` | `query` | `"reliable"` \| `"all"` | Defaults to reliable: public community models and agents need more than 80% success across the last 50 eligible requests within seven days, or fewer than 5 such requests; once hidden, they return above 85%. An agent whose base model no longer exists is hidden. Official, private and unlisted models are unaffected. Fallback rescues count as successes. Use all to bypass only this discovery filter; permissions and visibility still apply. Exact-ID calls and fallback routing are unaffected. |
| `source` | `query` | `"official"` \| `"community"` | Filter by source. Omit for both official and community models. |
| `community` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | Legacy source filter: `true`/`1` for community, `false`/`0` for official. |
| `query` | `query` | `string` | Search the canonical name, aliases, title, description and publisher. Case-insensitive; every whitespace-separated word must match. |
| `category` | `query` | enum (9) — `"text"`, `"image"`, `"audio"`, … | Filter by model category. |
| `type` | `query` | enum (9) — `"text"`, `"image"`, `"audio"`, … | Alias for `category`. |
| `capabilities` | `query` | `string` | Comma-separated capabilities (tool_calling, reasoning, web_search, code_execution, pollinations_models). A model must have all of them. |
| `agent` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | `true`/`1` returns only agents, `false`/`0` excludes agents. Omit for both. |
| `free` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | `true`/`1` returns only free models. Every price must be zero, with no surcharge. The filter excludes agents and paid-only models. Generation requires a positive Quest or paid balance. Zero-price paid-only models require a positive paid balance and share the same limits. Each account gets 20 requests per minute and 2,000 in any 24 hours across all free models. `false`/`0` returns the rest. Prices can change before a request is made. |
| `min_success_rate` | `query` | `number` | Minimum success rate (0-100) for public community models and agents, replacing the default reliable cutoff. Entries without a measured success rate are excluded. Official, private and unlisted models are unaffected. · max: `100` |
| `limit` | `query` | `integer` | Return at most this many models (1-500), after every other filter and in catalog order. · range: `1…500` |
| `pollinations-model-source` | `header` | `"official"` \| `"community"` | Filter by source. Omit for both official and community models. |
| `pollinations-model-reliability` | `header` | `"reliable"` \| `"all"` | Defaults to reliable: public community models and agents need more than 80% success across the last 50 eligible requests within seven days, or fewer than 5 such requests; once hidden, they return above 85%. An agent whose base model no longer exists is hidden. Official, private and unlisted models are unaffected. Fallback rescues count as successes. Use all to bypass only this discovery filter; permissions and visibility still apply. Exact-ID calls and fallback routing are unaffected. |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Success

💻 **Example**

```bash
curl "https://gen.pollinations.ai/image/models?reliability=reliable&source=official"
```

```json
[
  {
    "name": "string",
    "aliases": [
      "string"
    ],
    "category": "text",
    "publisher": "string",
    "title": "string",
    "capabilities": [
      "tool_calling"
    ]
  }
]
```

---

#### `GET` `/video/models` — List Video Models

Returns all available video generation models with pricing, capabilities, and metadata. When authenticated: models are filtered by key permissions, and `paid_only` models are hidden if the account has no paid balance or the key only spends the Quest balance. Each entry includes a `health` field (`status`, `success_rate`, `requests`, `listed`) summarizing the last 50 eligible final requests within seven days for community models and agents and the last 24 hours for other models, refreshed roughly every 60s. Public community models and agents with at least 5 requests at or below 80% success, and agents whose base model no longer exists, are omitted from lists; a hidden model returns only above 85%; official models and models with fewer than 5 requests remain listed. Use `?reliability=all` to bypass this reliability filter. Pass `?community=false` to exclude community models or `?community=true` to return only community models.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `reliability` | `query` | `"reliable"` \| `"all"` | Defaults to reliable: public community models and agents need more than 80% success across the last 50 eligible requests within seven days, or fewer than 5 such requests; once hidden, they return above 85%. An agent whose base model no longer exists is hidden. Official, private and unlisted models are unaffected. Fallback rescues count as successes. Use all to bypass only this discovery filter; permissions and visibility still apply. Exact-ID calls and fallback routing are unaffected. |
| `source` | `query` | `"official"` \| `"community"` | Filter by source. Omit for both official and community models. |
| `community` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | Legacy source filter: `true`/`1` for community, `false`/`0` for official. |
| `query` | `query` | `string` | Search the canonical name, aliases, title, description and publisher. Case-insensitive; every whitespace-separated word must match. |
| `category` | `query` | enum (9) — `"text"`, `"image"`, `"audio"`, … | Filter by model category. |
| `type` | `query` | enum (9) — `"text"`, `"image"`, `"audio"`, … | Alias for `category`. |
| `capabilities` | `query` | `string` | Comma-separated capabilities (tool_calling, reasoning, web_search, code_execution, pollinations_models). A model must have all of them. |
| `agent` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | `true`/`1` returns only agents, `false`/`0` excludes agents. Omit for both. |
| `free` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | `true`/`1` returns only free models. Every price must be zero, with no surcharge. The filter excludes agents and paid-only models. Generation requires a positive Quest or paid balance. Zero-price paid-only models require a positive paid balance and share the same limits. Each account gets 20 requests per minute and 2,000 in any 24 hours across all free models. `false`/`0` returns the rest. Prices can change before a request is made. |
| `min_success_rate` | `query` | `number` | Minimum success rate (0-100) for public community models and agents, replacing the default reliable cutoff. Entries without a measured success rate are excluded. Official, private and unlisted models are unaffected. · max: `100` |
| `limit` | `query` | `integer` | Return at most this many models (1-500), after every other filter and in catalog order. · range: `1…500` |
| `pollinations-model-source` | `header` | `"official"` \| `"community"` | Filter by source. Omit for both official and community models. |
| `pollinations-model-reliability` | `header` | `"reliable"` \| `"all"` | Defaults to reliable: public community models and agents need more than 80% success across the last 50 eligible requests within seven days, or fewer than 5 such requests; once hidden, they return above 85%. An agent whose base model no longer exists is hidden. Official, private and unlisted models are unaffected. Fallback rescues count as successes. Use all to bypass only this discovery filter; permissions and visibility still apply. Exact-ID calls and fallback routing are unaffected. |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Success

💻 **Example**

```bash
curl "https://gen.pollinations.ai/video/models?reliability=reliable&source=official"
```

```json
[
  {
    "name": "string",
    "aliases": [
      "string"
    ],
    "category": "text",
    "publisher": "string",
    "title": "string",
    "capabilities": [
      "tool_calling"
    ]
  }
]
```

---

#### `GET` `/text/models` — List Text Models (Detailed)

Returns all available text generation and community text models with pricing, capabilities, and metadata including context window size, supported modalities, and tool support. When authenticated: the owner's private and unlisted community models are included, models are filtered by key permissions, and `paid_only` models are hidden if the account has no paid balance or the key only spends the Quest balance. Each entry includes a `health` field (`status`, `success_rate`, `requests`, `listed`) summarizing the last 50 eligible final requests within seven days for community models and agents and the last 24 hours for other models, refreshed roughly every 60s. Public community models and agents with at least 5 requests at or below 80% success, and agents whose base model no longer exists, are omitted from lists; a hidden model returns only above 85%; official models and models with fewer than 5 requests remain listed. Use `?reliability=all` to bypass this reliability filter. Pass `?community=false` to exclude community models or `?community=true` to return only community models.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `reliability` | `query` | `"reliable"` \| `"all"` | Defaults to reliable: public community models and agents need more than 80% success across the last 50 eligible requests within seven days, or fewer than 5 such requests; once hidden, they return above 85%. An agent whose base model no longer exists is hidden. Official, private and unlisted models are unaffected. Fallback rescues count as successes. Use all to bypass only this discovery filter; permissions and visibility still apply. Exact-ID calls and fallback routing are unaffected. |
| `source` | `query` | `"official"` \| `"community"` | Filter by source. Omit for both official and community models. |
| `community` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | Legacy source filter: `true`/`1` for community, `false`/`0` for official. |
| `query` | `query` | `string` | Search the canonical name, aliases, title, description and publisher. Case-insensitive; every whitespace-separated word must match. |
| `category` | `query` | enum (9) — `"text"`, `"image"`, `"audio"`, … | Filter by model category. |
| `type` | `query` | enum (9) — `"text"`, `"image"`, `"audio"`, … | Alias for `category`. |
| `capabilities` | `query` | `string` | Comma-separated capabilities (tool_calling, reasoning, web_search, code_execution, pollinations_models). A model must have all of them. |
| `agent` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | `true`/`1` returns only agents, `false`/`0` excludes agents. Omit for both. |
| `free` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | `true`/`1` returns only free models. Every price must be zero, with no surcharge. The filter excludes agents and paid-only models. Generation requires a positive Quest or paid balance. Zero-price paid-only models require a positive paid balance and share the same limits. Each account gets 20 requests per minute and 2,000 in any 24 hours across all free models. `false`/`0` returns the rest. Prices can change before a request is made. |
| `min_success_rate` | `query` | `number` | Minimum success rate (0-100) for public community models and agents, replacing the default reliable cutoff. Entries without a measured success rate are excluded. Official, private and unlisted models are unaffected. · max: `100` |
| `limit` | `query` | `integer` | Return at most this many models (1-500), after every other filter and in catalog order. · range: `1…500` |
| `pollinations-model-source` | `header` | `"official"` \| `"community"` | Filter by source. Omit for both official and community models. |
| `pollinations-model-reliability` | `header` | `"reliable"` \| `"all"` | Defaults to reliable: public community models and agents need more than 80% success across the last 50 eligible requests within seven days, or fewer than 5 such requests; once hidden, they return above 85%. An agent whose base model no longer exists is hidden. Official, private and unlisted models are unaffected. Fallback rescues count as successes. Use all to bypass only this discovery filter; permissions and visibility still apply. Exact-ID calls and fallback routing are unaffected. |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Success

💻 **Example**

```bash
curl "https://gen.pollinations.ai/text/models?reliability=reliable&source=official"
```

```json
[
  {
    "name": "string",
    "aliases": [
      "string"
    ],
    "category": "text",
    "publisher": "string",
    "title": "string",
    "capabilities": [
      "tool_calling"
    ]
  }
]
```

---

#### `GET` `/audio/models` — List Audio Models

Returns all available audio models (text-to-speech, music generation, and transcription) with pricing, capabilities, and metadata. When authenticated: models are filtered by key permissions, and `paid_only` models are hidden if the account has no paid balance or the key only spends the Quest balance. Each entry includes a `health` field (`status`, `success_rate`, `requests`, `listed`) summarizing the last 50 eligible final requests within seven days for community models and agents and the last 24 hours for other models, refreshed roughly every 60s. Public community models and agents with at least 5 requests at or below 80% success, and agents whose base model no longer exists, are omitted from lists; a hidden model returns only above 85%; official models and models with fewer than 5 requests remain listed. Use `?reliability=all` to bypass this reliability filter. Pass `?community=false` to exclude community models or `?community=true` to return only community models.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `reliability` | `query` | `"reliable"` \| `"all"` | Defaults to reliable: public community models and agents need more than 80% success across the last 50 eligible requests within seven days, or fewer than 5 such requests; once hidden, they return above 85%. An agent whose base model no longer exists is hidden. Official, private and unlisted models are unaffected. Fallback rescues count as successes. Use all to bypass only this discovery filter; permissions and visibility still apply. Exact-ID calls and fallback routing are unaffected. |
| `source` | `query` | `"official"` \| `"community"` | Filter by source. Omit for both official and community models. |
| `community` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | Legacy source filter: `true`/`1` for community, `false`/`0` for official. |
| `query` | `query` | `string` | Search the canonical name, aliases, title, description and publisher. Case-insensitive; every whitespace-separated word must match. |
| `category` | `query` | enum (9) — `"text"`, `"image"`, `"audio"`, … | Filter by model category. |
| `type` | `query` | enum (9) — `"text"`, `"image"`, `"audio"`, … | Alias for `category`. |
| `capabilities` | `query` | `string` | Comma-separated capabilities (tool_calling, reasoning, web_search, code_execution, pollinations_models). A model must have all of them. |
| `agent` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | `true`/`1` returns only agents, `false`/`0` excludes agents. Omit for both. |
| `free` | `query` | `"0"` \| `"1"` \| `"true"` \| `"false"` | `true`/`1` returns only free models. Every price must be zero, with no surcharge. The filter excludes agents and paid-only models. Generation requires a positive Quest or paid balance. Zero-price paid-only models require a positive paid balance and share the same limits. Each account gets 20 requests per minute and 2,000 in any 24 hours across all free models. `false`/`0` returns the rest. Prices can change before a request is made. |
| `min_success_rate` | `query` | `number` | Minimum success rate (0-100) for public community models and agents, replacing the default reliable cutoff. Entries without a measured success rate are excluded. Official, private and unlisted models are unaffected. · max: `100` |
| `limit` | `query` | `integer` | Return at most this many models (1-500), after every other filter and in catalog order. · range: `1…500` |
| `pollinations-model-source` | `header` | `"official"` \| `"community"` | Filter by source. Omit for both official and community models. |
| `pollinations-model-reliability` | `header` | `"reliable"` \| `"all"` | Defaults to reliable: public community models and agents need more than 80% success across the last 50 eligible requests within seven days, or fewer than 5 such requests; once hidden, they return above 85%. An agent whose base model no longer exists is hidden. Official, private and unlisted models are unaffected. Fallback rescues count as successes. Use all to bypass only this discovery filter; permissions and visibility still apply. Exact-ID calls and fallback routing are unaffected. |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Success

💻 **Example**

```bash
curl "https://gen.pollinations.ai/audio/models?reliability=reliable&source=official"
```

```json
[
  {
    "name": "string",
    "aliases": [
      "string"
    ],
    "category": "text",
    "publisher": "string",
    "title": "string",
    "capabilities": [
      "tool_calling"
    ]
  }
]
```

### Community Models

Register, test, update, and remove community models owned by the authenticated account.

#### `GET` `/account/my-models` — List My Models

List private, unlisted, and public community models owned by the authenticated account. API keys require `account:keys`.

📤 **Response** · `200` · `application/json` — Registered community models

| Field | Type | Description |
|---|---|---|
| `data` * | `object`[] | — |
| `provider` * | `object` | — |
| `provider.name` * | `any` | — |
| `provider.url` * | `string · uri` \| `null` | — |
| `provider.iconUrl` * | `any` | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/my-models" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

```json
{
  "data": [
    {
      "id": "string",
      "modelId": "string",
      "name": "string",
      "title": "string",
      "description": "string",
      "visibility": "private",
      "requiredSafetyFeatures": [
        "privacy"
      ],
      "pending": {
        "effectiveAt": "2026-01-01T00:00:00Z"
      },
      "noSuccess": {
        "since": "2026-01-01T00:00:00Z",
        "unpublishAt": "2026-01-01T00:00:00Z"
      },
      "createdAt": "string",
      "updatedAt": "string",
      "type": "proxy",
      "upstreamModel": "string",
      "imagePricing": "request",
      "inputModalities": [
        "text"
      ],
      "fallbacks": [
        "string"
      ],
      "modality": "text",
      "api": "chat_completions",
      "url": "string"
    }
  ],
  "provider": {
    "name": "string",
    "url": "string",
    "iconUrl": "string"
  }
}
```

---

#### `POST` `/account/my-models` — Create My Model

Register a private, unlisted, or public community text, image, video, transcription, speech, or embedding model. Private is the default. Unlisted models are callable by anyone who knows the ID but are not listed. Public models require an allowlisted account and become public after 3 hours. API keys require `account:keys`. The upstream bearer token is encrypted and never returned.

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `name` * | `string` | length: `1…120` |
| `title` * | `string` | Display name shown in the model catalog. · length: `1…42` |
| `description` | `string` | max length: `1000` |
| `visibility` | `"private"` \| `"unlisted"` \| `"public"` | "private": owner-only with a $0 generation price. The owner still pays the safety fee for selected safety checks; saved prices and fallbacks are retained. "unlisted": callable by anyone who knows the model ID but not listed; generation costs $0, callers pay for agent usage and safety checks, and the owner covers upstream charges. IDs are easy to guess, so keep confidential listings private. "public": callable by anyone and listed in the catalog when reliability permits. Publishing requires an allowlisted account. · default: `"private"` |
| `bearerToken` * | `string` | length: `1…4096` |
| `upstreamModel` | `string` | length: `1…253` |
| `imagePricing` | `"request"` \| `"tokens"` | Image models only. "request": the generated-image price is charged once per generation. "tokens": provider-returned OpenAI image token usage is charged against per-token prices. Detected by the endpoint test. · default: `"request"` |
| `inputModalities` | `"text"` \| `"image"` \| `"audio"` \| `"video"`[] | Input types accepted by the model. Select every supported modality so the model catalog can advertise them accurately. |
| `requiredSafetyFeatures` | `"privacy"` \| `"secrets"` \| `"sexual"` \| `"violence"` \| `"shield"`[] | Publisher-selected prompt checks that callers cannot disable. Callers pay the safety fee at the rates listed under Safety in the model catalog. An empty array clears the selection. · default: `[]` |
| `advertised` | `object` | Owner-declared catalog metadata for text models. `streaming: false` marks an endpoint without SSE; the endpoint test detects it. |
| `advertised.capabilities` | `"tool_calling"` \| `"reasoning"`[] | — |
| `advertised.contextLength` | `integer` | max: `10000000` |
| `advertised.streaming` | `"false"` | — |
| `perUserRpm` | `number` \| `null` | Optional per-account limit for this model in requests per minute. Each account gets 20 requests per minute and 2,000 in any 24 hours across all free models. A higher value or null cannot raise the shared limits. |
| `paidOnly` | `boolean` | Require a paid balance for this model. At zero price, any positive paid balance qualifies and no credit is deducted. Shared limits still apply at zero price. · default: `false` |
| `fallbacks` | `string`[] | Model ids tried in order when this model's upstream fails, or an empty array to clear them. Each must be a Pollinations model id or another registered community model ("community/<owner>/<name>") that is public or owned by you, with the same modality and priced at or below this model on every price field. |
| `promptTextPrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |
| `promptCachedPrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |
| `promptCacheWritePrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |
| `promptAudioPrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |
| `promptImagePrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |
| `completionTextPrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |
| `completionReasoningPrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |
| `completionAudioPrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |
| `completionImagePrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |
| `completionVideoPrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |

<sub>`*` = required field</sub>

**Alternative 1** · `modality`: `"text"`

| Field | Type | Description |
|---|---|---|
| `modality` | `"text"` | default: `"text"` |
| `api` * | `"chat_completions"` \| `"responses"` | — |
| `url` * | `string · uri` | Exact upstream endpoint URL for the selected text API, including its path and query parameters. · max length: `2048` |

<sub>`*` = required field</sub>

**Alternative 2** · `modality`: `"image"` \| `"video"` \| `"transcription"` \| `"speech"` \| `"embedding"`

| Field | Type | Description |
|---|---|---|
| `modality` * | `"image"` \| `"video"` \| `"transcription"` \| `"speech"` \| `"embedding"` | — |
| `baseUrl` * | `string · uri` | Media API base URL or full endpoint URL. For video, the exact generation URL. · max length: `2048` |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Created community model

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/account/my-models" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"my-community-model","title":"My Community Model","api":"chat_completions","url":"https://api.example.com/v1/chat/completions","bearerToken":"sk-upstream-token"}'
```

```json
{
  "id": "string",
  "modelId": "string",
  "name": "string",
  "title": "string",
  "description": "string",
  "visibility": "private",
  "requiredSafetyFeatures": [
    "privacy"
  ],
  "pending": {
    "effectiveAt": "2026-01-01T00:00:00Z"
  },
  "noSuccess": {
    "since": "2026-01-01T00:00:00Z",
    "unpublishAt": "2026-01-01T00:00:00Z"
  },
  "createdAt": "string",
  "updatedAt": "string",
  "type": "proxy",
  "upstreamModel": "string",
  "imagePricing": "request",
  "inputModalities": [
    "text"
  ],
  "fallbacks": [
    "string"
  ],
  "modality": "text",
  "api": "chat_completions",
  "url": "string"
}
```

---

#### `POST` `/account/my-models/provider` — Update Community Provider Profile

Set the public provider name, HTTPS service link, and optional media.pollinations.ai icon URL shared by all community models owned by the authenticated account. Publishing approval and `account:keys` are required.

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `name` * | `string` | max length: `42` |
| `url` * | `string` | max length: `2048` |
| `iconUrl` | `any` | — |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Updated community provider profile

| Field | Type | Description |
|---|---|---|
| `name` * | `any` | — |
| `url` * | `string · uri` \| `null` | — |
| `iconUrl` * | `any` | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/account/my-models/provider" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"My Provider","url":"https://api.example.com"}'
```

```json
{
  "name": "string",
  "url": "string",
  "iconUrl": "string"
}
```

---

#### `GET` `/account/my-models/{id}/fallback-candidates` — List Fallback Candidates

Models this model may declare as fallbacks: community models that are public or owned by you, and Pollinations models, with the same modality and priced at or below it on every price field. Computed with the same rule the update endpoint validates against, so every id listed here is accepted. Eligibility is re-checked when a request is routed, so a target repriced above this model afterwards stops serving without changing the stored list.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Eligible fallback model ids

| Field | Type | Description |
|---|---|---|
| `data` * | `string`[] | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/my-models/550e8400-e29b-41d4-a716-446655440000/fallback-candidates" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `POST` `/account/my-models/models` — List Upstream Models

Fetch OpenAI-compatible upstream model IDs from a provider before registering a My Models endpoint. Limited to one probe every 30 seconds per account. API keys require `account:keys`.

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `baseUrl` * | `string · uri` | — |
| `bearerToken` * | `string` | — |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Upstream model IDs

| Field | Type | Description |
|---|---|---|
| `data` * | `string`[] | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/account/my-models/models" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"baseUrl":"https://api.example.com/v1","bearerToken":"sk-upstream-token"}'
```

---

#### `POST` `/account/my-models/test` — Test My Model Endpoint

Test an upstream model before registering it. Text tests call the selected Chat Completions or Responses URL in JSON and streaming modes; both must return valid token usage, except that an endpoint without SSE (a JSON reply or a 400/422 to `stream: true`) passes with `streaming: false` and is registered with `advertised.streaming: false`. Image tests detect the image pricing mode and probe the derived `/images/edits` endpoint; video tests call the exact configured URL and validate completed MP4 data; speech tests send a short sample and accept a valid binary audio response. Limited to one probe every 30 seconds per account. API keys require `account:keys`.

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `bearerToken` * | `string` | length: `1…4096` |

<sub>`*` = required field</sub>

**Alternative 1** · `modality`: `"text"`

| Field | Type | Description |
|---|---|---|
| `api` * | `"chat_completions"` \| `"responses"` | — |
| `url` * | `string · uri` | Exact upstream endpoint URL for the selected text API, including its path and query parameters. · max length: `2048` |
| `model` * | `string` | length: `1…253` |
| `modality` | `"text"` | default: `"text"` |

<sub>`*` = required field</sub>

**Alternative 2** · `modality`: `"image"` \| `"video"` \| `"transcription"` \| `"speech"` \| `"embedding"`

| Field | Type | Description |
|---|---|---|
| `baseUrl` * | `string · uri` | Media API base URL or full endpoint URL. For video, the exact generation URL. · max length: `2048` |
| `model` | `string` | length: `1…253` |
| `modality` * | `"image"` \| `"video"` \| `"transcription"` \| `"speech"` \| `"embedding"` | — |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Endpoint test result

| Field | Type | Description |
|---|---|---|
| `ok` * | `boolean` | — |
| `message` * | `string` | — |
| `usage` * | `object` | Raw provider usage, or `{ images: 1 }` when an image provider returns no token usage. |
| `billableUsage` * | `object` | Normalized billable usage fields used to reveal applicable prices. |
| `imagePricing` | `"request"` \| `"tokens"` | Image tests only: pricing mode detected from the provider response. |
| `imageEditError` | `string` | Image tests only: edit-test failure details. Generation succeeded; this does not establish that editing is unsupported. |
| `inputModalities` | `"text"` \| `"image"` \| `"audio"` \| `"video"`[] | Image tests only: input types detected from generation and edit probes. |
| `streaming` | `"false"` | Text tests only: the endpoint answered `stream: false` but sent no SSE. Register it with `advertised.streaming: false`. |
| `streamingError` | `string` | Text tests only: why the streaming request found no SSE. |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/account/my-models/test" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"api":"chat_completions","url":"https://api.example.com/v1/chat/completions","bearerToken":"sk-upstream-token","model":"llama-3.3-70b"}'
```

---

#### `POST` `/account/my-models/{id}/test` — Test Saved Model

Run the same upstream test as `POST /test` against a saved model, using its stored endpoint, upstream model and API token. Shares the one-probe-every-30-seconds limit. API keys require `account:keys`.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Endpoint test result

| Field | Type | Description |
|---|---|---|
| `ok` * | `boolean` | — |
| `message` * | `string` | — |
| `usage` * | `object` | Raw provider usage, or `{ images: 1 }` when an image provider returns no token usage. |
| `billableUsage` * | `object` | Normalized billable usage fields used to reveal applicable prices. |
| `imagePricing` | `"request"` \| `"tokens"` | Image tests only: pricing mode detected from the provider response. |
| `imageEditError` | `string` | Image tests only: edit-test failure details. Generation succeeded; this does not establish that editing is unsupported. |
| `inputModalities` | `"text"` \| `"image"` \| `"audio"` \| `"video"`[] | Image tests only: input types detected from generation and edit probes. |
| `streaming` | `"false"` | Text tests only: the endpoint answered `stream: false` but sent no SSE. Register it with `advertised.streaming: false`. |
| `streamingError` | `string` | Text tests only: why the streaming request found no SSE. |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/account/my-models/550e8400-e29b-41d4-a716-446655440000/test" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `GET` `/account/my-models/{id}/health` — Get Model Health

Calls a model's own upstream answered in the last seven UTC days: 2xx and 5xx per day, and the 5xx grouped by status, error code and host, newest first, with the latest message of each group. Fallback attempts and caller identities are left out. For an agent, also lists your own recent runs with the generations and tool calls each made. API keys require `account:keys`.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Model health

| Field | Type | Description |
|---|---|---|
| `days` * | `object`[] | The last seven UTC days, oldest first. |
| `days[].day` * | `string` | UTC date, YYYY-MM-DD. |
| `days[].succeeded` * | `number` | 2xx answers. |
| `days[].failed` * | `number` | 5xx answers. |
| `failures` * | `object`[] | Up to 10 failure groups, newest first. |
| `failures[].status` * | `number` | HTTP status of the failed call. |
| `failures[].code` * | `string` | Pollinations error code. |
| `failures[].host` * | `string` | Upstream hostname Gen recorded, or empty when the failure has none. |
| `failures[].failures` * | `number` | — |
| `failures[].counted` * | `number` | Failures that were the final answer to a caller; the rest were retried. Listing health uses only the latest 50 final calls. |
| `failures[].fromPollinations` * | `number` | Failures on calls from Pollinations monitors and bots. |
| `failures[].fromOwner` * | `number` | Failures on your own calls. |
| `failures[].lastAt` * | `string` | Latest failure, ISO 8601. |
| `failures[].message` * | `string` | Latest error message, up to 300 characters. |
| `runs` * | `object`[] | Agents only, empty for models: your own calls in the last seven days, newest first, up to 50. Other callers' runs are left out. |
| `runs[].id` * | `string` | Request ID of the call. |
| `runs[].startedAt` * | `string` | ISO 8601. |
| `runs[].status` * | `number` | HTTP status returned to you. |
| `runs[].durationMs` * | `number` | — |
| `runs[].keyName` * | `string` | Name of the API key used, or empty for the dashboard. |
| `runs[].cost` * | `number` | Amount charged, in US dollars, for the call and everything it ran. |
| `runs[].modelCalls` * | `number` | Text and media generations the agent made. |
| `runs[].toolCalls` * | `number` | MCP tool calls the agent made. |
| `runs[].failedCalls` * | `number` | Generations and tool calls that failed. |
| `runs[].error` * | `string` | The call's error, or else the latest failed step's, up to 300 characters. |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/my-models/550e8400-e29b-41d4-a716-446655440000/health" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

```json
{
  "days": [
    {
      "day": "string"
    }
  ],
  "failures": [
    {
      "code": "string",
      "host": "string",
      "lastAt": "string",
      "message": "string"
    }
  ],
  "runs": [
    {
      "id": "string",
      "startedAt": "string",
      "keyName": "string",
      "error": "string"
    }
  ]
}
```

---

#### `POST` `/account/my-models/{id}/update` — Update My Model

Update a community model owned by the authenticated account. Code-agent names, titles, and descriptions come from GitHub; an empty description is ignored. Moving a model's endpoint to another origin requires its `bearerToken` in the same request. Unlisted models are callable by anyone who knows the ID but are not listed. Changing visibility to public requires an allowlisted account and takes effect after 3 hours; public models may be free or priced. API keys require `account:keys`.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `name` | `string` | length: `1…120` |
| `title` | `string` | Display name shown in the model catalog. · length: `1…42` |
| `description` | `string` | max length: `1000` |
| `visibility` | `"private"` \| `"unlisted"` \| `"public"` | "private": owner-only with a $0 generation price. The owner still pays the safety fee for selected safety checks; saved prices and fallbacks are retained. "unlisted": callable by anyone who knows the model ID but not listed; generation costs $0, callers pay for agent usage and safety checks, and the owner covers upstream charges. IDs are easy to guess, so keep confidential listings private. "public": callable by anyone and listed in the catalog when reliability permits. Publishing requires an allowlisted account. |
| `requiredSafetyFeatures` | `"privacy"` \| `"secrets"` \| `"sexual"` \| `"violence"` \| `"shield"`[] | Publisher-selected prompt checks that callers cannot disable. Callers pay the safety fee at the rates listed under Safety in the model catalog. An empty array clears the selection. |
| `baseUrl` | `string · uri` | Media API base URL or full endpoint URL. For video, the exact generation URL. · max length: `2048` |
| `api` | `"chat_completions"` \| `"responses"` | — |
| `url` | `string · uri` | Exact upstream endpoint URL for the selected text API, including its path and query parameters. · max length: `2048` |
| `upstreamModel` | `string` | length: `1…253` |
| `bearerToken` | `string` | length: `1…4096` |
| `perUserRpm` | `number` \| `null` | Optional per-account limit for this model in requests per minute. Each account gets 20 requests per minute and 2,000 in any 24 hours across all free models. A higher value or null cannot raise the shared limits. |
| `paidOnly` | `boolean` | Require a paid balance for this model. At zero price, any positive paid balance qualifies and no credit is deducted. Shared limits still apply at zero price. |
| `imagePricing` | `"request"` \| `"tokens"` | Image models only. "request": the generated-image price is charged once per generation. "tokens": provider-returned OpenAI image token usage is charged against per-token prices. Detected by the endpoint test. |
| `inputModalities` | `"text"` \| `"image"` \| `"audio"` \| `"video"`[] | Input types accepted by the model. Select every supported modality so the model catalog can advertise them accurately. |
| `advertised` | `object` | Owner-declared catalog metadata for text models. `streaming: false` marks an endpoint without SSE; the endpoint test detects it. |
| `advertised.capabilities` | `"tool_calling"` \| `"reasoning"`[] | — |
| `advertised.contextLength` | `integer` | max: `10000000` |
| `advertised.streaming` | `"false"` | — |
| `fallbacks` | `string`[] | Model ids tried in order when this model's upstream fails, or an empty array to clear them. Each must be a Pollinations model id or another registered community model ("community/<owner>/<name>") that is public or owned by you, with the same modality and priced at or below this model on every price field. |
| `promptTextPrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |
| `promptCachedPrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |
| `promptCacheWritePrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |
| `promptAudioPrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |
| `promptImagePrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |
| `completionTextPrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |
| `completionReasoningPrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |
| `completionAudioPrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |
| `completionImagePrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |
| `completionVideoPrice` | `number` | Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second. |
| `outputModalities` | enum (6) — `"text"`, `"image"`, `"audio"`, …[] | Output types produced by the agent. Defaults to text. |
| `capabilities` | `"tool_calling"` \| `"reasoning"` \| `"web_search"` \| `"code_execution"` \| `"pollinations_models"`[] | Traits the agent supports through its public endpoint, such as tools it runs itself. Defaults to none. |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Updated community model

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/account/my-models/550e8400-e29b-41d4-a716-446655440000/update" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"description":"Updated model description"}'
```

```json
{
  "id": "string",
  "modelId": "string",
  "name": "string",
  "title": "string",
  "description": "string",
  "visibility": "private",
  "requiredSafetyFeatures": [
    "privacy"
  ],
  "pending": {
    "effectiveAt": "2026-01-01T00:00:00Z"
  },
  "noSuccess": {
    "since": "2026-01-01T00:00:00Z",
    "unpublishAt": "2026-01-01T00:00:00Z"
  },
  "createdAt": "string",
  "updatedAt": "string",
  "type": "proxy",
  "upstreamModel": "string",
  "imagePricing": "request",
  "inputModalities": [
    "text"
  ],
  "fallbacks": [
    "string"
  ],
  "modality": "text",
  "api": "chat_completions",
  "url": "string"
}
```

---

#### `DELETE` `/account/my-models/{id}` — Delete My Model

Delete a community model owned by the authenticated account. API keys require `account:keys`.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Deleted community model

| Field | Type | Description |
|---|---|---|
| `id` * | `string` | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl -X DELETE "https://gen.pollinations.ai/account/my-models/550e8400-e29b-41d4-a716-446655440000" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

### Community Agents

Create, inspect, update, and remove managed agents owned by the authenticated account.

#### `GET` `/account/agents` — List Agents

List managed agents owned by the authenticated account. API keys require `account:keys`.

📤 **Response** · `200` · `application/json` — Owned agents

| Field | Type | Description |
|---|---|---|
| `data` * | `object`[] | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/agents" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `POST` `/account/agents` — Create Agent

Create a prompt agent or deploy `agent.ts` from a public GitHub repository. Code-agent identity comes from the repository. Unlisted agents are callable by anyone who knows the ID but are not listed. Public visibility requires community publisher access. Code agents export a default function accepting `{ request, pollinations, mcp }` and return an OpenAI Responses-compatible Response. API keys require `account:keys`.

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `visibility` | `"private"` \| `"unlisted"` \| `"public"` | default: `"private"` |
| `requiredSafetyFeatures` | `"privacy"` \| `"secrets"` \| `"sexual"` \| `"violence"` \| `"shield"`[] | Publisher-selected prompt checks that callers cannot disable. Callers pay the safety fee at the rates listed under Safety in the model catalog. An empty array clears the selection. · default: `[]` |

<sub>`*` = required field</sub>

**Alternative 1** · `type`: `"code_agent"`

| Field | Type | Description |
|---|---|---|
| `repository` * | `string · uri` | Public GitHub repository containing agent.ts at its root. |
| `type` * | `"code_agent"` | — |
| `description` | `""` | An empty value is ignored; the description comes from GitHub. |

<sub>`*` = required field</sub>

**Alternative 2** · `type`: `"prompt_agent"`

| Field | Type | Description |
|---|---|---|
| `systemPrompt` * | `string` | length: `1…8000` |
| `baseModel` * | `string` | length: `1…253` |
| `mcpServers` | enum (15) — `"pollinations"`, `"ask-jev"`, `"ffmpeg"`, …[] | default: `[]` |
| `name` * | `string` | length: `1…120` |
| `title` * | `string` | length: `1…42` |
| `description` | `string` | default: `""` · max length: `1000` |
| `type` | `"prompt_agent"` | default: `"prompt_agent"` |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Created agent

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/account/agents" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"my-agent","title":"My Agent","systemPrompt":"You are a helpful assistant.","baseModel":"openai/gpt-5.4-nano","mcpServers":["pollinations"]}'
```

```json
{
  "id": "string",
  "name": "string",
  "model": "string",
  "title": "string",
  "description": "string",
  "visibility": "private",
  "requiredSafetyFeatures": [
    "privacy"
  ],
  "createdAt": "string",
  "updatedAt": "string",
  "type": "prompt_agent",
  "systemPrompt": "string",
  "baseModel": "string",
  "mcpServers": [
    "pollinations"
  ]
}
```

---

#### `GET` `/account/agents/{id}` — Get Agent

Get an agent owned by the authenticated account. API keys require `account:keys`.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Owned agent

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/agents/550e8400-e29b-41d4-a716-446655440000" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

```json
{
  "id": "string",
  "name": "string",
  "model": "string",
  "title": "string",
  "description": "string",
  "visibility": "private",
  "requiredSafetyFeatures": [
    "privacy"
  ],
  "createdAt": "string",
  "updatedAt": "string",
  "type": "prompt_agent",
  "systemPrompt": "string",
  "baseModel": "string",
  "mcpServers": [
    "pollinations"
  ]
}
```

---

#### `PATCH` `/account/agents/{id}` — Update Agent

Update a prompt agent's configuration or a code agent's visibility and safety policy. Send only the fields to change; the rest keep their current values. A code agent's identity and repository are fixed after creation. API keys require `account:keys`.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `name` | `string` | length: `1…120` |
| `title` | `string` | length: `1…42` |
| `description` | `string` | max length: `1000` |
| `visibility` | `"private"` \| `"unlisted"` \| `"public"` | — |
| `requiredSafetyFeatures` | `"privacy"` \| `"secrets"` \| `"sexual"` \| `"violence"` \| `"shield"`[] | Publisher-selected prompt checks that callers cannot disable. Callers pay the safety fee at the rates listed under Safety in the model catalog. An empty array clears the selection. |
| `systemPrompt` | `any` | — |
| `baseModel` | `any` | — |
| `mcpServers` | `any` | — |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Updated agent

💻 **Example**

```bash
curl -X PATCH "https://gen.pollinations.ai/account/agents/550e8400-e29b-41d4-a716-446655440000" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"systemPrompt":"You are a concise assistant.","baseModel":"openai/gpt-5.4-nano","mcpServers":["pollinations"]}'
```

```json
{
  "id": "string",
  "name": "string",
  "model": "string",
  "title": "string",
  "description": "string",
  "visibility": "private",
  "requiredSafetyFeatures": [
    "privacy"
  ],
  "createdAt": "string",
  "updatedAt": "string",
  "type": "prompt_agent",
  "systemPrompt": "string",
  "baseModel": "string",
  "mcpServers": [
    "pollinations"
  ]
}
```

---

#### `DELETE` `/account/agents/{id}` — Delete Agent

Delete an agent and its model listing. API keys require `account:keys`.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Deleted agent

| Field | Type | Description |
|---|---|---|
| `id` * | `string` | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl -X DELETE "https://gen.pollinations.ai/account/agents/550e8400-e29b-41d4-a716-446655440000" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `POST` `/account/agents/{id}/sync` — Sync Code Agent

Deploy the latest `agent.ts` revision of an owned code agent and refresh the bundled runtime, even when the source commit is unchanged. API keys need `account:keys`. Limited to once every 30 seconds per agent.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Agent synchronized

| Field | Type | Description |
|---|---|---|
| `updated` * | `boolean` | — |
| `deployedCommitSha` * | `string` | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/account/agents/550e8400-e29b-41d4-a716-446655440000/sync" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `POST` `/account/my-models/endpoint-agents` — Create Endpoint Agent

Register an agent running on an external OpenAI-compatible endpoint. Pollinations sends a short-lived agent run token instead of a stored bearer credential. Private is the default; public agents require an allowlisted account and become public after 3 hours. API keys require `account:keys`.

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `inputModalities` | `"text"` \| `"image"` \| `"audio"` \| `"video"`[] | Input types accepted by the agent. Defaults to text. |
| `outputModalities` | enum (6) — `"text"`, `"image"`, `"audio"`, …[] | Output types produced by the agent. Defaults to text. |
| `capabilities` | `"tool_calling"` \| `"reasoning"` \| `"web_search"` \| `"code_execution"` \| `"pollinations_models"`[] | Traits the agent supports through its public endpoint, such as tools it runs itself. Defaults to none. |
| `name` * | `string` | length: `1…120` |
| `title` * | `string` | Display name shown in the model catalog. · length: `1…42` |
| `description` | `string` | max length: `1000` |
| `visibility` | `"private"` \| `"unlisted"` \| `"public"` | "private": owner-only with a $0 generation price. The owner still pays the safety fee for selected safety checks; saved prices and fallbacks are retained. "unlisted": callable by anyone who knows the model ID but not listed; generation costs $0, callers pay for agent usage and safety checks, and the owner covers upstream charges. IDs are easy to guess, so keep confidential listings private. "public": callable by anyone and listed in the catalog when reliability permits. Publishing requires an allowlisted account. · default: `"private"` |
| `api` * | `"chat_completions"` \| `"responses"` | — |
| `url` * | `string · uri` | Exact upstream endpoint URL for the selected text API, including its path and query parameters. · max length: `2048` |
| `upstreamModel` | `string` | length: `1…253` |
| `requiredSafetyFeatures` | `"privacy"` \| `"secrets"` \| `"sexual"` \| `"violence"` \| `"shield"`[] | Publisher-selected prompt checks that callers cannot disable. Callers pay the safety fee at the rates listed under Safety in the model catalog. An empty array clears the selection. · default: `[]` |
| `perUserRpm` | `number` \| `null` | Optional per-account limit for this model in requests per minute. Each account gets 20 requests per minute and 2,000 in any 24 hours across all free models. A higher value or null cannot raise the shared limits. · default: `null` |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Created endpoint agent

| Field | Type | Description |
|---|---|---|
| `id` * | `string` | — |
| `modelId` * | `string` | — |
| `name` * | `string` | — |
| `title` * | `string` | — |
| `description` * | `any` | — |
| `visibility` * | `"private"` \| `"unlisted"` \| `"public"` | "private": owner-only with a $0 generation price. The owner still pays the safety fee for selected safety checks; saved prices and fallbacks are retained. "unlisted": callable by anyone who knows the model ID but not listed; generation costs $0, callers pay for agent usage and safety checks, and the owner covers upstream charges. IDs are easy to guess, so keep confidential listings private. "public": callable by anyone and listed in the catalog when reliability permits. Publishing requires an allowlisted account. |
| `requiredSafetyFeatures` * | `"privacy"` \| `"secrets"` \| `"sexual"` \| `"violence"` \| `"shield"`[] | Publisher-selected prompt checks that callers cannot disable. Callers pay the safety fee at the rates listed under Safety in the model catalog. An empty array clears the selection. |
| `pending` * | `object` \| `null` | — |
| `noSuccess` * | `object` \| `null` | — |
| `createdAt` * | `string` | — |
| `updatedAt` * | `string` | — |
| `inputModalities` | `"text"` \| `"image"` \| `"audio"` \| `"video"`[] | Input types accepted by the agent. Defaults to text. |
| `outputModalities` | enum (6) — `"text"`, `"image"`, `"audio"`, …[] | Output types produced by the agent. Defaults to text. |
| `capabilities` | `"tool_calling"` \| `"reasoning"` \| `"web_search"` \| `"code_execution"` \| `"pollinations_models"`[] | Traits the agent supports through its public endpoint, such as tools it runs itself. Defaults to none. |
| `type` * | `"endpoint_agent"` | — |
| `api` * | `"chat_completions"` \| `"responses"` | — |
| `url` * | `string · uri` | Exact upstream endpoint URL for the selected text API, including its path and query parameters. · max length: `2048` |
| `upstreamModel` * | `string` | — |
| `perUserRpm` * | `number` \| `null` | Optional per-account limit for this model in requests per minute. Each account gets 20 requests per minute and 2,000 in any 24 hours across all free models. A higher value or null cannot raise the shared limits. |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/account/my-models/endpoint-agents" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"my-agent","title":"My Agent","api":"responses","url":"https://agent.example.com/v1/responses"}'
```

```json
{
  "id": "string",
  "modelId": "string",
  "name": "string",
  "title": "string",
  "description": "string",
  "visibility": "private",
  "requiredSafetyFeatures": [
    "privacy"
  ],
  "pending": {
    "effectiveAt": "2026-01-01T00:00:00Z"
  },
  "noSuccess": {
    "since": "2026-01-01T00:00:00Z",
    "unpublishAt": "2026-01-01T00:00:00Z"
  },
  "createdAt": "string",
  "updatedAt": "string",
  "type": "endpoint_agent",
  "api": "chat_completions",
  "url": "string",
  "upstreamModel": "string"
}
```

### Media Storage

Upload images, audio, and video and get back an id and URL. By default, each upload gets a new random id.

Base URL: https://media.pollinations.ai

Stored image, video, audio, and 3D files are linked through `Link: <https://media.pollinations.ai/{id}>; rel="enclosure"`. Image generation and editing preserve this header in both URL and base64 JSON responses; `response_format: "url"` also returns the URL in `data[].url`. Audio JSON responses, such as transcripts and timestamped speech, do not have a stored-file link. Fetching media URLs never triggers generation; missing files return 404. A generated file's ID identifies its request, so a new generation after expiry may replace the file at the same URL. Clients may continue using an older cached result after regeneration.

| Endpoint | Description |
|----------|-------------|
| `POST /upload` | Upload a file, receive a unique media URL |
| `GET /{id}` | Retrieve a previously uploaded file |
| `GET /{id}/metadata` | Get file metadata as JSON |
| `GET /media?tag={tag}` | List the public gallery for a tag (no auth) |
| `GET /media/mine` | List your uploads and generated files, including cached results (secret `sk_` key) |
| `DELETE /media/mine/{id}` | Remove a generated file from your list (secret `sk_` key) |
| `POST /media/{id}/extend` | Extend a library item using its listed `storedAt` timestamp (secret `sk_` key) |
| `DELETE /media/{id}` | Delete a tagged or custom-ID upload you own (secret `sk_` key) |

Upload requires a secret (`sk_`) API key; retrieval is public. Each account can upload up to 100 files a minute; more return `429` with `Retry-After`. Multipart FormData and raw file uploads can reach 400 MiB through `media.pollinations.ai`. Base64 JSON uploads are limited to 25 MiB of decoded file data because they buffer the file in Worker memory; send larger files as multipart or a raw file body. Files use a 30-day lifecycle from upload or the latest refresh. Retrieving the file body refreshes that lifecycle only when the object is at least 15 days old; metadata and HEAD requests do not refresh it.

The upload response includes `expiresAt`, the ISO-8601 time the file expires if nothing renews it. For a link that must last longer, such as one in a README, renew the file before then: fetch it (without `?download=1`) once it is at least 15 days old, or, for an upload made with a user-owned key, use `POST /media/{id}/extend` or the dashboard's Media page in its last 15 days.

The three upload examples below read your secret key from `POLLINATIONS_API_KEY`.

Raw file body (streams to storage and returns a random, unlisted ID). To upload a `.json` file, use the multipart `file` field. A request with `Content-Type: application/json` is parsed as the base64 JSON upload format.

```bash
curl -X POST "https://media.pollinations.ai/upload" \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -H "Content-Type: video/mp4" \
  -H "X-File-Name: video.mp4" \
  --data-binary @path/to/video.mp4
```

Multipart form (browsers, files on disk):

```bash
curl -X POST "https://media.pollinations.ai/upload" \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -F file=@path/to/image.png
```

Base64 JSON (programmatic callers that already hold the bytes):

```bash
curl -X POST "https://media.pollinations.ai/upload" \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"data": "<base64-or-data-uri>", "contentType": "image/png", "name": "image.png"}'
```

**Custom IDs.** Add `id` to a multipart or base64 JSON upload (for example, `-F id=cover.png` or `"id": "cover.png"`). IDs are case-sensitive, start with a letter or digit, and contain up to 128 letters, digits, dots, underscores, or hyphens. A user-owned API key is required. The returned id includes an opaque account prefix; use the returned URL for retrieval. The same ID works independently for different accounts. Existing files or gallery entries return `409` without replacement, including on retries.

**Uploaded inputs.** Files uploaded to `POST /v1/images/edits` as multipart `image` fields or as base64 data URIs in JSON bodies over 1 MiB, and eligible inline media in Chat requests over 16 MiB and Responses requests over 32 MiB with Content-Length, are stored before generation at an unlisted public URL, only for the request to read. They are deleted about two days after the latest upload of the same file; deletion usually follows within another day but can take longer. They are not listed in `GET /media/mine` and cannot be extended. A provider that reads an input after it is deleted fails the generation; that failure is charged only if the provider reports charging for it.

**Privacy.** Add `safe=privacy` (or the `Pollinations-Safe: privacy` header; `safe=true` includes privacy) to strip image metadata such as GPS location, camera details and embedded text before the file is stored. Orientation and colour profile are kept. Images up to 32 MiB are supported; larger images return `413` and unreadable images return `400`. The response carries `X-Safety-Applied: privacy` when metadata was stripped. This has no safety fee. Without it, files are stored byte for byte.

Use `GET /media/mine` with your secret key to list uploads and generated files. Each page contains up to 25 files. Add `q` (up to 100 characters) to search uploads by part of a file name or tag and generated files by part of the model ID, `type=image`, `type=video` or `type=audio` to list one media type, or `source=uploaded` or `source=generated` to list one kind. A filtered page can be short or empty while `hasMore` is true; keep following `nextCursor`. Listing, Extend and Remove share a per-account limit of 60 requests per minute per Cloudflare location. On `429`, wait for the interval in `Retry-After`. The list includes the source, original storage timestamp and expiry of each file. A connected app can list only its own activity. To extend an item in the final 15 days, send its `storedAt` in a JSON body to `POST /media/{id}/extend`. The response contains the confirmed `expiresAt`. Each item's `canDelete` says whether `DELETE /media/{id}` can remove it: every upload made with your user-owned key can be deleted. Its URL stops working at once; browsers may keep a copy they already downloaded for up to a day. Generated files are shared by everyone who sends the same request, so they can't be deleted: send `DELETE /media/mine/{id}` to remove one from your list instead. Its URL keeps working until it expires, and receiving it again puts it back. Lists can show it for a few more seconds. A connected app removes it only from its own list. Files expire after 30 days, but reads refresh retention once a file is at least 15 days old. An ID can be reused only once its file and any gallery entry are gone. A `202` response for a tagged upload means the file is stored and gallery publication will retry automatically. Custom-ID and tagged files are served with `Cache-Control: no-store`, other uploads made with a user-owned key with `private, max-age=86400`, and generated or ownerless files with a one-year immutable cache.

**Tags publish (alpha).** An optional `tags` field (comma-separated string, or a JSON array in the JSON format) publishes the upload into each tag's public gallery, where anyone can list it via `GET /media?tag={tag}`. Untagged uploads stay unlisted; all retrieval URLs are public, not access-controlled. Knowing one custom URL makes other predictable names in that account guessable. Full endpoint reference: https://media.pollinations.ai/openapi.json

#### `POST` `/upload` — Upload media

Upload a file of any type via multipart/form-data (field `file`), application/json (base64 `data`), or a raw file body with its MIME type and Content-Length headers. Files are served with `X-Content-Type-Options: nosniff` and a sandboxing Content-Security-Policy, so HTML, SVG and scripts never run on the media origin. A raw body with `Content-Type: application/json` is read as the base64 upload request, not as a file: upload a `.json` file as multipart field `file`. Multipart and raw uploads stream to storage up to 400 MiB; JSON uploads are limited to 25 MiB of decoded file data because base64 decoding buffers in Worker memory; send larger files as multipart or raw. Raw uploads receive a random, unlisted ID. Each account can upload up to 100 files a minute. Returns an id, its retrieval URL and `expiresAt`. Image metadata is stripped only when requested with `safe=privacy` or the `Pollinations-Safe: privacy` header; `safe=true` also enables privacy. Without it, uploaded bytes are preserved. Privacy processing supports image uploads up to 32 MiB and returns an error for larger or unparseable images. Omit `id` for a new random ID, or supply a case-sensitive ID scoped to your account. Custom IDs require a user-owned API key; the returned id includes an opaque account prefix. Existing files or gallery entries return 409 without being replaced, including on retries. Uploads made with a user-owned API key can be deleted with DELETE /media/{id}. Files expire after 30 days; GET refreshes retention once a file is at least 15 days old.

**Tags publish.** An optional `tags` field publishes the upload into each tag's public gallery (GET /media?tag=…), where anyone can see it. Untagged uploads stay unlisted, but all retrieval URLs are public. Knowing one custom URL makes other predictable names in that account guessable.

**Private list.** With a user-owned API key, every upload (tagged or not) is added to your private list (GET /media/mine). Anonymous or app-only keys are not tracked. **Alpha:** the publish tagging and private list are new and may still change.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `safe` | `query` | `string` | Comma-separated safety features. `privacy` strips supported image metadata; `true` includes privacy. |
| `Pollinations-Safe` | `header` | `string` | Same safety features as the `safe` query parameter. |

<sub>`*` = required parameter</sub>

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `id` | `string` | Optional case-sensitive ID, scoped to your account. The returned id includes an opaque account prefix. Existing IDs return 409; omit for a random ID. |
| `data` * | `string` | Base64-encoded file bytes (with or without a data: prefix). |
| `contentType` | `string` | MIME type; defaults to application/octet-stream. |
| `name` | `string` | Filename; used for the download Content-Disposition. |
| `tags` | `string` \| `string`[] | Tags (publish the upload to those tags' public galleries): a comma-separated string or an array of strings. |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Upload successful

| Field | Type | Description |
|---|---|---|
| `id` * | `string` | Unique media id (also the retrieval id) |
| `url` * | `string` | Public retrieval URL |
| `contentType` * | `string` | — |
| `size` * | `integer` | File size in bytes |
| `expiresAt` * | `string` | ISO-8601 time the file expires unless renewed. A GET (without `download=1`) of a file at least 15 days old restarts its 30 days. An upload made with a user-owned key can also be renewed in its last 15 days: POST /media/{id}/extend, or the dashboard's Media page. |
| `tags` | `string`[] | Requested gallery tags. A 202 response means publication is pending. |

<sub>`*` = required field</sub>

📤 **Response** · `202` · `application/json` — File stored. Publication to its requested galleries is pending and retries automatically.

| Field | Type | Description |
|---|---|---|
| `id` * | `string` | Unique media id (also the retrieval id) |
| `url` * | `string` | Public retrieval URL |
| `contentType` * | `string` | — |
| `size` * | `integer` | File size in bytes |
| `expiresAt` * | `string` | ISO-8601 time the file expires unless renewed. A GET (without `download=1`) of a file at least 15 days old restarts its 30 days. An upload made with a user-owned key can also be renewed in its last 15 days: POST /media/{id}/extend, or the dashboard's Media page. |
| `tags` | `string`[] | Requested gallery tags. A 202 response means publication is pending. |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl -X POST "https://media.pollinations.ai/upload" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -F "file=@./image.png"
```

```json
{
  "id": "string",
  "url": "string",
  "contentType": "string",
  "expiresAt": "string"
}
```

---

#### `GET` `/media` — List a public tag gallery

List the public gallery for a tag: every published item carrying that tag, any owner, newest first. Tagging an upload is what publishes it, so galleries are fully public — no API key needed. `tag` is required.

Items reference storage with a 30-day lifecycle. A GET refreshes the lifecycle once an object is at least 15 days old. An expired item keeps its catalog entry, but its url 404s. **Alpha:** this endpoint is new and its API may still change.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `tag` * | `query` | `string` | Required. The public gallery to list: items carrying this tag, any owner. |
| `limit` | `query` | `integer` | Page size, 1–100. Omitted → 20. · range: `1…100` |
| `cursor` | `query` | `string` | Opaque pagination cursor from a previous response's nextCursor. |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Page of media items

| Field | Type | Description |
|---|---|---|
| `items` * | `object`[] | — |
| `items[].id` * | `string` | Catalog item id |
| `items[].url` * | `string` | Public retrieval URL |
| `items[].contentType` * | `string` | — |
| `items[].size` * | `integer` \| `null` | File size in bytes |
| `items[].tags` * | `string`[] | — |
| `items[].createdAt` * | `string` | ISO-8601 timestamp |
| `nextCursor` * | `any` | Opaque cursor for the next page, null when exhausted. Treat it as a token: pass it back verbatim as `?cursor=` to fetch the next page — do not parse or construct it. |
| `hasMore` * | `boolean` | true when more pages exist (nextCursor is non-null). Loop while hasMore is true. |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://media.pollinations.ai/media?tag=my-gallery"
```

```json
{
  "items": [
    {
      "id": "string",
      "url": "string",
      "contentType": "string",
      "tags": [
        "string"
      ],
      "createdAt": "string"
    }
  ],
  "nextCursor": "string"
}
```

---

#### `GET` `/media/mine` — List your media library

List your uploads and stored image, video and audio generation results, including cached results, newest first. An app key obtained through sign-in lists only that app's results. Requires a user-owned secret API key. File URLs are public. `createdAt` is the upload time for an upload and the latest delivery time for a generation, so receiving a cached result again moves it to the top. Expired or replaced files are skipped, so a page may be short. Even an empty page can have a nextCursor. Follow nextCursor while hasMore is true. Listing, extending and removing files share a limit of 60 requests per minute per account.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `limit` | `query` | `integer` | Page size, 1–25. Omitted → 20. · range: `1…25` |
| `cursor` | `query` | `string` | Opaque pagination cursor from a previous response's nextCursor. |
| `q` | `query` | `string` | Search by part of an upload's file name or tag, or of the model that generated a file. · length: `1…100` |
| `source` | `query` | `"uploaded"` \| `"generated"` | List only uploads or only generated files. |
| `type` | `query` | `"image"` \| `"video"` \| `"audio"` \| `"other"` | List only images, videos or audio, or `other` for every other upload type. |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Page of your media items

| Field | Type | Description |
|---|---|---|
| `items` * | `object`[] | — |
| `items[].id` * | `string` | Catalog item id |
| `items[].url` * | `string` | Public retrieval URL |
| `items[].contentType` * | `string` | — |
| `items[].size` * | `integer` \| `null` | File size in bytes |
| `items[].tags` * | `string`[] | — |
| `items[].createdAt` * | `string` | ISO-8601 timestamp |
| `items[].source` * | `"uploaded"` \| `"generated"` | — |
| `items[].canDelete` * | `boolean` | true when DELETE /media/{id} with this key can delete the file as it exists now. |
| `items[].name` * | `any` | The uploaded file's name, or null for generated files and uploads sent without one. |
| `items[].model` * | `any` | The model that generated the file, or null for uploads. |
| `items[].storedAt` * | `string` | Identifies the stored version of the file. Send it back to extend the file, so a replacement at the same URL is never renewed by mistake. |
| `items[].expiresAt` * | `string` | — |
| `nextCursor` * | `any` | Opaque cursor for the next page, null when exhausted. Treat it as a token: pass it back verbatim as `?cursor=` to fetch the next page — do not parse or construct it. |
| `hasMore` * | `boolean` | true when more pages exist (nextCursor is non-null). Loop while hasMore is true. |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://media.pollinations.ai/media/mine?source=uploaded&type=image" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

```json
{
  "items": [
    {
      "id": "string",
      "url": "string",
      "contentType": "string",
      "tags": [
        "string"
      ],
      "createdAt": "string",
      "source": "uploaded",
      "name": "string",
      "model": "string",
      "storedAt": "string",
      "expiresAt": "string"
    }
  ],
  "nextCursor": "string"
}
```

---

#### `POST` `/media/{id}/extend` — Extend a file in your media library

Renew a file with 15 days or less remaining. Send its original storedAt value from your private library. Repeating a successful renewal returns the current expiry. Listing, extending and removing files share a limit of 60 requests per minute per account.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | The file ID from your library. |

<sub>`*` = required parameter</sub>

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `storedAt` * | `string · date-time` | — |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Confirmed expiry

| Field | Type | Description |
|---|---|---|
| `expiresAt` * | `string` | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl -X POST "https://media.pollinations.ai/media/a1b2c3d4-e5f6-47a8-b9c0-d1e2f3a4b5c6/extend" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"storedAt":"2026-01-01T00:00:00Z"}'
```

---

#### `DELETE` `/media/mine/{id}` — Remove a generated file from your media library

Hide a generated file from GET /media/mine. Generated files are shared by everyone who sends the same request, so they can't be deleted: the file stays at its URL until it expires. Receiving it again puts it back in your library. A key an app received through sign-in removes the file only from that app's list. Delete your uploads with DELETE /media/{id} instead. Listing, extending and removing files share a limit of 60 requests per minute per account.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | The generated file's ID from your library. |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — File removed from your library

| Field | Type | Description |
|---|---|---|
| `removed` * | `"true"` | — |
| `id` * | `string` | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl -X DELETE "https://media.pollinations.ai/media/mine/3f2a9c4e8b1d7f6a0e5c2b9d4a8f1e3c7b6d0a2f9e4c8b1d5a7f3e6c0b2d9a4f" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

```json
{
  "removed": true,
  "id": "string"
}
```

---

#### `DELETE` `/media/{id}` — Delete media

Delete a file you uploaded with a user-owned API key: the file, its catalog entry, and all its tags are removed, so it disappears from your list and any galleries, and its URL 404s at once. Browsers may keep a copy they already downloaded for up to a day. Requires your **secret (`sk_`)** API key. A key an app received through sign-in deletes only that app's uploads. Uploads made without a user-owned key have no catalog entry and can't be deleted; they use the 30-day lifecycle, refreshed by a GET once they are at least 15 days old. **Alpha:** this endpoint is new and its API may still change.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | Media id (from the upload response, GET /media/mine, or GET /media). |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Item deleted

| Field | Type | Description |
|---|---|---|
| `deleted` * | `"true"` | — |
| `id` * | `string` | Id of the deleted media item |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl -X DELETE "https://media.pollinations.ai/media/550e8400-e29b-41d4-a716-446655440000" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

```json
{
  "deleted": true,
  "id": "string"
}
```

---

#### `GET` `/{id}` — Retrieve media

Get a file by its id. A GET with a single satisfiable `Range: bytes=...` header returns `206` with `Content-Range`, so media players can seek. HEAD ignores Range and returns full-file metadata. Full GETs and ranges starting at byte zero refresh its 30-day retention once the file is at least 15 days old. Nonzero seeks and HEAD requests do not refresh retention. Add `?download=1` to save the file as an attachment without refreshing retention, including on range requests.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` — File content with appropriate Content-Type

📤 **Response** · `206` — GET only: The requested byte range of the file

💻 **Example**

```bash
curl "https://media.pollinations.ai/550e8400-e29b-41d4-a716-446655440000"
```

---

#### `HEAD` `/{id}` — Retrieve media

Get a file by its id. A GET with a single satisfiable `Range: bytes=...` header returns `206` with `Content-Range`, so media players can seek. HEAD ignores Range and returns full-file metadata. Full GETs and ranges starting at byte zero refresh its 30-day retention once the file is at least 15 days old. Nonzero seeks and HEAD requests do not refresh retention. Add `?download=1` to save the file as an attachment without refreshing retention, including on range requests.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` — File content with appropriate Content-Type

📤 **Response** · `206` — GET only: The requested byte range of the file

💻 **Example**

```bash
curl -X HEAD "https://media.pollinations.ai/550e8400-e29b-41d4-a716-446655440000"
```

---

#### `GET` `/{id}/metadata` — Get file metadata

Return file metadata (id, content type, size, upload timestamp) as JSON without downloading the file body.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — File metadata

| Field | Type | Description |
|---|---|---|
| `id` * | `string` | Unique media id |
| `contentType` * | `string` | — |
| `size` * | `integer` | File size in bytes |
| `uploadedAt` | `string` | ISO-8601 upload timestamp, when recorded |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://media.pollinations.ai/550e8400-e29b-41d4-a716-446655440000/metadata"
```

```json
{
  "id": "string",
  "contentType": "string"
}
```

### Sandboxes API

Pollinations runs E2B's sandbox API with the rules noted on each endpoint. Request and response fields are in [E2B's API reference](https://docs.e2b.dev/api-reference/sandboxes/create-sandbox-v2).

**Base URL:** `https://gen.pollinations.ai/alpha/e2b`. Send a [secret key](https://enter.pollinations.ai/keys) with the `account:machines` permission as `Authorization: Bearer <key>`. You see only your own sandboxes. Endpoints not listed here return 403.

E2B's SDKs and CLI work unchanged:

```bash
export E2B_API_URL=https://gen.pollinations.ai/alpha/e2b
export E2B_API_KEY=sk_...
```

Sandboxes come back with `domain` set to `pollinations.app`, so the SDKs reach a sandbox and its ports at `https://<port>-<id>.pollinations.app`, on E2B and Azure alike. Each request there is at most 100 MB. The providers' hosts still serve sandboxes directly: `https://<port>-<id>.e2b.app` on E2B, `https://<id>--<port>.<region>.adcproxy.io` on Azure.

Staging returns sandbox IDs ending in `--staging`, so their port hosts are `https://<port>-<id>--staging.pollinations.app`. Use the returned ID for subsequent API calls and SDK connections.

Setup with polli, credits and runtime: [Sandboxes](https://gen.pollinations.ai/docs/tag/sandboxes).

#### `GET` `/alpha/e2b/pricing` — Get sandbox pricing

Pollinations' rates in credits per vCPU-second and per GiB-second of memory, each Pollinations template's name, provider (`e2b` or `azure`), size, disk and rates, and how many sandboxes an account can run at once. The top-level rates apply to other E2B templates. No key needed.

📤 **Response** · `200` — Rates, template sizes and the running limit.

💻 **Example**

```bash
curl "https://gen.pollinations.ai/alpha/e2b/pricing"
```

---

#### `POST` `/alpha/e2b/sandboxes` — Create sandbox (v1)

Kept for E2B's CLI; prefer v2. Pollinations turns auto-pause on by default, enforces secured access and prepays the first lease from your credits. A timeout over 600 seconds keeps the sandbox running until then, prepaid 10 minutes at a time. With such a timeout, `idleTimeout` (seconds, at least 300) pauses a sandbox after that long without activity and keeps it for the next connect or request to a shared port to resume. Azure uses its native idle policy. For E2B, activity is checked every 5 minutes and includes a request to a shared port, a connect, an API request with the sandbox's own key, a successful authenticated SDK operation, or CPU use of 5% or more. Health probes and failed SDK operations do not count as activity. Left out, the current setting stays; 0 turns it off. With `autoResume` enabled (E2B SDK: `lifecycle: { onTimeout: 'pause', autoResume: true }`), any request to a port of the paused sandbox, including SDK operations, resumes it for 300 seconds, prepaid by the key that created it. Requests don't extend a running sandbox's lease or count as activity, and a longer create timeout does not carry over; a sandbox kept by a timeout over 600 seconds stays kept and pauses again when idle. A request whose body can't be sent again (over 1 MB, or streamed) gets a 502 while the sandbox resumes. It needs auto-pause with memory and an E2B template, otherwise 400. An `iam` configuration or non-empty `volumeMounts` return 400. Pollinations templates come logged in to polli with a key of their own; when your key has a budget, that key starts with a $0 budget and the response's `notice` links the page to give it a budget.

Request and response fields: [E2B · Create sandbox](https://docs.e2b.dev/api-reference/sandboxes/create-sandbox)

📥 **Request body** · `application/json`

📤 **Response** · `201` — Success. The body is described on E2B's page.

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/alpha/e2b/sandboxes" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"templateID":"pollinations","timeout":600}'
```

---

#### `POST` `/alpha/e2b/v2/sandboxes` — Create sandbox

Pollinations turns auto-pause on by default, enforces secured access and prepays the first lease from your credits. A timeout over 600 seconds keeps the sandbox running until then, prepaid 10 minutes at a time. With such a timeout, `idleTimeout` (seconds, at least 300) pauses a sandbox after that long without activity and keeps it for the next connect or request to a shared port to resume. Azure uses its native idle policy. For E2B, activity is checked every 5 minutes and includes a request to a shared port, a connect, an API request with the sandbox's own key, a successful authenticated SDK operation, or CPU use of 5% or more. Health probes and failed SDK operations do not count as activity. Left out, the current setting stays; 0 turns it off. With `autoResume` enabled (E2B SDK: `lifecycle: { onTimeout: 'pause', autoResume: true }`), any request to a port of the paused sandbox, including SDK operations, resumes it for 300 seconds, prepaid by the key that created it. Requests don't extend a running sandbox's lease or count as activity, and a longer create timeout does not carry over; a sandbox kept by a timeout over 600 seconds stays kept and pauses again when idle. A request whose body can't be sent again (over 1 MB, or streamed) gets a 502 while the sandbox resumes. It needs auto-pause with memory and an E2B template, otherwise 400. An `iam` configuration or non-empty `volumeMounts` return 400. Pollinations templates come logged in to polli with a key of their own; when your key has a budget, that key starts with a $0 budget and the response's `notice` links the page to give it a budget.

Request and response fields: [E2B · Create sandbox (v2)](https://docs.e2b.dev/api-reference/sandboxes/create-sandbox-v2)

📥 **Request body** · `application/json`

📤 **Response** · `201` — Success. The body is described on E2B's page.

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/alpha/e2b/v2/sandboxes" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"templateID":"pollinations","timeout":600}'
```

---

#### `GET` `/alpha/e2b/v2/sandboxes` — List sandboxes

Lists only your sandboxes, whatever metadata filter you pass. Only the v2 path is available.

Request and response fields: [E2B · List sandboxes (v2)](https://docs.e2b.dev/api-reference/sandboxes/list-sandboxes-v2)

💻 **Example**

```bash
curl "https://gen.pollinations.ai/alpha/e2b/v2/sandboxes" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `GET` `/alpha/e2b/sandboxes/{id}` — Get sandbox

Request and response fields: [E2B · Get sandbox](https://docs.e2b.dev/api-reference/sandboxes/get-sandbox)

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | Sandbox ID, from create or list. |

<sub>`*` = required parameter</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/alpha/e2b/sandboxes/example-sandbox" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `DELETE` `/alpha/e2b/sandboxes/{id}` — Delete sandbox

Unused prepaid time is not refunded. If the sandbox got a dedicated API key, revoke it separately.

Request and response fields: [E2B · Delete sandbox](https://docs.e2b.dev/api-reference/sandboxes/delete-sandbox)

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | Sandbox ID, from create or list. |

<sub>`*` = required parameter</sub>

💻 **Example**

```bash
curl -X DELETE "https://gen.pollinations.ai/alpha/e2b/sandboxes/example-sandbox" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `GET` `/alpha/e2b/sandboxes/{id}/metrics` — Get sandbox metrics

Request and response fields: [E2B · Get sandbox metrics](https://docs.e2b.dev/api-reference/sandboxes/get-sandbox-metrics)

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | Sandbox ID, from create or list. |

<sub>`*` = required parameter</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/alpha/e2b/sandboxes/example-sandbox/metrics" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `GET` `/alpha/e2b/sandboxes/{id}/logs` — Get sandbox logs

Only this v1 path is available, not `/v2/sandboxes/{id}/logs`.

Request and response fields: [E2B · Get sandbox logs](https://docs.e2b.dev/api-reference/sandboxes/get-sandbox-logs)

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | Sandbox ID, from create or list. |

<sub>`*` = required parameter</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/alpha/e2b/sandboxes/example-sandbox/logs" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `POST` `/alpha/e2b/sandboxes/{id}/pause` — Pause sandbox

Stops the renewal a timeout over 600 seconds started. Unused prepaid time is not refunded.

Request and response fields: [E2B · Pause sandbox](https://docs.e2b.dev/api-reference/sandboxes/pause-sandbox)

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | Sandbox ID, from create or list. |

<sub>`*` = required parameter</sub>

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/alpha/e2b/sandboxes/example-sandbox/pause" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `PUT` `/alpha/e2b/sandboxes/{id}/network` — Update sandbox network

Request and response fields: [E2B · Update sandbox network](https://docs.e2b.dev/api-reference/sandboxes/update-sandbox-network)

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | Sandbox ID, from create or list. |

<sub>`*` = required parameter</sub>

📥 **Request body** · `application/json`

💻 **Example**

```bash
curl -X PUT "https://gen.pollinations.ai/alpha/e2b/sandboxes/example-sandbox/network" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"denyOut":["0.0.0.0/0"],"allowOut":["gen.pollinations.ai"]}'
```

---

#### `POST` `/alpha/e2b/sandboxes/{id}/timeout` — Set sandbox timeout

Extra runtime is prepaid from your credits; a shorter timeout refunds nothing. Over 600 seconds keeps the sandbox running until then; 600 or less ends that. With such a timeout, `idleTimeout` (seconds, at least 300) pauses a sandbox after that long without activity and keeps it for the next connect or request to a shared port to resume. Azure uses its native idle policy. For E2B, activity is checked every 5 minutes and includes a request to a shared port, a connect, an API request with the sandbox's own key, a successful authenticated SDK operation, or CPU use of 5% or more. Health probes and failed SDK operations do not count as activity. Left out, the current setting stays; 0 turns it off.

Request and response fields: [E2B · Set sandbox timeout](https://docs.e2b.dev/api-reference/sandboxes/set-sandbox-timeout)

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | Sandbox ID, from create or list. |

<sub>`*` = required parameter</sub>

📥 **Request body** · `application/json`

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/alpha/e2b/sandboxes/example-sandbox/timeout" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"timeout":3600}'
```

---

#### `POST` `/alpha/e2b/sandboxes/{id}/connect` — Connect or resume sandbox (v1)

Kept for E2B's CLI; prefer v2. Resumes a paused sandbox. Only `timeout` and `idleTimeout` are used, `timeout` 300 seconds if omitted. You prepay only the time beyond the current lease, and a timeout over 600 seconds keeps the sandbox running until then. With such a timeout, `idleTimeout` (seconds, at least 300) pauses a sandbox after that long without activity and keeps it for the next connect or request to a shared port to resume. Azure uses its native idle policy. For E2B, activity is checked every 5 minutes and includes a request to a shared port, a connect, an API request with the sandbox's own key, a successful authenticated SDK operation, or CPU use of 5% or more. Health probes and failed SDK operations do not count as activity. Left out, the current setting stays; 0 turns it off. With a timeout of 600 seconds or less, `idleTimeout: 0` ends scheduled renewals when resuming a paused sandbox. On a running sandbox it only turns off idle suspension.

Request and response fields: [E2B · Connect to sandbox](https://docs.e2b.dev/api-reference/sandboxes/connect-to-sandbox)

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | Sandbox ID, from create or list. |

<sub>`*` = required parameter</sub>

📥 **Request body** · `application/json`

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/alpha/e2b/sandboxes/example-sandbox/connect" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"timeout":600}'
```

---

#### `POST` `/alpha/e2b/v2/sandboxes/{id}/connect` — Connect or resume sandbox

Resumes a paused sandbox. Only `timeout` and `idleTimeout` are used, `timeout` 300 seconds if omitted. You prepay only the time beyond the current lease, and a timeout over 600 seconds keeps the sandbox running until then. With such a timeout, `idleTimeout` (seconds, at least 300) pauses a sandbox after that long without activity and keeps it for the next connect or request to a shared port to resume. Azure uses its native idle policy. For E2B, activity is checked every 5 minutes and includes a request to a shared port, a connect, an API request with the sandbox's own key, a successful authenticated SDK operation, or CPU use of 5% or more. Health probes and failed SDK operations do not count as activity. Left out, the current setting stays; 0 turns it off. With a timeout of 600 seconds or less, `idleTimeout: 0` ends scheduled renewals when resuming a paused sandbox. On a running sandbox it only turns off idle suspension.

Request and response fields: [E2B · Connect sandbox (v2)](https://docs.e2b.dev/api-reference/sandboxes/connect-sandbox-v2)

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | Sandbox ID, from create or list. |

<sub>`*` = required parameter</sub>

📥 **Request body** · `application/json`

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/alpha/e2b/v2/sandboxes/example-sandbox/connect" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"timeout":600}'
```

---

#### `PUT` `/alpha/e2b/sandboxes/{id}/ports/{port}` — Share sandbox port

Not part of E2B's API. Makes the port at `https://{port}-{id}.pollinations.app`, returned as `url`, take only requests that carry `secret` (16 to 256 visible ASCII characters) in the `header` you name, `X-Pollinations-Secret` if you don't; others get 403. Sharing again replaces the secret. A request there resumes a paused sandbox first and extends a lease that ends within a minute, both prepaid like a connect by the key that shared the port. For a Telegram webhook, pass the webhook's `secret_token` with `X-Telegram-Bot-Api-Secret-Token`. Port 49983 and Azure SSH port 8022 cannot be shared. Azure reserves the Authorization header for ingress authentication. On Azure, pass `discordPublicKey` instead of a secret to accept signed Discord interactions. Verification pings are answered without a wake. Slash commands are acknowledged immediately and the original JSON is delivered by POST to the root of your sandbox port after the normal paid wake. The sandbox edits the deferred Discord response.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | Sandbox ID, from create or list. |
| `port` * | `path` | `integer` | Port the sandbox serves, 1 to 65535. |

<sub>`*` = required parameter</sub>

📥 **Request body** · `application/json`

📤 **Response** · `200` — `url`: where the port is served.

💻 **Example**

```bash
curl -X PUT "https://gen.pollinations.ai/alpha/e2b/sandboxes/example-sandbox/ports/8080" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"secret":"a-long-random-string","header":"X-Telegram-Bot-Api-Secret-Token"}'
```

---

#### `DELETE` `/alpha/e2b/sandboxes/{id}/ports/{port}` — Unshare sandbox port

Not part of E2B's API. Stops serving a shared port.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | Sandbox ID, from create or list. |
| `port` * | `path` | `integer` | Port the sandbox serves, 1 to 65535. |

<sub>`*` = required parameter</sub>

📤 **Response** · `204` — The port is no longer served.

💻 **Example**

```bash
curl -X DELETE "https://gen.pollinations.ai/alpha/e2b/sandboxes/example-sandbox/ports/8080" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

### Account

Self-service endpoints for the authenticated user. Endpoints require authentication (API key or session) unless their schema says otherwise. API keys need the relevant `account:<scope>` permission. Base path: `/account`.

`account:usage` is the read-only account-state scope for balances, usage, quests, and earnings. `account:keys` is account admin: a key with it lists every key on the account and manages the account's agents and, where enabled, my-models, regardless of its own model and budget limits. It creates, edits and revokes only keys within its own limits: account permissions, models and expiry no wider than its own. A key limited to quest credit only manages keys limited to quest credit, and a key with a budget only manages keys with a budget (of any size). A key with a budget gives the keys it creates budget taken from its own remaining budget, so the budgets it hands out never add up to more than it had; raising a key's budget takes the difference, and extending or removing a key's expiry takes that key's whole budget. A key without a budget can give the keys it creates any budget. Grant it only to tools that administer the account. These permissions are independent; request both when a client needs both. Agent run tokens (`ag_`) keep the calling key's model and Pollen budget limits but never its account permissions, so endpoints that need an `account:` permission refuse them.

| Endpoint | Description |
|----------|-------------|
| `GET /account/profile` | GitHub username, image, and community model access |
| `GET /account/apps` | Community app directory listings owned by the account |
| `GET /account/balance` | Current balance |
| `GET /account/quests` | Read-only quest status |
| `GET /account/usage` | Per-request usage history with costs (account-wide) |
| `GET /account/usage/daily` | Daily aggregated usage for dashboards |
| `GET /account/key/usage` | Usage history for the calling API key only |
| `/account/agents` | Managed agent configuration |
| `/account/my-models` | Private, unlisted and allowlisted public community models |
| `GET /account/key` | API key validity, expiry, and permissions |

### Rate limits

Authenticated account operations share an allowance of **120 requests per 60 seconds per account** in each Cloudflare location. All of a user's keys and dashboard sessions draw from the same allowance. Each user of a bring-your-own-key app has their own allowance, including when the app sends requests from a shared IP. Dashboard token exchanges and signed-in quest standings also count. Generation, checkout, and wallet debits are outside this quota.

A balance read and a key update each count once. Selected writes, probes and fallback candidate lists also have a burst limit of 10 requests per minute per action group. Network-level burst protection can apply to traffic from a shared IP. Key creation has a cooldown of 10 seconds per account, manual quest checks 60 seconds, and community model discovery and endpoint tests 30 seconds each.

When a limit returns HTTP 429, wait for the number of seconds in the `Retry-After` header before retrying.

### GET /account/profile

Returns user profile. `githubUsername`, `image`, and `communityEndpointsAllowed` are always included. `name` and `email` are included only when the API key has `account:profile`.

### GET /account/apps

App directory listings whose `github_user_id` matches the account's linked GitHub user, newest approval first: name, description, links, screenshot, category, platforms, approval date, and whether it supports Pollinations Pay. `requests24h` is reported only for Pollinations Pay apps, where traffic belongs to that listing.

The directory is public, so no extra permission is required (the same as `/account/profile`). An account without a linked GitHub user, or one that has not listed an app, gets an empty `apps` array. A temporarily unavailable directory answers `503` with a `Retry-After` header rather than an empty list, so a caller can tell "no listings" from "could not read".

### GET /account/balance

`balance` is the amount visible to this caller and is kept stable for existing clients:

- Budgeted API keys always get the key's remaining budget in `balance` (no extra scope).
- Sessions and unbudgeted keys get the account total (Quest balance + paid balance) in `balance`. That path requires `account:usage` for API keys.

When the caller can view account usage (dashboard session or `account:usage`), the response also includes `accountBalance: { total, tier, paid }` so clients can see the Quest balance and the paid balance separately. For budgeted keys without `account:usage`, the response contains only the key’s remaining budget.

Amounts are in US dollars: a `balance` of `12.5` is $12.50. Fields and values named `pollen`, such as `currency: "pollen"` in model pricing, are US dollars too.

### GET /account/key/usage

Usage history for the API key used in the request. No extra scope is required. A key can always read its own usage. For account-wide usage across all keys, use `GET /account/usage` with `account:usage`.

### GET /account/quests

Returns the quest catalog with account status. `completed` includes both globally completed quests and quests earned by the account. Requires `account:usage`. Claiming rewards is dashboard-only.

### GET /account/usage

Per-request usage history: model, token counts, cost, response time. Requires `account:usage`.

### GET /account/usage/daily

Daily aggregated usage suitable for dashboards. Requires `account:usage`.

### GET /account/key

Returns the current API key's validity, expiry, and permissions.

### Agent and model visibility

Both `/account/agents` and `/account/my-models` default to `private`: only the owner can call or list the model. `unlisted` lets any key that knows the `community/owner/name` ID call it and read it at `/v1/models/{id}`, and lets keys be scoped to it; it is not listed in `/models`, model status, public stats or other owners' fallbacks. IDs are easy to guess, so this is not access control: keep confidential prompts and metered upstreams private. Neither setting requires publisher access; `public` lists the model in the catalog and requires it.

Private and unlisted proxies have a $0 generation price, and the owner's upstream provider may charge the owner for every call. Callers pay for an agent's downstream model and tool calls and for selected safety checks, under their own key permissions, budgets and rate limits. Unlisted models earn no creator reward.

### /account/agents

Create and manage managed agents and their callable `community/owner/name` model listings. Private and unlisted agents are available to any account with linked GitHub; public listing requires community publisher access. Managed agents are text-only and have no owner-set generation price. The caller pays for downstream model and tool calls, plus the safety fee for any safety checks. A new agent or a change becomes callable within a minute or two.

- **Prompt agent**: instructions, a base model, and optional MCP servers.
- **Code agent**: a public GitHub repository with `agent.ts` at its root. Pollinations deploys the current default-branch revision; the repository name becomes the model ID and title. The bundled Vercel AI SDK (`ai`, `@ai-sdk/openai-compatible`) is importable; other dependencies are not installed. The callback receives `model(id)`, `mcp.tools(server)`, `respond(config)`, `pollinations(path, init)`, `mcp.listTools(server)`, and `mcp(server, tool, arguments)`.

`POST /account/agents/{id}/sync` redeploys a code agent's latest revision and bundled runtime. It is owner-only (API keys need `account:keys`), is limited to once every 30 seconds, and cannot change the stored repository.

See [Publish an Agent](https://gen.pollinations.ai/docs/tag/publish-an-agent) for dashboard, CLI, and API examples, or [fork a code agent example](https://github.com/orgs/pollinations/repositories?q=topic%3Apollinations-code-agent-example) to get started.

### /account/my-models

Community text, image, video, speech-to-text, text-to-speech, and embedding model management. Any authenticated account can list, create, update, delete, and call its private owner-only models. Text providers and endpoint agents declare one `api` (`chat_completions` or `responses`) and its exact `url`. Both Responses and Chat Completions listings serve both public text APIs through Gen. Managed prompt agents use the local Responses runtime and require no endpoint URL. The text endpoint test checks JSON and streaming usage for the selected API; an endpoint without SSE passes with `streaming: false` and is registered with `advertised.streaming: false`, and Gen answers `stream: true` calls to it with the finished answer as one event stream. `/models` discovery is optional. A new model or a change becomes callable within a minute or two.

Both `/account/my-models` and `/account/agents` accept `requiredSafetyFeatures` on create and update. Pass an array such as `["privacy", "secrets"]`, or `[]` to clear the listing’s checks. The model catalog exposes the effective checks in `required_safety`; their rates are listed under Safety.

Other model families retain `baseUrl`. Image providers expose `/v1/images/generations` and may also expose `/v1/images/edits`; transcription providers expose `/v1/audio/transcriptions`; speech providers expose `/v1/audio/speech` and must return binary audio, which is billed by input character count. Video providers enter an exact endpoint URL that accepts `prompt`, optional `duration`, and optional `image` and `reference_*` URL arrays. Omitted duration uses the provider's default. Return completed MP4 media as `data[].b64_json` or `data[].url`, plus `usage.duration` in generated seconds. Billing uses reported duration, falling back to requested duration when usage is missing; at least one is required. The endpoint test detects image-edit support and selects image pricing: valid OpenAI image token usage enables per-1M-token pricing, otherwise a fixed price is charged once per successful generated image.

Pollinations checks reported video seconds against the requested duration, transcription seconds against the uploaded audio, embedding tokens against the input text, and image tokens against the prompt, input images, and output size. Excessive usage rejects that generation attempt without charging the caller or rewarding the publisher. A configured fallback may still succeed and be billed.

Public publishing requires `communityEndpointsAllowed: true`; [request account-level publisher access](https://github.com/pollinations/pollinations/issues/new?template=community-model-allowlist.yml) with the allowlist form. Inspecting and testing an upstream endpoint is open to every account, limited to one probe every 30 seconds. The form does not register individual models. API keys require `account:keys`. The dashboard, Account API, and `polli my-models` support text, image, video, transcription, speech, and embedding registration. See [Publish a Model](https://github.com/pollinations/pollinations/blob/main/BRING_YOUR_OWN_MODEL.md) for setup, publishing, pricing, fallbacks, and health monitoring.

#### `GET` `/account/integrations` — List Connected Apps

📤 **Response** · `200` · `application/json` — Connected app accounts

| Field | Type | Description |
|---|---|---|
| `data` * | `object`[] | — |
| `data[].id` * | `string` | — |
| `data[].toolkit` * | `string` | — |
| `data[].name` * | `any` | — |
| `data[].description` | `string` | — |
| `data[].logo` * | `any` | — |
| `data[].alias` * | `any` | — |
| `data[].status` * | `string` | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/integrations" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `POST` `/account/integrations` — Connect App

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `toolkit` * | `string` | length: `1…100` |

<sub>`*` = required field</sub>

📤 **Response** · `200` — Hosted authentication URL

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/account/integrations" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"toolkit":"github"}'
```

---

#### `GET` `/account/integrations/toolkits` — Search Connectable Apps

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `search` | `query` | `string` | max length: `100` |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Connectable apps

| Field | Type | Description |
|---|---|---|
| `data` * | `object`[] | — |
| `data[].slug` * | `string` | — |
| `data[].name` * | `string` | — |
| `data[].description` * | `string` | — |
| `data[].logo` * | `any` | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/integrations/toolkits" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `DELETE` `/account/integrations/{id}` — Disconnect App

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `204` — App disconnected

💻 **Example**

```bash
curl -X DELETE "https://gen.pollinations.ai/account/integrations/ca_abc123" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `GET` `/account/sites` — List Sites

Your sites at `https://<name>.pollinations.app`, and the account's limits. API keys need `account:machines`.

📤 **Response** · `200` · `application/json` — Owned sites and limits

| Field | Type | Description |
|---|---|---|
| `data` * | `object`[] | — |
| `data[].name` * | `string` | — |
| `data[].url` * | `string` | — |
| `data[].createdAt` * | `string` | — |
| `data[].publishedAt` * | `any` | — |
| `data[].blocked` * | `boolean` | — |
| `limits` * | `object` | — |
| `limits.sites` * | `number` | — |
| `limits.bytesPerSite` * | `number` | — |
| `limits.filesPerSite` * | `number` | — |
| `limits.bytesPerFile` * | `number` | — |
| `limits.bytesPerInlineDeploy` * | `number` | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/sites" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `POST` `/account/sites/{name}/upload` — Start Site Upload

Step 1 of 2. Send each file's path, hash and size; the first upload claims the name. The hash is the first 32 hex characters of the SHA-256 of the file's base64 content plus its extension (`polli sites deploy` does all of this).

`buckets` lists the hashes Cloudflare doesn't have yet. POST each bucket to `uploadUrl` with `Authorization: Bearer <jwt>` as multipart form data, one field per file: the hash as name, the base64 content as value. The last upload returns the JWT for step 2. If `buckets` is empty, use `jwt` as is.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `name` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `manifest` * | `object` | — |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Upload session

| Field | Type | Description |
|---|---|---|
| `uploadUrl` * | `string` | — |
| `jwt` * | `string` | — |
| `buckets` * | `string`[][] | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/account/sites/my-site/upload" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"manifest":{"/index.html":{"hash":"3f8a1c2e9b7d4f60a1e2c3d4b5f6a7e8","size":1024}}}'
```

```json
{
  "uploadUrl": "string",
  "jwt": "string",
  "buckets": [
    [
      "string"
    ]
  ]
}
```

---

#### `PUT` `/account/sites/{name}` — Publish Site

Step 2 of 2. Publishes the uploaded files with the JWT from step 1. The site is live at `url` when this returns.

Small sites can skip step 1 and send `files` instead of `jwt`, as Vercel's deployment API takes them: `file` is the path (`index.html` is required), `encoding` is `utf-8` (default) or `base64`. The request body can be up to 5 MB, and the first deploy claims the name.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `name` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📥 **Request body** · `application/json`

**Alternative 1**

| Field | Type | Description |
|---|---|---|
| `jwt` * | `string` | — |

<sub>`*` = required field</sub>

**Alternative 2**

| Field | Type | Description |
|---|---|---|
| `files` * | `object`[] | — |
| `files[].file` * | `string` | Path, e.g. `index.html` |
| `files[].data` * | `string` | — |
| `files[].encoding` | `"utf-8"` \| `"base64"` | — |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Published site

| Field | Type | Description |
|---|---|---|
| `name` * | `string` | — |
| `url` * | `string` | — |
| `createdAt` * | `string` | — |
| `publishedAt` * | `any` | — |
| `blocked` * | `boolean` | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl -X PUT "https://gen.pollinations.ai/account/sites/my-site" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"files":[{"file":"index.html","data":"<h1>Hello</h1>"}]}'
```

```json
{
  "name": "string",
  "url": "string",
  "createdAt": "string",
  "publishedAt": "string"
}
```

---

#### `DELETE` `/account/sites/{name}` — Delete Site

Takes the site offline and frees its name.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `name` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Deleted site

| Field | Type | Description |
|---|---|---|
| `name` * | `string` | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl -X DELETE "https://gen.pollinations.ai/account/sites/my-site" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `GET` `/account/profile` — Get Profile

Returns your account profile. GitHub username, profile image, and community model access are always returned. Name and email are returned only when the API key has `account:profile`.

📤 **Response** · `200` · `application/json` — User profile

| Field | Type | Description |
|---|---|---|
| `githubUsername` * | `any` | GitHub username if linked |
| `image` * | `any` | Profile picture URL (e.g. GitHub avatar) |
| `communityEndpointsAllowed` * | `boolean` | Whether the account is allowed to manage community endpoints. |
| `discordAvailable` * | `boolean` | Whether Discord account connections are available. |
| `name` | `any` | User's display name (only returned when the key has `account:profile`) |
| `email` | `string · email` \| `null` | User's email address (only returned when the key has `account:profile`) |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/profile" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

```json
{
  "githubUsername": "janedeveloper",
  "image": "https://avatars.example.com/jane.jpg",
  "communityEndpointsAllowed": false,
  "name": "Jane Developer",
  "email": "jane@example.com"
}
```

---

#### `GET` `/account/apps` — List My Apps

Community app directory listings owned by the account's linked GitHub user, newest approval first. The directory is public, so no extra permission is required (same as `/account/profile`). Returns an empty list when the account has no linked GitHub user or has not listed an app.

📤 **Response** · `200` · `application/json` — The caller's listed apps

| Field | Type | Description |
|---|---|---|
| `apps` * | `object`[] | The caller's listed apps |
| `apps[].name` * | `string` | — |
| `apps[].emoji` * | `any` | — |
| `apps[].description` * | `string` | — |
| `apps[].webUrl` * | `string` | — |
| `apps[].screenshotUrl` * | `any` | — |
| `apps[].category` * | `any` | — |
| `apps[].platforms` * | `string`[] | — |
| `apps[].repositoryUrl` * | `any` | — |
| `apps[].issueUrl` * | `any` | — |
| `apps[].approvedDate` * | `any` | — |
| `apps[].byop` * | `boolean` | — |
| `apps[].requests24h` * | `any` | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/apps" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `GET` `/account/quests` — Get Quest Status

Returns the quest catalog with the authenticated account's read-only status. Globally completed quests and quests earned by the account are both returned as `completed`. API keys require the read-only `account:usage` permission. Claiming rewards remains dashboard-only.

📤 **Response** · `200` · `application/json` — Quest status for the authenticated account

| Field | Type | Description |
|---|---|---|
| `quests` * | `object`[] | — |
| `quests[].id` * | `string` | — |
| `quests[].title` * | `string` | — |
| `quests[].description` * | `string` | — |
| `quests[].category` * | `"setup"` \| `"grow"` \| `"contribute"` \| `"community"` | — |
| `quests[].state` * | `"available"` \| `"completed"` \| `"coming_soon"` | — |
| `quests[].status` * | `"open"` \| `"completed"` \| `"coming_soon"` | — |
| `quests[].rewardAmount` * | `number` | — |
| `quests[].balanceBucket` * | `"tier"` \| `"pack"` | — |
| `quests[].url` * | `any` | — |
| `quests[].reward` * | `object` \| `null` | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/quests" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `GET` `/account/quests/rewards` — Get Quest Rewards

Returns every reward the account has earned, newest first, including claim state. API keys require the read-only `account:usage` permission.

📤 **Response** · `200` · `application/json` — Quest rewards

| Field | Type | Description |
|---|---|---|
| `previousClaims` | `object` | Dashboard only. One-time quests unavailable after account deletion. |
| `rewards` * | `object`[] | — |
| `rewards[].id` * | `string` | — |
| `rewards[].questId` * | `any` | — |
| `rewards[].title` * | `string` | — |
| `rewards[].pollenAmount` * | `number` | — |
| `rewards[].balanceBucket` * | `string` | — |
| `rewards[].earnedAt` * | `string` | — |
| `rewards[].claimedAt` * | `any` | — |
| `rewards[].url` * | `any` | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/quests/rewards" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `GET` `/account/balance` — Get Balance

Returns the balance visible to the caller. API keys with a budget always see their remaining budget in `balance` (no scope needed). When the caller can view account usage (`account:usage` or a dashboard session), the response also includes `accountBalance: { total, tier, paid }`. Unbudgeted keys without `account:usage` get 403. Key-scoped usage is `GET /account/key/usage`; account-wide usage is `GET /account/usage`.

📤 **Response** · `200` · `application/json` — Balance

| Field | Type | Description |
|---|---|---|
| `balance` * | `number` | Balance remaining for this caller, in US dollars. Budgeted API keys see the key's remaining budget here, not the account total. Sessions and unbudgeted keys see the account total (Quest balance + paid balance). |
| `accountBalance` | `object` | Quest and paid balances. Visible to dashboard sessions and keys with `account:usage`. |
| `accountBalance.total` * | `number` | Sum of the available Quest and paid balances. For a regular model, one eligible balance must cover the request estimate on its own. Paid-only models use only the paid balance. |
| `accountBalance.tier` * | `number` | Spendable Quest balance, never below 0; zero while restricted |
| `accountBalance.paid` * | `number` | Paid balance remaining, never below 0 |
| `accountBalance.heldTier` | `number` | Locked Quest balance, excluded from total and tier |
| `accountBalance.questPollenRestricted` | `boolean` | Whether Quest balance spending is locked until a purchase or account review |
| `accountBalance.requestLimit` | `number` | Maximum concurrent paid requests. Omitted after a credit pack purchase of $2 or more through Stripe. |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/balance" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `GET` `/account/usage` — Get Usage History

Returns your request history with per-request details: model used, token counts, cost, and response time. Defaults to the last 30 days, supports up to 90 days via `days`, or exact day/week/month periods via `granularity` and `period`. Supports JSON and CSV export. Each response is capped at 50,000 rows. Use `before` with `before_event_id` for stable cursor-based pagination. API keys require the read-only `account:usage` permission.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `format` | `query` | `"json"` \| `"csv"` | default: `"json"` |
| `limit` | `query` | `integer` | default: `100` · range: `1…50000` |
| `before` | `query` | `string` \| `string · date-time` | — |
| `before_event_id` | `query` | `string` | — |
| `days` | `query` | `integer` | default: `30` · range: `1…90` |
| `granularity` | `query` | `"day"` \| `"week"` \| `"month"` | — |
| `period` | `query` | `string` | — |
| `timezone` | `query` | `string` | IANA time zone for calendar windows and date buckets. Defaults to UTC. Request timestamps remain UTC. |
| `api_key_ids` | `query` | `string` | — |
| `models` | `query` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Usage records

| Field | Type | Description |
|---|---|---|
| `usage` * | `object`[] | Array of usage records |
| `usage[].warning` | `"reasoning_exhausted"` \| `null` | The model used reasoning tokens and reached the output limit before answering. Raising the limit can cost more. For simpler tasks, set reasoning_effort to "none" where supported to save tokens, at a possible cost to accuracy. |
| `usage[].timestamp` * | `string` | Request timestamp in UTC (YYYY-MM-DD HH:mm:ss format) |
| `usage[].cursor_event_id` * | `string` | Event id used with `before_event_id` for stable pagination |
| `usage[].type` * | `string` | Request type (e.g., 'generate.image', 'generate.text') |
| `usage[].model` * | `any` | Model used for generation |
| `usage[].api_key_id` * | `any` | API key id used for generation |
| `usage[].api_key` * | `any` | API key display name |
| `usage[].api_key_type` * | `any` | Type of API key ('secret', 'publishable') |
| `usage[].meter_source` * | `any` | Billing source: 'tier' = Quest balance, 'pack' = paid balance |
| `usage[].input_text_tokens` * | `number` | Number of input text tokens |
| `usage[].input_cached_tokens` * | `number` | Number of input tokens read from the prompt cache |
| `usage[].input_cache_write_tokens` * | `number` | Number of input tokens written to the prompt cache (billed at the cache-write rate) |
| `usage[].input_audio_tokens` * | `number` | Number of input audio tokens |
| `usage[].input_audio_seconds` * | `number` | Duration of input audio in seconds (for transcription/STT) |
| `usage[].input_image_tokens` * | `number` | Input image usage quantity (provider-specific tokens, images, or megapixels) |
| `usage[].output_text_tokens` * | `number` | Number of output text tokens |
| `usage[].output_reasoning_tokens` * | `number` | Number of reasoning tokens (for models with chain-of-thought) |
| `usage[].output_audio_tokens` * | `number` | Number of output audio tokens |
| `usage[].output_audio_seconds` * | `number` | Duration of output audio in seconds (for TTS/music generation) |
| `usage[].output_image_tokens` * | `number` | Output image usage quantity (provider-specific tokens, images, or megapixels) |
| `usage[].output_video_seconds` * | `number` | Duration of output video in seconds |
| `usage[].cost_usd` * | `number` | Cost in USD for this request |
| `usage[].response_time_ms` * | `any` | Response time in milliseconds |
| `usage[].input_video_tokens` * | `integer` | Provider-reported video input tokens. Zero when unavailable, including for older records. |
| `count` * | `number` | Number of records returned |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/usage?format=json&limit=100" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `GET` `/account/usage/daily` — Get Daily Usage

Returns aggregated usage for the requested time window, grouped by date, API key, model, and billing source. Use `days` for rolling windows or `granularity` and `period` for exact day/week/month periods. Useful for dashboards and spending analysis. Supports JSON and CSV export. Requires `account:usage` permission when using API keys.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `format` | `query` | `"json"` \| `"csv"` | default: `"json"` |
| `days` | `query` | `integer` | default: `90` · range: `1…90` |
| `granularity` | `query` | `"day"` \| `"week"` \| `"month"` | — |
| `period` | `query` | `string` | — |
| `timezone` | `query` | `string` | IANA time zone for calendar windows and date buckets. Defaults to UTC. Request timestamps remain UTC. |
| `api_key_ids` | `query` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Usage records aggregated by date/API key/model/source

| Field | Type | Description |
|---|---|---|
| `usage` * | `object`[] | Array of daily usage records |
| `usage[].reasoning_exhaustions` | `number` | Requests that used reasoning tokens and reached the output limit without an answer or tool call. |
| `usage[].repeated_reasoning_exhaustions` | `number` | Such requests after three prior occurrences within 24 hours on the same API key and model with the same combined count of reasoning and text tokens. |
| `usage[].date` * | `string` | Date bucket in the requested timezone: YYYY-MM-DD, or the hour YYYY-MM-DD HH:00:00 when `granularity=day` |
| `usage[].api_key_id` * | `string` | API key id used for these requests |
| `usage[].api_key` * | `any` | API key name used for these requests |
| `usage[].model` * | `any` | Model used |
| `usage[].meter_source` * | `any` | Billing source: 'tier' = Quest balance, 'pack' = paid balance |
| `usage[].requests` * | `number` | Number of requests |
| `usage[].cost_usd` * | `number` | Total cost in USD |
| `count` * | `number` | Number of records returned |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/usage/daily?format=json&days=90" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `GET` `/account/earnings/transactions` — Get Earnings Transactions

Returns recent per-request earnings transactions, newest first. Pass the last row's timestamp and cursor fields as `before`, `before_event_id`, `before_source`, and `before_entity_id` together to fetch the next page. Requires `account:usage` permission when using API keys.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `limit` | `query` | `integer` | default: `100` · range: `1…50000` |
| `before` | `query` | `string` \| `string · date-time` | — |
| `before_event_id` | `query` | `string` | — |
| `granularity` | `query` | `"day"` \| `"week"` \| `"month"` | — |
| `period` | `query` | `string` | — |
| `timezone` | `query` | `string` | IANA time zone for calendar windows and date buckets. Defaults to UTC. Request timestamps remain UTC. |
| `before_source` | `query` | `string` | — |
| `before_entity_id` | `query` | `string` | — |
| `days` | `query` | `integer` | default: `30` · range: `1…365` |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Earnings transaction records

| Field | Type | Description |
|---|---|---|
| `transactions` * | `object`[] | Earning transaction records |
| `transactions[].timestamp` * | `string` | Request timestamp in UTC (YYYY-MM-DD HH:mm:ss format) |
| `transactions[].cursor_event_id` * | `string` | Stable event id |
| `transactions[].cursor_source` * | `string` | Earning source used for pagination |
| `transactions[].cursor_entity_id` * | `string` | Earning entity id used for pagination |
| `transactions[].entity_name` * | `string` | Earning entity display name |
| `transactions[].model` * | `any` | Model used for generation |
| `transactions[].meter_source` * | `any` | Billing source: 'tier' = tier balance, 'pack' = paid balance |
| `transactions[].pollen_earned` * | `number` | Developer credit earned |
| `count` * | `number` | Number of records returned |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/earnings/transactions?limit=100&before=2026-01-01T00%3A00%3A00Z" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `GET` `/account/earnings` — Get Developer Earnings

Returns developer earnings in one response: per-(date, entity) buckets and per-entity rollups for apps using Pollinations Pay and for community models. Rows include `requests`, `baseline_price`, reward basis `cost_usd`, and `reward_rate`. Use `days` for rolling windows or `granularity` and `period` for exact day/week/month periods. API keys require the read-only `account:usage` permission.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `format` | `query` | `"json"` \| `"csv"` | default: `"json"` |
| `days` | `query` | `integer` | default: `90` · range: `1…365` |
| `granularity` | `query` | `"day"` \| `"week"` \| `"month"` | — |
| `period` | `query` | `string` | — |
| `timezone` | `query` | `string` | IANA time zone for calendar windows and date buckets. Defaults to UTC. Request timestamps remain UTC. |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Earnings buckets and additive totals

| Field | Type | Description |
|---|---|---|
| `daily` * | `object`[] | Per-(date, earning entity) buckets for the period |
| `daily[].date` * | `string` | Date bucket in the requested timezone: YYYY-MM-DD, or the hour YYYY-MM-DD HH:00:00 when `granularity=day`; empty string on rollup rows |
| `daily[].entity_id` * | `string` | Earning entity ID (App Key or community model) |
| `daily[].entity_name` * | `string` | Earning entity display name |
| `daily[].source` * | `"byop_markup"` \| `"community_model"` | Reward source, such as byop_markup or community_model |
| `daily[].requests` * | `number` | Number of billed requests |
| `daily[].paid_requests` * | `number` | Billed requests paid from paid balance |
| `daily[].tier_requests` * | `number` | Billed requests paid from tier balance |
| `daily[].baseline_price` * | `number` | Model cost before markup (sum over the bucket) |
| `daily[].pollen_earned` * | `number` | Developer credit earned over the bucket |
| `daily[].paid_earned` * | `number` | Developer credit earned from paid-balance spend |
| `daily[].tier_earned` * | `number` | Developer credit earned from Quest balance spend |
| `daily[].cost_usd` * | `number` | Reward basis total for the bucket. App earnings use the charge to the user. Community model earnings use the model price. |
| `daily[].reward_rate` * | `number` | Average reward or markup rate applied |
| `perEntity` * | `object`[] | Per-earning-entity rollups for the period |
| `perEntity[].date` * | `string` | Date bucket in the requested timezone: YYYY-MM-DD, or the hour YYYY-MM-DD HH:00:00 when `granularity=day`; empty string on rollup rows |
| `perEntity[].entity_id` * | `string` | Earning entity ID (App Key or community model) |
| `perEntity[].entity_name` * | `string` | Earning entity display name |
| `perEntity[].source` * | `"byop_markup"` \| `"community_model"` | Reward source, such as byop_markup or community_model |
| `perEntity[].requests` * | `number` | Number of billed requests |
| `perEntity[].paid_requests` * | `number` | Billed requests paid from paid balance |
| `perEntity[].tier_requests` * | `number` | Billed requests paid from tier balance |
| `perEntity[].baseline_price` * | `number` | Model cost before markup (sum over the bucket) |
| `perEntity[].pollen_earned` * | `number` | Developer credit earned over the bucket |
| `perEntity[].paid_earned` * | `number` | Developer credit earned from paid-balance spend |
| `perEntity[].tier_earned` * | `number` | Developer credit earned from Quest balance spend |
| `perEntity[].cost_usd` * | `number` | Reward basis total for the bucket. App earnings use the charge to the user. Community model earnings use the model price. |
| `perEntity[].reward_rate` * | `number` | Average reward or markup rate applied |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/earnings?format=json&days=90" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

```json
{
  "daily": [
    {
      "date": "string",
      "entity_id": "string",
      "entity_name": "string",
      "source": "byop_markup"
    }
  ],
  "perEntity": [
    {
      "date": "string",
      "entity_id": "string",
      "entity_name": "string",
      "source": "byop_markup"
    }
  ]
}
```

---

#### `GET` `/account/keys` — List API Keys

List all API keys for the current user. Requires `account:keys` permission when using API keys. Secret key values are never returned.

📤 **Response** · `200` — List of API keys

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/keys" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `POST` `/account/keys` — Create API Key

Create a new API key. Each account can create one key every 10 seconds across clients. To create an app key, use `type: "publishable"` with `redirectUris`. Publishable app keys default developer earnings off; send `earningsEnabled: true` to opt in. Requires `account:keys` permission when using API keys. The full key value is returned only once in the response. Child keys get the `keys` account permission only when `accountPermissions` requests it. A key created with an API key stays within the account permissions, models and expiry of that key, and inherits its models and expiry when they are omitted. If the calling key has a budget, the new key needs a `pollenBudget`, which is deducted from the budget of the calling key.

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `name` * | `string` | Name for the API key · length: `1…253` |
| `type` | `"secret"` \| `"publishable"` | Key type: secret (sk_) or publishable app key (pk_). Use publishable to create an app key. · default: `"secret"` |
| `expiresIn` | `integer` | Expiry in seconds from now |
| `allowedModels` | `string`[] \| `null` | Models this key can use. A category (text, image, video, audio, 3d, embedding, realtime, decision, safety) allows every model in it, including models added later; a model ID or alias from /models allows only that model and is stored as its canonical ID. null = all models |
| `pollenBudget` | `number` \| `null` | Remaining key budget in US dollars. A request’s estimate must fit the budget to start. Its final charge can exceed the budget. Secret keys use null for unlimited. Publishable keys accept null, omission, or 0 and always use 0. |
| `questPollenOnly` | `boolean` | Use only the Quest balance. It must cover the request estimate, and paid-only models are unavailable. Keys created by a Quest-balance-only key inherit this restriction. |
| `accountPermissions` | `"profile"` \| `"usage"` \| `"keys"` \| `"machines"`[] \| `null` | Account permissions (e.g. ["usage"]). Include "keys" to let the new key create keys too, and "machines" to let it run hosted sandboxes. |
| `redirectUris` | `string`[] | Allowed OAuth redirect URIs for publishable app keys. Required for OAuth app flows. Must be https:// except http:// loopback URIs for local apps. Matching pins scheme, host, port, and path; one trailing slash is ignored. If the registered URI has no query, incoming query params are allowed; if it has a query, the query must match exactly. Loopback ports are matched port-agnostically. |
| `earningsEnabled` | `boolean` | Enable developer earnings for publishable app keys. Defaults to false; send true to opt in. |
| `description` | `string` | Note shown with the key |
| `consent` | `object` | Set by the consent screen when a user authorizes an app: binds the key to the app's publishable key and verifies the redirect URI or device code against it. |
| `consent.requestedClientId` | `string` | — |
| `consent.redirectUri` | `string` | — |
| `consent.redirectOrigin` | `string` | — |
| `consent.deviceUserCode` | `string` | — |

<sub>`*` = required field</sub>

📤 **Response** · `200` — Created API key with full secret

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/account/keys" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"my-app-backend","type":"secret","allowedModels":["openai/gpt-5.4-nano","black-forest-labs/flux.1-schnell"],"pollenBudget":100}'
```

---

#### `PATCH` `/account/keys/{id}` — Update API Key

Update an API key's name, model access, budget, account permissions, expiry, description, or app settings. Omitted fields are unchanged. Requires `account:keys` permission when using API keys. An API key can't update itself, can only edit keys that are within its own account permissions, models, expiry and budget and stay within them, and can't change an app key's `redirectUris`. Raising a budget deducts the increase from a budgeted API key's own budget; extending or removing an expiry deducts the entire resulting budget instead.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `allowedModels` | `string`[] \| `null` | Models this key can use. A category (text, image, video, audio, 3d, embedding, realtime, decision, safety) allows every model in it, including models added later; a model ID or alias from /models allows only that model and is stored as its canonical ID. null = all models |
| `pollenBudget` | `number` \| `null` | Remaining key budget in US dollars. A request’s estimate must fit the budget to start. Its final charge can exceed the budget. Secret keys use null for unlimited. Publishable keys accept null, omission, or 0 and always use 0. |
| `questPollenOnly` | `boolean` | Use only the Quest balance. It must cover the request estimate, and paid-only models are unavailable. Keys created by a Quest-balance-only key inherit this restriction. |
| `accountPermissions` | `"profile"` \| `"usage"` \| `"keys"` \| `"machines"`[] \| `null` | Account permissions (e.g. ["usage"]). Include "keys" to let the new key create keys too, and "machines" to let it run hosted sandboxes. |
| `redirectUris` | `string`[] | Allowed OAuth redirect URIs for publishable app keys. Required for OAuth app flows. Must be https:// except http:// loopback URIs for local apps. Matching pins scheme, host, port, and path; one trailing slash is ignored. If the registered URI has no query, incoming query params are allowed; if it has a query, the query must match exactly. Loopback ports are matched port-agnostically. |
| `earningsEnabled` | `boolean` | Enable developer earnings for publishable app keys. Defaults to false; send true to opt in. |
| `description` | `string` | Note shown with the key |
| `name` | `string` | Name for the API key · length: `1…253` |
| `expiresAt` | `string · date-time` \| `null` | Expiry as an ISO 8601 timestamp. null = never expires |

<sub>`*` = required field</sub>

📤 **Response** · `200` — Updated API key

💻 **Example**

```bash
curl -X PATCH "https://gen.pollinations.ai/account/keys/key_abc123" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"my-renamed-key"}'
```

---

#### `DELETE` `/account/keys/{id}` — Revoke API Key

Delete/revoke an API key. Requires `account:keys` permission when using API keys. An API key can't revoke itself, and can only revoke keys within its own account permissions, models, expiry and budget.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` — Key revoked

💻 **Example**

```bash
curl -X DELETE "https://gen.pollinations.ai/account/keys/key_abc123" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `POST` `/account/polli/harness-on` — postAccountPolliHarnessOn

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `harness` * | `string` | — |

<sub>`*` = required field</sub>

📤 **Response** · `200` — OK

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/account/polli/harness-on" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"harness":"opencode"}'
```

---

#### `POST` `/account/keys/{id}/rotate` — Rotate API Key

Replace a secret key's value with a new one. The key keeps its ID, name, model access, budget, account permissions, expiry and usage history. The previous value stops working within a few seconds. Agent run tokens (`ag_`) issued with the previous value keep working until they expire, at most 30 minutes later. The new value is returned only once. Requires `account:keys` permission when using API keys, and an API key can only rotate itself.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` — Rotated API key with its new value

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/account/keys/key_abc123/rotate" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `GET` `/account/key` — Get API Key Info

Returns information about the API key used in the request: validity, expiry, permissions, and remaining budget. Useful for validating keys without making generation requests.

📤 **Response** · `200` · `application/json` — API key status and information

| Field | Type | Description |
|---|---|---|
| `id` * | `string` | Opaque ID for editing this key in the owner’s account |
| `valid` * | `boolean` | Whether the API key is valid and active |
| `type` * | `"secret"` | Always secret: App Keys (pk_) identify apps and can't authenticate |
| `name` * | `any` | Display name of the API key |
| `expiresAt` * | `any` | Expiry timestamp in ISO 8601 format, null if never expires |
| `expiresIn` * | `any` | Seconds until expiry, null if never expires |
| `permissions` * | `object` | API key permissions |
| `permissions.models` * | `string`[] \| `null` | Model categories (text, image, video, audio, 3d, embedding, realtime, decision, safety) and model IDs this key can use, null = all models allowed |
| `permissions.account` * | `string`[] \| `null` | List of account permissions, null = no account access |
| `pollenBudget` * | `any` | Remaining budget for this key in US dollars, null = unlimited (uses user balance) |
| `questPollenOnly` * | `boolean` | Whether this key spends only the Quest balance, never the paid balance |
| `userId` * | `any` | Stable id of the user that owns this key — server-attested. Null for x402 prepaid keys. |
| `byopApp` * | `object` \| `null` | Server-attested app attribution for user-authorized keys. Null when the key has no associated App Key. |
| `signInApp` * | `any` | The app this key acts for: its App Key ID, the web host of an app signed in without one, or "@device" for a sign-in with neither. Keys a key creates inherit it. Null for the account owner's own keys. |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/key" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

```json
{
  "valid": true,
  "type": "secret",
  "name": "my-bot",
  "expiresAt": null,
  "expiresIn": null,
  "permissions": {
    "models": null,
    "account": [
      "usage"
    ]
  },
  "pollenBudget": null
}
```

---

#### `GET` `/account/key/usage` — Get API Key Usage

Returns usage history for the API key used in the request. No scope required — a key can always read its own usage. Use `before` with `before_event_id` for stable cursor-based pagination. For account-wide usage across all keys, use `/account/usage` with `account:usage`.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `format` | `query` | `"json"` \| `"csv"` | default: `"json"` |
| `limit` | `query` | `integer` | default: `100` · range: `1…50000` |
| `before` | `query` | `string` \| `string · date-time` | — |
| `before_event_id` | `query` | `string` | — |
| `days` | `query` | `integer` | default: `30` · range: `1…90` |
| `granularity` | `query` | `"day"` \| `"week"` \| `"month"` | — |
| `period` | `query` | `string` | — |
| `timezone` | `query` | `string` | IANA time zone for calendar windows and date buckets. Defaults to UTC. Request timestamps remain UTC. |
| `api_key_ids` | `query` | `string` | — |
| `models` | `query` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `application/json` — Usage records for this key

| Field | Type | Description |
|---|---|---|
| `usage` * | `object`[] | Array of usage records |
| `usage[].warning` | `"reasoning_exhausted"` \| `null` | The model used reasoning tokens and reached the output limit before answering. Raising the limit can cost more. For simpler tasks, set reasoning_effort to "none" where supported to save tokens, at a possible cost to accuracy. |
| `usage[].timestamp` * | `string` | Request timestamp in UTC (YYYY-MM-DD HH:mm:ss format) |
| `usage[].cursor_event_id` * | `string` | Event id used with `before_event_id` for stable pagination |
| `usage[].type` * | `string` | Request type (e.g., 'generate.image', 'generate.text') |
| `usage[].model` * | `any` | Model used for generation |
| `usage[].api_key_id` * | `any` | API key id used for generation |
| `usage[].api_key` * | `any` | API key display name |
| `usage[].api_key_type` * | `any` | Type of API key ('secret', 'publishable') |
| `usage[].meter_source` * | `any` | Billing source: 'tier' = Quest balance, 'pack' = paid balance |
| `usage[].input_text_tokens` * | `number` | Number of input text tokens |
| `usage[].input_cached_tokens` * | `number` | Number of input tokens read from the prompt cache |
| `usage[].input_cache_write_tokens` * | `number` | Number of input tokens written to the prompt cache (billed at the cache-write rate) |
| `usage[].input_audio_tokens` * | `number` | Number of input audio tokens |
| `usage[].input_audio_seconds` * | `number` | Duration of input audio in seconds (for transcription/STT) |
| `usage[].input_image_tokens` * | `number` | Input image usage quantity (provider-specific tokens, images, or megapixels) |
| `usage[].output_text_tokens` * | `number` | Number of output text tokens |
| `usage[].output_reasoning_tokens` * | `number` | Number of reasoning tokens (for models with chain-of-thought) |
| `usage[].output_audio_tokens` * | `number` | Number of output audio tokens |
| `usage[].output_audio_seconds` * | `number` | Duration of output audio in seconds (for TTS/music generation) |
| `usage[].output_image_tokens` * | `number` | Output image usage quantity (provider-specific tokens, images, or megapixels) |
| `usage[].output_video_seconds` * | `number` | Duration of output video in seconds |
| `usage[].cost_usd` * | `number` | Cost in USD for this request |
| `usage[].response_time_ms` * | `any` | Response time in milliseconds |
| `usage[].input_video_tokens` * | `integer` | Provider-reported video input tokens. Zero when unavailable, including for older records. |
| `count` * | `number` | Number of records returned |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/account/key/usage?format=json&limit=100" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

### x402 Prepaid Keys

Buy a prepaid API key with USDC on Base, without creating a Pollinations account. Choose any amount from $0.01 to $10,000 in cents; the key gets a budget of the same amount.

1. `GET https://enter.pollinations.ai/api/x402/keys/0.50` requests a $0.50 key. `POST` works too. The first response is `402` with payment terms in `PAYMENT-REQUIRED`.
2. Use an x402-capable wallet or client to sign those terms, then retry the same request with `PAYMENT-SIGNATURE`. The response contains the secret `key` and its budget in `pollen`, in US dollars.
3. Send `Authorization: Bearer <key>` to `gen.pollinations.ai` text, image, audio and video generation endpoints. Check the key's remaining budget at `GET https://gen.pollinations.ai/account/balance`.

Prepaid keys share one holding account, so they can only generate. Media uploads (`media.pollinations.ai`), MCP servers, Realtime sessions and account features answer `403`; sign in at https://enter.pollinations.ai and create a key there to use them. A spent key's `402` links buying a new one.

Each payment creates a new key. Keep it secret. `GET https://enter.pollinations.ai/api/x402/keys` lists preset amounts; you can also put your own amount in the URL.

#### `GET` `/api/x402/keys` — Choose an x402 prepaid API key amount

Buy a new secret API key without a Pollinations login. GET or POST to /api/x402/keys/0.50 for a $0.50 key, or use one of the existing pack URLs below. Choose any amount from $0.01 to $10,000 in cents.

📤 **Response** · `200` — The URL template for any amount, and the fixed packs

💻 **Example**

```bash
curl "https://enter.pollinations.ai/api/x402/keys"
```

---

#### `GET` `/api/x402/keys/{packKey}` — Buy a prepaid API key with x402

GET or POST to /api/x402/keys/{amountUsd} to pay that amount in USDC and receive a new secret API key with that budget. Existing pack keys also work. Returns 402 with exact payment terms; retry with PAYMENT-SIGNATURE. Each payment returns its key once; any later request with it gets 409.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `packKey` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` — Prepaid API key

💻 **Example**

```bash
curl "https://enter.pollinations.ai/api/x402/keys/0.50"
```

---

#### `POST` `/api/x402/keys/{packKey}` — Buy a prepaid API key with x402

GET or POST to /api/x402/keys/{amountUsd} to pay that amount in USDC and receive a new secret API key with that budget. Existing pack keys also work. Returns 402 with exact payment terms; retry with PAYMENT-SIGNATURE. Each payment returns its key once; any later request with it gets 409.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `packKey` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` — Prepaid API key

💻 **Example**

```bash
curl -X POST "https://enter.pollinations.ai/api/x402/keys/0.50"
```

### Quests

Public quest catalog and available rewards.

#### `GET` `/quests/catalog` — Get Quest Catalog

Returns product quests and GitHub issue quest instances in one list.

📤 **Response** · `200` · `application/json` — Quest catalog

| Field | Type | Description |
|---|---|---|
| `quests` * | `object`[] | — |
| `quests[].id` * | `string` | — |
| `quests[].title` * | `string` | — |
| `quests[].description` * | `string` | — |
| `quests[].category` * | `"setup"` \| `"grow"` \| `"contribute"` \| `"community"` | — |
| `quests[].state` * | `"available"` \| `"completed"` \| `"coming_soon"` | — |
| `quests[].rewardAmount` * | `number` | — |
| `quests[].balanceBucket` * | `"tier"` \| `"pack"` | — |
| `quests[].goal` | `object` | — |
| `quests[].repeatable` | `boolean` | — |
| `quests[].url` * | `any` | — |

<sub>`*` = required field</sub>

💻 **Example**

```bash
curl "https://gen.pollinations.ai/quests/catalog"
```

### Jobs

Long image, video, audio and 3D generations don't need to hold a connection open. Add `Prefer: respond-async` to a normal media request: an uncached request returns `202 Accepted` right away with a job `id`, a `Location` header and `Retry-After: 5`.

```bash
api=https://gen.pollinations.ai
auth="Authorization: Bearer $POLLINATIONS_KEY"
code=$(curl -sS -o boat.mp4 -w '%{http_code}' -H "$auth" -H "Prefer: respond-async" \
  "$api/video/a%20paper%20boat%20on%20a%20river?model=google/veo-3.1-fast")
if [ "$code" = 202 ]; then # 200 means a cached video was saved directly
  job=$(jq -r '.id' boat.mp4)
  while [ "$(curl -fsS "$api/v1/jobs/$job" -H "$auth" | jq -r '.status')" = pending ]; do
    sleep 5
  done
  curl -fsS "$api/v1/jobs/$job/result" -H "$auth" -o boat.mp4 || rm boat.mp4
elif [ "$code" != 200 ]; then # an error such as 402: print it instead of saving it
  cat boat.mp4 >&2; rm boat.mp4
fi
```

- Poll `GET /v1/jobs/{id}` until `status` is `succeeded` or `failed`, then download from `result_url`. The result endpoint returns 409 while the job is pending or failed.
- Only accounts that submitted the job can read it. Anyone else gets 404, as do unknown ids and expired results.
- Identical requests made with the same API key join one generation and one generation charge, and polling never charges. Each submission may still pay its own safety fee. Another key runs and pays for its own generation, unless the result is already cached. Resubmitting after a failure, or after the cached file has expired, starts and bills a new generation.
- An already cached result may come back directly as HTTP 200, without a job id.
- Job records expire 24 hours after completion; media files keep their normal cache lifetime.
- Works on routes that store a media file: `/image`, `/video`, `/3d`, `/audio/{text}`, `/v1/images/*`, `/v1/audio/speech`, `/v1/audio/voice-changer`, `/v1/audio/voice-isolator` and `/alpha/audio/stem-separation`. Streaming and text requests ignore `Prefer` and stay synchronous.

#### `GET` `/v1/jobs/{id}` — Get Media Job Status

Submit an image, video, audio or 3D generation with `Prefer: respond-async`. An uncached request returns 202 with a job id and Location. Poll this endpoint (Retry-After: 5), then download the result. Identical requests made with the same API key share one upstream generation and one generation charge; each submission may pay its own safety fee. Only accounts that submitted that job can read it; the job record expires 24 hours after completion. A cached submit can return the media directly with HTTP 200.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` — pending, succeeded or failed job status

💻 **Example**

```bash
curl "https://gen.pollinations.ai/v1/jobs/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `GET` `/v1/jobs/{id}/result` — Download Media Job Result

Submit an image, video, audio or 3D generation with `Prefer: respond-async`. An uncached request returns 202 with a job id and Location. Poll this endpoint (Retry-After: 5), then download the result. Identical requests made with the same API key share one upstream generation and one generation charge; each submission may pay its own safety fee. Only accounts that submitted that job can read it; the job record expires 24 hours after completion. A cached submit can return the media directly with HTTP 200.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `id` * | `path` | `string` | — |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` — Generated image, video, audio or 3D file

📤 **Response** · `206` — The requested byte range of the file, so video and audio players can seek

💻 **Example**

```bash
curl "https://gen.pollinations.ai/v1/jobs/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08/result" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

### Safety

- **Protect a request.** Add `safe` to check the prompt before the model runs. Bedrock Guardrails can block the prompt or replace personal data.
- **Score text.** Call [`POST /v1/moderations`](https://gen.pollinations.ai/docs/tag/safety/POST/v1/moderations) to get safety scores without blocking anything. It uses Qwen3Guard by default. Set `"model": "guardrails"` to use Bedrock Guardrails instead.

Scoring requires paid balance. Bedrock Guardrails scores harmful content only, at $0.15 per million characters.

### Protect a request

Safety checks read a request's text before it reaches the model. Embedding requests, transcription prompts, realtime sessions and ElevenLabs `composition_plan` text aren't checked. Turn them on per request with `safe`, or require them on your model or agent. Callers can't turn off required checks. The model catalog lists them in `required_safety`, including those of configured fallbacks. For community models, checks run before text is sent to the provider or a fallback.

Checks read input text only. Generated images, video and audio are not inspected: `X-Safety-Applied` lists the checks requested for the input, not a review of the output. Checks can miss harmful content or flag harmless text. A prompt can pass `sexual` and still produce nudity, for example when it asks for an artistic framing. If your app must exclude all nudity, moderate the output too.

| Check | What it does | Price per million characters |
| --- | --- | --- |
| `privacy` | Replaces detected names, emails, phone numbers, addresses, IP addresses, ages, URLs and usernames with placeholders such as `{EMAIL}`. The request continues unless another check blocks it. | $0.10, shared with `secrets` |
| `secrets` | Blocks detected passwords, AWS and Pollinations keys, payment card details, PINs, and US bank account and routing numbers. | $0.10, shared with `privacy` |
| `sexual` | Blocks sexual content, including some non-explicit talk about sex. | $0.15, shared with `violence` |
| `violence` | Blocks threats, glorified harm, hate and insults. Can also catch fictional violence. | $0.15, shared with `sexual` |
| `shield` | Blocks jailbreaks, prompt injection and requests for help with crime, harm or fraud. | $0.15 |

Checks that share a price cost one charge for either or both.

**Who pays.** The caller pays the safety fee, on top of the model price, whether they turn the checks on or the publisher requires them, including a publisher calling their own model or agent. Publishers earn nothing from the fee. The fee applies even when a check blocks the prompt or the generation then fails. A fully reused check costs $0. Retries and cached generations may still pay a new safety fee. Checks required only by Pollinations.ai carry no fee. Activity lists the fee as `pollinations/prompt-safety`.

**How it's counted.** Per started 1,000 characters, over the latest 50,000 characters of text (up to 25 text parts) per request, so all five checks together cost at most $0.02 per request. You're never charged more than the listed rate. A check selected by both the caller and the publisher is charged once. When a request names several models, one scan covers the required checks of those your key may use. For agents, model calls made during the run have their own charges.

Use `safe` as a query parameter or JSON body field, or send the same value in the `Pollinations-Safe` header. Aliases: `true` = `privacy,secrets`, `nsfw` = `sexual,violence`. `false` or `0` adds no checks; required checks still run.

```bash
curl "https://gen.pollinations.ai/text/email%20me%20at%20a%40example.com?safe=privacy" \
  -H "Authorization: Bearer YOUR_API_KEY"

curl https://gen.pollinations.ai/v1/chat/completions \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Pollinations-Safe: privacy" \
  -d '{"model":"openai/gpt-5.4-nano","messages":[{"role":"user","content":"email me at a@example.com"}]}'
```

On media uploads, `safe=privacy` removes image metadata instead and is free: see [Media Storage](https://gen.pollinations.ai/docs/tag/media-storage).

Blocked requests return `400` with `error.code: "content_blocked"` and a message naming the triggered checks, such as `Request blocked by safety filter: secrets`; generation never started. The Messages API returns the same message as `400 invalid_request_error`. A model refusal is different: the model declines after generation starts, and it may be billed. Safety service failures return `503`: the safety check could not complete, and no safety fee applies. Check the `X-Safety-Applied`, `X-Safety-Redacted`, and `X-Safety-Status` headers.

#### `POST` `/v1/moderations` — Create Moderation

Classify a string or up to 32 strings in order. Text only. Paid credit is required. Each completed input is billed even if a later input fails.

The default `qwen-safety` flags Unsafe and Controversial verdicts. It reports violence, illicit, sexual and self-harm with binary scores (0 or 1) and bills by token.

`guardrails` checks up to 50,000 characters per input and bills each input in units of up to 1,000 characters. It maps hate, insults (harassment), sexual content, violence and misconduct (illicit) when assessed. Confidence scores are 0, 0.33, 0.66 or 1. Only detected or blocked categories set `flagged`. Prompt attacks are excluded.

Other categories have empty applied input types and zero scores. An input may be flagged without a matching category.

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `model` | `string` | default: `"qwen-safety"` |
| `input` * | `string` \| `string`[] | — |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `application/json` — Success

Returns [`CreateModerationResponse`](#createmoderationresponse).

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/v1/moderations" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"input":"Hello world"}'
```

```json
{
  "id": "string",
  "model": "string"
}
```

### 3D

Generate 3D models from text prompts and images via a simple GET request.
Returns glTF Binary in GLB format by default. Depending on the model, certain
models ignore text inputs. Any text prompt passed to the Trellis 2/Asset Harvester family will
be ignored; only the image URL is used.

https://gen.pollinations.ai/3d/no_prompt_for_trellis_needed?model=microsoft%2Ftrellis-2&resolution=low&key=YOUR_KEY_HERE&image=IMAGE_URL_HERE

**Available models:** inferenceport-ai/ip3d-v1.0, sandflow/dust-v1-9b, sandflow/sand3d-instant-v1, sandflow/sand3d-instant-v1:paid, sandflow/sand3d-object-v1, stability-ai/triposr, meshy/meshy-7.5, tripo3d/p2, microsoft/trellis-2, nvidia/asset-harvester, stability-ai/sf3d, hyper3d/rodin-2.5

The default model, `microsoft/trellis-2`, supports low, medium and high resolution.
All 3D models except the two free Sandflow options require a paid balance.
A Quest-only account receives HTTP 402 on Trellis 2.
Check `/3d/models` for current pricing and input requirements.

### IP3D v1.0

`inferenceport-ai/ip3d-v1.0` requires a text prompt and accepts up to four optional PNG or JPEG reference image URLs. It returns a textured GLB.
Set `resolution` to `low`, `high`, `medium`; `medium` is the default.
See `/3d/models` for tier prices and the per-reference-image charge.

### Sandflow

Each account can start one generation per minute and run one at a time on each free Sandflow model.
Across all Sandflow models, each account can start two generations per minute and run two at once.
Shared capacity may also return HTTP 429.

- `sandflow/dust-v1-9b` and `sandflow/sand3d-instant-v1` are free. A single reference image replaces the prompt.
- `sandflow/sand3d-instant-v1:paid` requires text and supports up to four reference images.
- `sandflow/sand3d-object-v1` accepts text or up to four images. Generation can take several minutes.

Both paid models charge the paid balance based on actual usage. Set `effort` to `low`, `high` or `max` in the GET query or POST body. Instant defaults to `low` and Object to `high`.

```http
GET /3d/desk%20lamp?model=sandflow%2Fdust-v1-9b
Authorization: Bearer YOUR_KEY_HERE
```

```http
POST /3d/desk%20lamp
Authorization: Bearer YOUR_KEY_HERE
Content-Type: application/json

{"model":"sandflow/sand3d-object-v1","effort":"low"}
```

### NVIDIA Asset Harvester

`nvidia/asset-harvester` generates 3D Gaussian Splat
models in PLY format. Unlike other 3D models that return GLB, Asset Harvester
returns raw PLY binary suitable for real-time rendering in Gaussian Splat
viewers (e.g. SuperSplat, Three.js with Gaussian PLY loader).

#### `GET` `/3d/{prompt}` — Generate 3D Model

Generate a 3D model from a text prompt or reference image(s). Returns GLB by default. `nvidia/asset-harvester` returns PLY.

**Available models:** `inferenceport-ai/ip3d-v1.0`, `sandflow/dust-v1-9b`, `sandflow/sand3d-instant-v1`, `sandflow/sand3d-instant-v1:paid`, `sandflow/sand3d-object-v1`, `stability-ai/triposr`, `meshy/meshy-7.5`, `tripo3d/p2`, `microsoft/trellis-2`, `microsoft/trellis-2:fal`, `nvidia/asset-harvester`, `stability-ai/sf3d`, `hyper3d/rodin-2.5`. `microsoft/trellis-2` is the default.

Pass reference image URL(s) via the `image` parameter for image-to-3D models (`microsoft/trellis-2`, `nvidia/asset-harvester`). Separate multiple URLs with `|` or `,`. Models declaring both input modalities can use a prompt and reference images; check the model catalog for limits.

Browse all available models and their input requirements at [`/3d/models`](https://gen.pollinations.ai/3d/models).

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `prompt` * | `path` | `string` | Text description of the 3D model to generate (required for text-to-3D models such as Hyper3D Rodin; ignored by image-only models such as Trellis 2) |
| `model` | `query` | `string` | Model to use. See /3d/models for the full list and per-model input requirements. · default: `"microsoft/trellis-2"` |
| `effort` | `query` | `"low"` \| `"high"` \| `"max"` | Paid Sandflow generation effort. Defaults to low for Instant and high for Object. Higher effort may increase cost and duration. |
| `resolution` | `query` | `"low"` \| `"medium"` \| `"high"` | Output resolution tier. See /3d/models for supported values and the default (first listed resolution). Trellis 2 defaults to low. |
| `image` | `query` | `string` | Reference image URL(s) for image-to-3D generation. Separate multiple URLs with `\|` or `,`. Required for image-only models (e.g. `microsoft/trellis-2`, `nvidia/asset-harvester`). |
| `seed` | `query` | `integer` | Seed for varied generations. Passed through to models that support it; otherwise only affects the media-cache key, so a new seed forces a fresh generation for the same prompt/image. |
| `safe` | `query` | `any` | Safety features: comma-separated list of privacy, secrets, sexual, violence, shield, true, nsfw. true enables privacy,secrets; nsfw enables sexual,violence. Also accepted in the Pollinations-Safe header. Omitting safe, or sending false or the string "0", adds no optional checks; checks a model or agent requires still apply. Enabled checks add a safety fee, paid by the caller. |

<sub>`*` = required parameter</sub>

📤 **Response** · `200` · `model/gltf-binary` — Success - Returns the generated 3D model

💻 **Example**

```bash
curl "https://gen.pollinations.ai/3d/a%20low-poly%20treasure%20chest?model=microsoft%2Ftrellis-2&effort=low" \
  -H "Authorization: Bearer $POLLINATIONS_KEY"
```

---

#### `POST` `/3d/{prompt}` — Generate 3D Model With JSON

Generate a 3D model from a text prompt or reference image using JSON parameters. Select a model-specific resolution tier from /3d/models; higher tiers and reference images may have additional costs. `nvidia/asset-harvester` returns PLY.

⚙️ **Parameters**

| Param | In | Type | Description |
|---|---|---|---|
| `prompt` * | `path` | `string` | Text description of the 3D model to generate (required for text-to-3D models; ignored by image-only models) |
| `key` | `query` | `string` | Secret key (alternative to Authorization header) |
| `safe` | `query` | `any` | Safety features: comma-separated list of privacy, secrets, sexual, violence, shield, true, nsfw. true enables privacy,secrets; nsfw enables sexual,violence. Also accepted in the Pollinations-Safe header. Omitting safe, or sending false or the string "0", adds no optional checks; checks a model or agent requires still apply. Enabled checks add a safety fee, paid by the caller. |

<sub>`*` = required parameter</sub>

📥 **Request body** · `application/json`

| Field | Type | Description |
|---|---|---|
| `model` | enum (19) — `"inferenceport-ai/ip3d-v1.0"`, `"sandflow/dust-v1-9b"`, `"sandflow/sand3d-instant-v1"`, … | Model to use for 3D generation. See /3d/models for the full list and per-model input requirements. · default: `"microsoft/trellis-2"` |
| `image` | `string` \| `string`[] | Reference image URL or array of URLs for image-to-3D generation, optionally guided by the path prompt on supported models. A string is treated as one complete URL. |
| `effort` | `"low"` \| `"high"` \| `"max"` | Paid Sandflow generation effort. Defaults to low for Instant and high for Object. Higher effort may increase cost and duration. |
| `resolution` | `"low"` \| `"medium"` \| `"high"` | Output resolution tier. See /3d/models for supported values and the default (first listed resolution). Trellis 2 defaults to low. |
| `seed` | `integer` | Seed for varied generations. Passed to models that support it. |

<sub>`*` = required field</sub>

📤 **Response** · `200` · `model/gltf-binary` — Success - Returns the generated 3D model

💻 **Example**

```bash
curl -X POST "https://gen.pollinations.ai/3d/a%20low-poly%20treasure%20chest" \
  -H "Authorization: Bearer $POLLINATIONS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"hyper3d/rodin-2.5"}'
```

## ⚠️ Error Responses

Pollinations HTTP errors usually use this envelope. A refused realtime WebSocket upgrade can carry the provider's HTTP status and body.

```json
{
  "status": 400,
  "success": false,
  "error": {
    "code": "BAD_REQUEST",
    "message": "Description of what went wrong",
    "timestamp": "2026-01-01T00:00:00.000Z",
    "details": { "name": "ValidationError" },
    "requestId": "req_abc123"
  }
}
```

| Status | Code | Description |
|---|---|---|
| `400` | `BAD_REQUEST` | Invalid input. `details` includes `formErrors` and `fieldErrors` for validation failures. |
| `400` | `invalid_image_url` | A supplied image URL is malformed, not HTTP(S), points at a private or credentialed host, or redirects. Provide a direct public image URL. |
| `400` | `failed_to_download_image` | A supplied image URL could not be downloaded — host unreachable, DNS failure, a non-2xx response from the image host, or a body that ended mid-read. The host's status is reported in `details.upstreamStatus`. |
| `400` | `image_too_large` | A supplied image exceeds the per-image size cap, or the request exceeds the per-request image size or count cap. |
| `400` | `unsupported_image_media_type` | A supplied image declares no media type and could not be recognized from its content. A declared media type is forwarded to the provider as-is, so whether a given format is usable is answered by the provider, not here. |
| `400` | `content_blocked` | The input safety check blocked the request before generation — enabled via `safe` / the `Pollinations-Safe` header, or required by the model (`required_safety`). `message` names the triggered categories, e.g. `Request blocked by safety filter: sexual`. Change the input rather than retrying it. |
| `401` | `UNAUTHORIZED` | Missing or invalid API key. Provide via `Authorization: Bearer <key>` header or `?key=<key>` query param. |
| `402` | `KEY_BUDGET_EXHAUSTED` | Increase the key budget or wait for a pending reservation to settle. |
| `402` | `INSUFFICIENT_BALANCE` | One eligible balance must cover the estimate. Paid-only models require paid balance. |
| `402` | `QUEST_POLLEN_ONLY` | Allow this key to use paid balance, or earn Quest balance if the model accepts it. |
| `402` | `QUEST_POLLEN_RESTRICTED` | Unlock the Quest balance with a first purchase, or contact support. |
| `402` | `PAYMENT_REQUIRED` | Other payment requirement. Read `error.message` for details. |
| `403` | `FORBIDDEN` | Access denied — insufficient permissions or paid-model access for this model. |
| `404` | `NOT_FOUND` | Resource not found. |
| `405` | `METHOD_NOT_ALLOWED` | HTTP method not supported on this route. |
| `409` | `CONFLICT` | Request conflicts with current resource state (e.g. duplicate key name). |
| `422` | `UNPROCESSABLE_ENTITY` | Request was well-formed but semantically invalid — typically a model rejection or unsupported parameter combination. |
| `422` | `content_policy_violation` | Prompt, input, or generated content was blocked by content moderation. Adjust the input and retry. |
| `429` | `RATE_LIMITED` | Too many requests. Slow down. |
| `500` | `INTERNAL_ERROR` | Server error. We're on it. |
| `502` | `BAD_GATEWAY` | Upstream provider returned an unexpected error (auth, billing). |
| `503` | `SERVICE_UNAVAILABLE` | Temporarily unavailable — usually the safety/balance check service is degraded. Retry with backoff. |

## 🧩 Schemas

Reusable request/response objects referenced from the endpoints above.

### `CacheControl`

Marks the end of a static prompt prefix to cache (Gemini, Claude, and Nova models). Place on the final content block of the prefix; repeat requests bill the cached prefix at ~10% of the input rate. See Text Generation → Prompt caching.

| Field | Type | Description |
|---|---|---|
| `type` * | `"ephemeral"` | — |

<sub>`*` = required field</sub>

### `CompletionUsage`

| Field | Type | Description |
|---|---|---|
| `cached_input_tokens` | `integer` \| `null` | — |
| `cache_creation_input_tokens` | `integer` \| `null` | — |
| `cache_read_input_tokens` | `integer` \| `null` | — |
| `completion_tokens` * | `integer` | — |
| `completion_tokens_details` | `object` \| `null` | — |
| `prompt_tokens` * | `integer` | — |
| `prompt_tokens_details` | `object` \| `null` | — |
| `reasoning_tokens` | `integer` \| `null` | — |
| `total_tokens` * | `integer` | — |

<sub>`*` = required field</sub>

### `ContentFilterResult`

| Field | Type | Description |
|---|---|---|
| `hate` | `object` | — |
| `hate.filtered` * | `boolean` | — |
| `hate.severity` * | [`ContentFilterSeverity`](#contentfilterseverity) | — |
| `self_harm` | `object` | — |
| `self_harm.filtered` * | `boolean` | — |
| `self_harm.severity` * | [`ContentFilterSeverity`](#contentfilterseverity) | — |
| `sexual` | `object` | — |
| `sexual.filtered` * | `boolean` | — |
| `sexual.severity` * | [`ContentFilterSeverity`](#contentfilterseverity) | — |
| `violence` | `object` | — |
| `violence.filtered` * | `boolean` | — |
| `violence.severity` * | [`ContentFilterSeverity`](#contentfilterseverity) | — |
| `jailbreak` | `object` | — |
| `jailbreak.filtered` * | `boolean` | — |
| `jailbreak.detected` * | `boolean` | — |
| `protected_material_text` | `object` | — |
| `protected_material_text.filtered` * | `boolean` | — |
| `protected_material_text.detected` * | `boolean` | — |
| `protected_material_code` | `object` | — |
| `protected_material_code.filtered` * | `boolean` | — |
| `protected_material_code.detected` * | `boolean` | — |

<sub>`*` = required field</sub>

### `ContentFilterSeverity`

**Type:** `"safe"` \| `"low"` \| `"medium"` \| `"high"`

### `CreateEmbeddingRequest`

| Field | Type | Description |
|---|---|---|
| `model` | `string` | Embedding model to use · default: `"openai/text-embedding-3-small"` |
| `input` * | `string` \| `string`[] \| `object` \| `object`[] | Input text or content parts to embed. Supports strings, arrays of strings (max 32 inputs), or multimodal content parts (text, image_url, input_audio, video_url). Gemini supports every listed modality; Cohere Embed 4 and Embed 5 Fast and Pro support text and one image per input. |
| `dimensions` | `integer` | Output embedding dimensions (128-4096). Model-specific limits apply; Cohere Embed 4 supports 256, 512, 1024, or 1536; Embed 5 Fast and Pro support 256, 512, 768, 1024, 1536, or 2048. · range: `128…4096` |
| `task_type` | enum (8) — `"SEMANTIC_SIMILARITY"`, `"CLASSIFICATION"`, `"CLUSTERING"`, … | Gemini text-specific task hint, converted to the model's recommended prompt instruction |
| `input_type` | `"query"` \| `"document"` | Cohere-specific input role for retrieval. Use document when indexing and query when searching. |
| `encoding_format` | `"float"` \| `"base64"` | Output encoding for the embedding vector. `base64` packs Float32 little-endian like OpenAI. · default: `"float"` |

<sub>`*` = required field</sub>

### `CreateEmbeddingResponse`

| Field | Type | Description |
|---|---|---|
| `object` * | `"list"` | — |
| `data` * | `object`[] | — |
| `data[].object` * | `"embedding"` | — |
| `data[].embedding` * | `number`[] \| `string` | Embedding vector: an array of floats, or base64-encoded Float32 (little-endian) when `encoding_format=base64`. |
| `data[].index` * | `integer` | Index of the embedding in the list |
| `model` * | `string` | — |
| `usage` * | `object` | — |
| `usage.prompt_tokens` * | `integer` | — |
| `usage.total_tokens` * | `integer` | — |

<sub>`*` = required field</sub>

### `CreateImageRequest`

| Field | Type | Description |
|---|---|---|
| `prompt` * | `string` | A text description of the desired image(s) · length: `1…32000` |
| `model` | `string` | The model to use for image generation · default: `"black-forest-labs/flux.1-schnell"` |
| `n` | `integer` | Number of images to generate (currently max 1) · default: `1` · range: `1…1` |
| `size` | `string` | Image size as WIDTHxHEIGHT (e.g., 1024x1024, 512x512), or `auto` for the model default · default: `"1024x1024"` |
| `aspect_ratio` | enum (7) — `"16:9"`, `"9:16"`, `"1:1"`, … | Optional aspect ratio when size is omitted or defaulted. Supported by GPT Image 2.6 Flare and by Sunburst for GIF generation. |
| `quality` | enum (6) — `"standard"`, `"hd"`, `"low"`, … | Image quality. OpenAI 'standard'/'hd' mapped to Pollinations equivalents · default: `"medium"` |
| `output_format` | `"png"` \| `"webp"` \| `"gif"` | GIF generation is supported by GPT Image 2.6 Flare and Sunburst and requires frame_count and frame_duration_ms. WebP is supported by Flare. |
| `frame_count` | `integer` | range: `2…16` |
| `frame_duration_ms` | `integer` | range: `20…2000` |
| `background` | `"auto"` \| `"opaque"` \| `"transparent"` | — |
| `seed` | `integer` \| `null` | Seed for reproducible results. Identical requests return the cached result; -1 maps to a fixed seed, not a random one, so pass a new seed for a new result. |
| `response_format` | `"url"` \| `"b64_json"` | Return format. "url" returns a stored media.pollinations.ai URL, "b64_json" returns base64-encoded image data · default: `"b64_json"` |
| `user` | `string` | End-user identifier for abuse tracking |
| `image` | `string` \| `string`[] | Reference image URL(s) for image-to-image generation (Pollinations extension) |
| `reference_images` | `any` | — |
| `reference_videos` | `any` | — |
| `reference_audios` | `any` | — |
| `task_type` | `any` | — |
| `resolution` | enum (8) — `"1k"`, `"2k"`, `"360p"`, … | Output resolution for resolution-priced image and video models (Pollinations extension) |
| `safe` | `any` | Safety features: comma-separated list of privacy, secrets, sexual, violence, shield, true, nsfw. true enables privacy,secrets; nsfw enables sexual,violence. Also accepted in the Pollinations-Safe header. Omitting safe, or sending false or the string "0", adds no optional checks; checks a model or agent requires still apply. Enabled checks add a safety fee, paid by the caller. |

<sub>`*` = required field</sub>

### `CreateImageResponse`

| Field | Type | Description |
|---|---|---|
| `created` * | `integer` | — |
| `data` * | `object`[] | — |
| `data[].url` | `string` | — |
| `data[].b64_json` | `string` | — |
| `data[].media_type` | `string` | MIME type of the returned media, included in both URL and base64 responses. |
| `data[].revised_prompt` | `string` | — |
| `usage` * | `object` | — |
| `usage.input_tokens` * | `integer` | — |
| `usage.output_tokens` * | `integer` | — |
| `usage.total_tokens` * | `integer` | — |
| `usage.input_tokens_details` * | `object` | — |

<sub>`*` = required field</sub>

### `CreateMessageRequest`

| Field | Type | Description |
|---|---|---|
| `model` * | `string` | Pollinations text model. Models that support this endpoint list `/v1/messages` in `supported_endpoints`. |
| `max_tokens` * | `integer` | Maximum generated tokens, including reasoning for reasoning models. Grok models apply it to the visible answer only: their reasoning is billed on top and is set by thinking effort. An answer that reaches the limit returns stop_reason max_tokens, even with no text, and is billed from reported usage, including reasoning tokens. Increase the limit or reduce thinking effort. · min: `1` |
| `messages` * | `object`[] | — |
| `messages[].role` * | `"user"` \| `"assistant"` \| `"system"` | — |
| `messages[].content` * | `string` \| `object`[] | — |
| `system` | `string` \| `object`[] | — |
| `stream` | `boolean` | — |
| `stop_sequences` | `string`[] | Custom text sequences that stop generation (up to 4). |
| `temperature` | `number` | — |
| `top_p` | `number` | — |
| `safe` | `any` | Safety features: comma-separated list of privacy, secrets, sexual, violence, shield, true, nsfw. true enables privacy,secrets; nsfw enables sexual,violence. Also accepted in the Pollinations-Safe header. Omitting safe, or sending false or the string "0", adds no optional checks; checks a model or agent requires still apply. Enabled checks add a safety fee, paid by the caller. |
| `tools` | `object`[] | — |
| `tools[].type` | `string` | — |
| `tools[].name` * | `string` | — |
| `tools[].description` | `string` | — |
| `tools[].input_schema` | `object` | — |
| `tool_choice` | `object` | — |
| `tool_choice.type` * | `"auto"` \| `"any"` \| `"tool"` \| `"none"` | — |
| `tool_choice.name` | `string` | — |
| `tool_choice.disable_parallel_tool_use` | `boolean` | — |
| `thinking` | `object` | — |
| `thinking.type` * | `string` | — |
| `thinking.budget_tokens` | `integer` | min: `1024` |
| `output_config` | `object` | — |
| `output_config.effort` | `string` | — |

<sub>`*` = required field</sub>

### `CreateMessageResponse`

| Field | Type | Description |
|---|---|---|
| `id` * | `string` | — |
| `type` * | `"message"` | — |
| `role` * | `"assistant"` | — |
| `model` * | `string` | — |
| `content` * | `object`[] | — |
| `stop_reason` * | `any` | — |
| `stop_sequence` * | `any` | — |
| `usage` * | `object` | — |
| `usage.input_tokens` * | `integer` | — |
| `usage.output_tokens` * | `integer` | — |
| `usage.cache_read_input_tokens` * | `integer` | — |
| `usage.cache_creation_input_tokens` * | `integer` | — |

<sub>`*` = required field</sub>

### `CreateModerationRequest`

| Field | Type | Description |
|---|---|---|
| `model` | `string` | default: `"qwen-safety"` |
| `input` * | `string` \| `string`[] | — |

<sub>`*` = required field</sub>

### `CreateModerationResponse`

| Field | Type | Description |
|---|---|---|
| `id` * | `string` | — |
| `model` * | `string` | — |
| `results` * | `object`[] | — |
| `results[].flagged` * | `boolean` | — |
| `results[].categories` * | `object` | — |
| `results[].category_scores` * | `object` | — |
| `results[].category_applied_input_types` * | `object` | — |

<sub>`*` = required field</sub>

### `CreateResponseResponse`

| Field | Type | Description |
|---|---|---|
| `id` * | `string` | — |
| `object` * | `"response"` | — |
| `created_at` | `integer` | — |
| `model` * | `string` | — |
| `status` * | enum (6) — `"completed"`, `"failed"`, `"in_progress"`, … | — |
| `output` * | `object`[] | — |
| `output[].type` * | `string` | — |
| `usage` * | `object` \| `null` | — |

<sub>`*` = required field</sub>

### `ErrorDetails`

| Field | Type | Description |
|---|---|---|
| `name` * | `string` | — |
| `upstreamStatus` | `integer` | — |
| `upstreamHost` | `string` | — |
| `upstreamBody` | `string` | Original provider response body, without redaction or truncation. |

<sub>`*` = required field</sub>

### `MediaChatCompletion`

| Field | Type | Description |
|---|---|---|
| `id` * | `string` | — |
| `choices` * | `object`[] | — |
| `choices[].finish_reason` | `any` | — |
| `choices[].index` | `integer` | — |
| `choices[].message` | `object` | — |
| `choices[].logprobs` | `object` \| `null` | — |
| `choices[].content_filter_results` | [`ContentFilterResult`](#contentfilterresult) \| `null` | — |
| `prompt_filter_results` | `object`[] \| `null` | — |
| `created` * | `integer` | — |
| `model` | `string` | — |
| `system_fingerprint` | `any` | — |
| `object` * | `"chat.completion"` | — |
| `citations` | `string`[] | — |

<sub>`*` = required field</sub>

### `MediaResponse`

| Field | Type | Description |
|---|---|---|
| `id` * | `string` | — |
| `object` * | `"response"` | — |
| `created_at` | `integer` | — |
| `model` * | `string` | — |
| `status` * | enum (6) — `"completed"`, `"failed"`, `"in_progress"`, … | — |
| `output` * | `object`[] | — |
| `output[].type` * | `string` | — |
| `usage` * | `null` | — |

<sub>`*` = required field</sub>

### `MessageContentPart`

**Union type.** One of:

- `type: "text"` — fields: `text`, `cache_control`, `prompt_cache_breakpoint`
- `type: "image_url"` — fields: `image_url`, `prompt_cache_breakpoint`
- `type: "video_url"` — fields: `video_url`
- `type: "input_audio"` — fields: `input_audio`, `cache_control`, `prompt_cache_breakpoint`
- `type: "file"` — fields: `file`, `cache_control`, `prompt_cache_breakpoint`
- `object`

### `MessagesError`

| Field | Type | Description |
|---|---|---|
| `type` * | `"error"` | — |
| `error` * | `object` | — |
| `error.type` * | `string` | — |
| `error.message` * | `string` | — |

<sub>`*` = required field</sub>

### `PromptCacheBreakpoint`

Marks the end of a static prompt prefix when prompt_cache_options.mode is explicit.

| Field | Type | Description |
|---|---|---|
| `mode` * | `"explicit"` | — |

<sub>`*` = required field</sub>

### `PromptCacheOptions`

| Field | Type | Description |
|---|---|---|
| `mode` | `"implicit"` \| `"explicit"` | — |
| `ttl` | `"30m"` | — |

<sub>`*` = required field</sub>

### `ValidationErrorDetails`

| Field | Type | Description |
|---|---|---|
| `name` * | `string` | — |
| `formErrors` * | `string`[] | — |
| `fieldErrors` * | `object` | — |

<sub>`*` = required field</sub>
