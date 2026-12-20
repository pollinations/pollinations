#!/usr/bin/env bash
set -euo pipefail

# The live session signing key is managed separately. Never upload it from SOPS.
secrets=$(mktemp)
trap 'rm -f "$secrets"' EXIT
sops decrypt secrets/env.json |
    jq -e '{TINYBIRD_READ_TOKEN} | select(.TINYBIRD_READ_TOKEN | strings | test("\\S"))' > "$secrets"
unset SOPS_AGE_KEY
wrangler deploy --secrets-file "$secrets"
