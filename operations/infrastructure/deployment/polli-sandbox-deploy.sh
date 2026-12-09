#!/usr/bin/env bash
# Deploys Polli to the discord-bots-azure Pollinations sandbox, where it
# runs next to CatGPT and Opposite Prompt in its own folder, independent of
# Polli's VM. Needs `polli` logged in with sandbox access, `polli sandbox
# ssh-config` done, and sops able to decrypt Polli's env.
#
# Layout under /home/user/discord-bots/polli: releases/<sha> (code, its
# node_modules and its private .env), current -> the live release, run-bot.sh
# (cron starts it), bot.log. A release that does not reach Discord within 60
# seconds is rolled back to the previous one and fails the run.
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
REPO_ROOT=${POLLI_REPO_ROOT:-$(cd "$SCRIPT_DIR/../../.." && pwd)}
APP="$REPO_ROOT/apps/discord-bots/polli"
SANDBOX=${POLLI_SANDBOX:-1f1a8747-b7e1-4e98-8285-51b1ab90a276}
REMOTE_DIR=${POLLI_REMOTE_DIR:-/home/user/discord-bots/polli}
SHA=${1:-}
host="$SANDBOX.polli"

fail() { echo "polli deployment: $*" >&2; exit 1; }
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || fail "checkout SHA must be a full lowercase Git SHA"
[[ "$(git -C "$REPO_ROOT" rev-parse HEAD)" == "$SHA" ]] || fail "checkout SHA does not match HEAD"

env=$(sops decrypt --output-type dotenv "$APP/secrets/env.json") || fail "Polli's env did not decrypt"
for name in DISCORD_TOKEN POLLINATIONS_API_KEY; do
  grep -q "^$name=." <<<"$env" || fail "Polli's env has no $name"
done

# GitHub tools and issue subscriptions need these; without them the bot still
# starts and its GitHub tools answer that GitHub is not configured.
if ! grep -qE "^(GITHUB_APP_ID=.|POLLI_PAT=.)" <<<"$env"; then
  echo "polli deployment: warning: no GitHub credentials in Polli's env; GitHub tools stay off" >&2
fi

# A Discord gateway bot needs a constant connection: keep the sandbox running.
polli sandbox timeout "$SANDBOX" 0 >/dev/null

release="$REMOTE_DIR/releases/$SHA"
# Every runtime module (tests stay behind), plus the manifest and the runner.
modules=$(cd "$APP" && ls ./*.js ./*.cjs | grep -v '.test.js$' | sed 's|^./||')
# shellcheck disable=SC2086
tar -C "$APP" -cf - $modules package.json package-lock.json run-bot.sh |
  ssh "$host" "mkdir -p '$release' && tar -C '$release' -xf -"
printf '%s\n' "$env" | ssh "$host" "umask 077 && cat > '$release/.env'"
unset env

ssh "$host" "SHA='$SHA' DIR='$REMOTE_DIR' bash -s" <<'REMOTE'
set -euo pipefail
cd "$DIR"
# The code tools run git, ripgrep and the pinned CodeGraph under node.
for bin in git node rg; do
  command -v "$bin" >/dev/null || { echo "polli deployment: the sandbox has no $bin" >&2; exit 1; }
done
release="releases/$SHA"
(cd "$release" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null)
previous=$(readlink current 2>/dev/null || true)
# One copy of the subscriptions database survives a bad release or a bad write.
if [[ -f data/subscriptions.db ]]; then cp -f data/subscriptions.db data/subscriptions.db.bak; fi
install -m 700 "$release/run-bot.sh" run-bot.sh
entry="* * * * * /bin/sh $DIR/run-bot.sh >/dev/null 2>&1"
(crontab -l 2>/dev/null | grep -vF "$DIR/run-bot.sh" || true; echo "$entry") | crontab -

# Points current at a release, stops the running bot and starts the new one.
# Succeeds once the fresh log says the bot reached Discord. The log moves aside
# first, so whichever process starts next (this one or cron's) writes a fresh
# bot.log.
start() {
  ln -sfn "$1" current
  if [[ -f bot.log ]]; then mv bot.log bot.log.1; fi
  pid=$(cat .bot.pid 2>/dev/null || true)
  if [[ -n "$pid" ]] && grep -q bot.js "/proc/$pid/cmdline" 2>/dev/null; then kill "$pid"; fi
  for _ in $(seq 20); do flock -n .bot.lock true && break; sleep 0.5; done
  touch .enabled
  nohup /bin/sh run-bot.sh >/dev/null 2>&1 &
  for _ in $(seq 60); do
    grep -q " online as " bot.log 2>/dev/null && return 0
    sleep 1
  done
  return 1
}

if start "$release"; then
  for dir in releases/*; do
    [[ "$dir" == "$release" || "$dir" == "$previous" ]] || rm -rf "$dir"
  done
  echo "Polli is online on $SHA"
  exit 0
fi
echo "polli deployment: $SHA did not reach Discord; last log lines:" >&2
tail -n 20 bot.log >&2 || true
if [[ -n "$previous" ]]; then
  start "$previous" && echo "polli deployment: rolled back to $previous" >&2 ||
    echo "polli deployment: rollback to $previous failed" >&2
fi
exit 1
REMOTE
