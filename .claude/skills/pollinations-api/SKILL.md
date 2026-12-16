---
name: pollinations-api
description: Call the Pollinations API directly via REST without installing anything. Use when the polli CLI cannot be installed, when browser login steps are blocked, or when only curl or fetch is available. Without an API key, the user can approve a device authorization in their own browser, or an agent with a USDC wallet can buy a prepaid key over x402.
---

# pollinations-api — Pollinations REST API

Direct REST access to `https://gen.pollinations.ai` without installing the CLI.
A keyless image URL only returns an image that is already cached; a fresh
generation needs `POLLINATIONS_API_KEY`.
If no key is available, the user can approve a device authorization in their own browser.
With no user to approve, an agent can buy a prepaid key over x402 (below).

Use the `polli` CLI skill when the CLI is already installed. Use this skill
when it is not (sandboxes, Codex cloud, Cursor chat, fresh containers)
or when you only need one quick call.

When reporting balances or charges, use **credits**, **paid credit** and **quest credit**. Quote amounts in US dollars. Keep the original field names in JSON.

## Auth

- Keyless (no header): `GET /image/{prompt}` returns an image only when that
  exact URL (prompt and parameters) is cached; any uncached URL answers
  `401 UNAUTHORIZED`.
- Authenticated: header `Authorization: Bearer $POLLINATIONS_API_KEY`
  (an existing key, or a user-approved device authorization below).
- Same key permissions, billing and caching as the CLI path.

## Get a key without copying one into the agent

If `POLLINATIONS_API_KEY` is already set, skip this. Otherwise **ask the user to
approve a [device authorization](https://www.rfc-editor.org/rfc/rfc8628)** on
their own device. The script prints the approval URL and the key file's path,
never the key, and writes the key to a private `0600` file, so no credential
reaches a chat, argument or log (don't run it under `set -x`):

```bash
python3 - <<'PYDEVICE' && POLLINATIONS_API_KEY="$(cat ~/.config/pollinations/agent-key)" && export POLLINATIONS_API_KEY
import json, os, time, urllib.error, urllib.parse, urllib.request
from pathlib import Path
path = Path.home() / '.config/pollinations/agent-key'
def post(route, **fields):
    request = urllib.request.Request('https://enter.pollinations.ai' + route, urllib.parse.urlencode(fields).encode())
    try: return json.load(urllib.request.urlopen(request, timeout=15))
    except urllib.error.HTTPError as error: return json.load(error)  # Pending approval is an OAuth 400.
if not path.exists():
    code = post('/api/device/code')
    print('Ask the user to approve:', code['verification_uri_complete'], flush=True)
    token, interval = {'error': 'authorization_pending'}, code['interval']
    deadline = time.monotonic() + code['expires_in']
    while token.get('error') in ('authorization_pending', 'slow_down') and time.monotonic() < deadline:
        interval += 5 if token['error'] == 'slow_down' else 0
        time.sleep(interval)
        token = post('/api/oauth/token', device_code=code['device_code'],
                     grant_type='urn:ietf:params:oauth:grant-type:device_code')
    if 'access_token' not in token: raise SystemExit(f"Authorization failed: {token.get('error')}; rerun for a new code.")
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as file:
        file.write(token['access_token'])
print('Private key file:', path)  # Never print the token.
PYDEVICE
```

The user can revoke the key on the [keys page](https://enter.pollinations.ai/keys).
If the saved key gets `401`, move the file aside, unset `POLLINATIONS_API_KEY`
and rerun the block.

## No one to approve: buy a prepaid key with x402

An agent with USDC on Base can buy a key without a Pollinations account. Spend
only with the user's permission.

1. `GET https://enter.pollinations.ai/api/x402/keys/0.50` asks for a $0.50 key
   (any amount from $0.01 to $10,000). It returns `402` with payment terms in
   the `PAYMENT-REQUIRED` header.
2. An x402 client signs those terms and retries with `PAYMENT-SIGNATURE`. The
   response holds the new secret `key` and its budget in `pollen`, in US dollars.

Each payment creates a new key; store it like the device authorization key above.

## First call (image, no code)

```plaintext
https://gen.pollinations.ai/image/a%20cat%20in%20space?model=flux
```

Open the URL or `curl -o out.png "<url>"`. Without a key it returns an image
only when that exact URL is cached; any uncached URL answers
`401 UNAUTHORIZED`: get a key with the device flow above, then repeat the call
with
`-H "Authorization: Bearer $POLLINATIONS_API_KEY"`.

## Everything else

Text (OpenAI-compatible), audio, video and errors are in
`https://gen.pollinations.ai/docs/llm.txt` (`?section=cli` for one section).
Every query parameter, such as `instrumental` or `image`, is in
`https://gen.pollinations.ai/openapi.json`. Both come from the live API. Read
model IDs, prices and limits from `/v1/models`, `/models`, `/text/models`,
`/image/models`, `/audio/models` or `/video/models` (no key needed) instead of
hardcoding them. For an app whose users pay from their own balance, use the
[bring-your-own-pollen skill](https://gen.pollinations.ai/.well-known/agent-skills/bring-your-own-pollen/SKILL.md).
