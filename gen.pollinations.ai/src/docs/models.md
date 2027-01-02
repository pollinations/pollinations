## Models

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
| `max_duration` / `min_duration` / `allowed_durations` | Accepted video or audio durations in seconds |
| `default_duration` | Duration in seconds requested by default for video or audio. Omission means unspecified. Actual output length can vary. |
| `resolutions` | Allowed output resolutions when Pollinations restricts them |
| `aspect_ratios` | Selectable shapes. An empty list means the source determines the shape. Omission means unspecified. Some models also accept `adaptive` or map other inputs to a supported shape. |
| `per_user_rpm` | Maximum requests per minute per account for this model, including the shared ceiling for free models |
| `video_capabilities` | `start_frame` and `end_frame` each allow one image in the `image` parameter, in that order. |
| `max_reference_images` | Maximum input images. For video, this limits guidance images in `reference_images` only. Omitted when unspecified. |
| `frame_conflicts` | With a first or last frame, `all` excludes all reference inputs and `images` excludes only `reference_images`. See [`GET /video/models`](https://gen.pollinations.ai/video/models). |

Use the catalog values when building a form. A provider may expose different
options on its own endpoints.

For current per-model values, read the live [`GET /models`](https://gen.pollinations.ai/models) response instead of a copied table.
