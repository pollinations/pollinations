## Account

Self-service endpoints for the authenticated user. Endpoints require authentication (API key or session) unless their schema says otherwise. API keys need the relevant `account:<scope>` permission. Base path: `/account`.

`account:usage` is the read-only account-state scope for balances, usage, quests, and earnings. `account:keys` is account admin: a key with it lists every key on the account and manages the account's agents and, where enabled, my-models, regardless of its own model and budget limits. It creates, edits and revokes only keys within its own limits: account permissions, models and expiry no wider than its own. A key limited to quest credit only manages keys limited to quest credit, and a key with a budget only manages keys with a budget (of any size). A key with a budget gives the keys it creates budget taken from its own remaining budget, so the budgets it hands out never add up to more than it had; raising a key's budget takes the difference, and extending or removing a key's expiry takes that key's whole budget. A key without a budget can give the keys it creates any budget. Grant it only to tools that administer the account. These permissions are independent; request both when a client needs both. Agent run tokens (`ag_`) keep the calling key's model and Pollen budget limits but never its account permissions, so endpoints that need an `account:` permission refuse them.

| Endpoint | Description |
|----------|-------------|
| `GET /account/profile` | GitHub username, image, and community model access |
| `GET /account/apps` | Community app directory listings owned by the account |
| `GET /account/balance` | Current balance |
| `GET /account/quests` | Read-only quest status |
| `GET /account/usage` | Per-request usage history with costs (account-wide) |
| `GET /account/usage/daily` | Daily aggregated usage for dashboards |
| `GET /account/key/usage` | Usage history for the calling API key only |
| `/account/agents` | Managed agent configuration |
| `/account/my-models` | Private, unlisted and allowlisted public community models |
| `GET /account/key` | API key validity, expiry, and permissions |

### Rate limits

Authenticated account operations share an allowance of **120 requests per 60 seconds per account** in each Cloudflare location. All of a user's keys and dashboard sessions draw from the same allowance. Each user of a bring-your-own-key app has their own allowance, including when the app sends requests from a shared IP. Dashboard token exchanges and signed-in quest standings also count. Generation, checkout, and wallet debits are outside this quota.

A balance read and a key update each count once. Selected writes, probes and fallback candidate lists also have a burst limit of 10 requests per minute per action group. Network-level burst protection can apply to traffic from a shared IP. Key creation has a cooldown of 10 seconds per account, manual quest checks 60 seconds, and community model discovery and endpoint tests 30 seconds each.

When a limit returns HTTP 429, wait for the number of seconds in the `Retry-After` header before retrying.

### GET /account/profile

Returns user profile. `githubUsername`, `image`, and `communityEndpointsAllowed` are always included. `name` and `email` are included only when the API key has `account:profile`.

### GET /account/apps

App directory listings whose `github_user_id` matches the account's linked GitHub user, newest approval first: name, description, links, screenshot, category, platforms, approval date, and whether it supports Pollinations Pay. `requests24h` is reported only for Pollinations Pay apps, where traffic belongs to that listing.

The directory is public, so no extra permission is required (the same as `/account/profile`). An account without a linked GitHub user, or one that has not listed an app, gets an empty `apps` array. A temporarily unavailable directory answers `503` with a `Retry-After` header rather than an empty list, so a caller can tell "no listings" from "could not read".

### GET /account/balance

`balance` is the amount visible to this caller and is kept stable for existing clients:

- Budgeted API keys always get the key's remaining budget in `balance` (no extra scope).
- Sessions and unbudgeted keys get the account total (Quest balance + paid balance) in `balance`. That path requires `account:usage` for API keys.

When the caller can view account usage (dashboard session or `account:usage`), the response also includes `accountBalance: { total, tier, paid }` so clients can see the Quest balance and the paid balance separately. For budgeted keys without `account:usage`, the response contains only the key’s remaining budget.

Amounts are in US dollars: a `balance` of `12.5` is $12.50. Fields and values named `pollen`, such as `currency: "pollen"` in model pricing, are US dollars too.

### GET /account/key/usage

Usage history for the API key used in the request. No extra scope is required. A key can always read its own usage. For account-wide usage across all keys, use `GET /account/usage` with `account:usage`.

### GET /account/quests

Returns the quest catalog with account status. `completed` includes both globally completed quests and quests earned by the account. Requires `account:usage`. Claiming rewards is dashboard-only.

### GET /account/usage

Per-request usage history: model, token counts, cost, response time. Requires `account:usage`.

### GET /account/usage/daily

Daily aggregated usage suitable for dashboards. Requires `account:usage`.

### GET /account/key

Returns the current API key's validity, expiry, and permissions.

### Agent and model visibility

