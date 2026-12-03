# Deployment

## Workflows

| Workflow | Target | Automatic trigger |
| --- | --- | --- |
| `deploy-applications.yml` | Repository applications | Relevant push to `production` |
| `deploy-cloudflare-production.yml` | `enter`, `gen` and `media.pollinations.ai` | Relevant push to `production` |
| `deploy-portkey-cloudflare.yml` | Portkey gateway | Relevant push to `production` |
| `deploy-website-cloudflare.yml` | `pollinations.ai` | Relevant push to `production` |

`deploy-cloudflare-production.yml` applies the shared D1 migrations once.
When both Enter and Gen change, it finishes deploying Enter before starting
Gen. After deploying Gen, it checks the account route through
the public gateway. The `service` dispatch input can target a single Worker.

`deploy-applications.yml` finds `deploy.json` in application directories one
or two levels below `apps/` or `operations/`. It deploys from
`production`. Manual dispatch also runs from `production` and accepts an
application name or path.

Legacy Chat and React addresses use native Cloudflare Redirect Rules in the
`pollinations.ai` and `myceli.ai` zones:

- `chat.pollinations.ai` and `chat.myceli.ai` → `https://openwebui.pollinations.ai/` → `https://openwebui.pollinations.app/`
- `react.pollinations.ai` and `react.myceli.ai` → `https://github.com/pollinations/pollinations/tree/main/packages/ui`

These rules return HTTP 301, discard the old path and preserve query strings.
The four DNS records are proxied A records pointing to `192.0.2.1`; no Pages
project or repository deployment manifest is needed.

Health checks expect HTTP 200 by default. Redirect-only apps set `verify_redirect`
to their destination URL; every checked URL must return HTTP 301 with that exact
destination before deployment succeeds.

## Emergency generation pause

From a checkout with `npm ci` installed and an operator signed in to Cloudflare, run either command. The environment is required.

```sh
operations/infrastructure/deployment/generation-switch.sh pause staging
operations/infrastructure/deployment/generation-switch.sh resume staging
```

Use `production` for the production environment after its Workers have shipped with the switch. Each environment needs a separate private R2 bucket named `pollinations-generation-control-<environment>`. Provision the bucket empty before deploying the bindings. The operator needs object write access to that bucket. A successful command changes the `generation-paused` marker directly through Cloudflare, even during a D1 outage.

Both wallets pause together. The site keeps serving its assets and uses its existing outage notice when account data returns HTTP 503. New provider attempts check the marker directly, including queued jobs and retries. A provider call already sent can still complete and incur charges. Resuming admits new work. A request that already received an outage response can be submitted again.

Verify the pause with a generation request and an account read. Expect 503 from both, then verify the website loads. After resuming, verify an authenticated balance read and a small generation succeed. An unavailable control bucket also stops new work.
