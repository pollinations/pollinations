#!/usr/bin/env bash
set -euo pipefail

# The isolated account has a separate staging-only deployment profile.
: "${CLOUDFLARE_API_TOKEN:?}" "${CLOUDFLARE_ACCOUNT_ID:?}" "${GITHUB_SHA:?}"
[[ "${GITHUB_ACTIONS:-}" == true && "$GITHUB_REF" == refs/heads/production ]]
[[ "$CLOUDFLARE_ACCOUNT_ID" == b6ec751c0862027ba269faf7029b2501 ]]
dir=operations/infrastructure/gpu/zonos
wrangler=node_modules/.bin/wrangler
export DOCKER_CONFIG
DOCKER_CONFIG=$(mktemp -d)
config="$dir/wrangler.upload.json"
trap 'rm -f "$config" "$DOCKER_CONFIG/config.json"; rmdir "$DOCKER_CONFIG" || true' EXIT

# Push first. A failed layer upload must not activate a new Worker version.
tag="pollinations-zonos:$GITHUB_SHA"
"$wrangler" containers push "$tag"
"$wrangler" containers images list --json | jq -e --arg sha "$GITHUB_SHA" \
    'any(.[]; .name == "pollinations-zonos" and (.tags | index($sha) != null))'
jq --arg image "registry.cloudflare.com/$CLOUDFLARE_ACCOUNT_ID/$tag" \
    '.containers[0].image = $image' "$dir/wrangler.jsonc" > "$config"
"$wrangler" deploy --config "$config"
node "$dir/check.mjs"
