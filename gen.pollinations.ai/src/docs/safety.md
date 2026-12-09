## Safety

Optional safety checking runs on text input before generation. Omitted, `false`, or `0` means off.

Checks read the request's text only. Generated images, video, and audio are not inspected: `X-Safety-Applied` means the checks ran on the input, not that the output was reviewed. A prompt can pass `sexual` and still produce nudity, for example when nudity is asked for in an artistic framing. If your app must exclude all nudity, moderate the generated output before showing it.

For community models, enabled checks run before text is sent to the provider or a configured fallback.

Models may require specific checks. Required checks are listed as `required_safety` in the model catalog and cannot be disabled by callers.

Publisher-selected checks are billed to the request’s usual payer, including when a scan blocks generation. Look up `GET /v1/models/{model}?safety_characters=2400` before sending a prompt. The response includes `max_safety_price` in dollars (for example, `0.0001` means $0.0001). Supply the total input text length in UTF-16 code units, including system messages. The lookup is free and needs no prompt text. Send that amount in the optional `Pollinations-Max-Safety-USD` header to cap the scan fee for the request. If the cap is invalid or the current maximum exceeds it, the request returns `412` before a paid scan. A text unit is up to 1,000 characters, rounded up across the scanned window. `pricing_adjustments` lists each policy rate. Privacy and secrets share a rate, as do sexual content and violence. Shield includes two policy rates. For an explicit list of models, combine distinct policy rates across the list.

The scan charge uses the provider’s paid units up to the quoted maximum. A fully reused check costs zero. Internal retries do not raise the maximum. A blocked request incurs only the scan fee. Platform minimum checks have no separate fee. Caller-added checks do not add a publisher fee. For agents, model calls made during the run have their own usage and charges.

Use `safe` as a query parameter or JSON body field, or send the same value in the `Pollinations-Safe` header.

Values: `privacy` redacts personal information like names, email, phone, address, IP, URLs, and usernames. `secrets` blocks detected credentials and financial details. `sexual`, `violence`, and `shield` block matching requests. Aliases: `true` = `privacy,secrets`, `nsfw` = `sexual,violence`.

```bash
curl "https://gen.pollinations.ai/text/email%20me%20at%20a%40example.com?safe=privacy" \
  -H "Authorization: Bearer YOUR_API_KEY"

curl https://gen.pollinations.ai/v1/chat/completions \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Pollinations-Safe: privacy" \
  -d '{"model":"openai/gpt-5.4-nano","messages":[{"role":"user","content":"email me at a@example.com"}]}'
```

Large requests check the latest 50,000 text characters, across up to 25 text parts, per scan window.

Blocked requests return `400` with `error.code: "content_blocked"`; the message names the triggered categories. Safety service failures return `503`. Check `X-Safety-Applied`, `X-Safety-Redacted`, and `X-Safety-Status` headers.
