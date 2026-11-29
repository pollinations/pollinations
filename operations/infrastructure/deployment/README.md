# Deployment

## Workflows

| Workflow | Target | Automatic trigger |
| --- | --- | --- |
| `deploy-applications.yml` | Repository applications | Relevant push to `production` |
| `deploy-polli.yml` | Polli and Polli Beta in `apps/discord-bots/` | Relevant push to `main` |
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
application name or path. Polli and Polli Beta use the dedicated
`deploy-polli.yml` workflow from `main`.

Legacy Chat and React addresses use native Cloudflare Redirect Rules in the
`pollinations.ai` and `myceli.ai` zones:

- `chat.pollinations.ai` and `chat.myceli.ai` → `https://openwebui.pollinations.ai/` → `https://openwebui.pollinations.app/`
- `react.pollinations.ai` and `react.myceli.ai` → `https://github.com/pollinations/pollinations/tree/main/packages/ui`

These rules return HTTP 301, discard the old path and preserve query strings.
The four DNS records are proxied A records pointing to `192.0.2.1`; no Pages
project or repository deployment manifest is needed.


The six standalone demos deploy through
[`Deploy / Pollinations Site`](../../../.github/workflows/deploy-pollinations-site.yml).
Their old `<app>.pollinations.ai` hostnames redirect to
`https://<app>.pollinations.app` with the path and query intact:

- `ai-dungeon-master`
- `changelog-generator`
- `map-to-isometric`
- `opposite-prompt-generator`
- `product-packaging-designer`
- `virtual-makeup`

Keep `https://ai-dungeon-master.pollinations.ai/export-save.html` on the old
Pages project so players can download browser-local saves. The new site imports
the file from the sign-in screen. Retain the existing Pages deployments for
rollback.

Health checks expect HTTP 200 by default. Redirect-only apps set `verify_redirect`
to their destination URL; every checked URL must return HTTP 301 with that exact
destination before deployment succeeds.
