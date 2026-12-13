import { createMCPClient } from "@ai-sdk/mcp";
import { getLogger } from "@logtape/logtape";
import {
    safeMcpModelOutput,
    safeMcpOutput,
} from "@shared/agents/mcp-output.ts";
import {
    awaitsCaller,
    createAgentModelProvider,
    openAIFinishReason,
    strictAgentUsage,
} from "@shared/agents/model.ts";
import { runSdkAgent } from "@shared/agents/sdk-runner.ts";
import type {
    AgentOutput,
    AgentPart,
    AgentGenerationSettings as PromptAgentGenerationSettings,
    ToolCallCounts,
} from "@shared/agents/types.ts";
import type { PromptAgentListingPayload } from "@shared/community-endpoints.ts";
import type { McpServerId } from "@shared/registry/mcp.ts";
import {
    type ModelMessage,
    type StepResult,
    stepCountIs,
    ToolLoopAgent,
    type ToolSet,
} from "ai";

const log = getLogger(["gen", "prompt-agent-runtime"]);

export type PromptAgentRuntime = {
    config: PromptAgentListingPayload;
    apiKey: string;
    genBaseUrl: string;
    fetcher: typeof fetch;
    finishAfterImage?: boolean;
};

type McpClient = Awaited<ReturnType<typeof createMCPClient>>;
type McpTool = Awaited<ReturnType<McpClient["tools"]>>[string];
const MAX_STEPS = 24;
const MAX_TOOL_CALLS = 48;
const MCP_INITIALIZATION_TIMEOUT_MS = 15_000;
const MCP_REQUEST_TIMEOUT_MS = 30_000;
const MCP_CLOSE_TIMEOUT_MS = 5_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
        promise,
        new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
        }),
    ]).finally(() => {
        if (timer) clearTimeout(timer);
    });
}
const STEP_LIMIT_MESSAGE =
    "The agent reached its maximum number of tool-use steps without a final answer.";

function finishedImage({ steps }: { steps: StepResult<ToolSet>[] }): boolean {
    return (
        steps.at(-1)?.toolResults.some(({ toolName, output }) => {
            if (toolName !== "mcp__pollinations__generateImage") return false;
            const result = safeMcpOutput(output);
            return (
                !result.isError &&
                result.content.some(
                    (part) =>
                        part.type === "resource_link" &&
                        URL.parse(part.uri)?.protocol === "https:",
                )
            );
        }) ?? false
    );
}

async function loadMcpTools(
    serverId: McpServerId,
    url: string,
    apiKey: string,
    signal: AbortSignal,
    fetcher: typeof fetch,
): Promise<{
    tools: Record<string, McpTool>;
    client: McpClient;
}> {
    const client = await createMCPClient({
        clientName: `pollinations-prompt-agent-${serverId}`,
        initializationOptions: {
            signal,
            timeout: MCP_INITIALIZATION_TIMEOUT_MS,
        },
        transport: {
            type: "http",
            url,
            headers: { Authorization: `Bearer ${apiKey}` },
            // workerd does not support redirect: "error"; enforce manual mode
            // and explicitly refuse 3xx responses so Authorization is never forwarded.
            fetch: async (input, init) => {
                const targetUrl =
                    typeof input === "string"
                        ? input
                        : input instanceof URL
                          ? input.toString()
                          : input.url;
                if (new URL(targetUrl).origin !== new URL(url).origin) {
                    throw new Error("Refusing cross-origin MCP subrequest");
                }
                const response = await withTimeout(
                    fetcher(input, {
                        ...init,
                        redirect: "manual",
                    }),
                    MCP_REQUEST_TIMEOUT_MS,
                    `MCP request to ${serverId}`,
                );
                if (response.status >= 300 && response.status < 400) {
                    await response.body?.cancel().catch(() => {});
                    throw new Error(
                        `Refusing HTTP ${response.status} redirect from MCP server ${serverId}`,
                    );
                }
                return response;
            },
        },
    });
    const tools: Record<string, McpTool> = {};

    try {
        const discoveredTools = await withTimeout(
            client.tools(),
            MCP_INITIALIZATION_TIMEOUT_MS,
            `MCP tool discovery for ${serverId}`,
        );
        for (const [name, definition] of Object.entries(discoveredTools)) {
            tools[`mcp__${serverId}__${name}`] = definition;
        }
        log.info("MCP_SERVER_LOADED: name={name} url={url} tools={tools}", {
            name: serverId,
            url,
            tools: Object.keys(tools).length,
        });
    } catch (error) {
        await client.close();
        throw error;
    }

    return { tools, client };
}

