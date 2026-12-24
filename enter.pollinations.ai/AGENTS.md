# 🎨 Pollinations API Cheatsheet

Use Gen for model discovery and generation. Enter serves the dashboard and account APIs.

---

## 📍 Quick Reference

### Endpoints

- **Image:** `GET /image/{prompt}?model=flux`
- **Text (OpenAI):** `POST /v1/chat/completions` with JSON body
- **Text (Simple):** `GET /text/{prompt}?model=openai`

### Authentication

- Header: `Authorization: Bearer YOUR_API_KEY`
- Query: `?key=YOUR_API_KEY`

### Model Discovery

- **Image models:** `/image/models`
- **Text models:** `/v1/models`

---

## 🔑 Setup

### API Key Types

**Two types of API keys available:**

1. **🌐 App Key** (starts with `pk_`)
   - Always visible in dashboard
   - The OAuth `client_id` for Connect User Wallets (BYOP)
   - Never authenticates requests: a `pk_` sent as a key gets `401`
2. **🔒 Secret Key** (starts with `sk_`)
   - Only shown once - copy immediately!
   - For server-side apps only
   - Never expose publicly
   - No rate limits
   - **Spends from your balance**

**For testing, use Secret Keys** to authenticate generation requests.

```bash
# Get your API key from: https://enter.pollinations.ai/keys
export TOKEN="your_secret_key_here"  # sk_...

export BASE_URL="https://gen.pollinations.ai"
```

## Test generation

List current models before sending a billable request. Use a unique prompt when testing billing so a cached response does not mask the result.

```bash
curl -fsS "$BASE_URL/v1/models" -H "Authorization: Bearer $TOKEN" | jq -r '.data[].id'
curl -fsS "$BASE_URL/image/models" -H "Authorization: Bearer $TOKEN"
curl -fsS "$BASE_URL/text/test" -H "Authorization: Bearer $TOKEN"
```

To check Enter’s legacy redirect, inspect the response headers. Expect HTTP 308 and a `Location` ending in `gen.pollinations.ai/v1/models`.

```bash
curl -sS -D - -o /dev/null https://enter.pollinations.ai/api/generate/v1/models
```

