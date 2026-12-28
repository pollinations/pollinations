---
name: enter-services
description: "Deploy and manage the enter.pollinations.ai Cloudflare Worker (auth gateway + billing). Requires: sops, wrangler."
---

# Requirements

Before using this skill, ensure you have:
- **sops**: `brew install sops` (for decrypting secrets)
- **Wrangler**: `npm install -g wrangler`
- **Node.js**: `brew install node`

Must run from the `pollinations` repo root.

---

For changes to providers, fallbacks, regions, GPU hosts, or data handling, follow
[Data-processing documentation maintenance](../../../AGENTS.md#data-processing-documentation-maintenance)
and update the legal register with the operational change.

# Architecture Overview

| Environment | Gateway (Cloudflare Worker) | Generation |
|-------------|----------------------------|------------|
| **Production** | `enter.pollinations.ai` | `gen.pollinations.ai` Worker |
| **Isolated staging** | `enter.pollinations.dev` | `gen.pollinations.dev` Worker |

The former `enter-services` / `enter-services-staging` EC2 boxes
(`text-pollinations.service`, `image-pollinations.service`) are decommissioned;
text and image generation run inside the `gen.pollinations.ai` Worker. The
CatGPT and Opposite Prompt run on Azure. See the
[bot deployment guide](../../../apps/discord-bots/family/README.md).

---

# Deploy Cloudflare Worker (enter.pollinations.ai)

Production deploys only through GitHub Actions (`Deploy / Cloudflare
production`, dispatched from the `production` branch) — never
`wrangler deploy --env production` from a local machine. See AGENTS.md
"Cloudflare Production Deployment Safety".

Use **Deploy / Isolated staging** from `main`. Supply a trusted, same-repository PR number
to deploy its merge preview, or leave it blank to deploy main. Review the resolved commit
before approval. Start a new run to include later commits. Every publish deploys all services,
applies pending isolated D1 migrations and runs smoke tests. Resetting to main leaves data and migrations intact.
For a local full dry run, install dependencies in the root and `pollinations.ai`, then run
`npm run deploy:isolated-staging -- --service all --generation`. Verify the isolated account
(`0f99c648…`) and .dev domains. No secrets are synchronized.
The original Wrangler staging configs supply build inputs and target the account containing production. Never deploy them directly.

## Testing on Staging

- Run `npm run check:isolated-staging -- --generation --mcp` from the repository root. Omit `--generation` if disabled.
- Use CLI 0.1.116 or newer in a separate shell. Set `export POLLINATIONS_ENV=isolated-staging` and verify both .dev hosts with `polli auth status` before signing in.

---

# Wrangler Configuration

The `wrangler.toml` contains environment configs:

| Environment | Route | Service URLs |
|-------------|-------|--------------|
| `production` | `enter.pollinations.ai` | `gen.pollinations.ai` |
| `local` | `localhost:3000` | Local dev |

---

# Token Rotation

Internal trust-boundary tokens (`PLN_ENTER_TOKEN`, `PLN_GPU_TOKEN`, Tinybird
tokens, SOPS recipients): see [token-rotation.md](token-rotation.md) for the
inventory, rotation mechanisms, deploy path, and rollback.

---

# OAuth Client Notes

Dated notes from building third-party OAuth clients against enter. Check
current source before relying on them.

- **Open WebUI 0.11.x (2026-09):** refreshes its token only within 5 minutes
  of `expires_at`, never in response to a 401 from a model call. A failed
  refresh deletes its `oauth_session` row but keeps the user logged in, so a
  failed refresh and a revoked API key look the same to the user (401 on the
  next model call). For self-healing: issue a short `expires_in` so the
  refresh fires, and return 200 from the refresh endpoint for every live
  account.
- **`apikey` table:** in `shared/db/better-auth.ts` the owner field is
  `referenceId`, not `userId`. `row.userId` compiles in loosely typed code and
  fails at runtime with a misleading "Unauthorized or invalid session" from
  `createApiKey`. Run `tsc` on new files touching this table before testing
  live.

---

# Notes

- **Production** deploys on push to `production` branch
- Always test on staging before merging to production
- `enter.pollinations.ai` handles auth/billing; generation requests are served by the `gen.pollinations.ai` Worker
