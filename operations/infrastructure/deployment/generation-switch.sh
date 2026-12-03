#!/usr/bin/env bash
# Usage: generation-switch.sh {pause|resume} {staging|production}
set -euo pipefail

case "${1-}:${2-}:$#" in
    pause:staging:2|resume:staging:2|pause:production:2|resume:production:2) ;;
    *) echo "Usage: $0 {pause|resume} {staging|production}" >&2; exit 2 ;;
esac

root="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
wrangler="$root/node_modules/.bin/wrangler"
config="$root/gen.pollinations.ai/wrangler.toml"
marker="pollinations-generation-control-$2/generation-paused"
if [[ "$1" == pause ]]; then
    printf 'Paused at %s\n' "$(date -u '+%FT%TZ')" | "$wrangler" r2 object put "$marker" --remote --pipe --config "$config"
else
    "$wrangler" r2 object delete "$marker" --remote --config "$config"
fi
