# auth.md — how agents get access to Pollinations

A recipe for an agent acting for a user: get a Pollinations API key, use it,
and revoke it. No key hunting, no pasting secrets into a browser form.

Published standards this follows:
RFC 8628 (device flow), RFC 8414 (authorization server metadata),
RFC 9728 (protected resource metadata). The document format follows the
auth.md open protocol (workos/auth.md).

## Discovery

- Authorization server metadata (RFC 8414): {{ENTER}}/.well-known/oauth-authorization-server
- Protected resource metadata (RFC 9728): {{ORIGIN}}/.well-known/oauth-protected-resource
- Scopes: {{SCOPES}}

## Get a key

### Headless agent (CLI, bot, IDE): RFC 8628 device flow

The human taps "approve" once in a browser; the agent does everything else.

1. Request a device code (client_id is optional; pass it for attribution):

   ```bash
   curl -X POST {{ENTER}}/api/device/code -H 'Content-Type: application/json' \
     -d '{"client_id": "pk_your_app_key"}'
   # -> { "device_code": "...", "user_code": "ABCD-1234",
   #      "verification_uri_complete": "{{ENTER}}/device?user_code=ABCD-1234",
   #      "expires_in": 1800, "interval": 10 }
   ```

2. Show `verification_uri_complete` to the human. They sign in and approve
   once. Nothing is copied or pasted.

3. Poll every `interval` seconds until approved:

   ```bash
   curl -X POST {{ENTER}}/api/device/token -H 'Content-Type: application/json' \
     -d '{"device_code": "..."}'
   # -> { "access_token": "sk_...", "token_type": "bearer", "expires_in": 604800 }
   # while waiting -> { "error": "authorization_pending" }
   ```

   The same exchange is available at the standard endpoint:
   `POST {{ENTER}}/api/oauth/token` with
   `grant_type=urn:ietf:params:oauth:grant-type:device_code`.

### Web app with a backend or browser: authorization code + PKCE

Build an auth link (`code_challenge_method=S256`, fresh verifier per attempt,
validate `state` in the callback), then exchange the code at
`POST {{ENTER}}/api/oauth/token` with `grant_type=authorization_code`.
Optional restrictions on the link: `budget` (USD cap), `expiry` (days),
`models`. See the Pollinations Pay skill for the full recipe.

### No account at all

Buy a prepaid key with USDC on Base (x402), from $0.01:
{{ORIGIN}}/docs/llm.txt?section=x402

## Use the key

```bash
curl {{ORIGIN}}/v1/chat/completions \
  -H 'Authorization: Bearer ***' -H 'Content-Type: application/json' \
  -d '{"model": "openai/gpt-5.4-nano", "messages": [{"role": "user", "content": "yo"}]}'
```

Store the token in memory; never in a URL, logs, or analytics. There are no
refresh tokens — re-run the flow when the key expires.

## Manage and revoke

- List keys: `POST {{ORIGIN}}/account/keys` (scope `keys`; device flow and
  localhost redirects only)
- Revoke: `DELETE {{ORIGIN}}/account/keys` with the key id
- Identify the key holder: `GET {{ENTER}}/api/device/userinfo`

## See also

- Full agent docs: {{ORIGIN}}/llms.txt
- polli CLI skill: {{ORIGIN}}/.well-known/agent-skills/polli/SKILL.md
- MCP servers: {{ORIGIN}}/mcp
