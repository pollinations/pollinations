#!/usr/bin/env bash
# Manual deployment over the operator's existing Pollinations SSH connection.
set -euo pipefail

here=$(dirname "$0")
root=$(git -C "$here" rev-parse --show-toplevel)
sha=$(git -C "$root" rev-parse HEAD)
bot=${1:-}
case "$bot" in
  polli)
    git -C "$root" diff --quiet HEAD -- apps/discord-bots/polli || { echo "Commit Polli changes first" >&2; exit 1; }
    printf -v deploy 'bash %q %q' "$here/polli-sandbox-deploy.sh" "$sha"
    exec sops exec-env "$root/apps/discord-bots/polli/secrets/env.json" "$deploy" ;;
  catgpt) port=8090 ;;
  opposite-prompt) port=8091 ;;
  *) echo "Usage: $0 polli|catgpt|opposite-prompt" >&2; exit 2 ;;
esac

# Keep the deployed launcher, interaction port, dependencies and .env in place.
# Each bot gets its own copy of the relative imports, including Polli's limiter.
host=1f1a8747-b7e1-4e98-8285-51b1ab90a276.polli
dir="/home/user/discord-bots-prep.c9jeZgvx/$bot-bot"
release=$(ssh "$host" "mktemp -d '$dir/release-$sha.XXXXXXXX'")
[[ "${release##*.}" =~ ^[a-zA-Z0-9]{8}$ && "$release" == "$dir/release-$sha.${release##*.}" ]] || exit 1
git -C "$root" archive "$sha:apps/discord-bots" "$bot/bot.ts" "$bot/package.json" \
  family/azure/interactions.ts polli/context.js | ssh "$host" "tar -xf - -C '$release'"

ssh "$host" "bash -s -- '$release/$bot' '$port'" <<'REMOTE'
set -euo pipefail
app=$1
port=$2
cd "$(dirname "$(dirname "$app")")"
exec 9>.deploy.lock
flock -n 9
cmp package.json "$app/package.json" || { echo "Dependency change needs a separate install" >&2; exit 1; }
test -f .enabled && test -f .env && test -d node_modules || exit 1
grep -qx "export DISCORD_INTERACTION_PORT=$port" run-bot.sh
entry=slash-bot.ts
stop() {
  local pid
  pid=$(cat .bot.pid)
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  if kill -0 "$pid" 2>/dev/null; then
    [[ "$(readlink "/proc/$pid/cwd")" == "$PWD" ]] || return 1
    grep -zqxF "$entry" "/proc/$pid/cmdline" || return 1
    kill "$pid" || return 1
  fi
  flock -w 15 .bot.lock true
}

start() {
  nohup /bin/sh ./run-bot.sh 9>&- </dev/null >/dev/null 2>&1 &
  for _ in {1..20}; do
    sleep 1
    # The interaction handler rejects an empty command without sending a reply.
    if node -e 'fetch("http://127.0.0.1:" + process.argv[1] + "/", {
        method: "POST", body: "{}", signal: AbortSignal.timeout(1000)
    }).then(r => process.exit(r.status === 400 ? 0 : 1))' "$port" 2>/dev/null; then
      return 0
    fi
  done
  return 1
}

# The launcher runs slash-bot.ts. Keep the previous file or symlink for rollback.
cp -P "$entry" "$app/previous"
ln -s "$app/bot.ts" "$app/next"
stop
mv -Tf "$app/next" "$entry"
if start; then
  echo "Interaction handler ready on $port"
else
  echo "Startup failed, restoring previous bot" >&2
  mv -Tf "$app/previous" "$entry"
  stop
  start || echo "Rollback failed" >&2
  exit 1
fi
REMOTE
