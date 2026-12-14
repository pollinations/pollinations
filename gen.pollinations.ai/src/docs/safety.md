## Safety

**Coming 18 December: safety checks get a small fee**, whether you turn them on with `safe` or a community model requires them. Nothing changes before then.

| Checks | What they do | Price per million characters checked |
| --- | --- | --- |
| `privacy`, `secrets` | Hide personal data, keys and passwords | $0.10 (one charge for either or both) |
| `sexual`, `violence` | Block sexual, violent or hateful prompts | $0.15 (one charge for either or both) |
| `shield` | Blocks jailbreaks and prompt injection | $0.15 |

The fee applies even when a check blocks the request. The Safety tab of the [model list](https://enter.pollinations.ai/models) will show these prices.

Optional safety checking runs on text input before generation. Omitted, `false`, or `0` means off.

Checks read the request's text only. Generated images, video, and audio are not inspected: `X-Safety-Applied` means the checks ran on the input, not that the output was reviewed. A prompt can pass `sexual` and still produce nudity, for example when nudity is asked for in an artistic framing. If your app must exclude all nudity, moderate the generated output before showing it.

For community models, enabled checks run before text is sent to the provider or a configured fallback.

Models may require specific checks. Required checks are listed as `required_safety` in the model catalog and cannot be disabled by callers.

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
