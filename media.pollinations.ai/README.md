# media.pollinations.ai 📦

> Media upload service for Pollinations

Upload files and get back a URL to use with Pollinations models.

## 🎯 What it does

- **Upload** media files via `POST /upload`
- **Retrieve** media by id via `GET /:id`
- **Publish** an upload by tagging it — anyone can browse a tag's public gallery via `GET /media?tag=`
- **Delete** your published items via `DELETE /media/:id`
- **CORS enabled** for browser uploads

## 🚀 Quick Start

### Upload a file

Uploads require a pollinations.ai API key. Get one at [enter.pollinations.ai](https://enter.pollinations.ai/keys).

```bash
# Multipart form-data
curl -X POST https://media.pollinations.ai/upload \
  -H "Authorization: Bearer <your-api-key>" \
  -F "file=@image.jpg"

# Stream a large file
curl -X POST https://media.pollinations.ai/upload \
  -H "Authorization: Bearer <your-api-key>" \
  -H "Content-Type: video/mp4" \
  -H "X-File-Name: video.mp4" \
  --data-binary @video.mp4

# Base64 JSON
curl -X POST https://media.pollinations.ai/upload \
  -H "Authorization: Bearer <your-api-key>" \
  -H "Content-Type: application/json" \
  -d '{
    "data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "contentType": "image/png",
    "name": "image.png"
  }'

# Returns:
# {
#   "id": "3f9c1e2a-7b4d-4e2f-9a1c-8d6b5e4f3a2b",
#   "url": "https://media.pollinations.ai/3f9c1e2a-7b4d-4e2f-9a1c-8d6b5e4f3a2b",
#   "contentType": "image/jpeg",
#   "size": 123456,
#   "expiresAt": "2027-01-20T12:00:00.000Z"
# }
```

### Publish to a tag gallery (alpha)

Tags are the publish action: add a `tags` field and the upload becomes publicly
listed in each tag's gallery. Untagged uploads stay unlisted — reachable only
by their unguessable id URL. If storage succeeds while gallery indexing is unavailable, the upload returns `202` with the file URL. Publication retries automatically.

```bash
# Upload + publish
curl -X POST https://media.pollinations.ai/upload \
  -H "Authorization: Bearer <your-api-key>" \
  -F "file=@image.jpg" \
  -F "tags=sunset,landscape"

# Browse a tag's gallery — public, no API key
curl "https://media.pollinations.ai/media?tag=sunset"

# Unpublish + remove (owner's secret sk_ key)
curl -X DELETE https://media.pollinations.ai/media/<id> \
  -H "Authorization: Bearer <your-sk-key>"
```

### Retrieve a file

```bash
curl https://media.pollinations.ai/3f9c1e2a-7b4d-4e2f-9a1c-8d6b5e4f3a2b
# Returns: original file with correct content-type
```

### Check if file exists (HEAD request)

```bash
curl -I https://media.pollinations.ai/3f9c1e2a-7b4d-4e2f-9a1c-8d6b5e4f3a2b
# Returns: 200 with headers, or 404 if not found
```

## 📋 API Reference

### `POST /upload`

Upload a media file. **Requires API key** via `Authorization: Bearer <key>` header or `?key=<key>` query parameter.

**Request:**
- `Content-Type: multipart/form-data` with `file` field (optional `tags` field: comma-separated)
- Or JSON with `Content-Type: application/json`:
  ```json
  {
    "data": "base64-encoded-file-data",
    "contentType": "image/jpeg",
    "name": "image.jpg",
    "tags": ["sunset", "landscape"]
  }
  ```

Tagging **publishes** the upload to each tag's public gallery. `tags` accepts a
comma-separated string (or a JSON array in the JSON format), max 8 tags,
each `lowercase letters, digits, and _.:- (not leading), max 128 chars`.
Publishing requires a key attached to a user account.

**Response:**
```json
{
  "id": "unique-media-id",
  "url": "https://media.pollinations.ai/{id}",
  "contentType": "image/jpeg",
  "size": 123456,
  "expiresAt": "2027-01-20T12:00:00.000Z",
  "tags": ["sunset", "landscape"]
}
```

`expiresAt` is when the file expires unless renewed (see Retention Policy).
`tags` is present only when the upload was tagged.

To renew a file before it expires, use the Extend endpoint (see `POST /media/:id/extend`).
The `expiresAt` value is an ISO 8601 timestamp; compare it with the current time to
determine how many days remain, and call Extend in the final 15 days to reset the
30-day lifecycle.

**Errors:**
- `400` - No file provided, empty file, invalid JSON/base64, or invalid tags
- `413` - File too large (max 400 MiB for multipart/raw uploads; 25 MiB of decoded file data for JSON)
- `429` - Too many requests from one key, IP or account

### `GET /:id`

Retrieve a media file by its id.

**Response:**
- Binary file with correct `Content-Type`
- Tagged uploads and custom-ID uploads: `Cache-Control: no-store`
- Other uploads made with a user-owned key: `Cache-Control: private, max-age=86400`, so a browser copy outlives a delete by at most a day
- Generated files and ownerless uploads: `Cache-Control: public, max-age=31536000, immutable`

**Headers:**
- `Content-Type` - MIME type
- `Cache-Control` - `no-store` for tagged and custom-ID uploads; one day for other owned uploads; immutable otherwise
- `X-Content-Id` - Media id
- `X-Content-Size` - File size in bytes

**Errors:**
- `404` - File not found

### `HEAD /:id`

Check if a file exists without downloading.

**Response:**
- `200` with metadata headers if exists
- `404` if not found

### `GET /media?tag=<tag>` (alpha)

List the public gallery for a tag: every published item carrying that tag, any
owner, newest first. Fully public — no API key.

**Query params:** `tag` (required), `limit` (1–100, default 20), `cursor` (opaque, from a prior response's `nextCursor`).

**Response:** `{ items, nextCursor, hasMore }`. Pass `nextCursor` back as `?cursor=` while `hasMore` is true. Items never expose who uploaded them.

**Errors:**
- `400` - Missing/empty `tag`, or invalid `limit`/`cursor`

### `GET /media/mine` (alpha)

List your uploads and stored image, video and audio results, newest first. An
authenticated generation request adds its result to the end user's library,
including on a cache hit. Requires a user-owned secret API key. A connected
app sees only its own results. Anyone with a file URL can view it.

**Query params:** `limit` (1–25, default 20), `cursor` (from a prior page),
`q` (up to 100 characters: part of an upload's file name or tag, or of the
model that generated a file), `source` (`uploaded` or `generated`), `type`
(`image`, `video` or `audio`).

Listing and Extend share a limit of 60 requests per minute per account at each Cloudflare location. A throttled request returns `429` with `Retry-After: 60`.

**Response:** `{ items, nextCursor, hasMore }`. Each item has `source`
(`uploaded` or `generated`), `name` (the upload's file name, or `null`),
`model` (the model that generated the file, or `null`), its original
`storedAt`, and `expiresAt`.
Listing reads metadata only. Expired, replaced and non-matching files are
skipped, so continue while `hasMore` is true even after a short or empty page.

**Errors:**
- `400` - Invalid `limit`, `cursor`, `q`, `source` or `type`
- `401` - Missing or invalid API key
- `403` - Not a secret key, or key has no user account

### `POST /media/:id/extend`

Send `{"storedAt":"…"}` using the timestamp from your private list and your
secret key. The response includes the confirmed `expiresAt`. Files can be
extended in the final 15 days. A missing, replaced, or inaccessible item
returns 404.

### `DELETE /media/:id` (alpha)

Delete a file you uploaded with a user-owned key: removes the file, its catalog
entry, and all its tags — it disappears from your list and any galleries, and
its URL 404s. **Requires your secret (`sk_`) API key**; publishable (`pk_`)
keys are rejected since anyone can read them out of a public client. A key an
app received through sign-in deletes only that app's uploads.

Every upload made with your user-owned key can be deleted. Its URL 404s at once;
browsers may keep a copy they already downloaded for up to a day. Uploads made
without a user-owned key have no owner and expire on their own (see Retention Policy).

**Response:** `{ "deleted": true, "id": "<id>" }`

**Errors:**
- `401` - Missing or invalid API key
- `403` - Not a secret key, key has no user account, or you (or this app) didn't upload the item
- `404` - Unknown id, or an upload made without a user-owned key

### `GET /`

Service info and health check.



## 💡 Use Cases

### Reference images for image-to-image generation

```bash
# Upload reference image
MEDIA_URL=$(curl -s -X POST https://media.pollinations.ai/upload \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -F "file=@reference.jpg" | jq -r '.url')

# Use with Pollinations image API
curl "https://image.pollinations.ai/prompt/transform%20to%20cyberpunk?image=$MEDIA_URL"
```

### Audio samples for voice cloning

```bash
# Upload audio sample
curl -X POST https://media.pollinations.ai/upload \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -F "file=@voice-sample.mp3"
```

## 🏗️ Development

```bash
# From the repository root (media is a root workspace)
npm install
npm run dev --workspace media.pollinations.ai
```

Production deploys run through the `Deploy / Cloudflare production` workflow.

## 📊 Limits

- **Max file size:** 400 MiB for streamed multipart and raw uploads; 25 MiB of decoded file data for base64 JSON uploads (larger files: use multipart or raw). Existing FormData clients can use the larger limit without changing their request format. The `pollinations.ai` Cloudflare zone must allow at least 425 MB per request to accept 400 MiB uploads.
- **Storage:** Cloudflare R2
- **Default retention:** 30-day lifecycle; a GET refreshes objects once they are at least 15 days old

## 🆔 Identifiers

Each upload gets a unique id. That single id is the storage key, the retrieval id (`GET /:id`), and — for uploads made with a user-owned key — the catalog id you list and delete by. Re-uploading the same bytes yields a new id (no content deduplication).

- **Immutable bytes:** random upload IDs are never reused. Owned random-ID uploads use a one-day browser cache because owners can delete them; tagged and custom-ID uploads use `no-store`; ownerless uploads use long-lived immutable caching.

## 📌 Retention Policy

- **30-day lifecycle:** A GET refreshes an object once it is at least 15 days old, avoiding a storage rewrite on every access. **This applies to published (tagged) items too** — an expired published item keeps its catalog entry in the gallery, but the URL 404s.
- **List and delete (alpha):** Owners list their uploads and generations with `GET /media/mine` and delete their uploads via `DELETE /media/:id` (secret key). Uploads made without a user-owned key can't be listed or deleted — they expire on their own.
- **Publishing (alpha):** Tag uploads (via the `tags` field) to publish them, then list with `GET /media?tag=`. See the API Reference.
- **Abuse/copyright:** For takedown requests, contact the Pollinations team.

## 🔑 Authentication

Uploads require a secret pollinations.ai API key (`sk_`). Get one at [enter.pollinations.ai](https://enter.pollinations.ai/keys).

Pass the key via:
- `Authorization: Bearer <key>` header (recommended)
- `?key=<key>` query parameter

Retrieval (`GET /:id`, `HEAD /:id`) is **public** — no authentication required.

---

Built with 🌸 by [Pollinations.AI](https://pollinations.ai)
