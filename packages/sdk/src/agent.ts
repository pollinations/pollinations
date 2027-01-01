/**
 * Type contract for a Pollinations code agent.
 *
 * A code agent is one self-contained `agent.ts` module that default-exports a
 * callback receiving the same helpers the hosted runtime provides.
 *
 * @example
 * ```ts
 * import { stepCountIs } from "ai";
 * import type { CodeAgent } from "@pollinations/sdk/agent";
 *
 * const agent: CodeAgent = async ({ model, respond, mcp }) =>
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

import type {
    JSONSchema7,
    LanguageModel,
    ToolLoopAgentSettings,
    ToolSet,
} from "ai";

/** Call the Pollinations API with the caller's permissions. */
export type CodeAgentPollinations = (
    path: string | URL | Request,
    init?: RequestInit,
) => Promise<Response>;

/** An MCP tool description as returned by `mcp.listTools(server)`. */
export type CodeAgentMcpTool = {
    name: string;
    description?: string;
    inputSchema: JSONSchema7;
};

/**
 * Call an MCP tool directly, or list the tools a server exposes.
 */
export type CodeAgentMcp = {
    (
        server: string,
        tool: string,
        args?: Record<string, unknown>,
        signal?: AbortSignal,
    ): Promise<unknown>;
    listTools(server: string): Promise<CodeAgentMcpTool[]>;
    /** MCP tools wrapped as Vercel AI SDK tools, limited to 16 calls per request. */
    tools(server: string): Promise<ToolSet>;
};

/** Create an AI SDK language model connected to Pollinations. */
export type CodeAgentModel = (id: string) => LanguageModel;

/** Settings accepted by the hosted `respond()` helper. */
export type CodeAgentRespondConfig = ToolLoopAgentSettings<never, ToolSet>;

/** Helpers available to a code agent callback. */
export type CodeAgentContext = {
    /** The incoming request. Carries only the Content-Type header. */
    request: Request;
    model: CodeAgentModel;
    respond: (config: CodeAgentRespondConfig) => Promise<Response>;
    pollinations: CodeAgentPollinations;
    mcp: CodeAgentMcp;
};

/** A code agent's default export. It must return a `Response`. */
export type CodeAgent = (
    context: CodeAgentContext,
) => Response | Promise<Response>;

/** Shorter aliases for the code agent contract. */
export type AgentContext = CodeAgentContext;
export type Agent = CodeAgent;
