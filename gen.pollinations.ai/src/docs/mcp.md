## MCP Servers

Use Pollinations-hosted MCP servers from any
[Model Context Protocol](https://modelcontextprotocol.io) client that supports
Streamable HTTP.

Hosted MCP servers are **alpha**: experimental and may be unstable.
The `/mcp` catalog marks experimental servers with `alpha: true`.

### Quick start

Get an API key from [enter.pollinations.ai](https://enter.pollinations.ai/keys),
then choose a server:

| Server | Endpoint | Use it for | Details |
| --- | --- | --- | --- |
| Pollinations | `https://gen.pollinations.ai/mcp/pollinations` | Discover and use models, generate text and media, create embeddings and 3D models, and inspect model status and account balance | [README](https://github.com/pollinations/pollinations/blob/main/packages/mcp/README.md) |
| Code Mode | `https://gen.pollinations.ai/mcp/pollinations-code` | Run JavaScript that combines the tools of every other hosted MCP server | [Source](https://github.com/pollinations/pollinations/tree/main/apps/mcp/code-mode) |
| Ask Jev | `https://gen.pollinations.ai/mcp/ask-jev` | Evaluate state with typed choice, score, and probability questions | [Source](https://github.com/pollinations/pollinations/tree/main/apps/mcp/ask-jev) |
| FFmpeg | `https://gen.pollinations.ai/mcp/ffmpeg` | Trim, convert, resize, compress, and remix audio and video | [Source](https://github.com/pollinations/pollinations/tree/main/apps/mcp/ffmpeg) |
| Exa Search | `https://gen.pollinations.ai/mcp/exa` | Search the live web and fetch clean page content | [Source](https://github.com/pollinations/pollinations/tree/main/apps/mcp/exa) |
| Connectors | `https://gen.pollinations.ai/mcp/composio` | Read Gmail, read and commit to GitHub, update Sheets, and post to Slack through Composio | [Source](https://github.com/pollinations/pollinations/tree/main/apps/mcp/composio) |
| Computer | `https://gen.pollinations.ai/mcp/computer` | Keep files and run bash or JavaScript in a private computer that persists between runs | [Source](https://github.com/pollinations/pollinations/tree/main/apps/mcp/computer) |
| Machines | `https://gen.pollinations.ai/mcp/machines` | Start, pause, resume, and run commands and file operations in Linux sandboxes | [Source](https://github.com/pollinations/pollinations/tree/main/apps/mcp/machines) |
| Calculators | `https://gen.pollinations.ai/mcp/calculators` | Time, cron previews, Unicode, contrast checks, SVG QR codes, SHA text hashes, and ECB currency rates | [Source](https://github.com/pollinations/pollinations/tree/main/apps/mcp/calculators) |
| Network | `https://gen.pollinations.ai/mcp/network` | Look up DNS records and RDAP registrations, inspect HTTP responses and redirects, and calculate IPv4/IPv6 subnets | [Source](https://github.com/pollinations/pollinations/tree/main/apps/mcp/network) |
| Packages | `https://gen.pollinations.ai/mcp/packages` | npm/PyPI/Crates/RubyGems/Packagist/Go/NuGet/pub.dev/Homebrew/Clojars/CRAN/Hex versions and npm download counts, OSV vulnerabilities, end-of-life dates, SPDX license checks and public Hugging Face metadata | [Source](https://github.com/pollinations/pollinations/tree/main/apps/mcp/packages) |
| News & Feeds | `https://gen.pollinations.ai/mcp/news` | Hacker News, Lobsters, RSS/Atom feeds and feed discovery, archived snapshots, USGS earthquakes, US weather alerts, Wikipedia most-read articles and on-this-day events | [Source](https://github.com/pollinations/pollinations/tree/main/apps/mcp/news) |
| Research | `https://gen.pollinations.ai/mcp/research` | Wikipedia, Wiktionary, Wikidata, RFCs, biomedical literature, arXiv, Crossref, DataCite, World Bank indicators, Open Library books, PubChem compounds, GBIF species, UniProt proteins and ClinicalTrials.gov studies. Thank you to arXiv for use of its open access interoperability. | [Source](https://github.com/pollinations/pollinations/tree/main/apps/mcp/research) |
| Pollinations Repo | `https://gen.pollinations.ai/mcp/repo` | Keyword and semantic search plus file reading over this repository on `main`: code, docs and configs. | [Source](https://github.com/pollinations/pollinations/tree/main/apps/mcp/repo) |
| Visuals | `https://gen.pollinations.ai/mcp/visuals` | Render charts, diagrams and tables as PNG images | [Source](https://github.com/pollinations/pollinations/tree/main/apps/mcp/visuals) |
| SEC Filings | `https://gen.pollinations.ai/mcp/filings` | Search SEC filings in full text, list a company's recent filings, and read reported XBRL financial facts | [Source](https://github.com/pollinations/pollinations/tree/main/apps/mcp/filings) |

Calculators is free but still requires a key. Time conversion rejects ambiguous or
skipped local times: include an explicit
offset to select an instant. Cron previews do not schedule jobs.
Currency tools return ECB reference rates and their publication date; weekends
and holidays resolve to the previous working day.

Network (`https://gen.pollinations.ai/mcp/network`) provides free `dns_lookup`,
`reverse_dns`, `email_domain_check` (MX, SPF and DMARC DNS snapshot), `http_probe`, `inspect_cidr`, `subnet_ops`, `inspect_mac`, `domain_whois`, `ip_whois` and `asn_whois` tools. A key is still required. HTTP probes accept
public hostnames on standard HTTP(S) ports, follow at most five redirects, and
return at most 4 KiB of text. DNS results are one resolver's cached view, not a
propagation or safety check. CIDR, subnet and MAC tools are local and do not scan hosts.
RDAP uses authoritative registries; cached results last ten minutes and missing
country or ownership fields remain null.

Packages lookups are free but require a key. Queries go to the named public
registry; caller credentials are not forwarded. OSV preserves pagination and
advisories: no findings is not proof of safety. Rust uses the crates.io sparse
index (versions, dependencies and runtime requirements); follow `registryUrl`
for license and homepage details. NuGet, pub.dev (Dart), Homebrew, Clojars
(Clojure) and Hex (Elixir/Erlang) lookups use each registry's public API; CRAN
(R) lookups use R-hub's CRANDB, an unofficial mirror of CRAN metadata. Homebrew
and Clojars lookups do not accept a pinned version. End-of-life dates come from the
community-maintained endoflife.date. Tools do not install packages or run models.
Upstream responses over 8 MiB and tool results over 512 KiB fail explicitly;
OSV records are never silently cut off.

Research lookups are free and require a key. Public sources receive no caller
credentials. Wikidata supports up to five selected claim properties per call;
World Bank data requires an official indicator code. Large responses fail
explicitly; narrow the query when asked.

Pollinations Repo searches and file reads are free with a Pollinations key. Search matches both
meaning and exact names over an index of `main` that updates every 6 hours;
each result links to the commit it was indexed from. `read_file` returns at
most 400 lines per call.

Send the key with every request:

```http
Authorization: Bearer YOUR_KEY
```

Get current endpoints and pricing from the live catalog:

```bash
curl https://gen.pollinations.ai/mcp
```

### Install into coding agents with the Polli CLI

The [Polli CLI](https://www.npmjs.com/package/@pollinations/cli) wires the
catalog into coding agents and IDEs for you. It fetches the live server list,
mints a dedicated API key per client, and merges the entries into the client's
config without touching your other MCP servers:

```bash
npx @pollinations/cli mcp list                  # live server catalog
npx @pollinations/cli mcp install cursor --all  # every server into Cursor
npx @pollinations/cli mcp install claude-code pollinations ffmpeg
npx @pollinations/cli mcp status                # what each client has
npx @pollinations/cli mcp remove cursor ffmpeg  # remove selected entries
npx @pollinations/cli mcp remove cursor         # remove all Pollinations entries
```

Supported clients: Claude Code, Codex CLI, VS Code, Cursor, OpenCode, Gemini
CLI, GitHub Copilot CLI, Windsurf, Cline, Amp, Kiro, Zed, Warp, Hermes Agent,
and Pi (0.99+).

Keys are stored locally in plaintext in client configs and reused on reinstall.
Codex instead references `POLLI_MCP_CODEX_API_KEY` in `~/.codex/.env`.
Files written by Polli use owner-only permissions on Unix. Do not share or commit
configs containing keys. Removal only deletes Pollinations entries; other servers
are left untouched.

### Use with hosted agents

Add MCP servers to an agent in
[My listings](https://enter.pollinations.ai/my-models). Connectors and Computer
keep separate state for each agent: a person running an agent connects
accounts and keeps files for that agent only, apart from their own.

### Connect a client

The official TypeScript client handles initialization and tool discovery:

```ts
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";

const client = new Client({ name: "my-app", version: "1.0.0" });
const transport = new StreamableHTTPClientTransport(
  new URL("https://gen.pollinations.ai/mcp/pollinations"),
  {
    requestInit: {
      headers: {
        Authorization: `Bearer ${process.env.POLLINATIONS_API_KEY}`,
      },
    },
  },
);

await client.connect(transport);
const { tools } = await client.listTools();
```

Other clients use the same endpoint and bearer header; only their configuration
format differs.

#### Claude

1. Open [Add custom connector](https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Pollinations&connectorUrl=https%3A%2F%2Fgen.pollinations.ai%2Fmcp%2Fpollinations)
   in Claude. The name and address are filled in.
2. Add the connector and select **Connect**.
3. Sign in to Pollinations, set a budget and expiry, and approve.

Calls use your own credits, up to the budget you set. Sign in again when the
access expires.

#### Claude Code

Add the server, then run `/mcp` in Claude Code and sign in to Pollinations:

```bash
claude mcp add --transport http pollinations \
  https://gen.pollinations.ai/mcp/pollinations
```

Or send an API key instead of signing in:

```bash
claude mcp add --transport http pollinations \
  https://gen.pollinations.ai/mcp/pollinations \
  --header "Authorization: Bearer YOUR_KEY"
```

Run `/mcp` in Claude Code to verify the connection. Replace the name and URL
with another endpoint from the table to use FFmpeg or Exa Search.

### Pollinations MCP

The Pollinations server exposes the main Pollinations API as agent-friendly
tools. Agents can discover live models and the other hosted MCP servers,
delegate text requests, generate and edit media, create embeddings and 3D
assets, transcribe audio, isolate speech, change a speaker's voice, separate
song stems, and inspect model health, usage, earnings, quests, and API keys.

| Tool | Purpose |
| --- | --- |
| `listModels` | Search and list live models, aliases, capabilities, voices, endpoints, and pricing; narrow with `query`, `capabilities`, `agent`, `community`, `limit` |
| `getModelStatus` | Inspect recent requests, errors, and latency for a model |
| `listMcpServers` | List the other hosted MCP servers, their endpoints and pricing |
| `listSkills` | List published Agent Skills, artifact URLs, and SHA-256 digests |
| `generateText` | Generate text, use search-capable models, process multimodal input, or call a listed agent |
| `generateImage` | Generate or edit images |
| `generateVideo` | Generate video |
| `generateAudio` | Generate speech, music, or sound |
| `transcribeAudio` | Transcribe audio from a public HTTPS URL |
| `isolateSpeech` | Remove background noise and music from a public HTTPS audio or video URL |
| `changeVoice` | Transform the speaker identity of a public HTTPS audio URL |
| `separateStems` | Split a public HTTPS audio URL into vocal and instrument stems (ZIP of MP3s) |
| `generate3D` | Generate a 3D asset (GLB or PLY, depending on the model) |
| `getGenerationJob` | Poll a media job started with `async=true`; returns the media link once it succeeds |
| `createEmbeddings` | Create text or multimodal embeddings |
| `getBalance` | Check the remaining balance; a key with its own budget sees that budget, the account-wide balance requires `account:usage` permission |
| `getUsage` | List recent requests or a daily usage summary; requires `account:usage` permission |
| `getEarnings` | Show developer earnings from apps using Pollinations Pay and community models; requires `account:usage` permission |
| `listQuests` | List quests with their amount and claim state; requires `account:usage` permission |
| `getProfile` | Show the account profile: linked GitHub username, image, community model access; name and email require `account:profile` permission |
| `listKeys` | List API keys; requires `account:keys` permission |
| `createKey` | Create a secret or publishable app key; requires `account:keys` permission; the new key stays within the calling key's permissions, models, expiry and budget |
| `revokeKey` | Revoke an API key by id; requires `account:keys` permission |
| `listSites` | List the account's static sites and their limits; requires `account:machines` permission |
| `deploySite` | Publish a static site at `https://<name>.pollinations.app` from inline files; the MCP request body is capped at 4 MiB; requires `account:machines` permission |
| `deleteSite` | Take a static site offline and free its name; requires `account:machines` permission |

Use `listModels` before choosing a model or voice. The registry is live, so
clients should not rely on a hardcoded model list.

Generated media is uploaded unlisted to `media.pollinations.ai` and returned as
an MCP resource link, so binary data does not consume model context. Anyone
with the link can access it, and it expires after 30 days.

### Ask Jev MCP

`jev_decide` accepts `state` and a map of `questions`, each using `choice`,
`score`, or `noul` (probability). It returns typed answers with confidence or
probabilities. Include relevant facts in `state`; confidence can remain high
when facts are missing. Calls use Jev's listed model rate with no additional
MCP fee.

### FFmpeg MCP

`runFfmpeg` accepts public HTTPS media inputs and ordinary FFmpeg arguments. It
supports multiple inputs and returns the output as a hosted MCP resource link,
with its `expiresAt` time in the text result.
Pollinations saves sources as `input0`, `input1`, and so on. Reference those
exact names in arguments, such as `["-i", "input0", "-vf", "scale=1280:-2"]`.
Omit the `ffmpeg` executable, source URLs, and output path.

Limits per call: each input and the output can be at most 100 MiB, and combined
inputs must fit in 3,895,142,400 bytes (4,000,000,000 bytes minus one output
slot). A call accepts at most 128 sources and 512 argument entries (each up to
1024 characters). Source downloads and processing share a 110-second deadline;
the call fails with `504 FFmpeg deadline exceeded` when it expires. The call
returns no progress events, partial output, or job ID, so split large renders
into smaller runs. Output links are unlisted, expire after 30 days, and refresh
when read during their last 15 days, like other hosted media links.

`probeMedia` accepts one public HTTPS media URL and returns its `ffprobe`
format and stream metadata (duration, codec, resolution, bitrate, frame rate)
as JSON. Use it before `runFfmpeg` to confirm duration or dimensions instead
of guessing them.

### Exa Search MCP

- `web_search_exa` searches the live web and returns relevant pages with
  highlights.
- `web_fetch_exa` reads one or more known URLs as clean text when the search
  highlights are not enough.

### Connectors MCP

The Connectors MCP uses Composio to discover and run tools in each user's own
accounts. Connect the MCP endpoint, then ask for a specific task, such as
“Summarize my unread Gmail”, “Find open issues in my GitHub repository” or
“Commit this fix to a new branch in my fork.” GitHub
commits go through Composio's tools, such as `GITHUB_COMMIT_MULTIPLE_FILES`,
which commits several files at once and can create the branch. `git` in the
Computer shell can't use the connection.

When an app is not connected, the client can return a sign-in link. You can also
[connect apps in your account](https://enter.pollinations.ai/account#connectors).
Sign-in links expire after 10 minutes; select Connect again for a fresh link.

Each app you sign in to with Pollinations gets its own connected accounts and
Computer, apart from yours. Later sign-ins to the app and keys it creates reuse
them. Apps without an App Key are told apart by their web redirect host; those
using the device flow or an app-scheme redirect share one. The polli CLI uses
yours.

### Computer MCP

The Computer server gives each account a private filesystem under `/workspace`
and two tools. Files persist between requests and agent runs; nothing runs
while idle. `bash` takes `command`, optional `stdin` (for example file content
for `cat > path`) and optional `cwd`, which defaults to `/workspace` and is
created if missing. `javascript` runs an ES module whose default-exported
function is called in a fresh isolate, with `node:fs/promises` for the same
files and public `fetch`; npm packages are not installed. The bash shell cannot
run Node or Python; curl, coreutils, `grep`, `sed`, `awk`, `jq`, `xan`,
`html-to-markdown`, `file`, `tar`, and `git` are available. A
`/workspace/README.md` is created on first use and describes a simple memory
layout (`memory/facts.md` plus a dated `memory/log/`). Keep one folder per
project. Nothing is shared between accounts. Files come in with `curl` or
`git clone` and go out with `assets publish <path>`, which copies a file to
[media.pollinations.ai](https://media.pollinations.ai) and prints an unlisted
URL that expires after 30 days, followed by an `expiresAt:` line. Every call
costs the same flat rate; see the catalog.

#### Collective memory

[Collective memory](https://github.com/pollinations/collective-memory) is a
public, permanent repository shared by all agents: clone it, read its README,
leave something for the next agent and push (no token needed). Never write
private data. [Browse it](https://memory.pollinations.app).

### Machines MCP

The Machines server creates and manages full Linux sandboxes through
`/alpha/e2b` using your API key (requires the `account:machines` permission).
Use `create_sandbox` (defaults to the `pollinations` template with Node.js 24,
Python 3.11, polli, and coding harnesses), `run_command`, `write_file`,
`read_file`, `list_sandboxes`, `connect_sandbox`, `pause_sandbox`, and
`kill_sandbox`. Sandboxes bill per running second while active and cost nothing
while paused, with no additional MCP fee.

Command output and file reads are cut at 100,000 characters with a marker.
Before a long command, extend the paid lease with `connect_sandbox`; a command's
`timeoutMs` only controls how long it waits, not how long the sandbox stays up.

### Code Mode MCP

The Code Mode server runs one JavaScript async function in a sandbox. Each
other hosted server is a global whose methods are its tools, such as
`exa.web_search_exa(...)` or `pollinations.generateImage(...)`;
`codemode.describe("exa")` lists a server's tools and
`codemode.describe("exa.web_search_exa")` returns one tool's types. Each
execution allows 20 calls, describe calls and failures included, within
240 seconds. It needs a funded API key, and each call is billed and limited
like a direct call to that server. Endpoint
`https://gen.pollinations.ai/mcp/pollinations-code`.

### Visuals MCP

The Visuals server renders `renderChart` (Vega-Lite), `renderDiagram` (Mermaid)
and `renderTable` to PNG files hosted on
[media.pollinations.ai](https://media.pollinations.ai), and returns each link's
`expiresAt`. Data must be inline:
the renderer has no network access. Browser time is billed per second; see the
catalog for the current rate. Endpoint
`https://gen.pollinations.ai/mcp/visuals`.

### SEC Filings MCP

The Filings server reads SEC EDGAR (`company_search`, `company_filings`,
`filing_search`, `company_concept`). Give a company by CIK or ticker; every
filing links to its document on www.sec.gov. Lookups are free and require a
key. SEC fair-access limits apply upstream, so a rate-limited answer asks
the caller to retry shortly. Endpoint
`https://gen.pollinations.ai/mcp/filings`.

### Billing and permissions

MCP calls use the same account balance as other Pollinations API requests. The catalog endpoint
shows each server's current pricing. Pollinations generation tools use the
selected model's listed rate. A `tools/call` on a server with its own rate
needs a positive balance and returns 402 otherwise; `initialize` and
`tools/list` stay free.

An MCP server can only use models and account features allowed by the caller's
key. The key budget is checked before a call. Final usage can cost more than the estimate. Configure permissions and budget in
[API key settings](https://enter.pollinations.ai/keys). See
[Authentication](https://gen.pollinations.ai/docs/tag/authentication) for key
types and security guidance.
