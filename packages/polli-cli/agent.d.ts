import type { LanguageModel, ToolLoopAgentSettings, ToolSet } from "ai";

/**
 * The contract a code agent's default export receives and returns.
 * Mirrors `enter.pollinations.ai/src/services/code-agent-runtime.js`:
 * `createAgentContext` builds this object, `createCodeAgentAI` adds
 * `model`/`respond`/`mcp.tools`, and the worker requires a `Response` back.
 * Keep in step with the runtime; `polli agents types` type-checks against it.
 */
export interface AgentContext {
    /**
     * The incoming Responses request. Only the `Content-Type` header is
     * forwarded, so never ask callers to paste tokens into messages.
     * Read its JSON before calling `respond()` if you need the input.
     */
    request: Request;

    /**
     * A language model already connected to Pollinations, e.g.
     * `model("openai-fast")`. Pick IDs from the model catalog.
     * Charges come from the caller's balance.
     */
    model(id: string): LanguageModel;

    /**
     * Run the AI SDK tool loop and return Responses JSON (or SSE when the
     * request streams). Accepts the usual SDK agent settings
     * (`instructions`, `tools`, `stopWhen`, …), defaults to 8 steps, and
     * never retries model requests.
     */
    respond(config: ToolLoopAgentSettings<never, ToolSet>): Promise<Response>;

    /** Hosted MCP servers: direct calls, tool listing, and SDK tools. */
    mcp: AgentMcp;

    /**
     * `fetch` restricted to Pollinations API URLs, using the caller's
     * permissions (no reusable key is exposed). Relative paths resolve
     * against the API base URL.
     */
    pollinations(
        input: string | URL | Request,
        init?: RequestInit,
    ): Promise<Response>;
}

/** One hosted MCP tool, as returned by `mcp.listTools(server)`. */
export interface McpToolDefinition {
    name: string;
    description?: string;
    /** JSON Schema for the tool's arguments. */
    inputSchema: Record<string, unknown>;
}

export interface AgentMcp {
    /**
     * Call one tool on a hosted MCP server directly and return its result.
     * Server and tool names are required strings.
     */
    (
        server: string,
        tool: string,
        args?: Record<string, unknown>,
        signal?: AbortSignal,
    ): Promise<unknown>;

    /**
     * The server's tools as executable AI SDK tools, ready for `respond()`.
     * Limited to 16 calls per request.
     */
    tools(server: string): Promise<ToolSet>;

    /** List a server's tools (name, description, input schema). */
    listTools(server: string): Promise<McpToolDefinition[]>;
}

/**
 * A code agent: one async function from context to `Response`.
 *
 * ```ts
 * import { stepCountIs } from "ai";
 * import type { Agent } from "@pollinations/cli/agent";
 *
 * const agent: Agent = async ({ model, respond, mcp }) =>
 *     respond({
 *         model: model("openai-fast"),
 *         instructions: "Answer the user, using tools when needed.",
 *         tools: await mcp.tools("pollinations"),
 *         stopWhen: stepCountIs(4),
 *     });
 *
 * export default agent;
 * ```
 */
export type Agent = (context: AgentContext) => Promise<Response> | Response;
