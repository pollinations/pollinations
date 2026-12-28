---
name: polli
description: Generate images, text, audio, video, and transcribe speech via the Pollinations API using the polli CLI. Use when asked to generate media, call pollinations.ai, check account balance, list models, manage API keys, inspect quests, manage agents or my-models, manage uploaded media, publish a static site, or run polli commands.
allowed-tools: Bash(polli *)
---

# polli — Pollinations CLI

Thin wrapper around `gen.pollinations.ai`. Generates images, text, audio, video; transcribes speech; manages API keys, usage, quests, agents, media, and your own community models (my-models).

If `polli` is not installed, run `npm i -g @pollinations/cli@latest` (provides the `polli` binary).

When reporting balances or charges, use **credits**, **paid credit** and **quest credit**. Quote amounts in US dollars. Keep the original field names in JSON.

## When to use this skill

- User asks to **generate an image / text / audio / video** via pollinations
- User mentions **polli, pollinations, pollinations.ai**
- User wants to **transcribe speech** or run TTS
- User asks about their **balance, usage, or API keys**
- User wants to **browse or filter available models**
- User wants to inspect **quests** or manage or check the health of their own community models (**my-models**)
- User wants to create or update a hosted prompt **agent**
- User wants to **list, extend, or delete their uploaded or generated media**
- User wants to **publish a website or web app** they built

