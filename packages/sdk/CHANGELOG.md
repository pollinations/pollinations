# Changelog

All notable changes to `@pollinations/sdk` will be documented in this file.

## [5.1.0-alpha.79] - 2027-01-02

### Fixed

- `ChatResponse.system_fingerprint` now accepts `null`, as allowed by the chat completions API (#24677 by @PMN123).

## [5.1.0-alpha.78] - 2027-01-02

### Fixed

- README and JSDoc show the default image and video seed, 42 (#23346 by @patbing).

## [5.1.0-alpha.77] - 2027-01-02

### Fixed

- React media examples revoke their preview URLs when the result changes or the component unmounts (#23874 by @Dolfijn004).

## [5.1.0-alpha.76] - 2027-01-02

### Fixed

- JSDoc shows the current defaults for the image edit model, the decision model and the key lifetime (#23337 by @patbing).

## [5.1.0-alpha.75] - 2027-01-02

### Fixed

- `NoulQuestion` criteria accept `null` for `true` and `false` (#23045 by @Suraj7450).

## [5.1.0-alpha.74] - 2027-01-02

### Added

- `useEmbeddings()` creates embeddings with the signed-in user's key (#23058 by @Suraj7450).

## [5.1.0-alpha.73] - 2027-01-02

### Added

- `authorizeDevice()` accepts `authBaseUrl` for its device code and token requests (#23418 by @kreggscode).

## [5.1.0-alpha.72] - 2027-01-02

### Fixed

- `authorizeUrl()` accepts an `authBaseUrl` with a trailing slash (#24444 by @aboabainc-stack).

## [5.1.0-alpha.71] - 2027-01-02

### Fixed

- `imageAsync()`, `videoAsync()` and `model3dAsync()` use the image or video timeout instead of the text timeout (#23389 by @kreggscode).

## [5.1.0-alpha.70] - 2027-01-02

### Fixed

- `responses()` and `responsesStream()` send the `safe` option (#23257 by @patbing).

## [5.1.0-alpha.69] - 2027-01-02

### Fixed

- Apps on one origin without an App Key keep separate connections when their `models` differ. People using such an app sign in once more, also when it changes `models` (#24736 by @ayamazohor-ux).

## [5.1.0-alpha.68] - 2027-01-02

### Fixed

- `ChatChoice.finish_reason` accepts provider-specific reasons such as `"max_tokens"`, `null` and a missing value (#24732 by @khushiiii24).

## [5.1.0-alpha.67] - 2026-12-30

### Added

- Chat, text and Responses calls warn once per client when a model uses reasoning tokens and reaches the output limit before an answer. Set `onWarning` to receive each occurrence instead. Usage records expose warning details and daily counts.

## [5.1.0-alpha.66] - 2026-12-26

### Fixed

- Node.js `transcribe()` examples convert the file Buffer to an `ArrayBuffer` with exactly the file bytes (#23852).

## [5.1.0-alpha.65] - 2026-12-26

### Added

- `UsageRecord.input_video_tokens` reports video input tokens in detailed usage records.

## [5.1.0-alpha.64] - 2026-12-23

### Fixed

- `chat()`, `audio()` and `audioSpeech()` send `safe`, typed as `boolean | string` like the API (#23249 by @patbing).

## [5.1.0-alpha.62] - 2026-12-22

### Added
- `safety` model category for the models served at `/v1/moderations`.

## [5.1.0-alpha.61] - 2026-12-19

### Fixed

- `consumeOAuthCallback()` leaves a page's own `?code=` or `?error=` in the
  URL when no login is pending and no `state` came back, instead of stripping
  it and reporting an invalid state (#23468 by @patbing).

## [5.1.0-alpha.60] - 2026-12-17

### Fixed

- `accountKeyUsage()` and `accountEarnings()` accept `format: "csv"`,
  forward it, and return the CSV export as text; `getKeyUsage()` follows
  suit (#23211 by @SvirepyiBambr).

## [5.1.0-alpha.59] - 2026-12-16

### Fixed

- `realtimeUrl()` preserves `ws://` base URLs instead of rewriting them to `wss://` (#23066 by @Likemea).

## [5.1.0-alpha.58] - 2026-12-15

### Fixed

- `PolliProvider` trims trailing slashes from `enterUrl` so `/authorize`, `/api/oauth/token`, and derived `apiBaseUrl` never contain double slashes (#23068 by @Likemea).

## [5.1.0-alpha.57] - 2026-12-15

### Fixed

- `transcribe()` rejects a JSON response body that is not an object with the
  typed invalid-response error instead of returning it (#22588 by
  @kreggscode).

## [5.1.0-alpha.56] - 2026-12-15

### Added

- `responses()` and `responsesStream()` call the Responses API
  (`/v1/responses`), with typed stream events. Both throw when the response
  fails, including an HTTP 200 response with `status: "failed"` (#22485 by
  @patbing).
- `audio()` and `generateAudio()` send `instrumental`, `instructions` and
  `responseFormat`; `audioSpeech()` sends `instrumental`, `instructions` and
  `speed` (#22606 by @patbing).
- `audioTransform()` sends `responseFormat` for `voice-changer` (#22718 by
  @patbing).
- Usage records expose the optional API key fields: the key ID on detailed
  rows, and the key ID and display name on daily rows (#22695 by @Suraj7450).

### Changed

- The `stream` option on `text()` and `chat()` is marked deprecated, since it
  is ignored; the README points to `textStream()` and `chatStream()` (#22731
  by @Suraj7450).

### Fixed

- `createKey()` and `deploySite()` reject a non-object response body with a
  `PollinationsError` (`INVALID_RESPONSE`) instead of returning it (#22729,
  #22784 by @kreggscode).
- `authorizeDevice()` rejects a `null` device-code response with
  `DEVICE_FLOW_INVALID_RESPONSE` instead of throwing a `TypeError` (#22821 by
  @kreggscode).
- The Responses chat transport keeps separate text parts of the same response
  item apart, instead of merging them under one ID (#22749 by @Suraj7450).

## [5.1.0-alpha.55] - 2026-12-14

### Changed

- The Responses chat transport reports every server-run tool call, not only `mcp__` ones, and emits `tool-input-start` as soon as a call begins. Calls to the caller's own `tools` are still ignored.
- The Responses chat transport sends `file` parts with an image media type as `input_image` links, and other `file` parts as `input_file` links. Non-image files require public HTTPS URLs.

## [5.1.0-alpha.54] - 2026-12-14

### Changed

- Video `aspect_ratios` now lists selectable shapes even when a model accepts other inputs. An empty list means the source determines the shape. Generation validation is unchanged.

## [5.1.0-alpha.53] - 2026-12-14

### Added

- Optional `ModelInfo.frame_conflicts` indicates which references cannot be used
  with keyframes. `all` excludes every reference type and `images` excludes only
  `reference_images`.

### Breaking change

- On video models, `max_reference_images` now limits guidance images in
  `reference_images`. It is omitted when no limit is declared. For frame
  controls, check `start_frame` and `end_frame` in `video_capabilities` instead.
  Each accepts one image.

## [5.1.0-alpha.52] - 2026-12-14

### Added

- `ModelInfo` adds `max_reference_audios`, `audio_input_constraints` (per-clip
  and combined length limits, and whether reference audio needs a reference
  image or video) and `transcription_options` (whether a transcription model
  uses `language` and `prompt`).

## [5.1.0-alpha.51] - 2026-12-12

### Fixed

- An asynchronous media submission whose 202 response body is empty or not
  JSON gets the typed invalid-response error instead of a raw `SyntaxError`
  (#22084 by @kreggscode).

## [5.1.0-alpha.50] - 2026-12-12

### Fixed

- `listKeys()` rejects a malformed account key-list response instead of
  returning an empty list (#21547 by @csimplicio10).
- The React Responses chat transport releases the response stream reader when
  it finishes, fails or is cancelled (#21510 by @csimplicio10).
- `authorizeDevice()` rejects a missing or invalid `expires_in`, and treats a
  missing or invalid `interval` as the RFC 8628 default of 5 seconds instead of
  polling without a delay (#20558 by @g33ky00).
- An asynchronous media submission whose 202 response body is `null` gets the
  typed invalid-response error instead of a `TypeError` (#21552 by
  @csimplicio10).

## [5.1.0-alpha.49] - 2026-12-11

### Fixed

- `deleteSite()` and `revokeKey()` cancel the successful response body they
  ignore, so the fetch connection is released instead of staying pinned until
  garbage collection.

## [5.1.0-alpha.48] - 2026-12-10

### Changed

- Source comments use Pollinations Pay for the existing BYOP authorization flow.

## [5.1.0-alpha.47] - 2026-12-10

### Added

- `ModelInfo.aspect_ratios` and `ModelInfo.sizes` list the only aspect ratios
  and width×height values a media model accepts.

## [5.1.0-alpha.46] - 2026-12-10

### Fixed

- `chat()` and `generateText(prompt, { raw: true })` return the refusal as
  `text` for refusal-only completions, like `text()` already does.
- `Retry-After` is read only as delay-seconds (digits) or an HTTP date.
  Values such as `5e2`, `0x10`, `30.5` or `+9999` no longer set
  `retryAfter`, and asctime dates are read as GMT instead of local time.
- `connectRealtime()` rejects and closes the socket when the initial session
  update cannot be sent, instead of never settling. JSON frames that are not
  event objects are ignored.

## [5.1.0-alpha.45] - 2026-12-10

### Added

- `ModelInfo.output_formats` lists an image model's default, native and
  selectable output formats, the inputs each accepts, and suggested animation
  parameters.

## [5.1.0-alpha.44] - 2026-12-07

### Fixed

- `models(kind)` and `audioTransform({ operation })` URL-encode the kind and
  operation like the SDK's other path segments, so an unchecked value from
  plain JavaScript can no longer add `/`, `?` or `#` and send the key to a
  different endpoint.

## [5.1.0-alpha.43] - 2026-12-05

### Removed

- `private` from the `text()`, `textStream()` and `chat()` options. The API
  never read it for text, so it did not keep a generation private; the image
  option was removed earlier for the same reason.

### Fixed

- Generation hooks honor the caller's `AbortSignal` like `cancel()`: an
  already-aborted signal sends nothing, and a later abort keeps the last result
  without setting an error.
- Changing `PolliProvider`'s `appKey` resets authentication to the new app's
  storage namespace.
- `Message` accepts assistant turns with `null` content and `tool_calls`, so
  tool-use history can be passed back without casts.
- The `AudioGenerateOptions.model` doc comment names the real server default,
  `openai/tts-1`.

## [5.1.0-alpha.42] - 2026-12-02

### Changed

- Document comma-separated model lists in the README.

## [5.1.0-alpha.41] - 2026-11-29

### Changed

- Rebuild the SDK with the patched esbuild toolchain.

## [5.1.0-alpha.40] - 2026-11-28

### Changed
- Clarify what to check when a realtime connection fails before opening.

## [5.1.0-alpha.37] - 2026-11-26

### Added
- `connectRealtime()` opens a realtime voice or transcription session on
  `wss://gen.pollinations.ai/v1/realtime` and passes OpenAI Realtime events
  through. `pcm16ToBase64()` and `base64ToPcm16()` convert the 24 kHz mono
  PCM16 the models use. The key comes from `POLLINATIONS_API_KEY` when it is
  not passed.
- `useRealtime()` opens the same session on the signed-in user's key.
- `examples/realtime-voice.html`, a voice chat page that signs in with
  Pollinations and talks with `openai/gpt-realtime-2.1`.

## [5.1.0-alpha.36] - 2026-11-24

### Changed

- Reverts alpha.35's cross-tab key handling. The provider reads the saved key once on page load again; after a 401 it signs out as in alpha.34.

## [5.1.0-alpha.34] - 2026-11-19

### Added

- Image requests accept `outputFormat`, `frameCount`, and `frameDurationMs` for models with selectable GIF output.
- `ModelInfo.health` types the existing model catalog health status, success rate, and request count.
- `separateStems()` submits an audio file for stem separation and returns the ZIP archive.

## [5.1.0-alpha.33] - 2026-11-18

### Changed
- `PolliProvider`'s `appKey` is optional. Without an App Key, sign-in still
  works: the consent screen names the app by its hostname. Dev warnings now
  appear only for an `appKey` that isn't a `pk_` key.

## [5.1.0-alpha.32] - 2026-11-18

### Changed

- Use Pollinations Pay terminology in the README.

## [5.1.0-alpha.31] - 2026-11-17

### Changed
- Docs and type comments describe amounts as US dollars and the two balances as the paid balance and the Quest balance, instead of Pollen.

## [5.1.0-alpha.30] - 2026-11-17

### Added
- `audioSpeech()` accepts `referenceVideo`, the video that `sonilo/sonilo-1.1-sfx` adds sound effects to.

## [5.1.0-alpha.29] - 2026-11-14

### Added
- `ModelInfo.required_safety` exposes the mandatory safety checks applied to a model.

## [5.1.0-alpha.28] - 2026-11-11

### Fixed
- `useAccountKeyUsage` forwards `before_event_id`, so paging with the
  previous page's cursor no longer skips rows that share its timestamp.

## [5.1.0-alpha.27] - 2026-11-06

### Fixed
- `chat()` and `text()` reject buffered completions ending with
  `finish_reason: "error"` instead of returning a partial answer as a success.

## [5.1.0-alpha.26] - 2026-10-31

### Removed
- `KeyInfo.rateLimitEnabled`. `GET /account/key` no longer returns it: from
  2026-11-01 publishable (`pk_`) App Keys only identify an app and can't
  authenticate requests, so no key is rate limited per IP.

## [5.1.0-alpha.25] - 2026-10-29

### Added
- `isOutageError(error)` tells a Pollinations outage (a 5xx, or no response)
  from a request error such as 401 or 403. Exported from `@pollinations/sdk`
  and `@pollinations/sdk/react`.

### Changed
- Account hooks retry on their own every 30 seconds while an outage lasts. A
  network failure is a `PollinationsError` with status `0` and code
  `NETWORK_ERROR`, so `isOutageError` recognises it.

## [5.1.0-alpha.24] - 2026-10-28

### Fixed
- `imageUrl()` returns the stored media URL from the `rel="enclosure"` Link
  header instead of an unauthenticated generation URL, and throws
  `NO_IMAGE_URL` when it is absent. `ImageResponse.url` from `image()` is that
  URL, or `""` without the header.
- `accountUsage()` and `accountKeyUsage()` accept and forward
  `before_event_id`; `UsageRecord` exposes `cursor_event_id`, so pages no
  longer skip records that share a timestamp.
- Aborting `authorizeDevice()` also aborts an in-flight token poll, and
  `poll()` rejects with `CANCELLED` instead of returning a token.
- `text()` and `textStream()` return refusal text instead of an empty answer.
- The React Responses chat transport shows refusal deltas as answer text.

## [5.1.0-alpha.23] - 2026-10-28

### Fixed
- Video responses expose the stored media URL from the `rel="enclosure"` Link
  header, or `undefined` if absent, instead of the generation URL. `videoUrl()`
  returns that shareable file URL or throws `NO_VIDEO_URL` when it is absent;
  `video()` still returns the video buffer.

## [5.1.0-alpha.22] - 2026-10-27

### Security
- `image()`, `video()` and `audio()` no longer add the API key to the request
  URL as `?key=`. The key is sent only in the `Authorization` header, so it
  stays out of proxy and HTTP debug logs.

## [5.1.0-alpha.21] - 2026-10-23

### Added
- `decision` model category for models served at `/alpha/decisions`.

## [5.1.0-alpha.20] - 2026-10-22

### Added
- `deploySite()`, `listSites()` and `deleteSite()` publish static sites at
  `https://<name>.pollinations.app` with inline files (up to 5 MB per
  request). Keys need the `machines` account permission.

## [5.1.0-alpha.19] - 2026-10-14

### Fixed
- Errors whose body is `{ error: "message" }`, such as `accountEarnings()`
  failures, keep the server's message instead of a generic
  `Request failed with status N`.

## [5.1.0-alpha.18] - 2026-10-14

### Added
- Headless image, text, audio, video and transcription hooks with cancellation
  and rerun, using the signed-in user's key.
- A `useChat` transport for `/v1/responses`, including server-run tool results,
  conversation history and usage. `ai` remains an optional peer dependency.

## [5.1.0-alpha.17] - 2026-10-14

### Added
- `model3d()` returns 3D files with their MIME type and a keyless URL;
  `models("3d")` lists the available models.
- `modelStatus()` returns typed model health rows and column metadata.
- `audioSpeechWithTimestamps()` returns base64 audio, the original character
  alignments and word timings grouped from normalized text when available.

## [5.1.0-alpha.16] - 2026-10-14

### Changed
- README Discord link points to `discord.gg/k9F7SyTgqn`; the old invite
  link no longer works.

## [5.1.0-alpha.15] - 2026-10-13

### Changed
- README and JSDoc examples use `publisher/model` IDs, such as
  `black-forest-labs/flux.1-schnell` instead of `flux`. Short aliases still work.
- Key `models` and `allowedModels` accept model IDs that allow only that
  model, next to categories. A model ID no longer widens to its category.

### Added
- `models(kind)` and `getModels(kind)` list one kind of model: `text`, `image`,
  `video`, `audio` or `embeddings`.
- `UsageRecord.input_cache_write_tokens`: prompt tokens written to the cache,
  billed at the cache-write rate. Reads stay in `input_cached_tokens`.

### Removed
- `textModels()`, `imageModels()`, `getTextModels()` and `getImageModels()`.
  Use `models("text")` or `getModels("text")`, and the same with `"image"`.
- `Conversation` and `conversation()`. Nothing used them; keep the history in
  your own `messages` array and pass it to `chat()` or `chatStream()`.

### Fixed
- `upload()` keeps an uploaded `File`'s name instead of always sending
  `upload`, so the media service can detect its type from the extension.
- `accountUsage({ format: "csv" })`, `accountUsageDaily({ format: "csv" })`,
  `getUsage()` and `getDailyUsage()` return the CSV export as a string instead
  of throwing a JSON `SyntaxError`.
- `chatStream()` rejects prematurely closed responses without a terminal
  finish event or `[DONE]` instead of silently returning partial text.
- `transcribe()` derives unnamed audio Blob filename extensions from their MIME
  types, excluding parameters and normalizing `x-` prefixes and MPEG to MP3.
  File names, upload contents, and the MP3 fallback are preserved.

## [5.1.0-alpha.14] - 2026-10-08

### Changed
- `ChatOptions.routing` is sent as `metadata`, with `text` as `metadata.model`.
  Floret no longer accepts a top-level `routing` object.

## [5.1.0-alpha.13] - 2026-10-07

### Added
- `referenceImages`, `referenceVideos`, and `referenceAudios` on video options
  accept a URL or an array of URLs for guidance. `referenceImage` continues
  to control first/last frames separately.

## [5.1.0-alpha.12] - 2026-10-06

### Removed
- `imageGenerate()` no longer takes `n` and always returns one image. The API
  generates one image per request and rejects `n` above 1.

## [5.1.0-alpha.11] - 2026-10-06

### Fixed
- `transcribe()` keeps an uploaded `File`'s name instead of always sending
  `audio.mp3`. Providers that read the format from the extension, such as
  `openai/gpt-transcribe`, rejected WAV and other non-MP3 uploads.

## [5.1.0-alpha.10] - 2026-10-06

### Fixed
- `authorizeDevice().poll()` errors keep the token endpoint's HTTP status
  instead of always reporting 400.

## [5.1.0-alpha.9] - 2026-10-06

### Added
- `questPollenOnly` on `createKey()` options and on `KeyInfo`, `AccountKey`
  and `CreatedKey`: the key never spends paid Pollen, and requests stop when
  Quest Pollen runs out.

### Changed
- `allowedModels` restricts a key to model categories (text, image, video,
  audio, 3d, embedding, realtime). A model ID allows its whole category.

## [5.1.0-alpha.8] - 2026-10-04

### Added
- `embeddings()` for `/v1/embeddings`, with the `Embedding*` types.
- `audioTransform()` for voice-changer and voice-isolator, and `referenceAudio`
  on speech options.

### Fixed
- `generateText({ raw: true })` sends `systemPrompt` and `json` like the
  non-raw path.
- Base64 images keep the media type the API sends instead of always PNG.
- Cancellation stays active while a response body is read, and an
  already-aborted signal rejects before the request is sent.
- `PolliProvider` validates restored keys, recovers from browser auth failures,
  and keeps the saved key when a re-login fails.

## [5.1.0-alpha.7] - 2026-09-05

### Added
- `ChatOptions.routing` for per-capability model overrides on router models,
  with the `CHAT_ROUTING_CAPABILITIES` constant and `ChatRouting` types.
- `resolution` on image and video generation options and `ModelInfo.resolutions`.

### Changed
- `PolliProvider` now uses OAuth authorization-code + PKCE, keeping delegated
  API tokens out of callback URLs without changing its public API.
- Chat streaming uses `eventsource-parser` for standard SSE event boundaries,
  multiline data, and comments. Events need a terminating blank line; incomplete
  events at EOF are discarded. Stops at `[DONE]` and releases the connection;
  cancellation and streamed error handling are preserved.

## [5.1.0-alpha.6] - 2026-08-23

### Changed
- Simple text generation and streaming now delegate to the canonical chat
  request and SSE implementations without changing their public API.

## [5.1.0-alpha.5] - 2026-07-14

### Added
- Added `UploadOptions.tags` for publishing multipart uploads to public tag galleries.

### Changed
- Media upload response types now match unique-id storage and optional tags.

## [5.1.0-alpha.4] - 2026-07-14

### Removed (Breaking)
- Removed automatic request retries and the `maxRetries` client option.

### Changed
- Seed values, including `-1`, are passed through for the API to resolve.
- Video duration validation is left to each model's API contract.
- `PollinationsError.retryAfter` reflects only the server's `Retry-After` header.

## [5.1.0-alpha.3] - 2026-07-10

### Removed (Breaking)
- Removed retired user and model tier fields from the SDK types, including
  `AccountProfile.tier`, `AccountProfile.nextResetAt`, `UserInfo.tier`,
  `AccountKey.permissions.tier`, `ModelInfo.tier`, and `ModelTier`. This release
  must ship with the Enter and Gen deployment that removes tier/drip behavior.

## [5.1.0-alpha.2] - 2026-07-02

### Changed
- `authorizeDevice()` is now a spec-compliant RFC 8628 client: requests are
  form-encoded, polling goes through the standard OAuth token endpoint
  (`/api/oauth/token`) and includes `client_id`, and `slow_down` responses back
  off by 5 seconds. Requires the enter.pollinations.ai deploy that ships the
  OAuth 2.1 endpoints (publishes under the `alpha` dist-tag; sync production
  right after merging).

## [5.1.0-alpha.1] - 2026-06-12

### Removed (Breaking)
- Removed the `./client` subpath export. It resolved to exactly the same files
  as the package root; import from `@pollinations/sdk` instead.

### Changed
- The model catalog no longer silently drops models whose `category` is not in
  `MODEL_CATEGORIES`. Unknown categories (e.g. ones added to the registry after
  this SDK release) now pass through `fetchModelCatalog()` and sort after the
  known categories.
- HTTP error parsing is now one shared parser for the client and the react
  hooks. Unified semantics: nested `{error: {...}}` envelopes and flat error
  bodies are both understood everywhere; the default error code without an
  explicit `code` in the body is `UNKNOWN_ERROR` (`UNAUTHORIZED` on 401 — the
  hooks previously defaulted to `HTTP_ERROR`); `Retry-After` is parsed on every
  status (seconds or HTTP date, capped at 300s) with a 60s default on 429.

## [5.0.0] - 2026-06-01

### Removed (Breaking)
- Removed speculative, never-used helpers from the public API surface:
  - `generateImages()` / `generateVideos()` — batch generation across multiple different prompts
  - `generateImageWithProgress()` — image generation with progress polling
  - `showImage()` / `displayImage()` — browser DOM helpers
  - Associated types: `BatchResult`, `AwaitOptions`, `ProgressStatus`

  Generating multiple images for a single prompt remains available via the
  documented `generateImage({ n })` / `imageGenerate({ n })` helpers. For
  multiple distinct prompts, call `generateImage()` per prompt (e.g. with
  `Promise.all`).

## [4.1.0] - 2026-03-05

### Added
- **Speech-to-Text (STT)**: `transcribe()` method and helper for audio transcription via `/v1/audio/transcriptions` (whisper-large-v3, scribe models)
- **Media Upload**: `upload()` method for uploading images, audio, and video to `media.pollinations.ai` with content-addressed deduplication
- **BYOP (Bring Your Own Pollen)**: `authorizeUrl()` to build authorization URLs that let users grant apps access to their Pollen balance with model/budget/permission scoping
- **Account endpoints**:
  - `accountProfile()` / `getProfile()` - Get user profile (GitHub username, image)
  - `accountBalance()` / `getBalance()` - Get pollen balance
  - `accountUsage()` / `getUsage()` - Get detailed usage history with pagination
  - `accountUsageDaily()` / `getDailyUsage()` - Get daily aggregated usage
  - `validateKey()` - Validate API key and inspect permissions, budget, expiry
- New types: `TranscribeOptions`, `TranscriptionResponse`, `TranscriptionVerboseResponse`, `UploadOptions`, `UploadResponse`, `AuthorizeOptions`, `AccountProfile`, `AccountBalance`, `UsageRecord`, `UsageResponse`, `DailyUsageRecord`, `DailyUsageResponse`, `KeyInfo`, `AccountPermission`

## [4.0.1] - 2026-01-10

### Changed
- Removed React hooks (will be re-added in future release)
- Removed feed subscriptions (used deprecated endpoints)
- Reorganized package to `packages/sdk` directory structure
- Simplified build configuration
- All endpoints now use gen.pollinations.ai

## [3.0.3] - 2026-01-10

### Fixed 
- Created a single sdk package with react + frontend + backend support.
- Updated README.md to reflect new usage instructions for react hooks from '@pollinations/sdk'.

### Renamed 
- Renamed package from `pollinations-react` to `@pollinations/sdk`.

### Improved
- Updated package.json with new name, version, description, and keywords and authors.
- Updated tsup.config.ts to build a single package instead of separate react and node builds.
- Updated src/index.ts to export react hooks and types from a single entry point.

## [3.0.2] - 2026-01-10

### Improved
-   Enhanced error handling for network issues and invalid responses across all hooks
-  Added video generation support with `usePollinationsVideo` hook:
    - `GET /video/{prompt}` with query parameters
    - Supports options: model, seed, duration, fps, dimensions
- Updated the index.d.ts file to include type definitions for `usePollinationsVideo`

## [3.0.1] - 2025-12-24

### Fixed

-   Fixed all hooks pointing to correct `gen.pollinations.ai` endpoints:
    - Text: `GET /text/{prompt}` with query parameters
    - Chat: `POST /v1/chat/completions`
    - Image: `GET /image/{prompt}` with query parameters
    - Text models: `GET /text/models`
    - Image models: `GET /image/models`
-   `usePollinationsText` now uses GET requests with URI-encoded prompts (matching image behavior)
-   `usePollinationsImage` now returns consistent `{ data, isLoading, error }` object instead of string
-   Added AbortController to `usePollinationsChat` for proper request cancellation
-   Added input validation: seed (32-bit), model (non-empty string), dimensions (64-2048px)
-   Added JSON parse error handling with try-catch blocks
-   Added systemPrompt whitespace validation
-   Added type parameter validation for `usePollinationsModels` ("text" or "image")
-   Fixed CHANGELOG claims about TypeScript (source remains JavaScript with TypeScript definitions)

## [3.0.0] - 2024-12-05

### ⚠️ Breaking Changes

-   **New API Gateway**: All hooks now use `gen.pollinations.ai` instead of legacy endpoints
-   **New return shape**: `usePollinationsText` now returns `{ data, isLoading, error }` instead of just `string | null`
-   **TypeScript rewrite**: Full TypeScript type definitions (separate `.d.ts` files)

### Added

-   `usePollinationsModels` hook to fetch available models
-   `apiKey` option for all hooks (supports `pk_` and `sk_` keys)
-   AbortController support for request cancellation
-   Consistent `{ data, isLoading, error }` return pattern
-   ESM and CommonJS dual build
-   Source maps for debugging

### Changed

-   `usePollinationsText` returns `UseTextResult` object instead of raw string
-   `usePollinationsChat` returns `UseChatResult` with `sendMessage`, `reset`, `isLoading`, `error`
-   `usePollinationsImage` now returns object instead of URL string
-   Default model changed to `openai` for text, `flux` for images

### Removed

-   `lodash.memoize` dependency (uses React built-in memoization)
-   Legacy `gen.pollinations.ai` and `image.pollinations.ai` endpoints

## Migration from v2.x

```tsx
// v2.x
const text = usePollinationsText("prompt", { model: "openai" });
if (text) {
    /* use text */
}

// v3.x
const { data, isLoading, error } = usePollinationsText("prompt", {
    model: "openai",
});
if (data) {
    /* use data */
}
```
