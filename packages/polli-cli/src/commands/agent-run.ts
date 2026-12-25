import { basename, resolve } from "node:path";
import { jsonSchema, stepCountIs, tool, ToolLoopAgent } from "ai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { Command } from "commander";
import { requireKey } from "../lib/api.js";
import { BASE_URL } from "../lib/config.js";
import { ExitSignal, printError, printSuccess } from "../lib/output.js";

// Production code-agent limits (enter.pollinations.ai/src/services/code-agent-ai.ts,
// BUILD_YOUR_OWN_AGENT.md). Kept here so local testing matches deployment.
const MAX_MCP_TOOL_CALLS = 16;
const MAX_STEPS = 8;
const MAX_OUTGOING_REQUESTS = 64;

type AgentCallback = (context: Record<string, unknown>) => unknown;

/** Injects a fetch wrapper that enforces the production outgoing-request cap. */
function limitedFetch(
    fetcher: typeof fetch,
    count: { value: number },
): typeof fetch {
    return ((input, init) => {
        if (count.value >= MAX_OUTGOING_REQUESTS) {
            return Promise.reject(
                new Error(
                    `Agent exceeded the maximum of ${MAX_OUTGOING_REQUESTS} outgoing requests`,
                ),
            );
        }
        count.value += 1;
        return fetcher(input, init);
    }) as typeof fetch;
}

