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
