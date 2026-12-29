import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Command } from "commander";
import { requireKey } from "../lib/api.js";
import { BASE_URL } from "../lib/config.js";
import {
    ExitSignal,
    getOutputMode,
    printError,
    printResult,
} from "../lib/output.js";

/** Production limits matching `enter.pollinations.ai/src/services/code-agent-*`. */
export const CODE_AGENT_LIMITS = {
    maxMcpToolCalls: 16,
    defaultMaxSteps: 8,
    maxOutgoingRequests: 64,
} as const;

export interface LocalAgentLimitsState {
    outgoingRequests: number;
    mcpToolCalls: number;
    steps: number;
}

export interface LocalAgentContext {
    request: Request;
    pollinations: typeof fetch;
    mcp: {
        (
            server: string,
            tool: string,
            args?: Record<string, unknown>,
            signal?: AbortSignal,
        ): Promise<unknown>;
        listTools: (server: string) => Promise<
            {
                name: string;
                description?: string;
                inputSchema: Record<string, unknown>;
            }[]
        >;
        tools: (server: string) => Promise<
            Record<
                string,
                {
                    description?: string;
                    inputSchema: Record<string, unknown>;
                    execute: (
                        input: Record<string, unknown>,
                        opts?: { abortSignal?: AbortSignal },
                    ) => Promise<unknown>;
                }
            >
        >;
    };
    model: (modelId: string) => { modelId: string; baseURL: string };
    respond: (config: {
        model: unknown;
        instructions?: string;
        tools?: Record<string, unknown>;
        stopWhen?: unknown;
    }) => Promise<Response>;
    limits: LocalAgentLimitsState;
}

export function createLocalAgentContext(
    request: Request,
    options: {
        baseUrl: string;
        apiKey: string;
        maxSteps?: number;
        fetchImpl?: typeof fetch;
    },
): LocalAgentContext {
    const origin = new URL(options.baseUrl);
    const fetchFn = options.fetchImpl ?? fetch;
    const limits: LocalAgentLimitsState = {
        outgoingRequests: 0,
        mcpToolCalls: 0,
        steps: options.maxSteps ?? CODE_AGENT_LIMITS.defaultMaxSteps,
    };

    const pollinations: typeof fetch = async (input, init = {}) => {
        const url = new URL(
            input instanceof Request ? input.url : String(input),
            origin,
        );
        if (url.origin !== origin.origin) {
            throw new Error(
                "pollinations() only accepts Pollinations API URLs",
            );
        }
        if (limits.outgoingRequests >= CODE_AGENT_LIMITS.maxOutgoingRequests) {
            throw new Error(
                `Agent exceeded the maximum of ${CODE_AGENT_LIMITS.maxOutgoingRequests} outgoing requests`,
            );
        }
        limits.outgoingRequests += 1;
        const headers = new Headers(
            input instanceof Request ? input.headers : undefined,
        );
        new Headers(init.headers).forEach((v, k) => {
            headers.set(k, v);
        });
        if (!headers.has("authorization")) {
            headers.set("authorization", `Bearer ${options.apiKey}`);
        }
        return fetchFn(url, { ...init, headers });
    };

    const callMcp = async (
        server: string,
        method: string,
        params: Record<string, unknown> = {},
        signal?: AbortSignal,
    ) => {
        const id = crypto.randomUUID();
        const res = await pollinations(`/mcp/${encodeURIComponent(server)}`, {
            method: "POST",
            headers: {
                accept: "application/json, text/event-stream",
                "content-type": "application/json",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
            signal,
        });
        if (!res.ok) {
            throw new Error(`MCP tool call failed (${res.status})`);
        }
        const text = await res.text();
        const chunks = res.headers
            .get("content-type")
            ?.includes("text/event-stream")
            ? text
                  .replace(/\r\n?/g, "\n")
                  .split("\n\n")
                  .map((ev) =>
                      ev
                          .split("\n")
                          .filter((l) => l.startsWith("data:"))
                          .map((l) => l.slice(5).trimStart())
                          .join("\n"),
                  )
            : [text];
        for (const data of chunks) {
            if (!data || data === "[DONE]") continue;
            const msg = JSON.parse(data) as {
                id?: string;
                result?: unknown;
                error?: { message?: string };
            };
            if (msg.id !== id) continue;
            if (msg.error) {
                throw new Error(msg.error.message || "MCP tool call failed");
            }
            if ("result" in msg) return msg.result;
        }
        throw new Error("MCP tool call returned no result");
    };

    const mcp = Object.assign(
        async (
            server: string,
            tool: string,
            args: Record<string, unknown> = {},
            signal?: AbortSignal,
        ) =>
            callMcp(
                server,
                "tools/call",
                { name: tool, arguments: args },
                signal,
            ),
        {
            listTools: async (server: string) => {
                const res = (await callMcp(server, "tools/list")) as {
                    tools?: {
                        name: string;
                        description?: string;
                        inputSchema: Record<string, unknown>;
                    }[];
                };
                return res.tools ?? [];
            },
            tools: async (server: string) => {
                const defs = await mcp.listTools(server);
                const out: Awaited<
                    ReturnType<LocalAgentContext["mcp"]["tools"]>
                > = {};
                for (const def of defs) {
                    out[`mcp__${server}__${def.name}`] = {
                        description: def.description,
                        inputSchema: def.inputSchema,
                        execute: async (input, opts) => {
                            if (
                                limits.mcpToolCalls >=
                                CODE_AGENT_LIMITS.maxMcpToolCalls
                            ) {
                                throw new Error(
                                    `Agent exceeded the maximum of ${CODE_AGENT_LIMITS.maxMcpToolCalls} tool calls`,
                                );
                            }
                            limits.mcpToolCalls += 1;
                            return mcp(
                                server,
                                def.name,
                                input,
                                opts?.abortSignal,
                            );
                        },
                    };
                }
                return out;
            },
        },
    );

    const model = (modelId: string) => ({
        modelId,
        baseURL: `${options.baseUrl.replace(/\/$/, "")}/v1`,
    });

    const respond = async (config: {
        model: unknown;
        instructions?: string;
        tools?: Record<string, unknown>;
    }) => {
        const body = (await request.clone().json()) as {
            model?: string;
            input?: unknown;
        };
        const modelId =
            typeof config.model === "object" &&
            config.model !== null &&
            "modelId" in config.model
                ? String((config.model as { modelId: string }).modelId)
                : typeof config.model === "string"
                  ? config.model
                  : body.model || "openai/gpt-5.4-nano";
        const messages: { role: string; content: string }[] = [];
        if (config.instructions) {
            messages.push({ role: "system", content: config.instructions });
        }
        messages.push({
            role: "user",
            content:
                typeof body.input === "string"
                    ? body.input
                    : JSON.stringify(body.input),
        });
        const res = await pollinations("/v1/chat/completions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: modelId, messages }),
        });
        if (!res.ok) {
            return new Response(await res.text(), { status: res.status });
        }
        const data = (await res.json()) as {
            choices?: { message?: { content?: string } }[];
        };
        const text = data.choices?.[0]?.message?.content ?? "";
        return Response.json({
            object: "response",
            model: modelId,
            output_text: text,
            output: [
                {
                    type: "message",
                    role: "assistant",
                    content: [{ type: "output_text", text }],
                },
            ],
            limits: { ...limits },
        });
    };

    return { request, pollinations, mcp, model, respond, limits };
}