export const agentRunCommand = new Command("run")
    .description("Run an agent.ts locally against the real API with your own key")
    .argument("<file>", "Path to agent.ts (default export function)")
    .argument("<prompt>", "User prompt to send as a Responses request")
    .option("--model <model>", "Base model for the Responses request", "openai-fast")
    .action(async (file: string, prompt: string, opts: { model: string }) => {
        const key = requireKey();
        const entry = resolve(file);
        let esbuild: typeof import("esbuild");
        try {
            esbuild = await import("esbuild");
        } catch {
            printError("esbuild is required: install esbuild in your project.");
            throw new ExitSignal(1);
        }
        let built: Awaited<ReturnType<typeof esbuild.build>>;
        try {
            built = await esbuild.build({
                entryPoints: [entry],
                bundle: true,
                write: false,
                format: "esm",
                platform: "node",
                target: "node20",
                packages: "external",
            });
        } catch (error) {
            printError(
                `Failed to compile ${basename(entry)}: ${error instanceof Error ? error.message : String(error)}`,
            );
            throw new ExitSignal(1);
        }
        const moduleUrl = `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`;
        let agent: unknown;
        try {
            agent = (await import(moduleUrl)).default;
        } catch (error) {
            printError(
                `Failed to load ${basename(entry)}: ${error instanceof Error ? error.message : String(error)}`,
            );
            throw new ExitSignal(1);
        }
        if (typeof agent !== "function") {
            printError("Agent must export a default function");
            throw new ExitSignal(1);
        }

        const base = BASE_URL.replace(/\/$/, "");
        const authHeaders = { authorization: `Bearer ${key}` };
        const origin = new URL(base);
        const outgoing = { value: 0 };
        const baseFetch = globalThis.fetch;
        const boundedFetch = limitedFetch(baseFetch, outgoing);
        const pollinations: typeof fetch = ((path, init = {}) => {
            const url = new URL(
                path instanceof Request ? path.url : path,
                origin,
            );
            if (url.origin !== origin.origin) {
                return Promise.reject(
                    new Error("pollinations() only accepts Pollinations API URLs"),
                );
            }
            const headers = new Headers(
                path instanceof Request ? path.headers : init.headers,
            );
            headers.set("authorization", `Bearer ${key}`);
            return boundedFetch(path instanceof Request ? path : url, {
                ...(path instanceof Request ? undefined : init),
                headers,
            });
        }) as typeof fetch;

        const toolCounts: Record<string, number> = {};
        const mcp = async (
            server: string,
            tool: string,
            args: Record<string, unknown> = {},
            signal?: AbortSignal,
        ): Promise<unknown> => {
            const response = await boundedFetch(
                `${base}/mcp/${encodeURIComponent(server)}`,
                {
                    method: "POST",
                    headers: {
                        ...authHeaders,
                        accept: "application/json, text/event-stream",
                        "content-type": "application/json",
                    },
                    body: JSON.stringify({
                        jsonrpc: "2.0",
                        id: crypto.randomUUID(),
                        method: "tools/call",
                        params: { name: tool, arguments: args },
                    }),
                    signal,
                },
            );
            if (!response.ok) {
                throw new Error(`MCP tool call failed (${response.status})`);
            }
            return response.json();
        };
        mcp.listTools = async (server: string) => {
            const response = await boundedFetch(
                `${base}/mcp/${encodeURIComponent(server)}`,
                {
                    method: "POST",
                    headers: {
                        ...authHeaders,
                        accept: "application/json, text/event-stream",
                        "content-type": "application/json",
                    },
                    body: JSON.stringify({
                        jsonrpc: "2.0",
                        id: crypto.randomUUID(),
                        method: "tools/list",
                        params: {},
                    }),
                },
            );
            if (!response.ok) {
                throw new Error(`MCP tools/list failed (${response.status})`);
            }
            const payload = (await response.json()) as {
                result?: { tools?: unknown[] };
            };
            return payload.result?.tools ?? [];
        };
        mcp.tools = async (server: string) => {
            const tools: Record<string, unknown> = {};
            for (const definition of await mcp.listTools(server)) {
                const entry = definition as {
                    name: string;
                    description?: string;
                    inputSchema?: Parameters<typeof jsonSchema>[0];
                };
                tools[`mcp__${server}__${entry.name}`] = tool({
                    description: entry.description,
                    inputSchema: jsonSchema<Record<string, unknown>>(
                        entry.inputSchema ?? { type: "object" },
                    ),
                    execute: (input, { abortSignal }) => {
                        if ((toolCounts.mcp_call ?? 0) >= MAX_MCP_TOOL_CALLS) {
                            throw new Error(
                                `Agent exceeded the maximum of ${MAX_MCP_TOOL_CALLS} tool calls`,
                            );
                        }
                        toolCounts.mcp_call = (toolCounts.mcp_call ?? 0) + 1;
                        return mcp(server, entry.name, input, abortSignal);
                    },
                });
            }
            return tools;
        };

        const request = new Request(`${base}/v1/responses`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: JSON.stringify({
                model: opts.model,
                input: [{ role: "user", content: prompt }],
            }),
        });

        const provider = createOpenAICompatible({
            name: "pollinations",
            baseURL: `${base}/v1`,
            headers: authHeaders,
            fetch: boundedFetch,
        });
        const model = (id: string) => provider.chatModel(id);

        const respond = async (
            config: ConstructorParameters<typeof ToolLoopAgent>[0],
        ) => {
            const agentInstance = new ToolLoopAgent({
                allowSystemInMessages: true,
                stopWhen: stepCountIs(MAX_STEPS),
                ...config,
                model: config.model ?? model("openai-fast"),
                maxRetries: 0,
            });
            const body = await request.json();
            const input = (body as { input?: unknown }).input ?? prompt;
            const result = await agentInstance.generate({ prompt: input });
            return result.response;
        };

        const context = { request, pollinations, mcp, model, respond };
        try {
            const response = await (agent as AgentCallback)(context);
            if (!(response instanceof Response)) {
                printError("Agent must return a Response");
                throw new ExitSignal(1);
            }
            process.stdout.write(await response.text());
            if (!response.ok) throw new ExitSignal(1);
            printSuccess(`\n(outgoing requests: ${outgoing.value})`);
        } catch (error) {
            if (error instanceof ExitSignal) throw error;
            printError(
                `Agent failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            throw new ExitSignal(1);
        }
    });
