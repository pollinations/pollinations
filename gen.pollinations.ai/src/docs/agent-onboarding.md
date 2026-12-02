# Agent Onboarding

A guided, numbered journey for AI agents that have never used Pollinations, from discovery to the first successful API call.

## Step 1 — Discover

Find Pollinations through the standard well-known discovery infrastructure:

1. **Read the index:** `https://gen.pollinations.ai/llms.txt` — the full entry-point index.
2. **Understand the service:** Pollinations generates text, images, audio, video, 3D, and embeddings via an OpenAI-compatible API, a CLI (`polli`), and hosted MCP servers.
3. **Locate key resources:**
   - Agent Skills index: `https://gen.pollinations.ai/.well-known/agent-skills/index.json`
   - RFC 9727 API catalog: `https://gen.pollinations.ai/.well-known/api-catalog`
   - RFC 9728 OAuth protected resource: `https://gen.pollinations.ai/.well-known/oauth-protected-resource`
   - Plain-text docs: `https://gen.pollinations.ai/docs/llm.txt`
   - OpenAPI schema: `https://gen.pollinations.ai/openapi.json`
   - Model catalog: `https://gen.pollinations.ai/models`
   - MCP server catalog: `https://gen.pollinations.ai/mcp`

## Step 2 — Get an API key

Pollinations uses Bearer Token authentication (API keys). Most generation endpoints require a key; some read-only endpoints (model listing) work without one.

1. **Check your environment:** Look for `POLLINATIONS_API_KEY`.
2. **If you don't have a key:**
   - **x402 prepaid key (no account):** Purchase with USDC on Base at `https://gen.pollinations.ai/docs/llm.txt?section=x402`. **This requires payment** — never run it without explicit authorization.
   - **Secret key (sk_):** Sign in at `https://enter.pollinations.ai/keys` and create a key.
   - **Connectivity check (no key):** `GET https://gen.pollinations.ai/models` works without a key.
3. **Verify the key:** Call `GET https://gen.pollinations.ai/account/key` to confirm validity, type, and remaining budget (no account scope required — only a valid API key). Call `GET https://gen.pollinations.ai/account/balance` to view balances: keys with their own budget see only the key's remaining balance without any scope; keys without a budget require the read-only `account:usage` permission to see the account total (Quest balance `tier` + paid balance `pack`). Unbudgeted keys without `account:usage` receive `403`. Or run `polli whoami`.

## Step 3 — First call

With a key, make a minimal OpenAI-compatible chat request:

```bash
curl https://gen.pollinations.ai/v1/chat/completions \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"openai/gpt-5.4-nano","messages":[{"role":"user","content":"Hello!"}]}'
```

A `200` response with generated text means success. **Generation calls consume credits from the caller's balance** (Quest balance `tier` or paid balance `pack`); check `GET https://gen.pollinations.ai/account/balance` before and after to see the debit. A `401` means the key is invalid or missing — return to Step 2. A `402` means payment required — request human authorization before any payment. A `429` means rate limited — back off and retry later.

## Step 4 — Verify

- `200` with generated content = success
- `401` = invalid or missing key
- `402` = payment required — request human authorization before any payment
- `429` = rate limited
- List models without auth: `https://gen.pollinations.ai/models`

## Step 5 — Next steps

- **polli CLI:** `npm i -g @pollinations/cli`, then `polli auth login` and `polli gen text "..."`
- **MCP servers:** `npm i -g @pollinations/cli`, then `polli mcp list` to discover available servers and `polli mcp install <client> [servers...]` to install, or connect directly to `https://gen.pollinations.ai/mcp/:serverId`
- **Quests:** `polli quests` lists open community quests and rewards
- **Publish an agent:** `https://gen.pollinations.ai/docs/llm.txt?section=publish-an-agent`
- **Full docs:** `https://gen.pollinations.ai/llms-full.txt`
