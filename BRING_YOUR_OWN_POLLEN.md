# Pollinations Pay

Pollinations Pay lets users pay for your app's requests from their Pollinations balance. Each user connects their account and approves access. Your app then receives a scoped secret key (`sk_...`) for their API requests.

Users set a spending limit and can revoke access at any time.

## 🗝️ App Key

An **App Key** (`pk_...`) is the publishable key your app sends users to Pollinations with. It is optional: without one, sign-in still works in every flow, the consent screen shows your redirect hostname, and traffic isn't attributed to your account (so no developer earnings).

To create one, go to [enter.pollinations.ai](https://enter.pollinations.ai/keys?tab=app) → **App** → **Create**:

<p align="left"><img src="https://media.pollinations.ai/80a72314-b119-4017-a98d-17cd177802aa" alt="Create app key dialog with a name and redirect URL" width="560"></p>

Set the **Name** (shows on the consent screen). For web apps, add at least one **Redirect URI** (your exact callback URL). The key you get back is your `client_id` (a `pk_...` publishable key; the legacy name `app_key` is still accepted).

When a user lands on the consent screen signed-out, they're prompted to continue with GitHub:

<p align="left"><img src="https://media.pollinations.ai/19c61852-9481-4ec8-a3e0-bb33911f2651" alt="Allow this app, signed out: sign in with GitHub" width="360"></p>

Once signed in, they review the requested access and confirm:

<p align="left"><img src="https://media.pollinations.ai/90c355a1-e7f5-4187-ab78-9b06007bbdd9" alt="Allow this app, signed in: budget, expiry and permissions" width="560"></p>

## 🧩 Drop-in Button (No Build Step)

One script tag adds a Connect button that runs the OAuth code flow below for you.
Use one `<polli-connect>` per page; additional elements show an error instead of a Connect button.

```html
<script defer src="https://cdn.jsdelivr.net/npm/@pollinations/ui@0.1.0-alpha.20/dist/connect.js"></script>

<polli-connect budget="10" expiry="7"></polli-connect>

<script>
  const connect = document.querySelector('polli-connect');
  connect.addEventListener('change', () => {
    // connect.apiKey: the user's sk_ key, or null after Disconnect
  });
</script>
```

This works without an App Key. To show your app's name and earn from usage, add `app-key="pk_yourkey"` and add the page URL, without query or fragment, as a Redirect URI on that App Key. Call Pollinations with `connect.apiKey` as in step 3 below.

| Attribute | What it does |
|-----------|-------------|
| `app-key` | Your App Key (optional; without it the consent screen shows your hostname) |
| `name` | Any fixed name for your app, such as `my-game`. Set it when you have no App Key and several apps share one address, as on GitHub Pages: each app then keeps its own sign-in, also when you change `models` (UI 0.1.0-alpha.79+) |
| `budget` | Remaining budget in dollars, as `budget` below |
| `expiry` | Key lifetime in days |
| `models` | Comma-separated, as `models` below |
| `permissions` | Comma-separated scopes: `profile`, `usage` |
| `hide-buy-pollen` | Hides the top-up menu item; the balance and Disconnect remain available (UI 0.1.0-alpha.20+) |
| `label` | Text of the signed-out button; defaults to "Connect your Pollinations account" (UI 0.1.0-alpha.54+) |
| `menu-links` | JSON array of `{ "label": "Dashboard", "href": "https://example.com" }` links shown in the signed-in menu; optional `icon`: `app`, `discord`, or `bug`; only HTTP(S) links are accepted (UI 0.1.0-alpha.20+) |

For custom menu links, use UI `0.1.0-alpha.20` or later and single quotes around the JSON attribute:

```html
<script defer src="https://cdn.jsdelivr.net/npm/@pollinations/ui@0.1.0-alpha.20/dist/connect.js"></script>
<polli-connect
  app-key="pk_yourkey"
  menu-links='[{"label":"Help","href":"https://example.com/help"}]'
></polli-connect>
```

Invalid entries are ignored. Malformed JSON or a non-array value adds no custom links; Connect still works.

The key stays in `sessionStorage`, so it lasts until the tab closes.

## Developer Earnings

Developer earnings are opt-in per App Key. When enabled, users pay 25% over base rates. The markup credits to your balance. Safety fees are billed separately to the caller and earn no app markup.

```text
Base request cost: $1.00
User pays:         $1.25
You receive:       $0.25
```

Credits land in the same balance type the user paid from: the 🌱 Quest balance when the request used the Quest balance, the paid balance when it used the paid balance.

Pass `earningsEnabled: true` when creating an App Key via the API, or toggle it later from the dashboard. The example reads your secret key from `POLLINATIONS_API_KEY`.

```bash
curl -X POST https://gen.pollinations.ai/account/keys \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"name":"my-app","type":"publishable","redirectUris":["https://myapp.com/callback"],"earningsEnabled":true}'
```

New users who sign up through your app count as your referrals. You earn $2 in 🌱 Quest balance for each one who tops up more than $2. This works whether or not earnings are enabled. Claim it from the Invite friends quest on the [Quests page](https://enter.pollinations.ai/quests).

## ⚙️ Web Apps (OAuth Code Flow)

Use the OAuth authorization-code flow with PKCE for new web integrations. It keeps the `sk_...` key out of the browser callback URL and works with standard OAuth clients.

Discovery is available at:

```text
https://enter.pollinations.ai/.well-known/oauth-authorization-server
```

### 1. Build the Auth Link

Generate a fresh PKCE verifier and S256 challenge, then send the user to `/authorize`:

```text
https://enter.pollinations.ai/authorize
  ?response_type=code
  &client_id=pk_yourkey
  &redirect_uri=https://myapp.com/callback
  &scope=profile%20usage
  &state=random-csrf-token
  &code_challenge=BASE64URL_SHA256_VERIFIER
  &code_challenge_method=S256
```

With restrictions:
```text
https://enter.pollinations.ai/authorize?response_type=code&redirect_uri=https://myapp.com/callback&client_id=pk_yourkey&scope=usage&models=image,text&expiry=7&budget=10&state=random&code_challenge=...&code_challenge_method=S256
```

| Param | What it does | Example |
|-------|-------------|---------|
| `client_id` | Optional publishable key. Shows the app name and author on the consent screen and tracks traffic and developer earnings; without it the consent screen shows the redirect hostname | `pk_abc123` |
| `redirect_uri` | Where users return after authorizing. With a `client_id`, it must exactly match a Redirect URI on the App Key, including the query string (loopback `http://localhost` matches any port) | `https://myapp.com/callback` |
| `response_type` | Use `code` for the OAuth authorization-code flow | `code` |
| `state` | Opaque value echoed back on the callback for CSRF protection | `any-random-string` |
| `code_challenge` | Base64url SHA-256 of your PKCE verifier | `abc...` |
| `code_challenge_method` | Must be `S256` | `S256` |
| `scope` | Account access (space or comma separated). `keys` and `machines` start unticked on the consent screen; the user ticks them on purpose | `profile usage` |
| `models` | Models the key can use. A category (`text`, `image`, `video`, `audio`, `3d`, `embedding`, `realtime`, `decision`, `safety`) allows every model in it, including models added later; a model ID from `/models` allows only that model. The user can remove entries on the consent screen. | `image,text` or `black-forest-labs/flux.1-schnell,tongyi-mai/z-image-turbo` |
| `budget` | Remaining budget in dollars. Each request’s estimate must fit, and its final charge can exceed the budget. Defaults to `5`; a link can pre-fill at most `10`. Users can change it on the consent screen, or clear it for unlimited. | `10` |
| `expiry` | User-authorized key lifetime in days (default: 7) | `7` |

Legacy names `app_key`, `redirect_url`, and `permissions` are still accepted for backwards compatibility.

### 2. Handle the Redirect

User comes back with a short-lived code:

```text
https://myapp.com/callback?code=oauth_code&state=random-csrf-token
```

Validate `state`, then exchange the code at the token endpoint. Server-backed apps
call it from their backend; static browser apps can call it directly, because PKCE
replaces the client secret:

```bash
curl -X POST https://enter.pollinations.ai/api/oauth/token \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -d 'grant_type=authorization_code' \
  -d 'code=oauth_code' \
  -d 'client_id=pk_yourkey' \
  -d 'redirect_uri=https://myapp.com/callback' \
  -d 'code_verifier=YOUR_PKCE_VERIFIER'
# → { "access_token": "sk_...", "token_type": "bearer", "expires_in": 604800, "scope": "profile usage" }
```

Send the same `client_id` as in step 1, or leave it out if step 1 had none. The authorization code is single-use and expires after 10 minutes. Token responses use RFC 6749 error objects such as `invalid_grant`, `invalid_request`, and `unsupported_grant_type`.

Scopes: `profile` (name + email), `usage` (account balance + usage). `keys` (account admin: list keys, create, edit or revoke keys within the key's own limits, give new keys budget from its own, and manage the user's agents and models) starts unticked. The response's `scope` echoes what the user actually granted, which may be narrower than requested. Generation needs no scope. The approved budget and expiry limit spending. There are no refresh tokens; re-run the flow when the key expires. Issued keys appear in the user's dashboard like any other API key and can be edited or revoked there at any time. Revocation is immediate.

**Browser-only apps.** The same request works from `fetch`:

```javascript
const res = await fetch('https://enter.pollinations.ai/api/oauth/token', {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'authorization_code',
    code,                                        // From the callback URL
    client_id: 'pk_yourkey',
    redirect_uri: 'https://myapp.com/callback',  // Exact registered URI
    code_verifier,                               // The verifier you saved
  }),
});
const { access_token } = await res.json();
```

Keep the token in memory, or `sessionStorage` if a callback page must hand it back within the same tab. Never put it in `localStorage`, a URL, analytics, or logs.

### 3. Call Pollinations

Use the returned `access_token` as the API key:

```javascript
fetch('https://gen.pollinations.ai/v1/chat/completions', {
  method: 'POST',
  headers: { 'Authorization': `Bearer ${access_token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ model: 'openai/gpt-5.4-nano', messages: [{ role: 'user', content: 'yo' }] })
});
```

Examples: [browser-only](https://github.com/pollinations/pollinations/tree/main/packages/examples/oauth-client-demo) ·
[existing user database](https://github.com/pollinations/pollinations/tree/main/packages/examples/oauth-account-linking-demo)

## ⚙️ Legacy Web Apps (Fragment Flow)

The legacy fragment flow is still supported. It returns the user-authorized key directly in the URL fragment and does not use PKCE.

```text
https://enter.pollinations.ai/authorize?redirect_uri=https://myapp.com/callback&client_id=pk_yourkey&scope=usage
```

User comes back with the key in the URL fragment:

```text
https://myapp.com/callback#api_key=sk_abc123xyz
```

The key is returned in the URL fragment, which is not sent to the server. 🔒 If you passed `state`, it's echoed back: `#api_key=sk_...&state=...`. On denial the fragment is `#error=access_denied&state=...`.

