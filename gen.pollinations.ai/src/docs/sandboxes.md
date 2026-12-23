## Sandboxes

A cloud Linux computer you open with SSH or VS Code, run on E2B or Azure (alpha) and paid with credits.

### Create and connect

Create a sandbox in the [dashboard](https://enter.pollinations.ai/sandboxes), or use [polli](/docs/tag/cli) with Node.js 20+.

<p align="left"><img src="https://media.pollinations.ai/7452f81b-4065-4af5-a65b-662c811e7ea2" alt="Sandboxes page on the dashboard" width="560"></p>

```bash
npm install -g @pollinations/cli
polli auth login
polli sandbox create
# Or choose the larger template:
polli sandbox create pollinations-large
# Or run it on Azure instead of E2B:
polli sandbox create pollinations-azure
ssh <id>.polli
# Open its port 3000 at http://localhost:3000:
ssh -L 3000:localhost:3000 <id>.polli
polli sandbox list
```

For dashboard-created sandboxes, run `polli sandbox ssh-config` first. VS Code's Remote-SSH connects to `<id>.polli`. If it only says the connection closed, run `ssh <id>.polli` in a terminal to see why.

### E2B or Azure

The template sets where a sandbox runs: `pollinations` and `pollinations-large` on E2B, `pollinations-azure` and `pollinations-azure-large` on Azure with the same software and sizes, and `pollinations-azure-xl` (8 vCPU, 16 GB) on Azure only. The differences:

- E2B pauses and resumes long runs once a day; Azure runs them without that break.
- Azure's disks are larger; [the template list](https://gen.pollinations.ai/alpha/e2b/pricing) has each template's disk in `diskSizeMB`.
- Each provider has its own rates; see [current rates](https://gen.pollinations.ai/alpha/e2b/pricing).
- On Azure, a sandbox stops at the first 5-minute mark after its timeout, and that time is billed.
- ssh into sandboxes on Azure needs polli 0.1.59 or newer: update with `npm i -g @pollinations/cli && polli sandbox ssh-config`.

### Use E2B SDKs or the API

E2B's SDKs, CLI and REST API work with a Pollinations key: see [Sandboxes API](/docs/tag/sandboxes-api) for the setup, supported endpoints and differences.

### Credits and runtime

- Runtime is prepaid in credits. See [current rates, template sizes and concurrency limits](https://gen.pollinations.ai/alpha/e2b/pricing).
- Auto-pause defaults to on. Paused sandboxes cost nothing; unused prepaid time is not refunded.
- API timeouts above 600 seconds renew in 10-minute windows until the deadline, subject to credits, key budget and validity. E2B limits runs to 24 hours, so Pollinations pauses and resumes them once a day, preserving files, memory and processes but dropping connections.
- SSH and VS Code connections keep it running. Without a background timeout, it pauses 15–20 minutes after the last connection closes (5–10 without SSH connection sharing, including Windows). For background work, `polli sandbox timeout <id> 0` keeps it running until stopped, subject to credits and key validity. The API requires seconds; it has no unlimited setting.
- `polli sandbox pause <id>` preserves state; `polli sandbox kill <id>` deletes the sandbox and its files.
- An API timeout above 600 seconds can come with `idleTimeout` (seconds, at least 300): the sandbox then pauses after that long without activity and resumes on the next connect or request to a shared port. Azure uses its native idle policy. On E2B, activity is a request to a shared port, a connect (SSH and VS Code renew one), an API request with the sandbox's own key, a successful authenticated SDK operation, or CPU use of 5% or more. Health probes and failed SDK operations do not count as activity.
- A sandbox created with E2B's `autoResume` (`polli sandbox create --auto-resume`, or E2B SDK `lifecycle: { onTimeout: 'pause', autoResume: true }`) resumes when any request reaches one of its ports while it is paused, such as a browser opening its web app or an SDK command. Each resume prepays 5 minutes from the key that created the sandbox; requests don't extend a running sandbox, so without an idle timeout steady traffic costs at most what running it continuously does. A request with a body over 1 MB gets a 502 while it resumes; send it again. E2B templates only, set at create.
- A running sandbox's ports are at `https://<port>-<id>.pollinations.app`. `PUT /alpha/e2b/sandboxes/<id>/ports/<port>` with a `secret` makes a sandbox port take only requests that carry it, and a request there resumes the sandbox if it is paused, prepaid by the key that shared the port, so a webhook such as Telegram's (its `secret_token` in `X-Telegram-Bot-Api-Secret-Token`) can wake it.
- Staging returns IDs ending in `--staging`, giving port hosts such as `https://8080-<id>--staging.pollinations.app`. Use the returned ID for API calls and SDK connections.
- `ssh <id>.polli` connects through `https://8022-<id>.pollinations.app`. With polli older than 0.1.79, update it and run `polli sandbox ssh-config` once so idle sessions stay open.
- Sandboxes from Pollinations templates, created with a key that has the `keys` permission, get their own API key. It can deploy and delete your sites. It can manage your agents and models only when you create the sandbox with `publish: true` (`polli sandbox create --publish`), which needs a key with `account:publish`. Deleting the sandbox leaves it; revoke it on the [Keys page](https://enter.pollinations.ai/keys) when no longer needed.
