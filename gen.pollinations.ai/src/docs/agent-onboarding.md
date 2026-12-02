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

1. **Check your environment:** Look for `POLLINATIONS_API_KEY` without printing or exposing the key.
2. **If you don't have a key:**
   - **x402 prepaid key (no account):** Purchase with USDC on Base at `https://gen.pollinations.ai/docs/llm.txt?section=x402`. **This requires payment** — never run it without explicit authorization.
   - **Secret key (sk_):** Sign in at `https://enter.pollinations.ai/keys` and create a key.
   - **Connectivity check (no key):** `GET https://gen.pollinations.ai/models` works without a key. If no authorized key is available, stop after discovery and ask the user for access; do not buy a key automatically.
3. **Verify the key:** Call `GET https://gen.pollinations.ai/account/key` to confirm validity, type, and permissions (no extra account scope required). Call `GET https://gen.pollinations.ai/account/balance`: budgeted keys can see their remaining key budget without extra scope. Unbudgeted keys require the read-only `account:usage` scope to view the account total; otherwise they receive `403`. With that scope, `accountBalance: { total, tier, paid }` also shows the Quest and paid balances separately. See the [Account section of the API guide](https://gen.pollinations.ai/docs/llm.txt?section=api) for details.

## Step 3 — First call

With an authorized key and sufficient approved budget, make a minimal OpenAI-compatible chat request:

```bash
curl https://gen.pollinations.ai/v1/chat/completions \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"openai/gpt-5.4-nano","messages":[{"role":"user","content":"Hello!"}]}'
```

**Generation can consume credits from the caller's balance.** Check `/account/balance` before and after the call if your key permits it. If you cannot establish an authorized spending limit, stop and ask the user rather than attempting generation.

## Step 4 — Verify

- `200`: parse the response and verify `choices[0].message.content` contains the requested result. Budget errors can also appear as a chat reply with zero usage; do not count such replies as successful generation.
- `401`: invalid or missing key; return to Step 2.
- `402`: key budget or account balance cannot cover the request. Inspect `error.code` and `error.message`; do not retry blindly or make a payment without explicit human authorization.
- `403`: missing permission; request only the required scope.
- `429`: rate limited; respect `Retry-After` when present.
- See the [Errors section of the API guide](https://gen.pollinations.ai/docs/llm.txt?section=api) for details.
- List models without auth: `https://gen.pollinations.ai/models`

## Step 5 — Next steps

- **polli CLI:** `npm i -g @pollinations/cli`, then `polli auth login` and `polli gen text "..."`
- **MCP servers:** `npm i -g @pollinations/cli`, then `polli mcp list` to discover available servers and `polli mcp install <client> [servers...]` to install, or connect directly to `https://gen.pollinations.ai/mcp/:serverId`
- **Quests:** `polli quests` lists open community quests and rewards
- **Publish an agent:** `https://gen.pollinations.ai/docs/llm.txt?section=publish-an-agent`
- **Full docs:** `https://gen.pollinations.ai/llms-full.txt`
