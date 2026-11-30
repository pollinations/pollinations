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

| Status | Meaning |
|--------|---------|
| `400` | Invalid parameters, malformed request, or an explicit output-token limit exhausted without an answer (`output_token_limit_exceeded`) |
| `401` | Missing or invalid API key |
| `402` | Key budget or account balance cannot cover the request |
| `403` | API key lacks required permission |
| `404` | Unknown path or resource, such as a file or sandbox (an unknown model returns `400`) |
| `422` | Content policy violation |
| `429` | Rate limited; wait for `Retry-After` when present |
| `500` | Internal server error |
| `502` / `503` | Upstream provider failed or is unavailable; safe to retry |

### Text input size and provider capacity

If a provider reports that the input exceeds the model’s context window, the request returns `400 context_length_exceeded`. Shorten the input before resubmitting. A confirmed temporary provider rate limit allows the configured fallback to run. If the final attempt is throttled, the request returns `503 provider_rate_limit`. Reduce concurrency and retry with backoff. The `Retry-After` header carries the provider’s delay when available. These codes apply to HTTP errors before streaming begins. Messages uses its protocol’s `invalid_request_error` and `overloaded_error` types.

### Budget and balance errors

Requests refused before generation incur no charge. Read `error.message` for the reason and open `error.fixUrl` to resolve it. A key can see its own remaining budget. Account amounts in HTTP errors require `account:usage` on the key.

| `error.code` | What to do |
|---|---|
| `KEY_BUDGET_EXHAUSTED` | Increase the key budget. If another request holds a reservation, retry when it finishes. |
| `INSUFFICIENT_BALANCE` | Either the Quest balance or the paid balance must cover the estimate on its own. Paid-only models require paid balance. |
| `QUEST_POLLEN_ONLY` | Allow this key to use paid balance, or earn Quest balance if the model accepts it. |
| `QUEST_POLLEN_RESTRICTED` | Unlock the Quest balance with a first purchase, or contact `hello@pollinations.ai`. |

For text output, budget errors can appear as a chat reply with zero usage. Structured JSON and audio requests retain the HTTP error.

### Local wallet trial

The local wallet shows the account's simultaneous Quest-funded text request limit, total text concurrency limit when configured, and Quest Pollen spent toward the daily allowance. The spending day resets at 00:00 UTC. The owner can enable **Use Paid Pollen when Quest limits are reached** in the wallet. This lets an eligible request continue on Paid Pollen after a Quest limit is reached. Quest-only keys remain restricted to Quest Pollen.

Each Paid-funded request in the trial requires a temporary hold of at least 0.50 Paid Pollen. When a maximum charge can be estimated, larger requests and higher-priced models can require a larger hold. Open-ended work with no known maximum uses the minimum hold. Each simultaneous request needs its own available funds. If the available Paid balance cannot cover the hold, admission fails with `402 INSUFFICIENT_BALANCE`. Wait for earlier requests to settle, or add enough Paid Pollen to cover the new request.

Settlement charges actual billable usage and releases any unused hold. A charge can exceed the hold and take the Paid balance below zero.

To preview a hold in the local trial, prefix a supported generation path with `/local/paid-hold` and send the same method, credentials, and input. For example, `POST /local/paid-hold/v1/chat/completions` returns `{"paidPollenHold": 0.5}` for a request quoted at the minimum. A preview returns the required amount in Pollen without starting generation or reserving funds. The same prefix supports `/v1/responses`, `/v1/images/generations`, `/v1/audio/speech`, `/image/{prompt}`, `/video/{prompt}`, `/audio/{text}`, and `/3d/{prompt}` (GET).

A realtime provider can return its own HTTP status and body when it refuses a WebSocket upgrade. Browsers hide this response from the WebSocket client.

### Output token limits and billing

Non-streaming Chat Completions and Chat-adapted Responses return `400 output_token_limit_exceeded` when the caller supplied a token limit and every choice is empty with `finish_reason: "length"`. Messages returns the same guidance as `400 invalid_request_error`. Increase `max_tokens`, `max_completion_tokens`, or `max_output_tokens`, as appropriate, or reduce reasoning effort before retrying.

This error is billed from provider-reported usage, including input and reasoning tokens, even though no answer was produced. It does not trigger provider fallback and is not cached; a retry starts a new generation and can incur another charge. If the caller omitted the token limit, an empty response remains a retryable `502 empty_response`. Responses containing an answer, tool call, refusal, or media retain their normal response.

For non-streaming Gemini 3.8 Flash requests with an image in the last user message, an empty assistant completion with an explicit `stop` and valid usage is returned as an uncached `200` with empty text. This can occur when an image contains no text to transcribe. The request skips fallback. Retrying starts a new generation and bills its usage again.

### Timeouts and retries

If your client or proxy times out, send the exact same request again. Keep the endpoint, body, query parameters, and seed unchanged.

The generation continues after the connection closes. The retry waits for the generation already in progress or receives the completed cached result, instead of starting another generation. Only the generation is billed; retries and cache hits are not.

This applies to cache-backed, non-streaming text, embedding, image, video, 3D, audio, and transcription requests, including the OpenAI-compatible endpoints. Streaming text and uncached endpoints run independently.