### Code

```javascript
// Send user to auth
const params = new URLSearchParams({
  redirect_uri: location.href,
  client_id: 'pk_yourkey',
});
window.location.href = `https://enter.pollinations.ai/authorize?${params}`;

// Grab key from URL after redirect
const apiKey = new URLSearchParams(location.hash.slice(1)).get('api_key');

// Spend from their balance
fetch('https://gen.pollinations.ai/v1/chat/completions', {
  method: 'POST',
  headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ model: 'openai/gpt-5.4-nano', messages: [{ role: 'user', content: 'yo' }] })
});
```

## 🖥️ CLIs & Headless Apps (Device Flow)

Same authorize screen, but the user opens a browser separately. Your CLI polls for the key.

Use this for CLIs, bots, extensions, and other apps that cannot show the authorization page themselves.

```bash
# 1. request a device code (pass your app_key as client_id for attribution)
curl -X POST https://enter.pollinations.ai/api/device/code \
  -H 'Content-Type: application/json' \
  -d '{"client_id": "pk_yourkey"}'
# → { "device_code": "...", "user_code": "ABCD-1234",
#     "verification_uri": "https://enter.pollinations.ai/device",
#     "verification_uri_complete": "https://enter.pollinations.ai/device?user_code=ABCD-1234",
#     "expires_in": 1800, "interval": 5 }

