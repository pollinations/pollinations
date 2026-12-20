#!/usr/bin/env bash
set -euo pipefail

: "${TINYBIRD_KPI_READ_TOKEN:?Missing production KPI reader}"

# Both workspaces serve the same endpoints. Pin the production reader, then check it still works.
digest=$(printf '%s' "$TINYBIRD_KPI_READ_TOKEN" | sha256sum)
if [[ ${digest%% *} != "d3558c89a34c230f1b6e825ac95421684c5f7458378013447b462ef3c5c03352" ]]; then
    echo "Unexpected production KPI reader" >&2
    exit 1
fi

status=$(printf 'Authorization: Bearer %s\n' "$TINYBIRD_KPI_READ_TOKEN" |
    curl -q -sS --max-time 20 --header @- --output /dev/null --write-out '%{http_code}' \
        'https://api.europe-west2.gcp.tinybird.co/v0/pipes/kpi_registrations.json?limit=1')
if [[ $status != 200 ]]; then
    echo "KPI reader check failed (HTTP $status)" >&2
    exit 1
fi

# Preserve the independently managed session signing key.
secrets=$(mktemp)
trap 'rm -f "$secrets"' EXIT
jq -n '{TINYBIRD_READ_TOKEN: env.TINYBIRD_KPI_READ_TOKEN}' > "$secrets"
unset TINYBIRD_KPI_READ_TOKEN
wrangler deploy --secrets-file "$secrets"