More Pollinations skills (REST API, SDK, Bring Your Own Pollen, quest contributions): `npx skills add https://gen.pollinations.ai`, or read the [skills index](https://gen.pollinations.ai/.well-known/agent-skills/index.json).

For agent-assisted login, use `polli --json auth login --no-browser`. Read stderr while the command runs and show the user the verification URL and user code so they can review access. On approval, stdout contains one JSON result: `{"authenticated":true}`. Tokens are stored locally and never included in that result.

## Quick reference

| Intent | Command |
|---|---|
| Log in once | `polli auth login` |
| Agent-assisted login | `polli --json auth login --no-browser` |
| Store an existing key | `printf '%s' "$POLLINATIONS_API_KEY" \| polli auth login --with-token` |
| Generate image | `polli gen image "<prompt>" --output out.png` |
| Generate text | `polli gen text "<prompt>"` |
| Text with stdin as context | `echo "<ctx>" \| polli gen text "<question>"` |
| Describe an image (vision) | `polli gen text "what is this?" --image <url>` |
| One-shot TTS | `polli gen audio "<text>" --output speech.mp3` |
| Speak out loud | `polli gen audio "<text>" --play` (uses `afplay` on macOS; `ffplay`/`mpv`/`mpg123` on Linux) |
| Generate video | `polli gen video "<prompt>" --output out.mp4` |
| Generate a 3D model | `polli gen 3d "<prompt>" --output out.glb` (or `--image <url>` for image-only models) |
| Embed text | `polli gen embeddings "<text>" ["<text2>" ...]` (one vector per line; also reads stdin) |
| Typed decision | `polli gen decide request.json --json` (`{"state": ..., "questions": {"team": {"type": "choice", "instructions": "...", "criteria": {"billing": null, "support": null}}}}`; types `choice`, `score`, `noul`; also reads stdin) |
| Change a voice | `polli gen audio-voice-change talk.mp3 --voice nova` |
| Isolate speech | `polli gen audio-isolate interview.mp4` (strips music/noise) |
| Split a song into stems | `polli gen audio-stems song.mp3` (`--stems 6` for drums, bass, guitar, piano) |
| Speech + character timings | `polli gen audio "<text>" --timestamps` (also writes `speech.mp3.json`) |
| Transcribe audio | `polli gen transcribe path/to.mp3` |
| Upload a local file | `polli upload path/to.png` (prints public URL) |
| Manage your media library | `polli media list` (uploads and generated files with expiry; `--source --type --search --limit --cursor --all`) |
| Extend a file's life | `polli media extend <id>` (when 15 days or less remain; `--stored-at <iso>` skips the lookup) |
| Delete or unlist media | `polli media delete <id>` (asks confirmation unless `--yes`; removes generated files from your list only) |
| List all models | `polli models` |
| Search models | `polli models <query>` (`--source official\|community`, `--reliability all`) |
| Discover voices | `polli models --type audio --voices` (one line per model) |
| Filter models by type | `polli models --type image` (text, decision, image, audio, video, 3d, embedding, realtime) |
| Model health + latency | `polli models --stats` (default 60m, `--window <min>`) |
| Check balance | `polli usage` |
| Developer earnings | `polli earnings` (`--days <n>`) |
| List your quests + claim state | `polli quests` (filters: `--open --claimable --claimed --closed --coming-soon`) |
| Manage prompt agents | `polli agents list` |
| Manage your community models | `polli my-models list` |
| Check a model's success rate, listing status, and failures | `polli my-models health <id>` |
| Update the CLI | `polli update` (global installs only; npx/local get instructions) |
| Use Pollinations agents in Zed or JetBrains (ACP) | `polli acp [agent]` as the editor's agent server command; editor MCP servers become agent tools |
| Connect a coding harness to Pollinations | `polli harness <bloom\|claude-code\|codex\|crumb\|dsh\|hermes\|opencode\|openclaw\|pi\|prime\|tgpt\|vibe> on` (available adapters: `polli harness --help`) |
| Start a Linux sandbox (alpha) | `polli sandbox create` (`--timeout <seconds>` to keep it running without ssh, `0` until you pause or kill it; `pollinations-large` as the template for 4 vCPU and 8 GB; then `list`, `logs <id>`, `timeout <id> <seconds>`, `pause <id>`, `kill <id>`); the default template comes logged in, with the coding harnesses |
| ssh / scp / rsync into a sandbox | `ssh <sandbox-id>.polli`. Port forwarding (`ssh -L 3000:localhost:3000 <sandbox-id>.polli`) and VS Code Remote-SSH work. An open connection keeps the sandbox running and paid; it pauses 15–20 minutes after the last one closes (5–10 on Windows) |
| Publish a static site | `polli sites deploy ./dist --name my-app` (prints `https://my-app.pollinations.app`; then `list`, `delete <name>`) |
| Machine-readable output | append `--json` to any command |

## Setup

One-time: `polli auth login` (device-flow; creates a key with `profile`, `usage`, and `keys`). To store an existing key, run
`printf '%s' "$POLLINATIONS_API_KEY" | polli auth login --with-token`. Verify
with `polli auth status` (or `polli whoami`).
Override the stored key for a single command with `--key <key>`, or set `POLLINATIONS_API_KEY` in the environment.
For isolated staging (pollinations.dev), set `export POLLINATIONS_ENV=isolated-staging` in a dedicated shell. Check `polli auth status` for `isolated-staging` and the .dev hosts before running `polli auth login`. Older versions can ignore the setting and use production. This profile ignores exported production keys and URL overrides. Run the usual commands in that shell.

## Recipes

### Generate an image to a file
```bash
polli gen image "a fox reading a book, studio ghibli style" --output fox.png
```
Defaults: `tongyi-mai/z-image-turbo` at the model's default size; an edit without `--width`/`--height` keeps the source image's aspect ratio. Without `--output` the file is `image.<ext>`, with the extension inferred from the response's `Content-Type` (`tongyi-mai/z-image-turbo` and `black-forest-labs/flux.1-schnell` return JPEG, so `image.jpg`); an explicit `--output` is used as given. Pick a different model with `--model black-forest-labs/flux.1-schnell` (see `polli models --type image`). For edits / img2img, pass one or more `--image <url>` flags — **must be public http(s) URLs**, local paths are rejected client-side. **Only models that list `"image"` in `input_modalities` actually consume the flag** — `black-forest-labs/flux.1-schnell` and `tongyi-mai/z-image-turbo` are text-only and will silently ignore `--image`. Find i2i-capable models with `polli models --type image --json | jq -r '.[] | select(.input_modalities | contains(["image"])) | .name'` (common choices: `google/gemini-2.5-flash-image`, `black-forest-labs/flux.1-kontext-pro`, `prunaai/p-image-edit`). To use a local file, upload it first with `polli upload` (see next recipe). **Img2img models may treat `--width`/`--height` as a hint** and keep the source aspect — check the output with `file`/`ffprobe`; if the aspect matters, pre-crop the source or crop afterwards.

### Upload a local file to get a public URL
```bash
URL=$(polli upload cat.png)
polli gen image "make the cat purple" --image "$URL" --output purple.png
```
`polli upload <file>` streams one raw-file request to `media.pollinations.ai` (400 MiB max; 30-day lifecycle, refreshed by GETs once the object is at least 15 days old). Each upload receives a unique id. Human mode: URL on stdout and id/size/contentType on stderr. `--json`: full upload response on stdout. The returned URL is public (no auth to fetch) and works anywhere `--image` is accepted — `gen image`, `gen video`, etc.

### Manage your media library
```bash
polli media list
polli media list --source uploaded --type image --search cat --json
polli media extend <id>
polli media delete <id>          # asks for confirmation with name and id
polli media delete <id> --yes    # scripts and agents
```
`polli media` works on `media.pollinations.ai` with your secret `sk_` key. `list` shows each file's name, id, source, upload date, `expiresAt`, and days left, with color states (red expired, yellow 15 days or less, green more). Each page holds up to 25 items (`--limit`); `--cursor <nextCursor>` continues a page and `--all` follows every page. `ls` and `rm` are aliases.

`extend` renews a file with 15 days or less left and returns the confirmed `expiresAt`. It looks up the file's current `storedAt` from your library (or accepts `--stored-at <iso>` to skip the lookup) and prints the previous and new expiry. It does not revive an expired file, and `polli` never refreshes uploads in the background. The API rejects files with more than 15 days left; that error is shown as-is.

`delete` always shows the file name and id in the confirmation prompt. Deleting an upload (`DELETE /media/{id}`) removes the file and its URL stops working at once. A generated file cannot be deleted because it is shared; for those, `delete` removes the file only from your library (`DELETE /media/mine/{id}`) and the URL keeps working until it expires. If stdin is not a terminal, `delete` refuses unless you pass `--yes`. On cancel, nothing is deleted.

JSON output: `list` prints the API page (`items`, `nextCursor`, `hasMore`); `extend` prints `{ "id", "previousExpiresAt", "expiresAt" }`; `delete` prints `{ "id", "deleted": true }` or `{ "id", "removed": true }`, or `{ "id", "cancelled": true }` when cancelled. Listing, extending and deleting share a limit of 60 requests per minute per account.

### Generate text
```bash
polli gen text "summarize the three laws of robotics"
```
Save to file: `--output summary.txt`. Use `--system "<msg>"` to set system prompt. For reasoning models, pass `--reasoning low|medium|high` to control reasoning effort. **Only send `--reasoning` to models where `reasoning: true`** in `polli models --type text --json` — the flag is not validated client-side, and non-reasoning models may silently accept it (openai), ignore it, or return a 400 (mistral).

`--model` also takes a comma-separated list of up to four models of the same category, tried in order on retryable upstream failures (`--model openai/gpt-5.4-nano,deepseek/deepseek-v4.1-flash`); each is charged at its own price, and only the model that answers is charged.

### Describe an image with a vision model
```bash
URL=$(polli upload selfie.jpg)
polli gen text "turn this person into a cartoon pet in one playful sentence" --image "$URL"
```
`gen text --image <url...>` attaches one or more **public https URLs** as an OpenAI-style multimodal message — repeatable for multi-image prompts. Local paths aren't supported; run them through `polli upload` first (see the upload recipe above). **Only text models with `"image"` in `input_modalities` actually read the image** — filter with `polli models --type text --json | jq -r '.[] | select(.input_modalities | index("image")) | .name'`. Non-vision models silently ignore the attachment. Good defaults: `openai`, `gemini`, `claude`.

### Pipe stdin as context into text generation
```bash
cat README.md | polli gen text "what does this project do?"
```
stdin becomes context; the positional argument is the question.

### Interactive chat session
```bash
polli gen chat --model openai/gpt-5.4-nano --system "you are a terse assistant"
```
Slash commands inside the session: `/exit`, `/clear`, `/save <path>`.

### Text-to-speech
```bash
polli gen audio "hello world" --voice nova --output hello.mp3
echo "long script" | polli gen audio --voice nova --output out.mp3
```
Without `--voice`, the API uses the model's default voice. Voices differ per model: `polli models --type audio --voices` lists each model's voices, so pass the matching `--model` with `--voice`. Format defaults to mp3; `--format opus|aac|flac|wav` to change. Accepts stdin (same as `gen text`). Add `--play` to save and then play the audio back (handy for narration/demos). Playback starts after the file is fully written, and the command blocks until playback finishes — if you want fire-and-forget, wrap in a subshell: `( polli gen audio "..." --play & )`. Player on macOS: `afplay`; on Linux it tries `ffplay`, then `mpv`, then `mpg123` in that order.

### Design a voice (elevenlabs/voice-design-v4)
```bash
polli gen audio "<100-1000 characters to read>" --model elevenlabs/voice-design-v4 --instructions "A calm older sailor with a low, gravelly voice" --output voice.mp3
```
An identical request returns the same cached audio; change `--seed` for another voice. `--instructions` describes the voice (20-1000 characters); `--voice` is not supported. Formats: mp3, opus, pcm.

### Generate music (elevenlabs/music-v2)
```bash
polli gen audio "lofi hip-hop beat" --model elevenlabs/music-v2 --duration 30 --instrumental --output track.mp3
```

### Generate sound effects (elevenlabs/eleven-text-to-sound-v2)
```bash
polli gen audio "thunderclap with heavy rain" --model elevenlabs/eleven-text-to-sound-v2 --duration 5 --output thunder.mp3
```
Text-to-sound-effect via ElevenLabs (aliases: `sfx`, `sound-effects`). `--duration` 0.5–30s (omit to let the model pick). Billed per second of output (~$0.004/s, capped at $0.12 for a full 30s).

### Multilingual TTS (elevenlabs/eleven-multilingual-v2)
```bash
polli gen audio "Bonjour, ceci est un test" --model elevenlabs/eleven-multilingual-v2 --voice rachel --output fr.mp3
```
Stable, lifelike TTS across 29 languages (aliases: `multilingual-v2`, `eleven-v2`) — a non-alpha alternative to `elevenlabs/eleven-v3`.

### Estimate the cost before generating
```bash
polli gen image "a fox" --model flux --estimate
polli gen video "a spacecraft landing on mars" --model veo --duration 8 --audio --estimate
```
`--estimate` reads the public model list (`/image/models`), prints the estimated cost in dollars for that request and exits without generating. Per-image, per-megapixel and per-second rates, plus fixed per-generation fees, give a number; token-billed models (e.g. `gpt-image-2`, `nanobanana`) print `estimate: unknown` with their rates, because the charge depends on usage the provider reports afterwards. `--json` adds `pollen`, in dollars (null when unknown), and the per-rate `lines`.

### Generate video
```bash
polli gen video "a spacecraft landing on mars" --model alibaba/wan-2.2-fast --duration 5 --output mars.mp4
```
Cheapest path: `--model alibaba/wan-2.2-fast` at ~$0.01/sec, **fixed 5-second output** (any `--duration` value is ignored — you always pay for and receive 5 sec). For image-to-video, pass `--image <url>` with a **public HTTPS URL** (local file paths and 404/rate-limited hosts will fail with a server error).

For video models that support guidance media, pass public URLs with `--reference-images`, `--reference-videos`, or `--reference-audios`. These are separate from the start/end frames sent with `--image`. `--estimate` does not support guidance inputs.

**Flag support varies per model and is not enforced client-side.** `--duration`, `--aspect-ratio`, and `--audio` are forwarded to the server but may be silently ignored — verified on `wan-fast` where duration is locked to 5s, `--aspect-ratio 9:16` still returns 16:9, and `--audio` produces no audio track. Always inspect the output (`file`, `ffprobe`) before trusting a flag worked. Check `polli models --type video --json` for per-model capabilities.

**`--stats` covers video and 3D too.** Their requests are recorded as image events, and `polli models --type video --stats` (or `--type 3d`) labels the rows by the catalog category. Price and description fields are in `polli models --type video --json`.

### Generate a 3D model
```bash
polli gen 3d "a red fox" --output fox.glb
polli gen 3d --image https://media.pollinations.ai/abc --resolution high
```
`--model` defaults to `hyper3d/rodin-2.5` for a text-only prompt and `microsoft/trellis-2` once `--image <url>` is given (public http(s), upload local files first with `polli upload`) — `trellis-2` is **image-to-3D only** and rejects a bare prompt. `--resolution low|medium|high` only affects `trellis-2`. The output extension is inferred from the response's `Content-Type`, not the model name: `nvidia/asset-harvester` returns a Gaussian Splat `.ply`, everything else returns `.glb`. `hyper3d/rodin-2.5` and `nvidia/asset-harvester` require the paid balance.

### Generate embeddings
```bash
polli gen embeddings "first text" "second text" --model google/gemini-embedding-2
printf 'first\nsecond\n' | polli gen embeddings          # one input per stdin line
```
Prints one JSON array per input, in input order, one per line (pipe/`jq`-friendly). `--dimensions <n>` (128-4096), `--task-type` (Gemini retrieval hint), and `--input-type query|document` (Cohere) are optional. `--json` prints the full response including `usage`.

### Change, isolate or split audio
```bash
polli gen audio-voice-change talk.mp3 --voice nova --format wav
polli gen audio-isolate interview.mp4
polli gen audio-stems song.mp3 --stems 6
```
`audio-voice-change` re-speaks a **local** audio file in another voice (preset name or ElevenLabs voice ID) — default output `voice.<format>`. `audio-isolate` strips music/background noise from local audio **or video**, keeping only speech — default output `isolated.mp3`. `audio-stems` splits a **local** audio file (up to 50 MB) into one 128 kbps MP3 per stem in `<name>-stems/` next to the input (or `--output <dir>`): the default `--stems 2` gives vocals and instrumental, `--stems 6` vocals, drums, bass, guitar, piano and other at twice the price (`polli models stem-separation`). `--json` lists the saved stems in `files`. All three upload the file as multipart form data (the old names `voice-change` and `isolate` still work); ElevenLabs requires **at least 4.6 seconds** of audio for isolation, shorter clips fail with the API's `audio_too_short` error.

### Speech with character-level timestamps
```bash
polli gen audio "Hello world" --timestamps
```
Saves the audio as usual (`speech.mp3` by default) and appends `.json` to its path for the `alignment`/`normalized_alignment` character timings. Only `elevenlabs/eleven-v3`, `elevenlabs/eleven-flash-v2.5`, and `elevenlabs/eleven-multilingual-v2` support this — other models fail with the API's error message.

### Transcribe audio to text
```bash
polli gen transcribe recording.mp3 --language en
```
Models: `openai/whisper-large-v3` (default), `elevenlabs/scribe-v2`, `assemblyai/universal-2`, `assemblyai/universal-3.5-pro`. Accepts common audio formats (mp3, wav, m4a, flac, ogg); non-audio input (e.g. a `.txt` file) returns a clear `400 invalid_request_error: extension "txt" not supported` — no need to pre-validate with `file`. Default output is the plain transcript on stdout as a single line (pipe-friendly). Use `--json` for structured output: **whisper** and **AssemblyAI** return timing data when requested through the API; **scribe** returns only `{text: "..."}` — use whisper or AssemblyAI if you need timing data. `--language <ISO-639-1>` (e.g. `en`, `fr`) is an optional hint that can improve accuracy for non-English or accented speech.

### Discover models
```bash
polli models --type text              # text models only
polli models flux                     # search name, aliases, title, description, publisher
polli models --source community       # official or community only
polli models --reliability all        # also community models failing health checks
polli models --type audio --voices    # voices per model
polli models --type image --verbose   # with publisher, context length, pricing
polli models --stats                  # health + avg latency + err% (60m default)
polli models --stats --window 5       # last 5 minutes only
```
Use `--stats` before choosing a model. **Caveat**: the `err%` column counts **5xx only** — a model can show `0.0%` while having massive 4xx rates (auth, validation, etc.). For the full picture use `--stats --json` and read `errors_4xx`, `errors_5xx`, `latency_p95_ms`.

**Pricing fields are per-token, not per-request.** `completionImageTokens: 0.000008` means each output image-token costs that much — a single 1024x1024 image from `openai/gpt-image-1-mini` lands at ~$0.008, not $0.000008. Flat-priced image models (`black-forest-labs/flux.1-schnell`, `tongyi-mai/z-image-turbo`) expose `completionImageTokens` as the whole-image price because they emit exactly one "token" per image. When in doubt, make one call and read the true cost from `polli usage --history --limit 5 --json`.

### Check usage and balance
```bash
polli usage              # current balance
polli usage --history    # recent individual requests
polli usage --daily      # daily cost summary
polli usage --daily --key polli-harness-claude --days 1   # cost of one harness key for the last day (`--model`, `--csv` filter/export both views; `--key` is repeatable)
polli earnings           # developer earnings total + per-entity breakdown (default 30d)
polli earnings --days 7  # rolling window
polli quests             # your quests + claim state (open/claimable/claimed/closed/coming)
polli quests --claimable # only rewards ready to claim
```
**History is eventually consistent** — a request you just made may not appear for 30–60s. When matching costs to freshly-generated media, use `--limit 50` and filter by timestamp, and retry if the expected entry is missing. `polli usage --json` returns `{"pollen": <number | "unknown">, "key_budget"?: <number>}` — the account balance in dollars (`"unknown"` when the key lacks `account:usage`) and, for a budgeted key, its remaining budget in dollars; `polli auth status --json` returns the same two fields. Human output prints them as `balance: $2.50` and `key_budget: $4.47`; use `--history --json` or `--daily --json` for cost breakdowns. Those print a JSON array of the API usage records (numeric `cost_usd`, `api_key_id`, available per-modality token fields), not the table columns.

### Manage my-models
```bash
polli my-models list
polli my-models models --base-url https://api.example.com/v1 --bearer-token "$UPSTREAM_KEY"
polli my-models create --name my-model --title "My Model" --api chat_completions --url https://api.example.com/v1/chat/completions --bearer-token "$UPSTREAM_KEY" --upstream-model gpt-4.1-mini
polli my-models create --name my-image --title "My Image" --modality image --image-pricing request --completion-image-price 0.01 --base-url https://api.example.com/v1 --bearer-token "$UPSTREAM_KEY" --upstream-model flux
polli my-models update <id> --description "Updated description"
polli my-models update <id> --paid-only            # only accept the paid balance; --no-paid-only reverts
polli my-models update <id> --required-safety privacy,secrets
polli my-models update <id> --required-safety none
polli my-models delete <id>
polli my-models health <id>                        # success rate, listed/hidden, 7 days, failures
```
`my-models` manages owned community text, image, video, transcription, speech, and embedding models. Any account can create private models (the default) and unlisted ones (callable by id, not listed); `communityEndpointsAllowed: true` is required only to publish them. Public models are listed while their latest 50 final calls succeed over 80% of the time; `health` shows that verdict, the last 7 days per day, and failure groups (status, code, host, last message). A `usage_missing` failure means the endpoint did not report `usage` at the end of an answer; report it on every answer, also when streaming. API keys require `account:keys`. Use `account:usage` for narrow read-only usage and `polli quests`; use both permissions when a client needs both read-only account state and admin operations. Quest claiming is dashboard-only; `polli quests` is read-only and account-aware.

### Register an image my-model
```bash
polli my-models test --modality image --base-url https://api.example.com/v1 --bearer-token "$UPSTREAM_KEY" --model image-v1
polli my-models create --name my-image --title "My Image" --modality image --image-pricing request --completion-image-price 0.01 --input-modalities text,image --base-url https://api.example.com/v1 --bearer-token "$UPSTREAM_KEY" --upstream-model image-v1
```
Test before creating. The probe reports the pricing mode it detected and the input modalities it found, including whether the endpoint accepts image edits; pass those back as `--input-modalities text,image` to advertise edit support. `polli my-models list` shows them in the `inputs` column.

Two billing modes: `--image-pricing request` charges `--completion-image-price` per generated image, while `--image-pricing tokens` bills returned token usage per 1M through `--prompt-text-price`, `--prompt-image-price`, and `--completion-image-price`.

Owner-set generation prices apply to public models. Private models are owner-only and unlisted models are callable by anyone with the id, both with $0 generation. Callers pay for publisher-selected safety checks on every listing, on top of the model price, at the rates on the Safety tab of the model list, including blocked prompts. Fully reused checks cost $0.

`--modality` is fixed at creation — `update` cannot change it.

### Manage agents

```bash
polli agents list
polli agents get <id>
polli agents create --config agent.json --name my-agent --title "My Agent"
polli agents create --config code-agent.json
polli agents update <id> --config agent.json
polli agents sync <id>
polli agents delete <id>
```
Prompt-agent config contains `systemPrompt`, `baseModel`, and optional `mcpServers` (add `composio` to act in the caller's own accounts, such as a GitHub commit; each caller connects their apps for that agent when it asks); create also requires `--name` and `--title`. Code-agent config contains `type: "code_agent"` and a public GitHub `repository` with `agent.ts` at its root; its model ID, title, and description come from GitHub. Use server IDs from the MCP catalog. Updates are partial: send only the fields to change; the rest keep their values. `sync` deploys the latest GitHub revision of a code agent.

Creating an agent also creates its callable model listing. Managed agents are text-only, with no owner-set generation price, fallbacks, or per-user RPM. Set `requiredSafetyFeatures` in the agent config JSON to select paid safety checks, or pass `[]` for that field to clear the selection. Deleting the agent also deletes its model listing. See [Publish an Agent](https://github.com/pollinations/pollinations/blob/main/BUILD_YOUR_OWN_AGENT.md).

### Publish a static site
```bash
npm run build
polli sites deploy ./dist --name my-app --verify   # → https://my-app.pollinations.app
polli sites list
polli sites delete my-app
```
Publishes a folder of static files with an `index.html`; unknown paths serve `index.html`, so single-page apps route on the client. Deploying the same name again replaces the site and uploads only changed files. Names are 3–32 lowercase letters, digits and hyphens, starting with a letter; the first deploy claims the name. Limits: 5 sites per account, 200 MB and 1,000 files per site, 25 MiB per file. Dotfiles and `node_modules` are not uploaded. Sites are public: never put an API key in them. To call Pollinations from a site, use [Pollinations Pay](https://gen.pollinations.ai/docs/llm.txt?section=byop) so visitors can connect their accounts and spend from their own balances. Share the URL the command prints rather than composing one from the name.

`--verify` reads every published file without credentials and compares its bytes to the build, following redirects and retrying failures. The published URL (or site object with `--json`) is printed before verification. A failed check reports that the site is published, exits non-zero and does not roll back.

### Manage API keys
```bash
polli keys list                                                    # list all keys on the account
polli keys info                                                    # details about the CURRENTLY AUTHENTICATED key only (takes no id)
polli keys create --name "my-bot" --type secret --budget 1000 --permissions profile usage   # scoped key
polli keys create --name "my-app" --type publishable --redirect-uri https://app.example/callback --earnings
polli keys create --name "server" --models black-forest-labs/flux.1-schnell tongyi-mai/z-image-turbo  # only these two models
polli keys update <id> --models text black-forest-labs/flux.1-schnell  # every text model plus FLUX.1 Schnell
polli keys update <id> --all-models  # remove the model restriction
polli keys update <id> --budget 5 --expires-in 86400  # set remaining budget ($) and a new expiry
polli keys update <id> --no-budget --no-expiry  # unlimited budget, never expires (needs a caller key without budget or expiry)
polli keys revoke <id>                                             # id comes from `keys list --verbose`
```
`--models` takes categories (`text`, `image`, `video`, `audio`, `3d`, `embedding`, `realtime`, `decision`, `safety`) and model IDs from `polli models`. A category includes models added later; a model ID allows only that model.
`--permissions <perms...>` scopes what the new key can do on the account (e.g. `profile usage` lets it call `polli --key <new> usage`). **Without `--permissions`, new scoped keys can generate media but cannot read account state** — `polli --key <new> usage` will 403. Include `keys` to let the new key create, list, and revoke keys itself. Existing keys with `account:keys` can manage my-models, but still need `account:usage` for read-only account state. Publishable app keys default developer earnings off; pass `--earnings` to enable them. To inspect a specific key other than the current one, use `polli keys list --json | jq '.[] | select(.id == "<id>")'`. `keys info` is intentionally scoped to the caller's own key. `keys update` changes only the options you pass: `--name`, `--description`, `--budget`/`--no-budget`, `--expires-in`/`--no-expiry`, `--models`/`--all-models`/`--no-models` (no models, like turning off Generate in the dashboard), `--permissions`/`--no-permissions` (replaces the list) and `--quest-pollen-only`/`--no-quest-pollen-only`. A key cannot update itself. An expiring caller key can't remove or extend past its own expiry (403), so `--no-expiry` from an expiring `polli auth login` key fails. A budgeted caller key pays for budget it adds from its own, and extending a key's expiry takes that key's whole budget again.

### Connect a coding harness
Polli defaults to `openai/gpt-6-sol`; `--model <id>` overrides it. Bloom is key-only and keeps its own model selection.

```bash
polli harness --help                # supported harnesses
polli harness bloom on              # create a dedicated key for Bloom CLI
polli harness claude-code on        # Anthropic Messages settings file; launch with claude --settings
polli harness claude-code off       # remove ~/.pollinations/claude-code.json only
polli harness codex on              # Codex via Codex Router (generic provider + curated model)
polli harness codex off             # remove Polli-owned router provider/credential/model only
polli harness dsh on                # login if needed, give DSH a key (see below), write provider + default model
polli harness dsh on --model moonshotai/kimi-k2.6 # use the model ID from `polli models`
polli harness dsh on --no-mcp       # configure the provider and skill without MCP tools
polli harness dsh on --expires-in 43200 --budget 1.5 --models text # key limits, as in `polli keys create`
polli harness dsh off               # restore the config backed up before "on"
polli harness crumb on              # reuse or create a key in ~/.crumb/pollinations.key
polli harness crumb off             # undo setup only if the key file is unchanged
polli harness hermes on             # login if needed, give Hermes a key, add provider + Polli skill
polli harness hermes on --model deepseek/deepseek-v4-flash # use the model ID from `polli models`
polli harness hermes off            # restore the config backed up before "on"
polli harness opencode on           # add the Pollinations provider (OpenCode 1.x and 2.x)
polli harness opencode off          # remove the provider setup and stored key
polli harness pi on                 # login if needed, give Pi a key, configure Pi with Pollinations
polli harness pi on --model moonshotai/kimi-k2.6 # use the model ID from `polli models`
polli harness pi off                # restore the Pi config backed up before "on"
polli harness openclaw on           # login if needed, give OpenClaw a key, add provider + Polli skill
polli harness openclaw off          # remove the Pollinations provider, key, and skill
polli harness prime on              # native Prime Agent provider support
polli harness prime off             # restore Prime's previous configuration
polli harness tgpt on               # use tgpt's Pollinations provider with a dedicated key
polli harness tgpt off              # restore tgpt's previous configuration
polli harness vibe on               # Mistral Vibe provider, live models, dedicated key, and Polli skill
polli harness vibe on --model deepseek/deepseek-v4-flash
polli harness vibe off              # restore Vibe's previous user configuration
```
Each adapter checks that its harness can be launched before login, key creation, or configuration. DSH's official launch uses `npx`, so its adapter checks for `npx`; Bloom, Claude Code, Codex (+ Codex Router), Crumb, Hermes Agent, OpenCode, OpenClaw, Pi, Prime Agent, tgpt, and Mistral Vibe require their installed commands.

Which key a harness gets depends on how Polli is logged in. `on` creates a dedicated `polli-harness-<harness>` key only when you logged in with `polli auth login --with-token` using a key that has the `keys` permission. A device login (`polli auth login`, the default) can't create keys, so `on` gives the harness the login key itself and refuses `--expires-in`, `--budget` and `--models`.

`--expires-in`, `--budget` and `--models` limit the key `on` creates (not `--model`, the harness's default model) and always create a new one. `off`, or a later `on` that creates a key, revokes the key polli created before.

Mistral Vibe writes `$VIBE_HOME/config.toml`, `.env`, and `skills/polli/` (default `~/.vibe`), using the native OpenAI-compatible provider. Session titles and smart approval use the selected Pollinations model too. Restart Vibe afterward; project, agent, admin, and environment overrides still take precedence. Setup reformats TOML; `off` restores untouched files or strips only the Pollinations setup after edits. Install with `uv tool install mistral-vibe`.

Bloom already uses Pollinations and only needs a dedicated key in `$BLOOM_HOME/.env` (default `~/.bloom/.env`). Claude Code writes `~/.pollinations/claude-code.json` for gen's Anthropic Messages API and is launched with `claude --settings` so native Claude login stays untouched. Codex goes through Codex Router (`>=0.6.0`): Polli owns a `pollinations` provider and curated model without touching native Codex ChatGPT login. Crumb 1.8.0+ reads the owner-only file `~/.crumb/pollinations.key` when `POLLINATIONS_API_KEY` is unset. Its model packs stay unchanged. tgpt's existing Pollinations provider is selected in `~/.config/tgpt/config.conf` with a dedicated key and model. The DSH adapter globally configures the Pollinations provider, hosted Pollinations MCP, and this skill under `$DSH_HOME` (default `~/.dsh`). OpenCode adds a `pollinations` provider (read by both 1.x and 2.x) and stores its dedicated key in the provider's options. OpenClaw adds a `pollinations` provider to `~/.openclaw/openclaw.json`, stores a dedicated key in `env.vars`, and installs this skill under `~/.openclaw/skills/polli/`. Pi writes `~/.pi/agent/models.json`, `auth.json`, and `settings.json`, and installs this skill under `~/.pi/agent/skills/polli/`. Guide: `polli docs` section "Coding Harnesses".

### Read API docs
```bash
polli docs                          # full llm.txt reference
polli docs /v1/chat/completions     # filter to one endpoint
polli docs --open                   # open in browser
```

## Output contract

- **Default (human mode):** varies by command — most emit `key: value` pairs or tab-separated tables with a header row. Exceptions: `gen text` prints the full response to stdout; `gen transcribe` prints the transcript as plain text; `gen chat` runs an interactive REPL. Status/progress messages go to stderr, so pipes stay clean.
- **`--json`:** every command emits machine-parseable JSON to stdout; all human messages go to stderr. **Always prefer `--json` when piping into `jq` or parsing** — it's the only shape with a stable contract. `gen chat` emits one compact JSON object per completed turn, one per line.
- **Exit codes:** 0 on success, non-zero on auth failure, rate limit, network error, or invalid args. Error messages go to stderr.

## Agent operating rules

1. **Run `polli --json auth status` (or `polli --json whoami`) first** if you don't know whether the user is logged in. `authenticated: true` (exit 0) confirms the credential. On exit 1, `false` means the key is missing or rejected; `null` means it couldn't be verified, so retry later instead of asking the user to log in again.
2. **Prefer `--json`** whenever you'll parse the output. Never grep human-formatted tables.
3. **Don't hardcode model IDs.** Fetch the live list with `polli models --type <type>`. Model availability changes.
4. **Before picking a model for production use, check `polli models --stats`.** Rule of thumb for "healthy": `err%` ≤ 5, `avg` latency in a reasonable range for the modality (standard text <5s, image <10s, video <60s), and `requests` high enough to be statistically meaningful (ignore rows with <10 requests — noise). **Filter by capability first, then optimize by health** — e.g. for a reasoning task, narrow to models where `reasoning: true` (via `polli models --type text --json`), *then* cross-reference against `--stats` output. The healthiest model overall may not support the capability you need. **Reasoning models are inherently slower — expect 5–50s, not <5s**; when picking among them, prioritize low `err%` and request count over raw latency, and compare latency only within the reasoning-capable subset.
5. **Always pass `--output <path>`** for `gen image`, `gen audio`, `gen video` — otherwise the file lands in the current directory with a default name.
6. **For stdin-as-context** on `gen text`, pipe the context and pass the question as the positional argument: `cat file | polli gen text "question about the file"`.
7. **For exact flag lists, run `polli <cmd> --help` or `polli gen <cmd> --help`.** This skill's recipes cover the common path; the CLI's own help is always the source of truth.
8. **Use `polli docs [endpoint]` over guessing API shapes.** It prints the canonical `llm.txt` reference from the live API.

## Common pitfalls

- Forgetting `--output` on binary generators (image/audio/video) — the file goes to a default path, which may not be what the user wants.
- Using `polli gen text --json` expecting OpenAI chat-completions shape — the CLI's `--json` wraps its own structure. Use `polli docs /v1/chat/completions` to see the raw API shape if you need it.
- Running commands without auth — `polli auth status` / `polli whoami` tells you who you're logged in as and your balance in one call.
- **`gen text` streams to a TTY, buffers when piped.** The default now auto-detects — a human at the terminal sees tokens tick in, a pipe/redirect gets the full response once. Force either mode with `--stream` or `--no-stream`. For scripts and chains like `polli gen text … | polli gen audio …`, you don't need to do anything; buffering happens automatically.
- **Translating a `polli` workflow into a browser app.** `gen.pollinations.ai` requires a bearer token for generation requests, so a plain client-side `fetch` with no auth returns 401 unless it is served from cache. Mint a scoped key with `polli keys create` and proxy via your own backend.
- **Backgrounded `polli gen` can fail silently** — no output file, empty log, no error (a safety rejection is an explicit 400). Run in the foreground; if backgrounded, check the `--output` file exists and retry once in the foreground before calling it failed.
- **Content-safety 400s aren't only about violence.** Body-focused action phrasing can trip a sexual-content category on some edit models. Rephrase the benign intent neutrally (e.g. sport framing) and retry with a new seed.
