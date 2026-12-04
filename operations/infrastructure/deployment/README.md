# Deployment

## Workflows

| Workflow | Target | Automatic trigger |
| --- | --- | --- |
| `deploy-applications.yml` | Repository applications | Relevant push to `production` |
| `deploy-cloudflare-production.yml` | `enter`, `gen` and `media.pollinations.ai` | Relevant push to `production` |
| `deploy-portkey-cloudflare.yml` | Portkey gateway | Relevant push to `production` |
| `deploy-website-cloudflare.yml` | `pollinations.ai` | Relevant push to `production` |

For a code-only hotfix, dispatch `Deploy / Cloudflare production` from the
`production` branch and select `enter`, `gen`, or `media`. The workflow
checks the latest production D1 migration attempt on GitHub. When its target
and migration tree match and its successful migration receipt is available,
the migration job can finish without contacting D1. Gen tests and Worker
deployment checks still run as usual.

The first release under this workflow needs a successful live migration check
to establish the receipt. A changed schema, interrupted migration, or expired
receipt also requires a live check. Add a forward migration to correct SQL
already attempted in production. After an out-of-band D1 restore, invalidate
the corresponding receipt and reconcile the restored migration history before
starting a fresh production workflow. Retrying a failed Worker job rechecks
the recorded attempt. If a newer migration intervened, use **Re-run all
jobs** to evaluate the schema again.

When both Enter and Gen change, the workflow finishes deploying Enter before
starting Gen. After deploying Gen, it checks the account route through the
public gateway.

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