# 2. give the user verification_uri_complete to open directly,
#    or show verification_uri and user_code

# 3. poll for the key (every 5s)
curl -X POST https://enter.pollinations.ai/api/device/token \
  -H 'Content-Type: application/json' \
  -d '{"device_code": "..."}'
# pending → { "error": "authorization_pending" }
# done    → { "access_token": "sk_...", "token_type": "bearer" }
```

`/api/device/code` also takes `scope`, `models`, `budget` and `expiry`, with the same meaning as the `/authorize` parameters above. The consent screen pre-fills them, and the user can still change them.

The same device-code exchange is also available through the standard token endpoint:

```bash
curl -X POST https://enter.pollinations.ai/api/oauth/token \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -d 'grant_type=urn:ietf:params:oauth:grant-type:device_code' \
  -d 'device_code=...'
```

<a name="-python-quickstart-byop-device-flow"></a>

## 🐍 Python Quickstart (Device Flow)

For Python scripts, CLI tools, and backend services, use the device flow:

```python
import requests
import time
import os

def device_flow_login(client_id: str) -> str:
    """Get user-authorized Pollinations key via device flow."""
    # 1. Request device code
    resp = requests.post(
        'https://enter.pollinations.ai/api/device/code',
        json={'client_id': client_id},
        headers={'Content-Type': 'application/json'}
    )
    resp.raise_for_status()
    data = resp.json()
    
    print(f"🔐 Go to: {data['verification_uri_complete']}")
    print(f"   User code: {data['user_code']}")
    print(f"   Waiting for authorization...")
    
    # 2. Poll for token
    while True:
        time.sleep(data['interval'])
        resp = requests.post(
            'https://enter.pollinations.ai/api/device/token',
            json={'device_code': data['device_code']},
            headers={'Content-Type': 'application/json'}
        )
        if resp.status_code == 200:
            token_data = resp.json()
            print("✅ Authorized!")
            return token_data['access_token']
        elif resp.json().get('error') == 'authorization_pending':
            continue
        else:
            raise Exception(f"Auth failed: {resp.json()}")

