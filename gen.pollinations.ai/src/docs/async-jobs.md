## Asynchronous Media Jobs

Long image, video, audio and 3D generations don't need to hold a connection open. Add `Prefer: respond-async` to a normal media request: an uncached request returns `202 Accepted` right away with a job `id`, a `Location` header and `Retry-After: 5`.

```bash
(
  set -eu
  api=https://gen.pollinations.ai
  auth="Authorization: Bearer $POLLINATIONS_KEY"
  body=$(mktemp)
  trap 'rm -f "$body"' EXIT

  code=$(curl -sS -o "$body" -w '%{http_code}' \
    -H "$auth" -H "Prefer: respond-async" \
    "$api/video/a%20paper%20boat%20on%20a%20river?model=google/veo-3.1-fast")
  case "$code" in
    200) mv "$body" boat.mp4; exit 0 ;;
    202) job=$(jq -er '.id' "$body") ;;
    *) cat "$body" >&2; exit 1 ;;
  esac

  for attempt in {1..60}; do
    sleep 5
    curl -fsS -H "$auth" "$api/v1/jobs/$job" -o "$body"
    case "$(jq -er '.status' "$body")" in
      succeeded)
        curl -fsS -H "$auth" "$api/v1/jobs/$job/result" -o "$body"
        mv "$body" boat.mp4
        exit 0 ;;
      failed) cat "$body" >&2; exit 1 ;;
    esac
  done
  printf 'Job %s is still pending. Continue polling /v1/jobs/%s.\n' "$job" "$job" >&2
  exit 1
)
```

- Poll `GET /v1/jobs/{id}` until `status` is `succeeded` or `failed`, then download from `result_url`. The result endpoint returns 409 while the job is pending or failed.
- Only accounts that submitted the job can read it. Anyone else gets 404, as do unknown ids and expired results.
- Identical requests join one generation and one charge, and polling never charges. Resubmitting after a failure, or after the cached file has expired, starts and bills a new generation.
- An already cached result may come back directly as HTTP 200, without a job id.
- Job records expire 24 hours after completion; media files keep their normal cache lifetime.
- Works on routes that store a media file: `/image`, `/video`, `/3d`, `/audio/{text}`, `/v1/images/*` and `/v1/audio/speech`. Streaming and text requests ignore `Prefer` and stay synchronous.
