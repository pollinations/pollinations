## Media Storage

Upload images, audio, and video and get back an id and URL. By default, each upload gets a new random id.

Base URL: https://media.pollinations.ai

Stored image, video, audio, and 3D files are linked through `Link: <https://media.pollinations.ai/{id}>; rel="enclosure"`. Image generation and editing preserve this header in both URL and base64 JSON responses; `response_format: "url"` also returns the URL in `data[].url`. Audio JSON responses, such as transcripts and timestamped speech, do not have a stored-file link. Fetching media URLs never triggers generation; missing files return 404. A generated file's ID identifies its request, so a new generation after expiry may replace the file at the same URL. Clients may continue using an older cached result after regeneration.

| Endpoint | Description |
|----------|-------------|
| `POST /upload` | Upload a file, receive a unique media URL |
| `GET /{id}` | Retrieve a previously uploaded file |
| `GET /{id}/metadata` | Get file metadata as JSON |
| `GET /media?tag={tag}` | List the public gallery for a tag (no auth) |
| `GET /media/mine` | List your uploads and generated files, including cached results (secret `sk_` key) |
| `DELETE /media/mine/{id}` | Remove a generated file from your list (secret `sk_` key) |
| `POST /media/{id}/extend` | Extend a library item using its listed `storedAt` timestamp (secret `sk_` key) |
| `DELETE /media/{id}` | Delete a tagged or custom-ID upload you own (secret `sk_` key) |

Upload requires a secret (`sk_`) API key; retrieval is public. Each account can upload up to 100 files a minute; more return `429` with `Retry-After`. Multipart FormData and raw file uploads can reach 400 MiB through `media.pollinations.ai`. Base64 JSON uploads are limited to 25 MiB of decoded file data because they buffer the file in Worker memory; send larger files as multipart or a raw file body. Files use a 30-day lifecycle from upload or the latest refresh. Retrieving the file body refreshes that lifecycle only when the object is at least 15 days old; metadata and HEAD requests do not refresh it.

The upload response includes `expiresAt`, the ISO-8601 time the file expires if nothing renews it. For a link that must last longer, such as one in a README, renew the file before then: fetch it (without `?download=1`) once it is at least 15 days old, or, for an upload made with a user-owned key, use `POST /media/{id}/extend` or the dashboard's Media page in its last 15 days.

The three upload examples below read your secret key from `POLLINATIONS_API_KEY`.

Raw file body (streams to storage and returns a random, unlisted ID). To upload a `.json` file, use the multipart `file` field. A request with `Content-Type: application/json` is parsed as the base64 JSON upload format.

```bash
curl -X POST "https://media.pollinations.ai/upload" \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -H "Content-Type: video/mp4" \
  -H "X-File-Name: video.mp4" \
  --data-binary @path/to/video.mp4
```

Multipart form (browsers, files on disk):

```bash
curl -X POST "https://media.pollinations.ai/upload" \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -F file=@path/to/image.png
```

Base64 JSON (programmatic callers that already hold the bytes):

```bash
curl -X POST "https://media.pollinations.ai/upload" \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"data": "<base64-or-data-uri>", "contentType": "image/png", "name": "image.png"}'
```

**Custom IDs.** Add `id` to a multipart or base64 JSON upload (for example, `-F id=cover.png` or `"id": "cover.png"`). IDs are case-sensitive, start with a letter or digit, and contain up to 128 letters, digits, dots, underscores, or hyphens. A user-owned API key is required. The returned id includes an opaque account prefix; use the returned URL for retrieval. The same ID works independently for different accounts. Existing files or gallery entries return `409` without replacement, including on retries.

**Uploaded inputs.** Files uploaded to `POST /v1/images/edits` as multipart `image` fields or as base64 data URIs in JSON bodies over 1 MiB, and eligible inline media in Chat requests over 16 MiB and Responses requests over 32 MiB with Content-Length, are stored before generation at an unlisted public URL, only for the request to read. They are deleted about two days after the latest upload of the same file; deletion usually follows within another day but can take longer. They are not listed in `GET /media/mine` and cannot be extended. A provider that reads an input after it is deleted fails the generation; that failure is charged only if the provider reports charging for it.

**Privacy.** Add `safe=privacy` (or the `Pollinations-Safe: privacy` header; `safe=true` includes privacy) to strip image metadata such as GPS location, camera details and embedded text before the file is stored. Orientation and colour profile are kept. Images up to 32 MiB are supported; larger images return `413` and unreadable images return `400`. The response carries `X-Safety-Applied: privacy` when metadata was stripped. This has no safety fee. Without it, files are stored byte for byte.

Use `GET /media/mine` with your secret key to list uploads and generated files. Each page contains up to 25 files. Add `q` (up to 100 characters) to search uploads by part of a file name or tag and generated files by part of the model ID, `type=image`, `type=video` or `type=audio` to list one media type, or `source=uploaded` or `source=generated` to list one kind. A filtered page can be short or empty while `hasMore` is true; keep following `nextCursor`. Listing, Extend and Remove share a per-account limit of 60 requests per minute per Cloudflare location. On `429`, wait for the interval in `Retry-After`. The list includes the source, original storage timestamp and expiry of each file. A connected app can list only its own activity. To extend an item in the final 15 days, send its `storedAt` in a JSON body to `POST /media/{id}/extend`. The response contains the confirmed `expiresAt`. Each item's `canDelete` says whether `DELETE /media/{id}` can remove it: every upload made with your user-owned key can be deleted. Its URL stops working at once; browsers may keep a copy they already downloaded for up to a day. Generated files are shared by everyone who sends the same request, so they can't be deleted: send `DELETE /media/mine/{id}` to remove one from your list instead. Its URL keeps working until it expires, and receiving it again puts it back. Lists can show it for a few more seconds. A connected app removes it only from its own list. Files expire after 30 days, but reads refresh retention once a file is at least 15 days old. An ID can be reused only once its file and any gallery entry are gone. A `202` response for a tagged upload means the file is stored and gallery publication will retry automatically. Custom-ID and tagged files are served with `Cache-Control: no-store`, other uploads made with a user-owned key with `private, max-age=86400`, and generated or ownerless files with a one-year immutable cache.

**Tags publish (alpha).** An optional `tags` field (comma-separated string, or a JSON array in the JSON format) publishes the upload into each tag's public gallery, where anyone can list it via `GET /media?tag={tag}`. Untagged uploads stay unlisted; all retrieval URLs are public, not access-controlled. Knowing one custom URL makes other predictable names in that account guessable. Full endpoint reference: https://media.pollinations.ai/openapi.json
