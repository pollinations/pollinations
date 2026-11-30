#!/bin/sh
# Keeps Polli Beta running in the discord-bots-azure sandbox, next to CatGPT
# and Opposite Prompt in their own folders. Cron runs this every minute; it
# starts the current release unless it is already running. The deploy
# (operations/infrastructure/deployment/polli-beta-sandbox-deploy.sh) installs
# it at /home/user/discord-bots/polli-beta/run-bot.sh.
set -eu
umask 077
export PATH="$PATH:/usr/local/bin:/usr/bin:/bin"
cd "$(dirname "$0")"
test -f .enabled || exit 0
# Keep one previous log; start a new one past 5 MB.
if [ -f bot.log ] && [ "$(wc -c <bot.log)" -gt 5000000 ]; then mv bot.log bot.log.1; fi
# The heap cap keeps a leak from starving the other bots in the sandbox.
# bot.js starts only when run by its real path: Node resolves the main module
# through the `current` symlink, so `current/bot.js` would exit silently.
exec flock -n .bot.lock sh -c '
    echo "$$" > .bot.pid
    exec node --env-file=current/.env --max-old-space-size=256 "$(readlink -f current)/bot.js" >> bot.log 2>&1
'
