# pollinations.ai MCP Server

A [Model Context Protocol](https://modelcontextprotocol.io) server that exposes
Pollinations models and API capabilities as agent tools.

## Connect

Connect a Streamable HTTP client to:

```text
https://gen.pollinations.ai/mcp/pollinations
```

Send a Pollinations API key with every request:

```http
Authorization: Bearer YOUR_KEY
```

Get a key from [enter.pollinations.ai](https://enter.pollinations.ai/keys).
Calls use your account balance and follow the key’s permissions and spending limit.

For all Pollinations-hosted MCP servers, see the
[MCP Servers documentation](https://gen.pollinations.ai/docs#tag/mcp-servers).

## Tools

| Tool | Purpose | API route |
| --- | --- | --- |
| `generateText` | Text, search, multimodal input, and tool calling | `/v1/chat/completions` |
| `generateImage` | Generate or edit images | `/v1/images/generations` |
| `generateVideo` | Generate video | `/video/{prompt}` |
| `generateAudio` | Generate speech, music, or sound | `/audio/{text}` |
| `transcribeAudio` | Transcribe a public HTTPS audio URL | `/v1/audio/transcriptions` |
| `isolateSpeech` | Remove background noise from a spoken audio or video URL | `/v1/audio/voice-isolator` |
| `changeVoice` | Transform the speaker identity of an audio URL | `/v1/audio/voice-changer` |
| `generate3D` | Generate a GLB model | `/3d/{prompt}` |
| `createEmbeddings` | Create text or multimodal embeddings | `/v1/embeddings` |
| `listModels` | Search and list live models, capabilities, voices, and pricing; narrow with `query`, `capabilities`, `agent`, `community`, `limit` | Model registry routes |
| `getModelStatus` | Inspect recent requests, errors, and latency | `/models/status` |
| `listMcpServers` | List the other hosted MCP servers, their endpoints and pricing | `/mcp` |
| `getBalance` | Check the remaining balance; requires `account:usage` | `/account/balance` |
| `getUsage` | Request history or daily summary; requires `account:usage` | `/account/usage`, `/account/usage/daily` |
| `getEarnings` | Developer earnings from apps using Pollinations Pay and community models; requires `account:usage` | `/account/earnings` |
| `listQuests` | Quests with reward and claim state; requires `account:usage` | `/account/quests` |
| `listKeys` | List API keys; requires `account:keys` | `/account/keys` |
| `createKey` | Create a secret or publishable app key; requires `account:keys` | `POST /account/keys` |
| `revokeKey` | Revoke a key by id; requires `account:keys` | `DELETE /account/keys/{id}` |
| `listSites` | Static sites and limits; requires `account:machines` | `/account/sites` |
| `deploySite` | Publish inline files at `https://<name>.pollinations.app`; requires `account:machines` | `PUT /account/sites/{name}` |
| `deleteSite` | Take a site offline; requires `account:machines` | `DELETE /account/sites/{name}` |
| `getMediaJob` | Read an async media job's status; a finished job also returns its stored media link | `/v1/jobs/{id}`, `/v1/jobs/{id}/result` |

Every media generation accepts `respond_async: true`, answers with a job id
instead of holding the request open for the whole generation, and lets
`getMediaJob` return the resource link once the gateway reports `succeeded`.
Polling never starts a second generation or a second charge.

Generated media is returned as an MCP resource link using the API's existing
public Media URL. No download or re-upload is needed, and binary data does not
consume model context. Anyone with the link can access it; expired files return 404.

Models, voices, capabilities, and pricing come from the live registry. Use
`listModels` before selecting a model or voice.

Agents (`agent: true`) bill the caller for each model and tool call they make;
`getUsage` lists those charges under the models the agent called. An agent
without `base_model` lists only `currency` in `pricing`.

## Development

Requires Node.js 20 or newer. Run the tests with:

```bash
npm test
```

The hosted Cloudflare Worker lives in [`apps/mcp/pollinations/`](../../apps/mcp/pollinations/) and is
routed through Gen.

## Previous stdio server

The discontinued local stdio server is preserved in
[`@pollinations/mcp@2.5.0`](https://www.npmjs.com/package/@pollinations/mcp/v/2.5.0)
and in the
[`packages/mcp` source at its final commit](https://github.com/pollinations/pollinations/tree/f7809a98877e2e34455b0799952ab5267e37e58d/packages/mcp).

Issues: [GitHub](https://github.com/pollinations/pollinations/issues) · License:
MIT
