#!/usr/bin/env bash
set -euo pipefail

# Only publish from the corresponding GitHub Actions environment.
: "${CLOUDFLARE_API_TOKEN:?}" "${CLOUDFLARE_ACCOUNT_ID:?}" "${GITHUB_SHA:?}"
[[ "${GITHUB_ACTIONS:-}" == true ]]
case "$CLOUDFLARE_ACCOUNT_ID" in
    0f99c64825895fe4f322c34c6c9ca0a8) ;;
    b6ec751c0862027ba269faf7029b2501) [[ "$GITHUB_REF" == refs/heads/production ]] ;;
    *) exit 1 ;;
esac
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
