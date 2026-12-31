#!/usr/bin/env bash
# Tests polli-sandbox-deploy.sh without a sandbox: ssh runs the remote
# part locally, and polli, npm, crontab, flock and node are stubs.
set -euo pipefail

ROOT=$(mktemp -d)
trap 'rm -rf "$ROOT"' EXIT
HERE=$(cd "$(dirname "$0")" && pwd)
SCRIPT="$HERE/polli-sandbox-deploy.sh"
APP_SRC="$HERE/../../../apps/discord-bots/polli"
BIN="$ROOT/bin"
mkdir -p "$ROOT/repo/apps/discord-bots/polli" "$BIN"
cp "$APP_SRC"/{bot.js,context.js,package.json,package-lock.json,run-bot.sh} "$ROOT/repo/apps/discord-bots/polli/"
git -C "$ROOT/repo" init -q
git -C "$ROOT/repo" -c user.email=t@example.invalid -c user.name=t add apps
git -C "$ROOT/repo" -c user.email=t@example.invalid -c user.name=t commit -qm test
SHA=$(git -C "$ROOT/repo" rev-parse HEAD)
OLD=0123456789abcdef0123456789abcdef01234567

stub() { printf '#!/usr/bin/env bash\n%s\n' "$2" >"$BIN/$1"; chmod +x "$BIN/$1"; }
stub polli 'echo "polli $*" >>"$LOG"'
stub sops 'exit 1'
stub npm 'echo "npm $* in $PWD" >>"$LOG"'
stub crontab '[[ "${1:-}" == -l ]] && { cat "$CRON" 2>/dev/null; exit 0; }; cat >"$CRON"'
stub flock 'shift 2; exec "$@"'
# The bot reaches Discord unless its release is the one told to fail. Like the
# real bot.js, it exits silently unless started by the resolved path of
# current/bot.js (not through the symlink, not a mistyped path).
stub node '[[ "${!#}" == "$(cd current && pwd -P)/bot.js" ]] || exit 0; [[ "$(readlink current)" == *"${FAIL_RELEASE:-none}"* ]] && { echo "login failed"; exit 1; }; echo "Polli online as test#0 in 1 server(s)"'
# ssh <host> <command>: run the command locally, feeding stdin through.
stub ssh 'echo "ssh $1" >>"$LOG"; shift; bash -c "$*"'

run() {
  PATH="$BIN:$PATH" LOG="$ROOT/log" CRON="$ROOT/cron" POLLI_REPO_ROOT="$ROOT/repo" \
    POLLI_REMOTE_DIR="$ROOT/sandbox" bash "$SCRIPT" "$SHA"
}

# Fail before contacting the sandbox if either credential is missing or malformed.
export DISCORD_TOKEN=t POLLINATIONS_API_KEY=k
if DISCORD_TOKEN= run >"$ROOT/out" 2>&1; then exit 1; fi
grep -q 'no DISCORD_TOKEN' "$ROOT/out"
if POLLINATIONS_API_KEY= run >"$ROOT/out" 2>&1; then exit 1; fi
grep -q 'no POLLINATIONS_API_KEY' "$ROOT/out"
if DISCORD_TOKEN=$'t\nEXTRA=bad' run >"$ROOT/out" 2>&1; then exit 1; fi
grep -q 'invalid DISCORD_TOKEN' "$ROOT/out"
[[ ! -e "$ROOT/log" ]]

# First deploy: the release goes live with its private env, cron gets one
# entry, and the sandbox is kept running.
run >"$ROOT/out" 2>&1 || { cat "$ROOT/out"; echo "first deploy failed" >&2; exit 1; }
[[ "$(readlink "$ROOT/sandbox/current")" == "releases/$SHA" ]]
[[ "$(stat -c %a "$ROOT/sandbox/releases/$SHA/.env" 2>/dev/null || stat -f %Lp "$ROOT/sandbox/releases/$SHA/.env")" == 600 ]]
diff -u <(printf 'DISCORD_TOKEN=t\nPOLLINATIONS_API_KEY=k\n') "$ROOT/sandbox/releases/$SHA/.env"
[[ "$(grep -c "$ROOT/sandbox/run-bot.sh" "$ROOT/cron")" == 1 ]]
grep -q "polli sandbox timeout 1f1a8747-b7e1-4e98-8285-51b1ab90a276 0" "$ROOT/log"
grep -q "Polli online" "$ROOT/sandbox/bot.log"

# A failing release rolls back to the one that worked and fails the run;
# cron still has a single entry and the good release is kept.
mkdir -p "$ROOT/sandbox/releases/$OLD" && cp "$ROOT/sandbox/releases/$SHA"/{bot.js,.env} "$ROOT/sandbox/releases/$OLD/"
ln -sfn "releases/$OLD" "$ROOT/sandbox/current"
if FAIL_RELEASE="$SHA" run >"$ROOT/out" 2>&1; then echo "expected the failing release to fail the run" >&2; exit 1; fi
grep -q "rolled back to releases/$OLD" "$ROOT/out" || { cat "$ROOT/out"; echo "no rollback" >&2; exit 1; }
[[ "$(readlink "$ROOT/sandbox/current")" == "releases/$OLD" ]]
[[ -d "$ROOT/sandbox/releases/$OLD" ]]
[[ "$(grep -c "$ROOT/sandbox/run-bot.sh" "$ROOT/cron")" == 1 ]]

echo "polli sandbox deployment tests passed"