def use_pollinations(api_key: str):
    """Make authenticated requests to Pollinations API."""
    headers = {'Authorization': f'Bearer {api_key}', 'Content-Type': 'application/json'}
    
    # Generate text
    resp = requests.post(
        'https://gen.pollinations.ai/v1/chat/completions',
        headers=headers,
        json={
            'model': 'openai/gpt-5.4-nano',
            'messages': [{'role': 'user', 'content': 'Hello from Python!'}]
        }
    )
    resp.raise_for_status()
    return resp.json()

if __name__ == '__main__':
    # Replace with your App Key (pk_...) from enter.pollinations.ai/keys
    APP_KEY = os.environ.get('POLLINATIONS_APP_KEY', 'pk_your_app_key_here')
    
    # Get user-authorized key (device flow)
    user_key = device_flow_login(APP_KEY)
    
    # Or use a key directly from environment
    # user_key = os.environ.get('POLLINATIONS_API_KEY')
    
    if user_key:
        result = use_pollinations(user_key)
        print(result['choices'][0]['message']['content'])
```

> **Security**: Never hardcode API keys. Use environment variables (`os.environ.get()`) or a secure credential manager.

## 👤 Who's Using This Key?

To check who authorized the key, set `POLLINATIONS_USER_KEY` to the user-authorized `sk_` key and run the following command.

```bash
curl https://enter.pollinations.ai/api/device/userinfo \
  -H "Authorization: Bearer $POLLINATIONS_USER_KEY"
# → { "sub": "user-id", "preferred_username": "voodoohop", "picture": "..." }
# with the `profile` scope, also: "name": "Thomas", "email": "..."
```

`/api/oauth/userinfo` returns the same standard OIDC userinfo shape. `name` and `email` are included only when the key carries the `profile` scope.

---

🕐 User-authorized keys default to 7 days. Users can revoke anytime from the dashboard.

[edit this doc](https://github.com/pollinations/pollinations/edit/main/BRING_YOUR_OWN_POLLEN.md) · *h/t [Puter.js](https://docs.puter.com/user-pays-model/) for the idea*
