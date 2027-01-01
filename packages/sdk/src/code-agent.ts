/**
 * Runtime contract and production limits for Pollinations code agents (`agent.ts`).
 *
 * Matches `enter.pollinations.ai/src/services/code-agent-runtime.js` and
 * `enter.pollinations.ai/src/services/code-agent-ai.ts`.
 */

export const CODE_AGENT_LIMITS = {
    /** Maximum number of `mcp.tools()` invocations per agent execution. */
    maxMcpToolCalls: 16,
    /** Default maximum number of AI SDK tool-loop steps when calling `respond()`. */
    defaultMaxSteps: 8,
    /** Maximum number of outgoing `pollinations()` HTTP requests per execution. */
    maxOutgoingRequests: 64,
} as const;

export interface CodeAgentMcpToolDefinition {
    name: string;
    description?: string;
    inputSchema: Record<string, unknown>;
}

export interface CodeAgentMcpToolEntry {
    description?: string;
    inputSchema: Record<string, unknown>;
    execute: (
        input: Record<string, unknown>,
        options?: { abortSignal?: AbortSignal },
    ) => Promise<unknown>;
}

export type CodeAgentToolSet = Record<string, CodeAgentMcpToolEntry>;

export interface CodeAgentMcp {
    (
        server: string,
        tool: string,
        args?: Record<string, unknown>,
        signal?: AbortSignal,
    ): Promise<unknown>;
    /** List raw tool definitions exposed by a hosted Pollinations MCP server. */
    listTools(server: string): Promise<CodeAgentMcpToolDefinition[]>;
    /** Build AI SDK-compatible tool wrappers enforcing the 16-call production limit. */
    tools(server: string): Promise<CodeAgentToolSet>;
}

export interface CodeAgentModelProvider {
    (modelId: string): unknown;
    [key: string]: unknown;
}

export interface CodeAgentRespondConfig {
    model: unknown;
    instructions?: string;
    tools?: CodeAgentToolSet;
    stopWhen?: unknown;
    maxRetries?: number;
    providerOptions?: Record<string, unknown>;
    [key: string]: unknown;
}

export interface CodeAgentContext {
    /** Incoming OpenAI Responses API `Request` object. */
    request: Request;
    /** Origin-restricted `fetch` bound to the Pollinations API base URL. */
    pollinations: typeof fetch;
    /** Helper for calling hosted Pollinations MCP servers. */
    mcp: CodeAgentMcp;
    /** Pre-configured Pollinations AI SDK model provider. */
    model: CodeAgentModelProvider;
    /** Run an AI SDK ToolLoopAgent against the caller's Responses request. */
    respond: (config: CodeAgentRespondConfig) => Promise<Response>;
}

/** Signature of the default export in a Pollinations `agent.ts` file. */
export type CodeAgentHandler = (
    context: CodeAgentContext,
) => Response | Promise<Response>;
