## Errors

Pollinations HTTP errors usually include a status and a machine-readable `error.code`.

```json
{
  "status": 400,
  "success": false,
  "error": {
    "code": "BAD_REQUEST",
    "message": "Description of what went wrong"
  }
}
```

| Status | `error.code` | Meaning |
|--------|--------------|---------|
| `400` | `BAD_REQUEST` | Invalid parameters, malformed request, a prompt or image the provider cannot use, or an output-token limit below the model's minimum (`output_token_limit_exceeded`) |
| `401` | `UNAUTHORIZED` | Missing or invalid API key |
| `402` | `PAYMENT_REQUIRED` | Key budget or account balance cannot cover the request |
| `403` | `FORBIDDEN` | API key lacks required permission, an x402 prepaid key used something other than generation, or the model's provider doesn't accept requests from your region |
| `404` | `NOT_FOUND` | Unknown path or resource, such as a file or sandbox (an unknown model returns `400`) |
| `413` | `PAYLOAD_TOO_LARGE` | Request body or inline media exceeds the size limit |
| `422` | `content_policy_violation` | Content policy violation. `UNPROCESSABLE_ENTITY` means the provider could not process the input |
| `429` | `RATE_LIMITED` | Rate limited; wait for `Retry-After` when present |
| `500` | `INTERNAL_ERROR` | Internal server error |
| `502` / `503` | `BAD_GATEWAY` / `SERVICE_UNAVAILABLE` | Upstream provider failed or is unavailable; safe to retry |

Some failures replace the generic code with a more specific one, such as the
budget codes below, `unsupported_parameter` and `content_blocked` (a safety check blocked the prompt) on `400`,
and `community_model_rate_limit` and `CONCURRENCY_LIMIT` on `429`.

