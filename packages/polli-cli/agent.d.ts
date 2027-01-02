import type { LanguageModel, ToolLoopAgentSettings, ToolSet } from "ai";

export interface McpTool {
    name: string;
    description?: string;
    inputSchema: Record<string, unknown>;
}

export interface AgentMcp {
    /** Call one tool on a hosted MCP server directly. */
    (
        server: string,
        tool: string,
        args?: Record<string, unknown>,
        signal?: AbortSignal,
    ): Promise<unknown>;
    /** The server's tools as executable AI SDK tools, limited to 16 calls per request. */
    tools(server: string): Promise<ToolSet>;
    listTools(server: string): Promise<McpTool[]>;
}

export interface AgentContext {
    /** The incoming request; only the Content-Type header is forwarded. */
    request: Request;
    /** A language model on Pollinations, e.g. `model("openai-fast")`. */
    model(id: string): LanguageModel;
    /** Runs the AI SDK tool loop (8 steps by default) and returns Responses JSON or SSE. */
    respond(config: ToolLoopAgentSettings<never, ToolSet>): Promise<Response>;
    mcp: AgentMcp;
    /** fetch() restricted to Pollinations API URLs, using the caller's permissions. */
    pollinations(
        input: string | URL | Request,
        init?: RequestInit,
    ): Promise<Response>;
}

export type Agent = (context: AgentContext) => Promise<Response> | Response;
