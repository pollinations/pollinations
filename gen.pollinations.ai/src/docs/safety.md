## Safety

Optional safety checking runs on text input before generation. Omitted, `false`, or `0` means off.

Checks read the request's text only. Generated images, video, and audio are not inspected: `X-Safety-Applied` means the checks ran on the input, not that the output was reviewed. A prompt can pass `sexual` and still produce nudity, for example when nudity is asked for in an artistic framing. If your app must exclude all nudity, moderate the generated output before showing it.

For community models, enabled checks run before text is sent to the provider or a configured fallback.

Models may require specific checks. Required checks are listed as `required_safety` in the model catalog and cannot be disabled by callers.

**Coming 18 December:** safety checks get a small fee, whether you add them with `safe` or a community model requires them. Nothing changes before then.

| Checks | Price per 1,000 characters checked |
| --- | --- |
| `privacy`, `secrets` (one charge for either or both) | $0.0001 |
| `sexual`, `violence` (one charge for either or both) | $0.00015 |
| `shield` | $0.00015 |

A 2,000-character prompt checked for everything costs about $0.0008. The fee applies even when a check blocks the request. An identical prompt checked again reuses the earlier result for free, and checks the platform runs on its own stay free. The Safety tab of the [model list](https://enter.pollinations.ai/models) will show these prices.

Use `safe` as a query parameter or JSON body field, or send the same value in the `Pollinations-Safe` header.

Values: `privacy` redacts personal information like names, email, phone, address, IP, URLs, and usernames. `secrets` redacts keys and passwords. `sexual`, `violence`, and `shield` block matching requests. Aliases: `true` = `privacy,secrets`, `nsfw` = `sexual,violence`.

```bash
curl "https://gen.pollinations.ai/text/email%20me%20at%20a%40example.com?safe=privacy" \
  -H "Authorization: Bearer YOUR_API_KEY"

curl https://gen.pollinations.ai/v1/chat/completions \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Pollinations-Safe: privacy" \
  -d '{"model":"openai/gpt-5.4-nano","messages":[{"role":"user","content":"email me at a@example.com"}]}'
```

Large requests check the latest 50,000 text characters, across up to 25 text parts, in one safety call.

Blocked requests return `400` with `error.code: "content_blocked"`; the message names the triggered categories. Safety service failures return `503`. Check `X-Safety-Applied`, `X-Safety-Redacted`, and `X-Safety-Status` headers.