See the [generation API reference](https://gen.pollinations.ai/docs).

---

## 💳 Local Stripe Webhook Testing

To test Stripe pack purchases locally, you need to forward webhooks to your local dev server.

### One-Time Setup

1. **Install Stripe CLI**: https://stripe.com/docs/stripe-cli

2. **Login to the correct Stripe account**:
   ```bash
   stripe login
   ```
   Authenticate with the **Myceli.AI OÜ** test account (`acct_1SrYSy6O03AauPe8`)

3. **Decrypt secrets**:
   ```bash
   npm run decrypt-vars
   ```

### Running Local Webhook Testing

```bash
# Start webhook forwarding (uses permanent secret from Stripe Dashboard)
stripe listen --forward-to localhost:3000 --load-from-webhooks-api
```

> **CRITICAL**: Do NOT add `/api/webhooks/stripe` to the `--forward-to` URL! The `--load-from-webhooks-api` flag already includes the path from Stripe Dashboard. Adding it manually causes path duplication (`/api/webhooks/stripe/api/webhooks/stripe`) and 404 errors.

Then in another terminal:
```bash
npm run dev
```

### Testing a Purchase

1. Go to `http://localhost:3000`
2. Click a pack purchase button (e.g., "+ $10")
3. Complete checkout with test card: `4242 4242 4242 4242`
4. Watch terminal for: `Stripe: Credited $X to user...`

### Troubleshooting

- **Wrong account**: If `--load-from-webhooks-api` fails, run `stripe login` again
- **Webhook secret mismatch**: Ensure `.dev.vars` has the correct `STRIPE_WEBHOOK_SECRET`
- **Async crypto error**: The code uses `constructEventAsync` for Cloudflare Workers compatibility

---

## Common Issues

### 401 Unauthorized

- **All models require authentication** - no anonymous access
- Check your token is correct (starts with `sk_`; `pk_` App Keys always get `401`)
- Verify token exists in database
- Ensure you're using `Authorization: Bearer $TOKEN` header

### 402 Payment Required

- Check the error code, key budget, and [available balance](https://enter.pollinations.ai/pollen).
- Check `paid_only` in the live model catalog. A paid-only model spends from the paid balance.

### 500 Internal Server Error

- **Most common**: Too many requests too quickly - add delays between requests
- Backend image service might be temporarily overloaded
- Try single requests first, then batch with 2+ second delays
- Check model name is correct
- If persistent, backend service might be down

### Empty Response

- Model might be rate-limited
- Cache might have returned empty result
- Check response headers with `-I` flag

---

## 🔐 BYOP Authorization Flow

Third-party apps redirect users to authorize a scoped user key. New web integrations should use OAuth authorization-code + PKCE; the old `#api_key=` fragment flow remains supported for legacy clients. With `client_id`/`app_key`, the consent screen shows app name + developer GitHub.

### Base URL

```
https://enter.pollinations.ai/authorize?response_type=code&redirect_uri=YOUR_CALLBACK&client_id=pk_yourkey&state=STATE&code_challenge=CHALLENGE&code_challenge_method=S256
```

### Parameters

| Param | Description | Example |
|-------|-------------|---------|
| `client_id` | Publishable key (shows app name + author); `app_key` is legacy alias | `pk_abc123` |
| `redirect_uri` | Registered callback URL; `redirect_url` is legacy alias | `https://myapp.com/callback` |
| `response_type` | `code` for OAuth code flow; omit for legacy fragment flow | `code` |
| `code_challenge` | PKCE S256 challenge for code flow | `abc...` |
| `code_challenge_method` | Must be `S256` for code flow | `S256` |
| `models` | Comma-separated model categories and model IDs; a model ID allows only that model | `text,image` |
| `budget` | Remaining budget in US dollars | `10` |
| `expiry` | Expiry in days (default: 7) | `7` |
| `scope` | Account permissions; `permissions` is legacy alias | `profile usage` |

### Account Permissions

- `profile`: Read user's name, email, GitHub username
- `usage`: Read usage history and balance

### App Registration

Register a `pk_` key at enter.pollinations.ai with at least one **Redirect URI** + **BYOP** toggle enabled. The key name becomes the app display name on the consent screen.

### Example

```
https://enter.pollinations.ai/authorize?response_type=code&redirect_uri=https://myapp.com/callback&client_id=pk_abc123&scope=profile%20usage&expiry=7&state=random&code_challenge=...&code_challenge_method=S256
```

After authorization, the user is redirected back with a short-lived code:
```
https://myapp.com/callback?code=oauth_code&state=random
```

Exchange it at `POST /api/oauth/token` with form-encoded `grant_type=authorization_code`, `code`, `client_id`, `redirect_uri`, and `code_verifier`. Response:
```
{ "access_token": "sk_xxxxx", "token_type": "bearer" }
```

### App Lookup Endpoint

`GET /api/app-lookup` — resolves app attribution (no auth required):
- `?app_key=pk_xxx` (or `?client_id=pk_xxx`) — direct key lookup; returns `{ found: false }` if absent

URL-based identity lookup was removed — identity is derived from `client_id` only, never from the redirect URL. When `client_id` is present, the requested `redirect_uri` must exactly match one registered redirect URI. See PR #10447.

---

## 🎫 Wallet & Balance Lookups

Users earn Quest credit by completing **Quests**. The `tier`, `tier_balance`, and `pack_balance` columns remain in D1 as the active wallet data model — do not treat the `tier` column as runtime product state or mutate it to "upgrade" a user. The `tier_balance` bucket is shown to users as the **Quest balance**. The `pack_balance` column holds the **paid balance**. Old account-level upgrade/downgrade paths are removed.

### Lookups (read-only)

Follow [Production D1 Query Safety](../AGENTS.md#production-d1-query-safety-critical). For one known account, use the production Tinybird snapshot from the Enter directory. Check its UTC timestamp even if the user query returns no rows.

```bash
observability/scripts/tb-prod.sh "SELECT max(synced_at) AS snapshot_utc FROM current_d1_user FORMAT JSON"
observability/scripts/tb-prod.sh "SELECT id, tier_balance, pack_balance, synced_at FROM current_d1_user WHERE id = 'USER_ID' LIMIT 1 FORMAT JSON"
```

Report the snapshot time. Escalate missing or stale data and live balance checks to a maintainer. Never fall back to production D1.

---

## API Documentation Pipeline

The API reference at `gen.pollinations.ai/docs` is auto-generated from source code. **Never edit `APIDOCS.md` directly** — it gets overwritten by CI.

### How It Works

```
Source files (routes + Zod schemas)
        │
        ▼
hono-openapi introspects describeRoute() + validators
        │
        ▼
OpenAPI 3.x JSON served at /docs/open-api/generate-schema
        │
        ├──► Scalar UI at gen.pollinations.ai/docs (interactive, runtime)
        ├──► /docs/llm.txt (compact plain text for AI agents)
        └──► gen.pollinations.ai/scripts/generate-apidocs.ts → APIDOCS.md (offline, via CI)
```

### Source Files (what you edit)

| File | What it controls |
|------|-----------------|
| `src/routes/proxy.ts` | Endpoint descriptions, summaries, response schemas, error codes |
| `src/routes/account.ts` | Account endpoint descriptions |
| `src/routes/docs.ts` | OpenAPI info/intro text, tag descriptions, code samples, LLM doc, schema transformations |
| `src/schemas/image.ts` | Image/video query param definitions (auto-become OpenAPI params) |
| `src/schemas/text.ts` | Text query param definitions |
| `src/schemas/openai.ts` | OpenAI-compatible request/response schemas |
| `src/utils/api-docs.ts` | `errorResponseDescriptions()` helper |
| `src/error.ts` | Known error status codes list |

### Key Concepts

- **`describeRoute()`** — each route declares its tags, summary, description, and response schemas inline
- **Zod schemas with `.meta()`** — query/body params become OpenAPI parameters automatically (types, defaults, descriptions, enums)
- **`transformOpenAPISchema()`** in `docs.ts` does three things:
  1. Strips `/generate/` prefix from paths (internal mount point → public API paths)
  2. `filterAliases()` removes model aliases from enums (only primary IDs shown)
  3. Injects `x-codeSamples` (curl, Python, JS examples) from the `CODE_SAMPLES` object
- **`generateLLMDoc()`** in `docs.ts` — hand-written compact text doc served at `/docs/llm.txt`, separate from OpenAPI
- **Hidden endpoints** — routes with `hide` in `describeRoute()` are excluded from production docs (e.g. `/app-lookup`, `/account/quests/check`)

### Three Output Surfaces

1. **Scalar UI** (`gen.pollinations.ai/docs`) — interactive docs page, fetches OpenAPI JSON client-side at runtime
2. **LLM text** (`/docs/llm.txt`) — compact plain text for AI agents, generated from `generateLLMDoc()` at startup
3. **APIDOCS.md** — markdown version, generated offline by `gen.pollinations.ai/scripts/generate-apidocs.ts` using `@scalar/openapi-to-markdown`

### Regenerating APIDOCS.md

- **Automatic**: CI workflow `.github/workflows/docs-regenerate-api-reference.yml` runs after a successful production deploy (`Deploy / Cloudflare production` workflow on the `production` branch, gated on its `deploy-gen` job succeeding). If APIDOCS.md drifts, it opens or updates a single `docs/apidocs-sync` PR against `main`.
- **Manual**: `npm run docs:generate --prefix gen.pollinations.ai` (fetches from production `gen.pollinations.ai`, so changes must be deployed first)

### Where to Make Changes

| Want to change... | Edit this |
|-------------------|----------|
| Endpoint description or summary | `describeRoute()` in the route file (`proxy.ts`, `account.ts`) |
| Query/body parameters | Zod schema in `src/schemas/` |
| Error response codes shown | `errorResponseDescriptions()` call in the route |
| Tag descriptions (sidebar categories) | `tags` array in `docs.ts` OpenAPI config |
| Code samples (curl/Python/JS tabs) | `CODE_SAMPLES` object in `docs.ts` |
| API intro text (Quick Start, Auth, Errors) | `documentation.info.description` in `docs.ts` |
| LLM doc content | `generateLLMDoc()` in `docs.ts` |
| Model lists in enums | Model registries in `shared/registry/` (auto-picked up) |
