---
name: pollinations-async
description: Submit long Pollinations image, video, 3D and audio generations as asynchronous jobs and poll them instead of holding a request open. Use when a generation can outlive an HTTP timeout, in serverless or edge runtimes, or when an agent should do other work while the model runs.
---

# pollinations-async — asynchronous media jobs

Long image, video, 3D and audio generations don't need to hold an HTTP connection
open. Add `Prefer: respond-async` to a normal media request; an uncached request
returns `202 Accepted` with a job id, a `Location` header and `Retry-After: 5`.

Works on routes that store a media file: `/image`, `/video`, `/3d`,
`/audio/{text}`, `/v1/images/*` and `/v1/audio/speech`. Streaming and text requests
ignore `Prefer` and stay synchronous.

## Submit

```bash
resp=$(curl -sS -D /tmp/headers -o /tmp/job.json \
  "https://gen.pollinations.ai/video/a%20paper%20boat%20on%20a%20river?model=google/veo-3.1-fast" \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -H "Prefer: respond-async")
job=$(jq -r '.id' /tmp/job.json)
```

An uncached request returns `202 Accepted`:

```http
HTTP/2 202
location: https://gen.pollinations.ai/v1/jobs/<id>
retry-after: 5
content-type: application/json

{"id":"<id>","status":"pending","status_url":"https://gen.pollinations.ai/v1/jobs/<id>"}
```

An already cached result may come back directly as HTTP 200, without a job id.

## Poll

```bash
curl -sS "https://gen.pollinations.ai/v1/jobs/$job" \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY"
```

Poll until `status` is `succeeded` or `failed`. Respect `Retry-After` (5s) or use a
short backoff. Polling never charges.

## Download

```bash
curl -sS "https://gen.pollinations.ai/v1/jobs/$job/result" \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" -o out.mp4
```

The result endpoint returns `409` while the job is pending or failed. On success it
returns the media file; the job JSON also has a `result_url`.

## Rules

- Only the account that submitted the job can read it. Anyone else gets `404`, as do
  unknown ids and expired results.
- Identical requests join one generation and one charge.
- Resubmitting after a failure, or after the cached file has expired, starts and bills
  a new generation.
- Job records expire 24 hours after completion; media files keep their normal cache
  lifetime.
- 3D models require the paid balance; the Quest balance returns `402` on `/3d/{prompt}`.

## Standards

- `Prefer: respond-async` — [RFC 7240](https://www.rfc-editor.org/rfc/rfc7240).
- `202 Accepted` and `Retry-After` — [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110).
- Job status and result: `GET /v1/jobs/{id}` and `GET /v1/jobs/{id}/result`.

## Reference

- [Plain-text API reference](https://gen.pollinations.ai/docs/llm.txt), section
  "Asynchronous Media Jobs".
- [OpenAPI schema](https://gen.pollinations.ai/openapi.json).
