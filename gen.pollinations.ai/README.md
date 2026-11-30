# gen.pollinations.ai

Simplified API gateway for pollinations.ai, providing clean URLs via Cloudflare Workers service bindings.

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│  Request → gen.pollinations.ai worker (pollinations-gen)        │
│              │                                                  │
│              │ Service Binding (zero latency, same thread)      │
│              ▼                                                  │
│           enter.pollinations.ai worker (pollinations-enter)     │
└─────────────────────────────────────────────────────────────────┘
```

## URL Mapping

| gen.pollinations.ai | Owner             |
| ------------------- | ----------------- |
| `/`                 | redirect → `/docs` |
| `/docs`             | local API docs    |
| `/models`           | generation worker |
| `/image/*`          | generation worker |
| `/text/*`           | generation worker |
| `/v1/*`             | generation worker |
| `/account/*`        | enter account API |

## Development

```bash
# Install dependencies (first time only)
npm install -D wrangler typescript @cloudflare/workers-types

# Run locally (requires enter.pollinations.ai running on port 3000).
# Without the SOPS key it uses your .dev.vars (created from .dev.vars.example).
npm run dev

# Seed a local API key and give every local account a Quest balance
npm run seed:local

# Type check
npm run typecheck
```

### Try text limits locally

Run Enter locally with its D1 migrations, then start Gen with trial limits.
For example, this compares a Free account with 8 slots to a Paid account with 200:

```bash
npm run dev -- --var LOCAL_TEXT_CONCURRENCY_FREE:8 --var LOCAL_TEXT_CONCURRENCY_PAID:200
```

Omit a tier's setting to leave its concurrency limit off. The limits apply
across the account's keys and include streaming generations. A completed pack
purchase qualifies the account as Paid even after its balance reaches zero.
With a limit enabled, identical in-flight text requests coalesce within the
account. Other accounts can start the same generation independently. Completed
cache entries keep their existing sharing rules.
Anonymous x402 keys currently belong to a shared holding account.

To also exercise the arrival-rate check before authentication, append
`--var LOCAL_TEXT_BURST_LIMITS:true`. It can ask a caller to retry even when
the account has free slots. These switches apply only in development and tests.

### Local Development with Service Bindings

Run both workers simultaneously:

```bash
# Terminal 1: Run enter worker
cd ../enter.pollinations.ai && npm run dev

# Terminal 2: Run gen worker
cd ../gen.pollinations.ai && npm run dev

# Test
curl http://localhost:8788/models
```

## Deployment

```bash
# Deploy to staging
npm run deploy:staging

# Deploy to production (requires enter worker deployed first)
npm run deploy:production
```

**Note:** The target worker (`pollinations-enter`) must be deployed before `pollinations-gen`.

## Benefits

- **Zero latency** - Service bindings run in the same V8 isolate
- **Clean separation** - Independent deployments and codebases
- **Simple code** - Just path rewriting, no complex logic
- **No extra cost** - Service binding calls don't add to request costs
