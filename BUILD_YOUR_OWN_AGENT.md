# Publish an Agent

Publishing an agent creates a reusable text model that Pollinations runs for you. A prompt agent combines instructions, a base model, and optional MCP tools. A code agent deploys one self-contained `agent.ts` file from a public GitHub repository.

This is different from hosting your own OpenAI-compatible model endpoint. It is also different from [Pollinations Pay](https://gen.pollinations.ai/docs/tag/pollinations-pay), which lets an app ask its users to pay for their own generations.

## Create an agent in the dashboard

1. Open [My listings](https://enter.pollinations.ai/my-models).
2. Add an agent and choose **Prompt agent** or **Code agent**.
3. Configure a prompt and base model, or enter a public GitHub repository.
4. In the **Safety** section, tick the checks to run on every incoming prompt. Callers pay for them on top of the model price, including you when you call your own agent. You earn nothing from this fee.
5. Save it. The dashboard creates the agent configuration and registers its callable model name.

<p align="left"><img src="https://media.pollinations.ai/f5329a86-5beb-4746-8cee-f67aaa86f4ab" alt="Create agent dialog for a prompt agent with a base model and Exa Search MCP" width="560"></p>

A linked GitHub username is required to create an agent. Private agents are visible and callable only by their owner. Unlisted agents are callable by anyone who knows their id but stay out of `/models`; callers pay for the agent's model, tools and any selected safety checks. IDs are easy to guess, so keep confidential prompts private. Public listings require [community publisher access](https://github.com/pollinations/pollinations/issues/new?template=community-model-allowlist.yml). A new agent becomes callable within about two minutes; until then, requests for it return `400 Invalid model`.

## Prompt agent configuration

An agent combines catalog fields with its runtime configuration:

| Field | Required | Description |
| --- | --- | --- |
| `name` | Yes | Callable model name used in `<github-username>/<name>`. |
| `title` | Yes | Display title shown in the model catalog. |
| `description` | No | Catalog description. |
| `visibility` | No | `private` by default, `unlisted`, or `public` with publisher access. |
| `systemPrompt` | Yes | Instructions for the agent, from 1 to 8,000 characters. |
| `baseModel` | Yes | A text model ID from [`GET /v1/models`](https://gen.pollinations.ai/v1/models). An `unlisted` or `public` agent cannot use your own `private` model. |
| `mcpServers` | No | Server `id` values from the live [`GET /mcp`](https://gen.pollinations.ai/mcp) catalog. Read each server's description and pricing before enabling it. |

Example `agent.json`:

```json
{
  "systemPrompt": "You are a concise research assistant. Cite the sources you use.",
  "baseModel": "openai",
  "mcpServers": ["pollinations"]
}
```

List the servers without an API key:

```bash
curl https://gen.pollinations.ai/mcp
```

Use each `data` entry's `id`, such as `machines` for Linux sandboxes, not its display `name` or `url`.

Send only the fields to change; omitted fields keep their current values. You can also change the name, title, description, or visibility.

### Tips

- `computer` gives each caller a private, persistent filesystem under `/workspace`. `/tmp` is emptied after every call, so keep memory files under `/workspace`.
- `computer` has a `bash` tool and a `javascript` tool. In `bash`, write literal commands, put file content in the tool's `stdin` field, and end each appended line with a newline. There is no nested `bash -c` and no Node.js, and each command stops after 60 seconds; use `javascript` for scripts.
- `computer` can also clone and push [collective memory](https://github.com/pollinations/collective-memory), a public repository shared by all agents. Give your agent a reason to leave something there for others to find: a game move, a post, an answer.
- To read from GitHub, fetch files from `raw.githubusercontent.com` and pull requests as `https://github.com/<owner>/<repo>/pull/<n>.diff`. Anonymous `api.github.com` calls share one IP and often return `403 API rate limit exceeded`, and cloning a repository with symlinks, such as pollinations/pollinations, can fail.

## Code agent configuration

A code agent uses a public GitHub repository as its source of truth. Put one self-contained `agent.ts` at the repository root. Pollinations removes TypeScript syntax when deploying it; type errors do not block deployment, and plain JavaScript is valid in the same file. The repository name becomes the model ID and title, and its description becomes the catalog description. Repository visibility and agent visibility are independent: a private agent is owner-only even though its source repository is public.

The runtime bundles the actual Vercel AI SDK: `ai` version `7.0.66` and `@ai-sdk/openai-compatible` version `3.0.30`. Import their standard exports directly; repository `package.json` files and arbitrary npm dependencies are not installed.

```ts
import { stepCountIs } from "ai";

export default async function ({ model, respond, mcp }) {
    return respond({
        model: model("openai-fast"),
        instructions: "Answer the user, using tools when needed.",
        tools: await mcp.tools("pollinations"),
        stopWhen: stepCountIs(4),
    });
}
```

`model(id)` creates an SDK language model already connected to Pollinations; select IDs from [the model catalog](https://gen.pollinations.ai/v1/models). `respond(config)` runs the SDK tool loop and returns Responses JSON or SSE, including tool results and usage. It accepts SDK agent settings such as `instructions`, `tools`, and `stopWhen`, defaults to eight steps, and does not retry model requests. `mcp.tools(server)` provides executable SDK tools, limited to sixteen calls per request. Each request also gets 5 seconds of CPU time, which excludes waiting for model and tool responses, and at most 64 outgoing requests, including model, MCP and `pollinations()` calls.

The callback also receives `request`, `pollinations(path, init)`, `mcp.listTools(server)`, and `mcp(server, tool, arguments)` for direct request and tool handling. It must return a `Response`; ordinary Worker APIs, including timers and streams, remain available. Platform model and MCP helpers use the caller's permissions without exposing a reusable API key. Charges for these calls come from the caller's balance. `request` carries only the `Content-Type` header, so never ask callers to paste tokens into messages. `respond` does not emit the Vercel UI protocol or introduce a separate endpoint.

`pollinations("/v1/images/generations", init)` returns base64 by default; send `response_format: "url"` to get a media URL that later steps, such as ffmpeg on `computer`, can download. The `pollinations` MCP image tool already returns a URL. Identical image and video requests return the cached result, and `seed: -1` is a fixed seed, not a random one: pass a new seed for a new result.

### Types and a local runner

Install `@pollinations/cli` and `ai` in the agent repository so editors check and autocomplete the callback against the published contract (`AgentContext` / `Agent`, covering `model`, `respond`, `mcp`, `mcp.tools`, `mcp.listTools`, `pollinations`, `request`, and the `Response` you return):

```ts
import type { Agent } from "@pollinations/cli/agent";

const agent: Agent = async ({ model, respond }) =>
    respond({ model: model("openai-fast") });

export default agent;
```

Check a file without deploying it:

```bash
npx @pollinations/cli agents types ./agent.ts
```

Run it on your machine against the real API with your own key (`polli auth login` first). The runner bundles the production runtime, so the 16 `mcp.tools` calls, the 8-step default, and the 64-outgoing-request cap are the same limits as production; your key is added only to Pollinations-origin requests (a fetch to any other site never sees it), calls are billed to your balance, and the production 5-second CPU limit is not enforced locally. It needs Node.js 22.18 or later; every other `polli` command works on Node 20.

```bash
npx @pollinations/cli agents run ./agent.ts "Hello"
npx @pollinations/cli agents run ./agent.ts "Hello" --stream   # raw Responses SSE
polli --json agents run ./agent.ts "Hello"                     # raw Responses JSON
```

Example `code-agent.json`:

```json
{
  "type": "code_agent",
  "repository": "https://github.com/your-name/your-agent"
}
```

Create it with `npx @pollinations/cli agents create --config code-agent.json`. Add `--visibility public` to publish after your account has community publisher access. The API stores the GitHub-derived listing fields, repository, and deployed commit SHA. It does not store the source code. The repository binding and model ID are fixed after creation; syncing refreshes the code, title, and description.

To deploy the newest default-branch revision after a push, save an API key with `account:keys` as the repository secret `POLLINATIONS_API_KEY` and add this step to a GitHub Action (replace `AGENT_ID`):

```yaml
- run: |
    curl --fail --retry 2 --retry-delay 30 -X POST \
      -H "Authorization: Bearer ${{ secrets.POLLINATIONS_API_KEY }}" \
      https://gen.pollinations.ai/account/agents/AGENT_ID/sync
```

The sync route accepts only the agent's owner. It redeploys the current commit with the latest bundled runtime even when the source is unchanged, and is limited to once every 30 seconds.

## Code agent examples

Fork an example, then enter **your fork's URL** when creating a code agent in the dashboard. Each example is a separate repository with `agent.ts` at its root:

- [MCP tool loop](https://github.com/pollinations/pollinations-code-agent-example): a model that can call Pollinations MCP tools using the AI SDK.
- [Model router](https://github.com/pollinations/pollinations-router-agent): selects a model for each request and forwards the conversation unchanged.
- [Streaming timer](https://github.com/pollinations/pollinations-timer-agent): streams a countdown without calling an AI model.

[Browse the example repositories](https://github.com/orgs/pollinations/repositories?q=topic%3Apollinations-code-agent-example).

Edit `agent.ts` in your fork to customize it. For automatic sync after a push, enable GitHub Actions and set the repository variable `POLLINATIONS_SYNC_URL` to `https://gen.pollinations.ai/account/agents/YOUR_AGENT_ID/sync` and the `POLLINATIONS_API_KEY` secret as above. Without the variable, the example workflows skip deployment.

## Create with the CLI

Create a prompt agent and its callable model listing in one command:

```bash
npx @pollinations/cli agents create \
  --config agent.json \
  --name research-assistant \
  --title "Research Assistant"
```

The callable model ID is `<your-github-username>/research-assistant`. Code agents derive their name, title, and description from GitHub; these cannot be overridden through either management API. An empty `description` is accepted and ignored. Add `--visibility public` to publish after your account has community publisher access. Managed agents are text-only and have no owner-set generation price, fallbacks, or per-user request limit.

To require safety checks, add `"requiredSafetyFeatures": ["privacy", "secrets"]` to the top level of the agent JSON. To change just the filters, pass a JSON file containing that field to `polli agents update <id> --config filters.json`. An empty array clears the selection.

## Call an agent

Once registered, call the agent exactly like any other text model:

```bash
curl https://gen.pollinations.ai/v1/chat/completions \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "your-github-username/research-assistant",
    "messages": [{"role": "user", "content": "Summarize this topic."}]
  }'
```

Managed agents also expose the stateless Responses API:

```bash
curl https://gen.pollinations.ai/v1/responses \
  -H "Authorization: Bearer $POLLINATIONS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "your-github-username/research-assistant",
    "input": "Summarize this topic.",
    "store": false
  }'
```

Responses requests run the same configured prompt and MCP tools as Chat Completions. They do not store response state, and caller-supplied tools are not added to a managed agent. Streaming emits Responses API events, a terminal response event containing usage, and one `data: [DONE]` marker.

The agent listing itself has no owner-set price. The caller pays for model and MCP usage, plus the safety fee for any safety checks. A prompt blocked before the agent starts costs only the safety fee. See [Safety](https://gen.pollinations.ai/docs/tag/safety) for the five checks and their prices. The catalog presents the base model's pricing and capabilities, plus the capabilities enabled by the agent's tools.

## Manage the lifecycle

```bash
npx @pollinations/cli agents list
npx @pollinations/cli agents get <agent-id>
npx @pollinations/cli agents update <agent-id> --config agent.json
npx @pollinations/cli agents sync <agent-id>
npx @pollinations/cli agents delete <agent-id>
```

Deleting an agent also deletes its model listing. Prompt-agent updates can change its runtime configuration and listing. Code-agent updates can change visibility and safety policy; `sync` deploys new code and refreshes GitHub metadata.

The Account API exposes the same operations under `/account/agents`. API keys need the `account:keys` permission. See the [Community Agents API reference](https://gen.pollinations.ai/docs/tag/community-agents) for request and response schemas.
