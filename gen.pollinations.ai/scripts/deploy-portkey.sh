#!/bin/bash
# Deploy Portkey API Gateway to Cloudflare Workers
# This script fetches the Portkey gateway repo at a specific commit and deploys it

set -e

# Configuration
# Pollinations fork of Portkey v1.15.2 with routing, provider, and streaming fixes.
# Update the pin from gateway main after the corresponding gateway PR merges.
# Recent fixes include Bedrock stream errors, Vertex system messages, Gemini
# refusal and usage handling (#15-18), Azure streamed content filtering (#19),
# Anthropic structured output and effort (#21), no caller-chosen
# Hugging Face, hook or own-zone URLs (#20), and only chat completions to
# the upstream hosts gen uses (#22).
PORTKEY_REPO="https://github.com/pollinations/gateway.git"
PORTKEY_COMMIT="${PORTKEY_COMMIT:-44c01fb1a8dab83b2e99f3781463628f07d318e7}"
CLONE_DIR="/tmp/portkey-gateway-$$"
ENVIRONMENT="${PORTKEY_ENV:-production}"
PORTKEY_ACCOUNT_ID="${PORTKEY_ACCOUNT_ID:-b6ec751c0862027ba269faf7029b2501}"

echo "🚀 Deploying Portkey Gateway"
echo "   Commit: $PORTKEY_COMMIT"
echo "   Environment: $ENVIRONMENT"

# Fetch specific commit (works regardless of depth/branch)
echo "📦 Fetching Portkey gateway at commit $PORTKEY_COMMIT..."
mkdir -p "$CLONE_DIR"
cd "$CLONE_DIR"
git init -q
git remote add origin "$PORTKEY_REPO"
git fetch --depth 1 origin "$PORTKEY_COMMIT"
git checkout FETCH_HEAD -q

# Verify commit
ACTUAL_COMMIT=$(git rev-parse HEAD)
if [ "$ACTUAL_COMMIT" != "$PORTKEY_COMMIT" ]; then
    echo "❌ Commit mismatch! Expected $PORTKEY_COMMIT but got $ACTUAL_COMMIT"
    exit 1
fi
echo "✓ Verified commit: $ACTUAL_COMMIT"

if [ "$ENVIRONMENT" = "production" ]; then
    echo "Pinning the production account..."
    node <<'NODE'
const fs = require("fs");

const path = "wrangler.toml";
let config = fs.readFileSync(path, "utf8");

if (!/^account_id\s*=/.test(config)) {
    config = config.replace(
        /^(main\s*=\s*".*")$/m,
        `$1\naccount_id = "${process.env.PORTKEY_ACCOUNT_ID}"`,
    );
}

fs.writeFileSync(path, config);
NODE
fi

# Install dependencies
echo "📥 Installing dependencies..."
npm ci --prefer-offline 2>/dev/null || npm install

# Deploy to Cloudflare
echo "☁️ Deploying to Cloudflare Workers..."
if [ "$ENVIRONMENT" = "production" ]; then
    npx wrangler deploy --minify src/index.ts --env production
elif [ "$ENVIRONMENT" = "staging" ]; then
    npx wrangler deploy --minify src/index.ts --env staging
else
    npx wrangler deploy --minify src/index.ts
fi

# Cleanup
echo "🧹 Cleaning up..."
cd - > /dev/null
rm -rf "$CLONE_DIR"

echo "✅ Portkey Gateway deployed successfully!"
