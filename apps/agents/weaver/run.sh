#!/usr/bin/env bash
set -e

weaver_dir="$(dirname "$0")"
export GH_TOKEN="$GITHUB_TOKEN"

# Reads the item as it is now, so comments and manual runs see what an opening sees.
organize() {
  case "$1" in
    ''|*[!0-9]*) echo "Invalid number: $1"; return 1 ;;
  esac
  local event_file
  event_file=$(mktemp)
  trap 'rm -f "$event_file"' RETURN
  if [ "$(gh api "repos/$GITHUB_REPOSITORY/issues/$1" --jq 'has("pull_request")')" = true ]; then
    gh api "repos/$GITHUB_REPOSITORY/pulls/$1" --jq '{pull_request: .}' > "$event_file"
  else
    gh api "repos/$GITHUB_REPOSITORY/issues/$1" --jq '{issue: .}' > "$event_file"
  fi
  WEAVER_EVENT_PATH="$event_file" python "$weaver_dir/organizer.py"
}

case "$GITHUB_EVENT_NAME" in
  workflow_dispatch) organize "$NUMBER" ;;
  issue_comment) organize "$(jq -r .issue.number "$GITHUB_EVENT_PATH")" ;;
  schedule)
    # Dated drafts ("🕒 YYYY-MM-DD |") whose date is within a week or past, so they rise to High in time.
    cutoff=$(date -u -d '+7 days' +%F)
    failed=0
    for number in $(gh pr list --repo "$GITHUB_REPOSITORY" --state open --draft --limit 500 --json number,title |
      jq -r --arg cutoff "$cutoff" '.[] | select(.title | test("^🕒 [0-9]{4}-[0-9]{2}-[0-9]{2} [|]")) | select(.title[2:12] <= $cutoff) | .number'); do
      organize "$number" || failed=$((failed + 1))
    done
    [ "$failed" -eq 0 ] ;;
  *) WEAVER_EVENT_PATH="$GITHUB_EVENT_PATH" exec python "$weaver_dir/organizer.py" ;;
esac
