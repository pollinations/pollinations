## Asynchronous Media Jobs

Long image, video, audio and 3D generations don't need to hold a connection open. Add `Prefer: respond-async` to a normal media request: an uncached request returns `202 Accepted` right away with a job `id`, a `Location` header and `Retry-After: 5`.

```bash
api=https://gen.pollinations.ai
auth="Authorization: Bearer $POLLINATIONS_KEY"
code=$(curl -sS -o boat.mp4 -w '%{http_code}' -H "$auth" -H "Prefer: respond-async" \
  "$api/video/a%20paper%20boat%20on%20a%20river?model=google/veo-3.1-fast")
if [ "$code" = 202 ]; then # 200 means a cached video was saved directly
  job=$(jq -r '.id' boat.mp4)
  while [ "$(curl -fsS "$api/v1/jobs/$job" -H "$auth" | jq -r '.status')" = pending ]; do
    sleep 5
  done
  curl -fsS "$api/v1/jobs/$job/result" -H "$auth" -o boat.mp4 || rm boat.mp4
elif [ "$code" != 200 ]; then # an error such as 402: print it instead of saving it
  cat boat.mp4 >&2; rm boat.mp4
fi
```

- Poll `GET /v1/jobs/{id}` until `status` is `succeeded` or `failed`, then download from `result_url`. The result endpoint returns 409 while the job is pending or failed.
- Only accounts that submitted the job can read it. Anyone else gets 404, as do unknown ids and expired results.
- Identical requests made with the same API key join one generation and one generation charge, and polling never charges. Each submission may still pay its own safety fee. Another key runs and pays for its own generation, unless the result is already cached. Resubmitting after a failure, or after the cached file has expired, starts and bills a new generation.
- An already cached result may come back directly as HTTP 200, without a job id.
- Job records expire 24 hours after completion; media files keep their normal cache lifetime.
- Works on routes that store a media file: `/image`, `/video`, `/3d`, `/audio/{text}`, `/v1/images/*`, `/v1/audio/speech`, `/v1/audio/voice-changer`, `/v1/audio/voice-isolator` and `/alpha/audio/stem-separation`. Streaming and text requests ignore `Prefer` and stay synchronous.
