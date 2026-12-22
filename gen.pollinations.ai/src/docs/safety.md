## Safety

There are two ways to use safety:

| | Protect a request | Score a text |
| --- | --- | --- |
| **Use it to** | Check a prompt before any model runs | Get safety scores for a text and decide what to do yourself |
| **How** | Add `safe` to the request | Call [`POST /v1/moderations`](https://gen.pollinations.ai/docs/tag/safety/POST/v1/moderations) |
| **Runs on** | Bedrock Guardrails, always | Qwen3Guard by default, or Bedrock Guardrails with `"model": "guardrails"` |
| **What happens** | Blocks the prompt, or replaces personal data | Returns scores and blocks nothing |

Scoring a text with Bedrock Guardrails covers harmful content only, at $0.15 per million characters.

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
