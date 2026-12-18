---
name: pollinations-api
description: Call the Pollinations API directly via REST without installing anything. Use when the polli CLI cannot be installed, when browser login steps are blocked, or when only curl or fetch is available. A first image needs no account; every other call uses POLLINATIONS_API_KEY, which the user can approve in their own browser, or an agent with a USDC wallet can buy a prepaid key over x402.
---

# pollinations-api — Pollinations REST API

Direct REST access to `https://gen.pollinations.ai` without installing the CLI.
Generations on that host need a key: a keyless URL there only returns an image
that is already cached. The Free API Classic image route needs none.
If no key is available, the user can approve a device authorization in their own browser.
With no user to approve, an agent can buy a prepaid key over x402 (below).

Use the `polli` CLI skill when the CLI is already installed. Use this skill
when it is not (sandboxes, Codex cloud, Cursor chat, fresh containers)
or when you only need one quick call.

When reporting balances or charges, use **credits**, **paid credit** and **quest credit**. Quote amounts in US dollars. Keep the original field names in JSON.

## Auth

- Authenticated: header `Authorization: Bearer $POLLINATIONS_API_KEY`
  (an existing key, or a user-approved device authorization below).
- Same key permissions, billing and caching as the CLI path.
- Without a key, `GET /image/{prompt}` still answers when that exact request
  is already in the shared cache (`x-cache: HIT`). The cache key is built from
  the path and the query parameters, so the prompt, `seed`, `width`, `model`
  and the rest have to match the cached call; change one and the keyless
  request misses the cache and returns `401`. That is an image another caller
  generated, not a new generation. Check `x-cache` before trusting a keyless
  `200`.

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

## First call (image, no key, no account)

The Free API Classic route needs no account, no key and no payment:

```plaintext
https://image.pollinations.ai/prompt/a%20cat%20in%20space?width=768&height=768
```

```bash
curl -sS -L --fail -o out.jpg "https://image.pollinations.ai/prompt/a%20cat%20in%20space?width=768&height=768"
```

What that route does:

- One image per 45 seconds per IP. A refusal is HTTP `402` with
  `{"code":"FREE_LIMIT"}` and a `retry-after` header; wait, then retry the
  same URL.
- Output is scaled to fit within a 768x768 area while preserving the requested
  aspect ratio. The model is `sana`; a `model=` value outside the classic set
  is refused with HTTP `403`, not silently ignored.
- The `pollinations.ai` wordmark is burned in; `nologo=true` does not remove it.
- A refusal body is JSON, not an image. `--fail` makes curl exit non-zero and
  write no file on a `402`, so a rate-limited response is never saved as
  `out.jpg`; retry after the `retry-after` header. Check the content type
  before saving any response to a `.jpg`.

A fresh image carries `x-auth-status: unauthenticated` and `x-cache: MISS`,
so a real generation and a cached one are easy to tell apart.

For every other generation, get a key first: `gen.pollinations.ai/image/{prompt}`
returns `401` for any prompt that is not already cached. Read-only model
catalogs (e.g. `/v1/models`, `/image/models`) still answer without a key.

## Everything else

Text (OpenAI-compatible), audio, video and errors are in
`https://gen.pollinations.ai/docs/llm.txt` (`?section=cli` for one section).
Every query parameter, such as `instrumental` or `image`, is in
`https://gen.pollinations.ai/openapi.json`. Both come from the live API. Read
model IDs, prices and limits from `/v1/models`, `/models`, `/text/models`,
`/image/models`, `/audio/models` or `/video/models` (no key needed) instead of
hardcoding them. Long video, music and 3D generations can run as async jobs:
add `Prefer: respond-async` and follow the "Asynchronous Media Jobs" section
of `llm.txt` for the job id, `Location` and polling steps. For an app whose
users pay from their own balance, use the
[bring-your-own-pollen skill](https://gen.pollinations.ai/.well-known/agent-skills/bring-your-own-pollen/SKILL.md).
