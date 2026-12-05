# auth.md

Pollinations supports agent registration. This file tells an agent how to get
a credential for `https://gen.pollinations.ai` (the resource server). The
authorization server is `https://enter.pollinations.ai`. The machine-readable
source of truth is the Protected Resource Metadata at
`https://gen.pollinations.ai/.well-known/oauth-protected-resource` (RFC 9728);
this file is its prose companion, in the `auth.md` format
(https://workos.com/auth-md/docs/auth-md).

Pollinations does not implement the WorkOS agent identity registration
endpoints. The flows below are the ones this service implements.

## Discover

1. A `401` from the API returns a `WWW-Authenticate` header pointing at the
   Protected Resource Metadata.
2. Fetch `https://gen.pollinations.ai/.well-known/oauth-protected-resource`
   and read `resource`, `resource_name`, `authorization_servers`,
   `scopes_supported`, and `bearer_methods_supported`.
3. Fetch `https://enter.pollinations.ai/.well-known/oauth-authorization-server`
   and read `issuer`, `token_endpoint`, `device_authorization_endpoint`, and
   `scopes_supported`.

## Pick a method

- A secret key is already in the environment → use it (Secret key).
- No key, and a user can approve in a browser → Device authorization.
- No key, no user to approve, and the agent holds USDC on Base → x402 prepaid key.
- The agent acts for a user inside an app that spends the user's balance →
  Pollinations Pay (OAuth).

## Secret key

A user creates a secret key (`sk_...`) at https://enter.pollinations.ai/keys
and gives it to the agent. Send it as `Authorization: Bearer <key>` on every
authenticated call. Never put a key in a URL, a chat message, a public
repository, or a log. Image generation at `GET /image/{prompt}` also works
without a key.

## Device authorization (RFC 8628)

Use this when no key is in the environment and a user can approve in their
own browser. No credential goes into a chat, command argument, URL, public
repository, or log.

1. `POST https://enter.pollinations.ai/api/device/code` with an empty body.
   It returns `device_code`, `user_code`, `verification_uri_complete`,
   `expires_in`, and `interval`.
2. Show the user `verification_uri_complete` and ask them to approve it.
3. Poll `POST https://enter.pollinations.ai/api/oauth/token` with
   `grant_type=urn:ietf:params:oauth:grant-type:device_code` and the
   `device_code`, at the server-provided interval, until it returns an
   `access_token` instead of `authorization_pending`. `slow_down` means wait
   longer between polls.
4. Save the token to a private file (`0600`, outside any project) and export
   it as `POLLINATIONS_API_KEY`. The user can revoke it at
   https://enter.pollinations.ai/keys.

A complete script for this flow is in the Direct REST API skill:
https://gen.pollinations.ai/.well-known/agent-skills/pollinations-api/SKILL.md

## x402 prepaid key

Use this when no user can approve and the agent holds USDC on Base. Spend
only with the user's permission.

1. `GET https://enter.pollinations.ai/api/x402/keys/0.50` asks for a $0.50 key
   (any amount from $0.01 to $10,000). It returns `402` with payment terms in
   the `PAYMENT-REQUIRED` header.
2. An x402 client signs those terms and retries with `PAYMENT-SIGNATURE`.
   The response holds the new secret `key` and its budget in `pollen`, in US
   dollars.
3. Store the key like the device authorization token above.

## Pollinations Pay (apps)

For an app that spends the user's own balance instead of the agent's key, use
OAuth: PKCE, the fragment flow, or the device flow. See the Pollinations Pay
skill at
https://gen.pollinations.ai/.well-known/agent-skills/bring-your-own-pollen/SKILL.md

## Scopes

- `generate` — call generation endpoints. Inherent to API keys.
- `profile` — read the account profile.
- `usage` — read usage.
- `keys` — manage keys.
- `machines` — manage machines and sandboxes.

Account scopes are opt-in. Request only what the task needs.

## Revoke, pricing, terms

- Revoke a key: https://enter.pollinations.ai/keys
- Balance: https://enter.pollinations.ai/pollen
- Models and prices: https://gen.pollinations.ai/models
- Terms: https://pollinations.ai/terms
- Privacy: https://pollinations.ai/privacy
- Support: hello@pollinations.ai (billing: billing@pollinations.ai)