Both `/account/agents` and `/account/my-models` default to `private`: only the owner can call or list the model. `unlisted` lets any key that knows the `community/owner/name` ID call it and read it at `/v1/models/{id}`, and lets keys be scoped to it; it is not listed in `/models`, model status, public stats or other owners' fallbacks. IDs are easy to guess, so this is not access control: keep confidential prompts and metered upstreams private. Neither setting requires publisher access; `public` lists the model in the catalog and requires it.

Private and unlisted proxies have a $0 generation price, and the owner's upstream provider may charge the owner for every call. Callers pay for an agent's downstream model and tool calls and for selected safety checks, under their own key permissions, budgets and rate limits. Unlisted models earn no creator reward.

### /account/agents

Create and manage managed agents and their callable `community/owner/name` model listings. Private and unlisted agents are available to any account with linked GitHub; public listing requires community publisher access. Managed agents are text-only and have no owner-set generation price. The caller pays for downstream model and tool calls, plus the safety fee for any safety checks. A new agent or a change becomes callable within a minute or two.

- **Prompt agent**: instructions, a base model, and optional MCP servers.
- **Code agent**: a public GitHub repository with `agent.ts` at its root. Pollinations deploys the current default-branch revision; the repository name becomes the model ID and title. The bundled Vercel AI SDK (`ai`, `@ai-sdk/openai-compatible`) is importable; other dependencies are not installed. The callback receives `model(id)`, `mcp.tools(server)`, `respond(config)`, `pollinations(path, init)`, `mcp.listTools(server)`, and `mcp(server, tool, arguments)`.

`POST /account/agents/{id}/sync` redeploys a code agent's latest revision and bundled runtime. It is owner-only (API keys need `account:keys`), is limited to once every 30 seconds, and cannot change the stored repository.

See [Publish an Agent](https://gen.pollinations.ai/docs/tag/publish-an-agent) for dashboard, CLI, and API examples, or [fork a code agent example](https://github.com/orgs/pollinations/repositories?q=topic%3Apollinations-code-agent-example) to get started.

### /account/my-models

Community text, image, video, speech-to-text, text-to-speech, and embedding model management. Any authenticated account can list, create, update, delete, and call its private owner-only models. Text providers and endpoint agents declare one `api` (`chat_completions` or `responses`) and its exact `url`. Both Responses and Chat Completions listings serve both public text APIs through Gen. Managed prompt agents use the local Responses runtime and require no endpoint URL. The text endpoint test checks JSON and streaming usage for the selected API; an endpoint without SSE passes with `streaming: false` and is registered with `advertised.streaming: false`, and Gen answers `stream: true` calls to it with the finished answer as one event stream. `/models` discovery is optional. A new model or a change becomes callable within a minute or two.

Both `/account/my-models` and `/account/agents` accept `requiredSafetyFeatures` on create and update. Pass an array such as `["privacy", "secrets"]`, or `[]` to clear the listing’s checks. The model catalog exposes the effective checks in `required_safety`; their rates are listed under Safety.

Other model families retain `baseUrl`. Image providers expose `/v1/images/generations` and may also expose `/v1/images/edits`; transcription providers expose `/v1/audio/transcriptions`; speech providers expose `/v1/audio/speech` and must return binary audio, which is billed by the input text: per character by default, or per UTF-8 byte with `speechPricing: "byte"`. Video providers enter an exact endpoint URL that accepts `prompt`, optional `duration`, and optional `image` and `reference_*` URL arrays. Omitted duration uses the provider's default. Return completed MP4 media as `data[].b64_json` or `data[].url`, plus `usage.duration` in generated seconds. Billing uses reported duration, falling back to requested duration when usage is missing; at least one is required. The endpoint test detects image-edit support and selects image pricing: valid OpenAI image token usage enables per-1M-token pricing, otherwise a fixed price is charged once per successful generated image.

Pollinations checks reported video seconds against the requested duration, transcription seconds against the uploaded audio, embedding tokens against the input text, and image tokens against the prompt, input images, and output size. Excessive usage rejects that generation attempt without charging the caller or rewarding the publisher. A configured fallback may still succeed and be billed.

Public publishing requires `communityEndpointsAllowed: true`; [request account-level publisher access](https://github.com/pollinations/pollinations/issues/new?template=community-model-allowlist.yml) with the allowlist form. Inspecting and testing an upstream endpoint is open to every account, limited to one probe every 30 seconds. The form does not register individual models. API keys require `account:keys`. The dashboard, Account API, and `polli my-models` support text, image, video, transcription, speech, and embedding registration. See [Publish a Model](https://github.com/pollinations/pollinations/blob/main/BRING_YOUR_OWN_MODEL.md) for setup, publishing, pricing, fallbacks, and health monitoring.
