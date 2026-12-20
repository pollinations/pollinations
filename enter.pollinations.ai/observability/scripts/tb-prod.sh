#!/usr/bin/env bash
# Run a SQL query against the PRODUCTION Tinybird workspace (pollinations_enter)
# using a developer-supplied read-only token. No row cap (HTTP API, not the tb CLI).
# Expects a JSON/JSONCompact response with a data array; query errors fail.
#
#   observability/scripts/tb-prod.sh "SELECT count() FROM generation_event_v2 WHERE start_time > now() - interval 1 hour FORMAT JSON"
#   observability/scripts/tb-prod.sh --check     # token works and events are fresh
set -euo pipefail

host="https://api.europe-west2.gcp.tinybird.co"
token=${TINYBIRD_PROD_SQL_READ_TOKEN:?Set a read-only token for pollinations_enter}
unset TINYBIRD_PROD_SQL_READ_TOKEN

if [ "${1:-}" = "--check" ]; then
    query="SELECT count() AS events_last_10m, max(start_time) AS latest FROM generation_event_v2 WHERE start_time > now() - interval 10 minute FORMAT JSON"
else
    query="${1:?usage: tb-prod.sh \"<sql>\" | --check}"
fi

tinybird() {
    printf 'Authorization: Bearer %s\n' "$token" | curl -q -fsS --header @- "$@"
}

# Production and staging share a host. Check the token before sending SQL.
if ! tinybird "$host/v1/workspace" | jq -e '.name == "pollinations_enter"' >/dev/null; then
    echo "Could not verify the pollinations_enter workspace" >&2
    exit 1
fi

response=$(tinybird "$host/v0/sql" --data-urlencode "q=$query")
jq -e '
    if type != "object" then
        error("Tinybird SQL response must be an object")
    elif has("error") then
        error("Tinybird SQL query failed: \(.error)")
    elif (.data | type) != "array" then
        error("Tinybird SQL response is missing a data array; use FORMAT JSON or JSONCompact")
    else
        .
    end
' <<< "$response" > /dev/null
printf '%s\n' "$response"