export const runAgentCommand = new Command("run")
    .description(
        "Run a local agent.ts file against the real API with production limits",
    )
    .argument("<file>", "Path to local agent.ts or agent.js file")
    .argument("<prompt>", "User prompt to send to the agent")
    .option("--model <model>", "Model override for the Responses request")
    .option(
        "--max-steps <n>",
        `Maximum tool-loop steps (default: ${CODE_AGENT_LIMITS.defaultMaxSteps})`,
    )
    .action(
        async (
            file: string,
            prompt: string,
            opts: { model?: string; maxSteps?: string },
        ) => {
            const key = requireKey();
            const fullPath = resolve(file);
            let mod: { default?: unknown };
            try {
                mod = (await import(pathToFileURL(fullPath).href)) as {
                    default?: unknown;
                };
            } catch (error) {
                printError(
                    `Failed to load agent module ${fullPath}: ${error instanceof Error ? error.message : String(error)}`,
                );
                throw new ExitSignal(1);
            }
            if (typeof mod.default !== "function") {
                printError("Code agent must export a default function.");
                throw new ExitSignal(1);
            }

            const maxSteps = opts.maxSteps
                ? Number.parseInt(opts.maxSteps, 10)
                : CODE_AGENT_LIMITS.defaultMaxSteps;
            const request = new Request(`${BASE_URL}/v1/responses`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: opts.model ?? "openai/gpt-5.4-nano",
                    input: prompt,
                }),
            });
            const ctx = createLocalAgentContext(request, {
                baseUrl: BASE_URL,
                apiKey: key,
                maxSteps,
            });
            const response = await (
                mod.default as (
                    c: LocalAgentContext,
                ) => Response | Promise<Response>
            )(ctx);
            if (!(response instanceof Response)) {
                printError("Code agent must return a Response.");
                throw new ExitSignal(1);
            }
            const text = await response.text();
            if (!response.ok) {
                printError(`Agent returned HTTP ${response.status}: ${text}`);
                throw new ExitSignal(1);
            }
            if (getOutputMode() === "json") {
                try {
                    printResult(JSON.parse(text) as object);
                } catch {
                    process.stdout.write(`${text}\n`);
                }
                return;
            }
            try {
                const parsed = JSON.parse(text) as { output_text?: string };
                process.stdout.write(`${parsed.output_text ?? text}\n`);
            } catch {
                process.stdout.write(`${text}\n`);
            }
        },
    );