async function createAgent(
    runtime: PromptAgentRuntime,
    signal: AbortSignal,
    settings: PromptAgentGenerationSettings = {},
    callerTools: ToolSet = {},
) {
    const genBaseUrl = runtime.genBaseUrl.replace(/\/$/, "");
    // Wait for every loader so a late-opening session is also closed on failure.
    const serverResults = await Promise.allSettled(
        runtime.config.mcpServers.map((serverId) =>
            loadMcpTools(
                serverId,
                `${genBaseUrl}/mcp/${serverId}`,
                runtime.apiKey,
                signal,
                runtime.fetcher,
            ).catch((error) => {
                log.warn("MCP_SERVER_FAILED: name={name} error={error}", {
                    name: serverId,
                    error,
                });
                // The caller sees which server broke the run; the text is that
                // server's reply to the caller's own key.
                throw new Error(
                    `MCP server ${serverId} failed: ${error instanceof Error ? error.message : String(error)}`,
                    { cause: error },
                );
            }),
        ),
    );
    const loadedServers = serverResults.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
    );
    const close = async () => {
        await Promise.allSettled(
            loadedServers.map((server) =>
                withTimeout(
                    server.client.close(),
                    MCP_CLOSE_TIMEOUT_MS,
                    "MCP client close",
                ),
            ),
        );
    };
    const failure = serverResults.find(
        (result) => result.status === "rejected",
    );
    if (failure) {
        await close();
        throw failure.reason;
    }
    const tools: Record<string, McpTool> = {};
    for (const server of loadedServers) {
        Object.assign(tools, server.tools);
    }
    const toolCallCounts: ToolCallCounts = {};
    let toolCalls = 0;
    for (const [name, tool] of Object.entries(tools)) {
        const execute = tool.execute;
        tools[name] = {
            ...tool,
            toModelOutput: safeMcpModelOutput,
            execute(input, options) {
                if (toolCalls >= MAX_TOOL_CALLS) {
                    throw new Error(
                        `Agent exceeded the maximum of ${MAX_TOOL_CALLS} tool calls`,
                    );
                }
                toolCallCounts.mcp_call = ++toolCalls;
                return execute(input, options);
            },
        };
    }
    const pollinations = createAgentModelProvider({
        baseURL: `${genBaseUrl}/v1`,
        fetch: runtime.fetcher,
        apiKey: runtime.apiKey,
    });

    const { promptCacheBreakpoint, ...agentSettings } = settings;
    const agent = new ToolLoopAgent({
        model: pollinations(runtime.config.baseModel),
        instructions: promptCacheBreakpoint
            ? {
                  role: "system",
                  content: runtime.config.systemPrompt,
                  providerOptions: {
                      openaiCompatible: {
                          prompt_cache_breakpoint: { mode: "explicit" },
                      },
                  },
              }
            : runtime.config.systemPrompt,
        allowSystemInMessages: true,
        tools: { ...callerTools, ...tools },
        // CatGPT writes its caption before drawing. The image result is
        // attached by the response adapters and completes the reply.
        stopWhen: runtime.finishAfterImage
            ? [finishedImage, stepCountIs(MAX_STEPS)]
            : stepCountIs(MAX_STEPS),
        ...agentSettings,
        // Model calls spend the caller's balance, so do not retry billed calls.
        maxRetries: 0,
    });

    return { agent, close, toolCallCounts };
}

function finishReason(
    runtime: PromptAgentRuntime,
    result: Awaited<ReturnType<typeof runSdkAgent>>,
    callerTools: ToolSet,
    onPart: (part: AgentPart) => void,
): string {
    const { finishReason: reason, steps } = result;
    if (reason === "tool-calls" && !awaitsCaller(steps, callerTools)) {
        if (runtime.finishAfterImage && finishedImage({ steps })) return "stop";
        if (steps.length >= MAX_STEPS) {
            onPart({ type: "text-delta", text: `\n\n${STEP_LIMIT_MESSAGE}` });
            return "length";
        }
    }
    return openAIFinishReason(reason);
}

export async function runPromptAgent(
    runtime: PromptAgentRuntime,
    messages: ModelMessage[],
    signal: AbortSignal,
    onPart: (part: AgentPart) => void,
    settings: PromptAgentGenerationSettings = {},
    callerTools: ToolSet = {},
): Promise<AgentOutput> {
    const { agent, close, toolCallCounts } = await createAgent(
        runtime,
        signal,
        settings,
        callerTools,
    );
    try {
        const result = await runSdkAgent(agent, {
            messages,
            signal,
            stream: false,
            onPart,
        });
        return {
            finishReason: finishReason(runtime, result, callerTools, onPart),
            usage: strictAgentUsage(result.steps),
            toolCallCounts,
        };
    } finally {
        await close();
    }
}

export async function streamPromptAgent(
    runtime: PromptAgentRuntime,
    messages: ModelMessage[],
    signal: AbortSignal,
    onPart: (part: AgentPart) => void,
    settings: PromptAgentGenerationSettings = {},
    callerTools: ToolSet = {},
): Promise<AgentOutput> {
    const { agent, close, toolCallCounts } = await createAgent(
        runtime,
        signal,
        settings,
        callerTools,
    );
    try {
        const result = await runSdkAgent(agent, {
            messages,
            signal,
            stream: true,
            onPart,
        });
        return {
            finishReason: finishReason(runtime, result, callerTools, onPart),
            usage: strictAgentUsage(result.steps),
            toolCallCounts,
        };
    } finally {
        await close();
    }
}