A `429 community_model_rate_limit` can indicate a model-specific rate or a shared free-model limit. Zero-price models share 20 requests per minute and 2,000 requests per rolling 24 hours per account. This includes paid-only models and excludes agents. Check the message for the limit reached and wait the number of seconds in `Retry-After` before retrying. If you reach the rolling 24-hour limit, you can switch to a [priced model](https://enter.pollinations.ai/models) your balance covers.

### Text input size and provider capacity

If a provider reports that the input exceeds the model’s context window, the request returns `400 context_length_exceeded`. Shorten the input before resubmitting. A confirmed temporary provider rate limit allows the configured fallback to run. If the final attempt is throttled, the request returns `503 provider_rate_limit`. Reduce concurrency and retry with backoff. The `Retry-After` header carries the provider’s delay when available. If a model's provider fails and its backup route rejects the request without giving a reason, the request returns `502 BAD_GATEWAY`. These codes apply to HTTP errors before streaming begins. Messages uses its protocol’s `invalid_request_error` and `overloaded_error` types.

### Budget and balance errors

Requests refused before generation incur no generation charge. If safety checks already ran, their safety fee still applies. Read `error.message` for the reason and open `error.fixUrl` to resolve it. A key can see its own remaining budget. Account amounts in HTTP errors require `account:usage` on the key.

| `error.code` | What to do |
|---|---|
| `KEY_BUDGET_EXHAUSTED` | Increase the key budget, or buy a new x402 prepaid key. If another request holds a reservation, retry when it finishes. |
| `INSUFFICIENT_BALANCE` | At zero price, one eligible balance must be positive. For priced models, it must cover the estimate. Paid-only models always require a paid balance. When the balance is empty, `Retry-After` gives a recommended backoff in seconds. |
| `QUEST_POLLEN_ONLY` | Allow this key to use paid balance, or earn Quest balance if the model accepts it. |
| `QUEST_POLLEN_RESTRICTED` | Unlock the Quest balance with a first purchase, or contact `hello@pollinations.ai`. |

For text output, budget errors can appear as a chat reply with zero usage. Structured JSON and audio requests retain the HTTP error.

Some models accept Quest balance but have paid-only backups. Realtime backups always require paid credit. Other paid-only backups can use Quest credit if the shared daily budget (reset at midnight UTC) covers the reservation. When a backup requires paid credit, it charges your paid balance at the requested model’s price. The backup is skipped if the key is Quest-only or the available paid credit cannot cover the reservation. If no other route succeeds, the provider error explains why and `error.fixUrl` links to the key settings or top-up page.

A realtime provider can return its own HTTP status and body when it refuses a WebSocket upgrade. Browsers hide this response from the WebSocket client.

### Output token limits and billing

For GPT-6.2 Astra, GPT-6.3 Astra and GPT-6.2 Sol, including their provider fallbacks, Gen raises positive limits from 1 through 15 to 16. This applies to `max_tokens`, `max_completion_tokens` and `max_output_tokens`. You may receive and pay for up to 16 generated tokens, including reasoning. Omitting the limit keeps the usual default.

Other routes can reject the output token limit itself, for example a limit below its minimum. These requests return `400 output_token_limit_exceeded` without charge. Increase `max_tokens`, `max_completion_tokens`, or `max_output_tokens`, as appropriate, before retrying.

If the error specifies a minimum, set the limit to at least that value or omit it. The minimum applies even when you ask for a one-word reply.

Completed answers retain the provider's `finish_reason` and usage. An empty answer does not trigger a retry or fallback. Normal usage charges apply unless the request qualifies for an automatic waiver.

Standard Chat requests to Pollinations models can qualify for an automatic waiver when default reasoning exhausts the output budget (`finish_reason: "length"`). This includes `/v1/chat/completions`, `/v1/messages` and `/text` requests handled through Chat. All completion tokens must be hidden reasoning, with at least 128 tokens consumed and no caller limit below 128. Visible reasoning (including `reasoning_content`), partial output, refusals, tools, explicit reasoning controls, stop sequences and provider extensions are excluded.

Only reasoning delivered to the caller counts as visible. For example, an empty plain-text `/text` response can qualify even when the provider generated a reasoning trace. A trace returned in JSON or as a `thinking` block remains billable.

Streams disconnected before completion are excluded. Non-streaming requests continue after a disconnect and are assessed when generation completes.

Each account can receive up to three waivers totaling $0.10 per UTC day across all API keys and both Paid and Quest balances. The service-wide limit is $10 per UTC day. Each waiver counts the higher of provider cost and base price. If the full amount does not fit or the allowance cannot be verified, normal billing applies.

### Timeouts and retries

If your client or proxy times out, send the exact same request again. Keep the endpoint, body, query parameters, and seed unchanged.

The generation continues after the connection closes. The retry waits for the generation already in progress or receives the completed cached result, instead of starting another generation. The generation is billed once; retries and cache hits don't pay for it again. They can pay their safety fee again; a fully reused check costs nothing.

This applies to cache-backed, non-streaming text, embedding, image, video, 3D, audio, and transcription requests, including the OpenAI-compatible endpoints. Streaming text and uncached endpoints run independently.

### Model lists

Set `model` to a comma-separated list of up to four models of the same category. They are tried in order until one answers, and the `x-model-used` response header names that model. Each model has its own price. Earlier failed attempts are free; only the last model tried can be charged. Repeat a model (`a,a`) to retry it.

- **Next model:** the provider fails (5xx, 401, 402, 403, 404, 408, 429, network error or timeout), your balance, key budget, concurrency limit or the model's Pollinations rate limit doesn't allow it, or your key may not use it.
- **Stop:** the provider rejects the input (other 4xx, such as `400` or `422`, or content policy), the settings don't fit the model (for example image size or voice), or output has started streaming. The last model's error is returned. When no model could run, the first refusal among the models your key may use is returned, such as `402` or `429`; `403` when your key may use none of them.

More than four models, an unknown model, mixed categories or a model that doesn't support the endpoint return `400`. A list replaces each model's own backup providers. Realtime accepts one model only. List responses are cached only for the same key or user.

```bash
curl 'https://gen.pollinations.ai/image/a%20red%20fox?model=black-forest-labs/flux.1-schnell,tongyi-mai/z-image-turbo' \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" -o fox.jpg

curl https://gen.pollinations.ai/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -d '{"model": "openai/gpt-5.4-nano,deepseek/deepseek-v4.1-flash-1017", "messages": [{"role": "user", "content": "Say hello."}]}'
```
