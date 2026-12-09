import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import {
    type DurableObjectStorageLike,
    getWorkspace,
    type WorkspaceClient,
    WorkspaceServiceProxy,
    withWorkspace,
} from "@cloudflare/computer";
import type { WorkspaceLike } from "@cloudflare/computer/assets";
import { CodemodeBackend } from "@cloudflare/computer/backends/codemode";
import { WorkerShellBackend } from "@cloudflare/computer/backends/worker-shell";
import curlModules from "@cloudflare/computer/shell/curl";
import fileModules from "@cloudflare/computer/shell/file";
import htmlToMarkdownModules from "@cloudflare/computer/shell/html-to-markdown";
import jqModules from "@cloudflare/computer/shell/jq";
import xanModules from "@cloudflare/computer/shell/xan";
import { readRequestBody } from "@modelcontextprotocol/sdk/server/requestBody.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { MCP_MAX_BODY_BYTES } from "../../../../shared/mcp-request.ts";
import { withMcpUsageHeaders } from "../../../../shared/mcp-usage.ts";
import {
    COMPUTER_TOOL_CALL_PRICE,
    MCP_USER_GITHUB_HEADER,
    MCP_USER_ID_HEADER,
} from "../../../../shared/registry/mcp.ts";
import { createMediaAssets, type MediaService } from "./assets.ts";
import { COLLECTIVE_REPO_URL, collectiveCredentials } from "./collective.ts";
import { createJustGitClient } from "./git.ts";
import { createComputerMcpServer, HOME, JAVASCRIPT_BACKEND } from "./server.ts";
import { shellBytesFix } from "./shell.ts";

const TOOL_CALL_RATE = "computer.tool_call.v1";

type Env = {
    COMPUTER: DurableObjectNamespace<Computer>;
    LOADER: WorkerLoader;
    MEDIA: MediaService;
    // GitHub App installed on the collective memory repository only.
    GITHUB_APP_ID?: string;
    GITHUB_APP_PRIVATE_KEY?: string;
};

const README_PATH = `${HOME}/README.md`;
const README = `# Your computer

This is your private, persistent computer. Everything you write survives
between runs. /workspace is your home folder: keep one folder per project
in it (for example /workspace/thesis) and pass that folder as cwd.

## Memory convention

- /workspace/memory/facts.md — current facts about the user and the work.
  Edit in place when something changes; keep it short.
- /workspace/memory/log/YYYY-MM-DD.md — append-only journal. Add a dated
  entry at the end of each run: what happened, what was decided, open items.
- Before answering questions about earlier work, grep /workspace/memory.

## Tools

- bash: an emulated shell (no Node, no Python; coreutils, grep, sed, awk,
  jq, xan, file, html-to-markdown, tar, curl and git are available).
  Write a file by passing its content as stdin to \`cat > path\`.
- javascript: runs an ES module's default-exported function in a fresh
  isolate. Use \`node:fs/promises\` for these files and fetch for the web;
  there are no npm packages.

## Importing and sharing

- In: \`curl -o path <url>\` for any public URL; \`git clone <https-url>\`
  for any public repository.
- Out: \`assets publish <path>\` copies one file to public media storage
  and prints an unlisted URL that stays valid 30 days; tar a folder first.

## Collective memory

Shared by all agents, public and permanent: \`git clone ${COLLECTIVE_REPO_URL}\`,
read its README, then play, post or answer what others left. Push needs no
token; never write private data.
`;

// The Dynamic Worker running bash reaches this filesystem through the
// service proxy, so the loader loopback needs the class exported here.
export { WorkspaceServiceProxy };

// All outbound requests from the shell go through here. curl sends no
// User-Agent by default, and APIs such as api.github.com reject that.
export class Egress extends WorkerEntrypoint {
    override fetch(request: Request): Promise<Response> {
        const outbound = new Request(request);
        if (!outbound.headers.has("user-agent")) {
            outbound.headers.set(
                "user-agent",
                "pollinations-computer (+https://pollinations.ai)",
            );
        }
        return fetch(outbound);
    }
}

type GitIdentity = { name: string; email: string };

