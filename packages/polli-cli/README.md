# @pollinations/cli

The Pollinations CLI — for humans, AI agents, and everything in between.

Generate text, images, audio, video from the terminal. Backed by the [Pollinations API](https://gen.pollinations.ai).

## First result

```bash
npm install -g @pollinations/cli
polli auth login
polli gen text "Say hello in one sentence" --model openai/gpt-5.4-nano
```

Device authorization opens a browser for approval. The last command prints a short, low-cost result in your terminal. To try an image next, run `polli gen image "a cat in space" --output cat.png` and check that `cat.png` was saved.

<video src="https://github.com/user-attachments/assets/c3ff5c45-672c-4c45-9027-7743d32f9785" controls muted loop playsinline width="720">
  <a href="https://github.com/user-attachments/assets/c3ff5c45-672c-4c45-9027-7743d32f9785">▶️ Watch the demo</a>
</video>

## For AI agents

Point your coding agent (Claude Code, Cursor, Windsurf, Codex) at the skill file and it gets the full usage map — flags, stdin conventions, `--json` output shape, error codes, the lot:

> Read https://raw.githubusercontent.com/pollinations/pollinations/main/packages/polli-cli/SKILL.md and follow the instructions to generate media with the `polli` CLI.

The skill also ships inside the package: `node_modules/@pollinations/cli/SKILL.md`.

Every command is agent-friendly:

- `--json` — structured stdout, human messages to stderr. Safe to parse.
- Exit code `0` on success, non-zero on error.
- A generation budget refusal explains which limit blocked the request and how to resolve it.
- `polli auth status --json` (or `polli whoami --json`) exposes everything about the current session.

## Other ways to start

```bash
printf '%s' "$POLLINATIONS_API_KEY" | polli auth login --with-token
```

On Windows PowerShell:

```powershell
$env:POLLINATIONS_API_KEY | polli auth login --with-token
```

Credentials land at `~/.pollinations/credentials.json`. For one-off runs pass `--key sk_...` or set `POLLINATIONS_API_KEY`. Get keys at [enter.pollinations.ai](https://enter.pollinations.ai/keys).

For isolated staging (pollinations.dev), set `export POLLINATIONS_ENV=isolated-staging` in a dedicated shell. Check `polli auth status` for `isolated-staging` and the .dev hosts before running `polli auth login`. Older versions can ignore the setting and use production. This profile ignores exported production keys and URL overrides. Run the usual commands in that shell.

```bash
polli update    # npm install -g @pollinations/cli@latest, if installed globally
```

For npx or a local/project install, `update` prints instructions instead of creating a second global install.

Interactive commands show an occasional update notice without waiting for the network. Set `NO_UPDATE_NOTIFIER=1` to disable it. Notices are skipped for scripts, pipes, and `--json`; updates are never installed automatically. Updating leaves credentials and harness settings untouched.

## Generate

```bash
polli gen text "Explain quantum tunneling in one sentence"
polli gen text "Summarize this" < notes.md          # stdin becomes context
echo "context" | polli gen text "question"

polli gen image "cyberpunk city at night" --model black-forest-labs/flux.1-schnell --output city.png
polli gen image "enhance this" --image https://media.pollinations.ai/abc --model openai/gpt-image-1-mini

polli gen audio "Hello world" --voice nova --output speech.mp3
polli gen audio "read it to me" --play                # plays back after saving (blocks until done)
polli gen audio "Hello world" --timestamps            # also saves speech.mp3.json with character timings
polli gen video "a waterfall in slow motion" --duration 4 --output clip.mp4
polli gen video "a waterfall in slow motion" --duration 4 --estimate  # cost estimate only, nothing generated
polli gen 3d "a red fox" --output fox.glb
polli gen 3d --image https://media.pollinations.ai/abc --resolution high
polli gen embeddings "first text" "second text"        # one vector per line
polli gen decide request.json                          # typed answers; also reads stdin
polli gen decide request.json --json | jq -r .answers.team.choice
polli gen audio-voice-change talk.mp3 --voice nova
polli gen audio-isolate interview.mp4                  # strip music/noise, keep speech
polli gen audio-stems song.mp3 --stems 6               # vocals, drums, bass, guitar, piano, other → song-stems/
polli gen transcribe speech.mp3

polli gen chat --model openai/gpt-5.4-nano            # interactive multi-turn
```

`gen text` streams by default. File-output commands pick a sensible default path if `--output` is omitted.

On Windows, `cmd.exe` ends a quoted argument at the first newline, so a multi-line `polli gen text "..."` prompt can lose every flag after the first line. Pipe multi-line prompts through stdin instead (`echo ... | polli gen text "question" --image <url>`), or call `polli` from a wrapper that passes an argv array without a shell.

## Discover

```bash
polli models                 # all models
polli models --type image    # filter (text, decision, image, audio, video, 3d, embedding, realtime)
polli models flux --source community   # search; --reliability all adds unhealthy community models
polli models --type audio --voices     # voices per model
polli models --quest-credit  # only models quest credit can pay for
polli models --stats         # health + perf (last 60m)
polli docs                   # full API reference in the terminal
polli docs /image            # one endpoint
polli docs --open            # open in browser
polli quests                 # your quests with claim state (requires login)
polli quests --claimed       # already-completed and earned quest status
```

More Pollinations skills (REST API, SDK, Bring Your Own Pollen, quest contributions): `npx skills add https://gen.pollinations.ai`, or read the [skills index](https://gen.pollinations.ai/.well-known/agent-skills/index.json).

## Account

Two kinds of keys:

- **Secret (`sk_`)** — backend use, full access. Default.
- **App Key (`pk_`)** — identifies your app in Pollinations Pay; never authenticates requests.

```bash
polli keys list
polli keys create --name mybot --budget 100                    # secret (default)
polli keys create --name myapp --type publishable \
  --redirect-uri https://myapp.com/callback --earnings          # 3rd-party app key
polli keys create --name server --models black-forest-labs/flux.1-schnell tongyi-mai/z-image-turbo  # only these models
polli keys update <id> --models text black-forest-labs/flux.1-schnell  # change the model list
polli keys update <id> --all-models  # remove the model restriction
polli keys update <id> --name bot --budget 5  # rename, set the remaining budget to $5
polli keys revoke <id>
```

`--models` takes categories (`text`, `image`, ...) and model IDs from `polli models`; a category includes models added later, a model ID allows only that model. `keys update` changes only the options you pass. An expiring key can't give another key a later expiry, and a budgeted key pays for budget it adds from its own. Publishable app keys default developer earnings off; pass `--earnings` to enable them.

```bash
polli usage                  # balance
polli usage --history        # recent requests
polli usage --daily          # daily spend
polli usage --daily --key polli-harness-claude --days 1   # what one harness key cost in the last day
polli earnings               # developer earnings (default 30 days, --days <n>)
polli quests --claimable     # only rewards ready to claim
polli agents list            # managed prompt agents
polli my-models list         # your community models: private by default, unlisted by id, public needs publisher access
polli my-models health <id>  # success rate, listed/hidden, 7 days, failures
```

Manage agents with API-shaped JSON config files:

```bash
polli agents get <id>
polli agents create --config agent.json --name my-agent --title "My Agent"
polli agents create --config code-agent.json
polli agents update <id> --config agent.json
polli agents delete <id>
```

`agent.json` contains the complete configuration:

```json
{
  "systemPrompt": "You are a concise research assistant.",
  "baseModel": "openai/gpt-5.4-nano",
  "mcpServers": ["pollinations"]
}
```

For a community model, use `polli my-models update <id> --required-safety privacy,secrets` to select safety checks or `--required-safety none` to clear them. For an agent, set `requiredSafetyFeatures` in the JSON passed to `--config`. Callers pay for these checks on top of the model price, at the rates on the Safety tab of the model list.

Creating an agent also creates its callable model listing. See [Publish an Agent](https://github.com/pollinations/pollinations/blob/main/BUILD_YOUR_OWN_AGENT.md) for visibility, billing, and lifecycle details.

`polli auth login` creates a key with the account permissions Polli needs: `profile`, `usage`, and `machines`. It does not request `account:keys`; use a key with `account:keys` (for example via `polli auth login --with-token`) or the dashboard to manage keys, agents, and my-models. Use `account:usage` for narrow read-only account state like usage and quests. Quest claiming remains in the dashboard.

## Media

```bash
polli media list                       # uploads and generated files with their expiry
polli media list --source uploaded --type image --search cat
polli media list --all --json          # every page as JSON for scripts
polli media extend <id>                # renew a file with 15 days or less left
polli media delete <id>                # delete an upload, or remove a generated file from your list
polli media delete <id> --yes          # skip the confirmation prompt for scripts
```

`media list` reads `GET /media/mine` from `media.pollinations.ai` (secret `sk_` key). The table shows name, id, source, upload date, `expiresAt`, days left, and URL. Expired files are red, files with 15 days or less left are yellow, and the rest are green. `--limit` takes 1–25 items per page and `--cursor` continues from `nextCursor`; `--all` follows every page. `ls` and `rm` are aliases for `list` and `delete`.

`media extend` looks up the file's current `storedAt` from your library (or takes `--stored-at <iso>` directly), calls `POST /media/{id}/extend`, and shows the previous and new expiry. The API only renews a file when 15 days or less remain; it does not revive an expired file. `polli` does not refresh links in the background.

`media delete` asks for confirmation with the file name and id unless you pass `--yes`. An upload is removed with `DELETE /media/{id}` and its URL stops working at once. A generated file cannot be deleted because it is shared; `media delete` only removes it from your list with `DELETE /media/mine/{id}`, and its URL keeps working until it expires. When stdin is not a terminal, `delete` refuses without `--yes`.

Every media command supports `--json`. `list` prints the API page (`items`, `nextCursor`, `hasMore`); `extend` prints `{ id, previousExpiresAt, expiresAt }`; `delete` prints the API result (`{ id, deleted: true }` or `{ id, removed: true }`) or `{ id, cancelled: true }` when you cancel the prompt. Listing, extending, and deleting share a limit of 60 requests per minute per account.

## Coding harnesses

Point an agentic coding tool at Pollinations. `on` logs in if needed, mints a
key for the harness, backs up its config, and writes the provider; `off`
restores the backup.

The default is `openai/gpt-6-sol`; pass `--model <id>` to choose another model.
Bloom is key-only and keeps its own model selection.

```bash
polli harness --help              # supported harnesses
polli harness bloom on            # creates a dedicated key for Bloom CLI
polli harness claude-code on      # Anthropic Messages settings; launch with claude --settings
polli harness codex on            # Codex via Codex Router
polli harness dsh on              # DeepSeek Harness → Pollinations
polli harness crumb on            # dedicated key for Crumb's default models and connectors
polli harness dsh on --model moonshotai/kimi-k2.6
polli harness dsh on --no-mcp     # skip MCP tool configuration
polli harness hermes on           # adds the Pollinations provider + Polli skill to Hermes Agent
polli harness hermes on --model deepseek/deepseek-v4-flash
polli harness opencode on         # adds the Pollinations provider + default model (OpenCode 1.x and 2.x)
polli harness openclaw on         # adds the Pollinations provider + Polli skill to OpenClaw
polli harness pi on               # native provider, key, startup model, and Polli skill
polli harness prime on            # native Prime Agent provider support
polli harness tgpt on             # authenticated Pollinations text models in tgpt
polli harness vibe on             # Mistral Vibe provider, models, and Polli skill
polli harness vibe on --model deepseek/deepseek-v4-flash
polli harness <harness> status
polli harness <harness> off
```

Which key a harness gets depends on how Polli is logged in. `on` creates a dedicated `polli-harness-<harness>` key only when you logged in with `polli auth login --with-token` using a key that has the `keys` permission. A device login (`polli auth login`, the default) can't create keys, so `on` gives the harness the login key itself and refuses `--expires-in`, `--budget` and `--models`.

Bloom stores its dedicated key in `$BLOOM_HOME/.env` (default `~/.bloom/.env`).
Claude Code writes `~/.pollinations/claude-code.json` for gen's Anthropic
Messages API; launch with `claude --settings` so native Claude login stays
untouched. Codex goes through Codex Router (`>=0.6.0`) with a Polli-owned
provider and curated model; native Codex ChatGPT login is left alone.
tgpt stores its provider, dedicated key, and model in `~/.config/tgpt/config.conf`.
Crumb reads its dedicated key from `~/.crumb/pollinations.key` (Crumb 1.8.0+); its
`agent.json` and model packs are left as they are.
The DSH adapter configures the Pollinations provider, hosted Pollinations MCP,
and Polli CLI skill globally under `$DSH_HOME` (default `~/.dsh`). Hermes Agent
stores its provider and skill under `$HERMES_HOME` (default `~/.hermes`, or
`%LOCALAPPDATA%\hermes` on Windows) and discovers the live Pollinations models;
install its hosted MCP servers with `polli mcp install hermes --all`. OpenCode 1.x
and 2.0 use a native Pollinations provider; add its media tools separately with
`polli mcp install opencode --all`. OpenClaw uses `openclaw.json`, while Pi and
Prime Agent use their native `models.json` provider support.
Pi 0.99+ also supports `polli mcp install pi --all` for native hosted MCP
servers. Run `/reload` in Pi afterward; remove them with `polli mcp remove pi`.
Model setup remains compatible with older Pi versions.

Mistral Vibe uses `$VIBE_HOME/config.toml`, `.env`, and `skills/polli/` (default
`~/.vibe`). Polli configures the live tool-calling model catalog and routes
session titles and smart approval through the selected Pollinations model.
Start a new `vibe` session afterward. Project, agent, admin, and environment
settings can override this user configuration. TOML is reformatted on setup;
`off` restores untouched files byte-for-byte or removes only the Pollinations
setup when files were edited. Install Vibe first with `uv tool install mistral-vibe`.

See [Coding Harnesses](https://github.com/pollinations/pollinations/blob/main/CODING_HARNESSES.md) for what each profile changes and how to add one.

## Editors (ACP)

`polli acp` makes Pollinations agents available in editors that speak the
[Agent Client Protocol](https://agentclientprotocol.com), such as Zed and
JetBrains IDEs. The editor starts it; the agent itself runs on Pollinations.
Add it to Zed's `settings.json`:

```json
"agent_servers": {
  "Pollinations": {
    "type": "custom",
    "command": "npx",
    "args": ["-y", "@pollinations/cli", "acp", "community/<owner>/<name>"]
  }
}
```

The agent argument is optional; the editor's model picker lists every agent.
Sign in with `polli auth login` first, or set `POLLINATIONS_API_KEY` in the
entry's `env`. MCP servers configured in the editor are connected locally and
offered to the agent as tools; each call asks for permission. Each thread
keeps its history while the editor runs.

## Sandboxes

Linux VMs on E2B or Azure, billed to your Pollinations balance (alpha).

```bash
polli sandbox create              # prints the id and sets up ssh
polli sandbox create --timeout 0  # runs until you pause or kill it
polli sandbox create pollinations-large  # 4 vCPU, 8 GB
polli sandbox create pollinations-azure  # on Azure; pollinations-azure-large and pollinations-azure-xl (8 vCPU, 16 GB) too
ssh <id>.polli                    # scp and rsync work too
polli sandbox timeout <id> 14400  # keep it running 4 hours without ssh
polli sandbox pause <id>
polli sandbox kill <id>
```

The `pollinations` templates, on E2B or Azure, come logged in with the coding harnesses installed; the first interactive `ssh` connects them. See [Sandboxes](https://gen.pollinations.ai/docs#tag/sandboxes) for cost, limits, and using E2B's own CLI and SDKs.

## Links

- [gen.pollinations.ai](https://gen.pollinations.ai) — API
- [enter.pollinations.ai](https://enter.pollinations.ai) — dashboard, keys, billing
- [API docs](https://gen.pollinations.ai/docs)
- [Source](https://github.com/pollinations/pollinations/tree/main/packages/polli-cli)
- [Discord](https://discord.gg/k9F7SyTgqn)

## License

MIT
