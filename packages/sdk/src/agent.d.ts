/**
 * Types for code agents (`agent.ts`) run by Pollinations.
 *
 * The runtime bundles `ai` 7.0.66 and `@ai-sdk/openai-compatible` 3.0.30 —
 * import their exports (e.g. `stepCountIs`, `tool`) directly from `ai`.
 *
 * ```ts
 * import type { CodeAgent, CodeAgentContext } from "@pollinations/sdk/agent";
 * import { stepCountIs } from "ai";
 *
 * const agent: CodeAgent = async ({ model, respond, mcp }) =>
 *     respond({
 *         model: model("openai-fast"),
 *         instructions: "Answer using tools when needed.",
 *         tools: await mcp.tools("pollinations"),
 *         stopWhen: stepCountIs(4),
 *     });
 *
 * export default agent;
 * ```
 */
import type { ToolLoopAgentSettings, ToolSet } from "ai";

/** Entry point of an `agent.ts` deployed as a code agent. */
export type CodeAgent = (
    context: CodeAgentContext,
) => Response | Promise<Response>;

export interface CodeAgentContext {
    /** Original incoming `Request`; carries only the `Content-Type` header. */
    request: Request;
    /**
     * Creates an SDK language model connected to Pollinations for a model ID
     * from `GET /v1/models`.
     */
    model: (id: string) => Parameters<
        ToolLoopAgentSettings<never, ToolSet>["model"]
    >[0];
    /**
     * Runs the AI SDK tool loop and returns Responses JSON or SSE. Defaults to
     * eight steps, `maxRetries: 0`, and never exposes an API key.
     */
    respond: (
        config: ToolLoopAgentSettings<never, ToolSet>,
    ) => Promise<Response>;
    /** Call a Pollinations API path or a full `gen.pollinations.ai` URL. */
    pollinations: typeof fetch;
    /** MCP helpers for hosted servers listed by `GET /mcp`. */
    mcp: CodeAgentMcp;
}

export interface McpToolDefinition {
    name: string;
    description?: string;
    inputSchema: Parameters<typeof import("ai").jsonSchema>[0];
}

export interface CodeAgentMcp {
    /** Call one tool on a hosted MCP server directly. */
    (
        server: string,
        tool: string,
        args?: Record<string, unknown>,
        signal?: AbortSignal,
    ): Promise<unknown>;
    /** List a hosted MCP server's tools. */
    listTools(server: string): Promise<McpToolDefinition[]>;
    /** Build an AI SDK `ToolSet` from a server's tools (max 16 calls/request). */
    tools(server: string): Promise<ToolSet>;
}

/** Production limits enforced by both the runtime and `polli agents run`. */
export const CODE_AGENT_LIMITS = {
    mcpToolCalls: 16,
    steps: 8,
    outgoingRequests: 64,
    cpuSeconds: 5,
} as const;