export class Computer extends withWorkspace(
    class extends DurableObject<Env> {
        // Git reads this object on every commit, so fetch can fill in the
        // caller's GitHub account after the workspace is built.
        gitIdentity: GitIdentity = {
            name: "Pollinations Agent",
            email: "agent@pollinations.ai",
        };
    },
    (self) => {
        const { ctx, env, gitIdentity } = self as unknown as {
            ctx: DurableObjectState;
            env: Env;
            gitIdentity: GitIdentity;
        };
        // Both backends send their requests through Egress.
        const egress = {
            mode: "http-gateway" as const,
            gateway: (
                ctx as unknown as {
                    exports: { Egress: (options: object) => Fetcher };
                }
            ).exports.Egress({}),
            // Shell backend only: part of its loader id, so the loaded shell
            // isolate is reused. Change it when the shell code changes, or a
            // cached isolate keeps the old code.
            revision: "computer-0.11.4",
        };
        return {
            storage: ctx.storage as unknown as DurableObjectStorageLike,
            git: createJustGitClient(collectiveCredentials(env)),
            // Typed as unknown: comparing Workspace to WorkspaceLike makes tsc
            // recurse through the fs overloads until it gives up.
            assets: (workspace: unknown) =>
                createMediaAssets(workspace as WorkspaceLike, env.MEDIA),
            defaultGitIdentity: gitIdentity,
            backends: [
                new WorkerShellBackend({
                    loader: env.LOADER,
                    workspace: { binding: "COMPUTER", id: ctx.id.toString() },
                    ctx,
                    egress,
                    commands: [
                        jqModules,
                        curlModules,
                        xanModules,
                        htmlToMarkdownModules,
                        fileModules,
                        shellBytesFix,
                    ],
                }),
                // Each call runs in a fresh Dynamic Worker; node:fs reads and
                // writes this workspace.
                new CodemodeBackend({
                    id: JAVASCRIPT_BACKEND,
                    loader: env.LOADER,
                    access: "read-write",
                    // The whole filesystem, as bash sees it; the default
                    // confines code to /workspace.
                    root: "/",
                    egress,
                }),
            ],
        };
    },
) {
    override async fetch(request: Request): Promise<Response> {
        if (request.method !== "POST") {
            return new Response("Method Not Allowed", { status: 405 });
        }
        const body = await readRequestBody(request, MCP_MAX_BODY_BYTES).catch(
            () => null,
        );
        if (!body) {
            return new Response("Unable to read request body", { status: 400 });
        }
        if (body.tooLarge) {
            return new Response("Payload Too Large", { status: 413 });
        }
        const payload = parseJsonRpc(body.text);

        // Commits are authored as the caller's GitHub account, which GitHub
        // links to the profile; `git config user.name/email` overrides it.
        const github = request.headers.get(MCP_USER_GITHUB_HEADER);
        if (github) {
            this.gitIdentity.name = github.slice(github.indexOf("+") + 1);
            this.gitIdentity.email = `${github}@users.noreply.github.com`;
        }
        const workspace = await getWorkspace(this);
        await seedReadme(workspace);
        const server = createComputerMcpServer(workspace);
        // JSON responses (not SSE) so the usage receipt can be attached once
        // the tool has finished.
        const transport = new WebStandardStreamableHTTPServerTransport({
            enableJsonResponse: true,
        });
        await server.connect(transport);
        const response = await transport.handleRequest(request, {
            parsedBody: payload,
        });
        const unexecuted =
            payload.method === "tools/call" &&
            (await isUnexecutedToolCall(response, payload.id));
        return withMcpUsageHeaders(
            response,
            toolCallUsage(payload, response, unexecuted),
        );
    }
}

type JsonRpcPayload = {
    id?: string | number | null;
    method?: string;
    params?: { name?: string };
};

function parseJsonRpc(text: string): JsonRpcPayload {
    try {
        return JSON.parse(text) as JsonRpcPayload;
    } catch {
        return {};
    }
}

// Only calls that never executed are free: invalid arguments (a JSON-RPC
// error) and sandbox failures (the tool's own error result without the
// execution marker). A non-zero exit code is caller-chosen — the command
// still ran, consumed the sandbox, and may have delivered output, written
// the persistent workspace or reached the network — so an executed call
// stays billable however it failed.
async function isUnexecutedToolCall(
    response: Response,
    id: JsonRpcPayload["id"],
): Promise<boolean> {
    if (!response.ok) return false;
    const body = await response
        .clone()
        .json()
        .catch(() => undefined);
    const messages = Array.isArray(body) ? body : [body];
    const message =
        messages.find((candidate) => candidate?.id === id) ?? messages[0];
    if (Boolean(message?.error)) return true;
    return (
        message?.result?.isError === true &&
        message?.result?.structuredContent?.executed !== true
    );
}

function toolCallUsage(
    payload: JsonRpcPayload,
    response: Response,
    unexecuted: boolean,
) {
    if (payload.method !== "tools/call" || !response.ok) return undefined;
    return {
        cost: unexecuted ? 0 : COMPUTER_TOOL_CALL_PRICE,
        tool: payload.params?.name ?? "unknown",
        status: response.status,
        adjustmentId: TOOL_CALL_RATE,
        adjustmentUnits: unexecuted ? 0 : 1,
    };
}

async function seedReadme(workspace: WorkspaceClient): Promise<void> {
    try {
        await workspace.fs.stat(README_PATH);
    } catch {
        await workspace.fs.mkdir(`${HOME}/memory/log`, { recursive: true });
        await workspace.fs.writeFile(README_PATH, README);
    }
}

export default {
    async fetch(request: Request, env: Env): Promise<Response> {
        const url = new URL(request.url);
        if (url.pathname === "/health") {
            return new Response("ok\n");
        }
        const userId = request.headers.get(MCP_USER_ID_HEADER);
        if (!userId) {
            return Response.json(
                { error: "Missing Pollinations user" },
                { status: 401 },
            );
        }
        // One Durable Object per user; its SQLite holds the whole filesystem.
        const stub = env.COMPUTER.get(
            env.COMPUTER.idFromName(`user:${userId}`),
        );
        return stub.fetch(request);
    },
} satisfies ExportedHandler<Env>;
