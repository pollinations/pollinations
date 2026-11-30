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

### Try wallet limits locally

Apply Enter's local D1 migrations. Then start Gen with sample limits of eight
simultaneous Quest text calls, 200 total simultaneous text calls per account,
and 10 Quest Pollen spent per UTC day:

```bash
npm run dev -- --var LOCAL_TEXT_CONCURRENCY_QUEST:4 --var LOCAL_TEXT_CONCURRENCY_TOTAL:200 --var LOCAL_QUEST_DAILY_POLLEN:10 --var LOCAL_TEXT_BURST_LIMITS:true --var LOCAL_PAID_POLLEN_HOLDS:true
```

Each limit is optional and applies across the account's keys. The daily total
counts actual Quest debits at settlement and resets at midnight UTC. If the
limit is reached, already-admitted work can still settle above it. Paid debits
and uncharged requests do not count toward Quest spending.

The wallet owner can enable Paid overflow for new calls when a Quest limit
is reached. Overflow requires eligible Paid funds and bills the Paid balance.
Quest-only keys receive a retryable 429 when a Quest limit is reached. Paid calls still count toward the total text
limit. The separate pre-auth burst check can ask a caller to retry sooner.

Paid requests hold at least 0.50 Paid Pollen from the shared wallet before
provider execution. Known higher prices increase the hold. Unknown-price work,
including open-ended realtime sessions, starts with the minimum and can
settle above it, even if that takes the balance below zero. The provider's
actual usage determines the charge. A hold with an unresolved outcome
continues to reduce available funds until reconciled.

Use the [quote-only URLs](src/docs/errors.md) to preview the required Paid
hold with the same request parameters before starting a generation.

With the concurrency trial enabled, in-flight text requests coalesce within
an account. Completed caches retain their usual sharing rules. Anonymous x402
keys share their holding account. The trial switches apply only in development
and tests.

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
