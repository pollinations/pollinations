# Publish a Model

Publishing a model lets you connect an endpoint to Pollinations and call it through `gen.pollinations.ai` under an `community/owner/model` id. Pollinations handles authentication, billing, model discovery, and routing; the model continues to run on infrastructure you control.

Model publishing and [Pollinations Pay](https://gen.pollinations.ai/docs/tag/pollinations-pay) solve different problems. Model publishing supplies a model to the Pollinations catalog. Pollinations Pay lets each user authorize an app to spend from their own balance. An app can use either or both.

## Supported Models

| Model family | Required upstream endpoint | Pollinations endpoint |
|---|---|---|
| Text: Chat Completions | One exact Chat Completions endpoint URL | `POST /v1/chat/completions` and `POST /v1/responses` |
| Text: Responses | One exact Responses endpoint URL | `POST /v1/responses` and `POST /v1/chat/completions` |
| Image | `POST /v1/images/generations` | `GET /image/{prompt}` or `POST /v1/images/generations` |
| Image editing | `POST /v1/images/edits` in addition to image generation | `POST /v1/images/edits` |
| Video | Exact endpoint URL entered at registration | `GET /video/{prompt}`, `GET /image/{prompt}`, or `POST /v1/images/generations` |
| Speech to text | `POST /v1/audio/transcriptions` | `POST /v1/audio/transcriptions` |
| Text to speech | `POST /v1/audio/speech` | `POST /v1/audio/speech` |
| Embeddings | `POST /v1/embeddings` | `POST /v1/embeddings` |

Image providers must return `b64_json`. During testing, Pollinations checks whether an image provider supports edits and whether it reports OpenAI image-token usage.

Video generation is synchronous. Pollinations calls the exact URL entered at registration. `duration` is optional; when omitted, your endpoint chooses its default:

```json
{
  "prompt": "A green sprout moving in the breeze",
  "duration": 4,
  "image": ["https://example.com/start.jpg", "https://example.com/end.jpg"],
  "reference_images": ["https://example.com/style.jpg"],
  "reference_videos": ["https://example.com/motion.mp4"],
  "reference_audios": ["https://example.com/audio.mp3"]
}
```

Only supplied fields are included. In `image`, the first URL is the start frame and the second is the end frame. The `reference_*` arrays are general guidance rather than frame controls. Publishers select the accepted image, video, and audio input types when registering the model; unsupported combinations should return an error.

Return one completed MP4 within 300 seconds as `b64_json` or a public `url`, with the generated duration in seconds in `usage.duration`:

```json
{
  "data": [
    {
      "url": "https://video-provider.example/output/clip.mp4"
    }
  ],
  "usage": { "duration": 4 }
}
```

Pollinations sends no upstream model id. Billing uses `usage.duration` when reported, otherwise the requested duration. Report a positive number of generated seconds to support requests without a duration. Invalid reported usage, or no duration from either source, fails the request. Inline and downloaded responses are limited to 20 MB. Do not return an async job id; polling must finish inside the publisher endpoint before it responds.

Text-to-speech is synchronous and OpenAI-shaped. Pollinations calls your `/v1/audio/speech` with `{ model, input, voice, response_format }` and streams the returned binary audio back to the caller with its content type preserved. Registration sends a short sample and accepts any non-empty `audio/*` response. Billing charges the input text against your per-1M completion-audio price: per character by default, or per UTF-8 byte when you set the billing unit to bytes (`speechPricing: "byte"`, `--speech-pricing byte`). Non-Latin text has more bytes than characters, so the same rate costs callers more per byte. A fallback must use the same unit. Voice cloning, speech-to-speech, and timestamps are out of scope.

Realtime and 3D endpoints cannot currently be registered through this workflow.

## Private, Unlisted and Public Models

Any signed-in user can register and call a private model. Private models are owner-only, do not appear in the public catalog, and have a $0 generation price. Callers still pay the safety fee for any safety checks you select.

Unlisted models are public by id but not listed: anyone who knows the `community/owner/model` id can call it, look it up and scope a key to it, but it stays out of `/models`, status pages, public stats and other owners' fallbacks. Generation costs $0, callers pay any safety fees, and your upstream provider may charge you for every call. Unlisting needs no publisher access and takes effect immediately. IDs are easy to guess, so keep confidential prompts and metered upstreams private.

Publishing a model requires account-level community publisher access while community model publishing is in alpha. Submit a [publisher access request](https://github.com/pollinations/pollinations/issues/new?template=community-model-allowlist.yml); the request enables public publishing for the account but does not register a model for you.

Publishing a model or changing its public prices or speech billing unit takes effect after 3 hours.

Public models appear in the model catalog and can be called by other Pollinations users. Owners set public pricing:

- Text models use the token categories reported by the upstream endpoint. A call that reports more than 2,000,000 prompt tokens or 200,000 completion tokens incurs no generation charge.
- Image models use per-token pricing when the registration test finds valid OpenAI image usage; otherwise they use a fixed price per generated image.
- Video models are priced from reported generated seconds, falling back to the requested duration when usage is missing.
- Transcription models are priced from reported audio duration.
- Embedding models use the prompt-token count reported by the upstream endpoint.
- A zero price makes generation free. The catalog shows the **Free** badge only when the whole request is free.

Owners receive 75% of generation charges. Safety fees are excluded from publisher earnings. Earnings from paid and Quest balance go to the matching balance. Cash payouts are not currently available.

## Register in the Dashboard

1. Open [My listings](https://enter.pollinations.ai/my-models?tab=models).
2. On the **Models** tab, choose **Create**.
3. For text, choose **Chat Completions** or **Responses** and enter that API's exact endpoint URL, model id, and bearer token. Other model families use a base URL; video uses an exact generation URL.
4. Run the endpoint test before publishing. Model discovery is optional; Responses endpoints do not need `/models` or a Chat Completions endpoint.
5. Save the model as private, then call its `community/owner/model` id through the normal Pollinations endpoint.
6. If your account has publisher access, change visibility to public and set prices when it is ready for other users.

<p align="left"><img src="https://media.pollinations.ai/9fca3b83-ecce-406f-867d-7883ec988e9f" alt="Create model dialog for a Chat Completions endpoint" width="560"></p>

### Safety

In **My listings**, edit your model and tick checks in the **Safety** section to run them on every incoming text prompt (embedding inputs and transcription prompts aren't checked). Callers pay for them on top of the model price, from $0.10 per million characters, including you when you call your own model. You earn nothing from this fee. Checks grouped with one price share one charge. Prices and details: [Safety](https://gen.pollinations.ai/docs/tag/safety). Your model card shows a shield chip with the number of checks. Platform rules apply to every listing and have no fee.

### Model names

Choose a short, stable slug for the model ID (`owner/slug`) and a clear title for the catalog. Keep details that may change, such as price, hosting provider, routing, or context size, out of the slug. Use the description to identify the upstream model or explain what a router or rebranded model does. For example, use `owner/llama-3.1-8b` with the title `Llama 3.1 8B` and the description `Direct proxy to Meta Llama 3.1 8B via Groq`, or `owner/fast-router` with the title `Fast Chat Router` and the description `Routes between Llama and Mistral based on latency`.

The upstream credential is used by Pollinations to proxy requests to your endpoint. Do not place it in a model name, description, public URL, or example.

## Register with the CLI

The CLI manages text, image, video, transcription, speech, and embedding model registrations. Sign in, test the endpoint, then create the model:

```bash
npx @pollinations/cli auth login

npx @pollinations/cli my-models test \
  --modality image \
  --base-url https://api.example.com/v1 \
  --bearer-token "$UPSTREAM_API_KEY" \
  --model image-v1

npx @pollinations/cli my-models create \
  --name my-image \
  --title "My Image" \
  --modality image \
  --image-pricing request \
  --completion-image-price 0.01 \
  --input-modalities text,image \
  --base-url https://api.example.com/v1 \
  --bearer-token "$UPSTREAM_API_KEY" \
  --upstream-model image-v1
```

Use `polli my-models list`, `update`, and `delete` for the rest of the lifecycle. API keys used for model management require the `account:keys` permission.

Set safety checks on create or update with `--required-safety`. For example, `polli my-models update <id> --required-safety privacy,secrets` sets both, and `--required-safety none` clears the listing’s selection. In the Account API, send `"requiredSafetyFeatures": ["privacy", "secrets"]` or an empty array to clear it.

Text models use `--api responses --url https://api.example.com/v1/responses` or `--api chat_completions --url https://api.example.com/v1/chat/completions` instead of `--base-url`. Supply both flags when changing an existing text target. The selected URL is used exactly, including query parameters. The text endpoint test checks JSON and streaming responses for valid usage. An endpoint that answers `stream: false` but has no SSE still passes: if it returns JSON to the streaming request, or rejects it with a 400 or 422, the test reports `streaming: false`. Register it with `--no-streaming` (the dashboard does this for you after the test). An endpoint that does send SSE must still report terminal usage.

Embedding models use `--modality embedding`. For example, `--prompt-text-price 0.000001` charges $1 per 1M input tokens.

## Publishing Controls

Public models support these owner controls in the dashboard or Account API:

- `paidOnly` restricts calls to the paid balance. At zero price, callers need a positive paid balance and pay nothing for generation; safety checks still cost their safety fee. The same shared limits apply whether or not you select `paidOnly`.
- `perUserRpm` limits requests per minute per account for this model. Set it to `null` to remove the model-specific limit. All zero-price models except agents share 20 requests per minute and 2,000 requests per rolling 24 hours per account across all API keys. The catalog and My Models show the lower of your limit and the shared rate. The editor keeps your configured value.
- Text models can declare `advertised.contextLength` and the `tool_calling` or `reasoning` capabilities. `advertised.streaming: false` marks an endpoint without SSE; the dashboard sets it from the endpoint test.
- The provider profile at `POST /account/my-models/provider` sets the public provider name and service URL shared by your models.
- Owners can make a model private without deleting it. Its prices and fallbacks are saved for later publication.

Token prices, and speech prices per 1M characters or bytes, cannot exceed $50 per 1M. Fixed image prices cannot exceed $0.25 per image, video prices cannot exceed $0.50 per generated second, and transcription prices cannot exceed $0.012 per minute. See the [Community Models API reference](https://gen.pollinations.ai/docs/tag/community-models) for the exact fields.

## Call Your Model

Use the generated `community/owner/model` id anywhere the corresponding Pollinations endpoint accepts a model:

```bash
curl https://gen.pollinations.ai/v1/chat/completions \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "community/owner/my-model",
    "messages": [{"role": "user", "content": "Hello"}]
  }'
```

Authenticated model-list requests include your own private and unlisted models. Public discovery endpoints accept `community=true` to return only community models.

Each text registration declares one upstream API with `{ "api": "responses" | "chat_completions", "url": "https://…" }`. A Responses model advertises both `/v1/responses` and `/v1/chat/completions` in `supported_endpoints`. Responses calls go to the registered URL; Chat Completions calls use that same upstream through Pollinations' stateless adapter. A Chat Completions registration also advertises both: Responses calls run through its Chat Completions URL and are translated back. Both paths require valid terminal usage for billing; missing or malformed usage fails the request and produces no generation charge.

### Endpoints without streaming

A model registered with `advertised.streaming: false` is listed in `/models` and `/v1/models` with `supports_streaming: false`. `stream: false` calls work and are billed like any other community model, from the usage your endpoint returns. Pollinations never sends `stream: true` to it. A `stream: true` call on Chat Completions or Responses is sent to your endpoint as `stream: false`, and the finished answer comes back to the caller as a valid event stream in one go, with the terminal usage billing needs. Clients that stream by default, such as Open WebUI, keep working without any setting; they just see the whole answer arrive at once instead of token by token.

Endpoint agents also select one upstream API and exact URL. Managed prompt agents use Pollinations' Responses runtime and have no publisher-configured endpoint URL. Both kinds of agent use the outer request ID to group child model and tool calls: the wrapper has no generation price of its own. Safety fees are billed separately, and each completed child operation is billed once even if a later step fails.

Gen calls an endpoint agent with a short-lived `ag_` run token (up to 30 minutes) instead of the caller's key. The token carries that key's permissions and budget, so call third-party agents with a key limited to what they need. The agent's server can check the token with `GET /account/key`.

## Fallbacks and Health

Public and private community models can nominate up to three compatible community fallbacks. Fallbacks are tried in order and must use the same model family. They must not cost more than the primary model; image fallbacks must also match its pricing mode and support image input when the primary model does. A fallback cannot require the paid balance unless the primary model does too.

Public model lists show community proxies with more than 80% success across their last 50 eligible final requests within seven days. Once hidden, a model returns only above 85%, so a model near 80% does not move in and out of lists every few days; `health.listed` shows the current verdict. Fallback rescues, owner requests, and monitor probes count. Final 4xx are excluded. A text answer that reports prompt tokens but no output tokens counts as a failure. Models with fewer than 5 requests and models without recent data remain listed. Private models remain visible to their owners.

Models filtered for reliability still work by exact ID and can serve as fallbacks. Use `?reliability=all` on a model-list endpoint to include them. Private models remain owner-only and unlisted models stay unlisted; this option does not bypass access controls.

The monitor helps diagnose issues and selectively probes text/image models, normally no more than once every four hours with longer gaps after repeated failures. It no longer hides or relists models. Listing visibility updates automatically every 5 minutes as new requests change the sample. View time-windowed diagnostics at [model-monitor.pollinations.ai](https://model-monitor.pollinations.ai).

The most common monitor alert is `usage_missing`: a text answer that ends without valid token usage. Every answer must report `usage`, streamed or not. Gen sends streaming Chat Completions requests with `stream_options: {"include_usage": true}`, so send a last chunk with `usage` (`prompt_tokens`, `completion_tokens`, `total_tokens`) before `data: [DONE]`. Responses endpoints include `usage` in `response.completed` or `response.incomplete`. A request that fails this way has no generation charge and counts as a failure. If your server reports usage only without streaming, register it without streaming (see [Endpoints without streaming](#endpoints-without-streaming)).

## Trust Boundary

Community models run on the owner's infrastructure, not Pollinations infrastructure. Prompts, input media, and other request content are sent to that upstream provider. Do not send credentials or sensitive information to a community model unless you trust its owner and data handling.

For complete `/account/my-models` request and response schemas, use the [Community Models API reference](https://gen.pollinations.ai/docs/tag/community-models).
