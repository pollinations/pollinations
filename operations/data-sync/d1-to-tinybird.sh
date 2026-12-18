#!/usr/bin/env bash
#
# Sync one Enter D1 table → the Tinybird datasource of the same name.
#
# Only the Enter Worker can read D1, so Enter exports the table page by page
# at /api/admin/trigger-d1-sync. This script collects every page into one
# NDJSON snapshot. Readers ignore incomplete uploads using the expected row count.
#
# Runs every 4 hours, once per table, via
# .github/workflows/data-sync-d1-tinybird.yml.
#
# Usage: DATASOURCE=d1_user bash operations/data-sync/d1-to-tinybird.sh
#
# Env vars:
#   DATASOURCE           Required — d1_user, d1_apikey, d1_community_model,
#                        d1_session or d1_account
#   EXPORT_TOKEN         Required — the token whose SHA-256 Enter stores as
#                        D1_EXPORT_TOKEN_SHA256
#   TINYBIRD_D1_APPEND_TOKEN  Required — APPEND on the five snapshot tables
#   RUNNER_TEMP          Optional — work folder; a local run uses a new temp folder

set -euo pipefail

: "${TINYBIRD_D1_APPEND_TOKEN:?Missing Tinybird append token}"
: "${RUNNER_TEMP:=$(mktemp -d)}"

synced_at=$(date -u "+%Y-%m-%d %H:%M:%S")
snapshot="$RUNNER_TEMP/$DATASOURCE.ndjson"
page_file="$RUNNER_TEMP/$DATASOURCE-page.json"
cursor=""
total_rows=0
pages=0
page_pause_seconds=10
: > "$snapshot"

while true; do
  pages=$((pages + 1))
  if [ "$pages" -gt 1000 ]; then
    echo "::error::$DATASOURCE exceeded 1000 pages"
    exit 1
  fi

  payload=$(jq -n \
    --arg datasource "$DATASOURCE" \
    --arg cursor "$cursor" \
    '{datasource: $datasource}
     + if $cursor == "" then {} else {cursor: $cursor} end')

  # D1 reported overload across a 10-second window while this job paged.
  # Space out all reads, including retries and the first page of each table.
  sleep "$page_pause_seconds"
  http_code=$(curl -sS --max-time 60 --retry 2 --retry-delay "$page_pause_seconds" -o "$page_file" -w "%{http_code}" \
    -X POST "https://enter.pollinations.ai/api/admin/trigger-d1-sync" \
    -H "Authorization: Bearer $EXPORT_TOKEN" \
    -H "Content-Type: application/json" \
    --data "$payload")

  if [ "$http_code" != "200" ]; then
    echo "::error::$DATASOURCE page $pages failed with HTTP $http_code"
    exit 1
  fi
  if ! jq -e \
    '.success == true and (.rows | type == "array") and (.done | type == "boolean")' \
    "$page_file" \
    >/dev/null; then
    echo "::error::$DATASOURCE page $pages returned an invalid response"
    exit 1
  fi

  rows=$(jq '.rows | length' "$page_file")
  total_rows=$((total_rows + rows))
  jq -c --arg synced_at "$synced_at" \
    '.rows[] + {synced_at: $synced_at}' "$page_file" >> "$snapshot"
  done=$(jq -r '.done' "$page_file")
  echo "$DATASOURCE page $pages: $rows rows"

  if [ "$done" = "true" ]; then
    break
  fi

  cursor=$(jq -r '.next_cursor // empty' "$page_file")
  if [ -z "$cursor" ]; then
    echo "::error::$DATASOURCE page $pages did not return next_cursor"
    exit 1
  fi
done

if [ "$total_rows" -eq 0 ]; then
  echo "::error::$DATASOURCE export was empty; keeping the existing Tinybird snapshot"
  exit 1
fi

node "$(dirname "$0")/append-d1-snapshot.mjs" "$snapshot" "$total_rows"
echo "::notice::$DATASOURCE appended $total_rows rows across $pages pages"
