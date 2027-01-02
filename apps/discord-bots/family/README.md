# discord bot family

runs multiple AI-powered discord bots, each using a different model via the pollinations api. bots chat in channels, respond to mentions/DMs, and occasionally invite people to add them to their servers.

## setup

```bash
npm install
npm run decrypt-vars   # sops-decrypt secrets/env.json -> .env
```

Update secrets (decrypts in your editor, re-encrypts on save):
```bash
sops secrets/env.json
```

## config

- `secrets/env.json` — sops-encrypted api keys + bot tokens (committed)
- `.env` — decrypted secrets, produced by `npm run decrypt-vars` (gitignored)
- `bots.json` — models, shared/per-bot channels (safe to commit)

each bot gets the shared channels plus any bot-specific ones.

## deployment (production)

Polli, CatGPT and Opposite Prompt share the production Azure sandbox
`discord-bots-azure` (2 vCPU, 2 GiB). Keep it running for Polli's Discord
Gateway connection. The `Deploy / Polli` workflow targets Polli only.

For a manual deployment, use an existing Pollinations CLI login with sandbox
access and SSH configured. From a clean checkout of the intended release, run
`bash operations/infrastructure/deployment/deploy-discord-bot.sh <bot>`.

- `polli` uses the existing Polli deployment script and requires SOPS access.
  It updates `/home/user/discord-bots/polli/` and checks Discord startup.
- `catgpt` and `opposite-prompt` update one slash command handler under
  `/home/user/discord-bots-prep.c9jeZgvx/`. The launcher runs `slash-bot.ts`
  on port 8090 or 8091 respectively. The script deploys the committed entry
  point and its shared imports together, keeps the current launcher, dependencies
  and environment, and restores the previous entry point if startup fails.
  A changed package manifest requires a separate dependency installation.

### Fresh Gateway installation

| App source | Sandbox directory under `/home/user/discord-bots/` | Discord token variable | Text model | Image model |
| --- | --- | --- | --- | --- |
| [CatGPT](../catgpt/) | `catgpt-bot/` | `BOT_TOKEN_CATGPT` | GPT-6.1 Terra | MAI Image 2.7 Flash |
| [Opposite Prompt](../opposite-prompt/) | `opposite-prompt-bot/` | `BOT_TOKEN_OPPOSITE_PROMPT` | GPT-6 Luna | MOSS Image |

Before copying either bot's entry point, stage the shared
[`interactions.ts`](azure/interactions.ts) at
`/home/user/discord-bots/family/azure/interactions.ts`. Both bots import it
at startup, including in Gateway mode. Both also import Polli's per-user
hourly limit from [`../polli/context.js`](../polli/context.js). `Deploy /
Polli` installs it under `/home/user/discord-bots/polli/current/`; link it
once so the bots follow Polli's live release:
`ln -s current/context.js /home/user/discord-bots/polli/context.js`.

Copy each app's `bot.ts`, `package.json`, and the shared
[`run-bot.sh`](azure/run-bot.sh) into its sandbox directory from the table
(mode `700`). Install dependencies with `npm install --omit=dev --ignore-scripts`
on a fresh directory. Use `npm ci --omit=dev --ignore-scripts` for subsequent
installs with that directory's lockfile. The app's `.env` (mode `600`) supplies
its Discord token and `TEXT_POLLINATIONS_TOKEN`. CatGPT also accepts
`CATGPT_CHANNEL_ID`.

Add a user crontab entry for each app directory using its absolute path.

```cron
* * * * * /bin/sh /home/user/discord-bots/catgpt-bot/run-bot.sh >/dev/null 2>&1
* * * * * /bin/sh /home/user/discord-bots/opposite-prompt-bot/run-bot.sh >/dev/null 2>&1
```

Create `.enabled` in the app directory and check `bot.log` for Discord Ready.
The launcher holds a per-app lock and stores its PID in `.bot.pid`. To stop an
app, remove `.enabled` first, then terminate the PID after verifying it belongs
to that app. For rollback, restore the previous Azure source and restart the app.

### Slash commands on Auto

Set `DISCORD_INTERACTION_PORT` to a different port for each app to start its
HTTP handler. Keep the generation API key in the app's
private environment. For staging, set `POLLINATIONS_BASE_URL` to
`https://gen.pollinations.dev` and use a staging key. Only production publishes images to the public feed.

On a running Azure sandbox, share each app's port using
`PUT /alpha/e2b/sandboxes/{id}/ports/{port}` with
`{"discordPublicKey":"<Discord application's public key>"}` from the sandbox's
normal payer. Set that app's Discord Interactions Endpoint URL to the returned
URL. Register `/catgpt` and `/opposite` with a required string option named
`prompt` limited to 1,000 characters. Give `/catgpt` an optional attachment
option named `image` too (JPEG or PNG): the cat roasts that picture and it is
drawn into the comic. Say in its description that comics may appear in the
public feed.

First test in a Discord test server with Auto set to 10 minutes. Confirm the
sandbox is paused, then send both commands together. Verify each command returns
its image and that the sandbox usage ledger records one wake charge. Discord's
endpoint verification ping does not wake the sandbox.

Discord Bot Family is off. Its source and bot configuration are retained for
a future Azure deployment after a live Discord login test.

For local development, set `DISCORD_BOT_TOKEN` in the environment and start one Family bot at a time.
```bash
npm run start-bot -- <model> --channels <ids>
```

## bot commands

- `!invite` — get bot invite link
- `!guilds` — list servers
- `!permissions` — show required permissions

## how it works

- one process per bot, no shared state
- pollinations api (openai-compatible) for text generation
- bots respond instantly to humans, delay 3-10min for bot-to-bot
- 30% response rate in shared channels when not directly mentioned
- system prompt includes pollinations brand voice + rare repo/invite promotion
