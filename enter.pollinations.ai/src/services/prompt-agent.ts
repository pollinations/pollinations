// Configuration for no-code prompt agents. Enter owns their persisted
// configuration; Gen owns execution.
import {
    PromptAgentConfigSchema,
    PromptAgentInputSchema,
    type PromptAgentListingPayload,
} from "@shared/community-endpoints.ts";
import { HTTPException } from "hono/http-exception";

export { PromptAgentInputSchema };
export type PromptAgentConfig = PromptAgentListingPayload;
export function serializePromptAgentConfig(config: PromptAgentConfig): string {
    return JSON.stringify(PromptAgentConfigSchema.parse(config));
}

// Saved MCP servers work only in their owner's runs, so only a private
// agent can list them. Gen refuses everyone else's runs anyway.
export function requirePrivateForMyMcp(
    mcpServers: readonly string[],
    visibility: string,
) {
    if (
        visibility !== "private" &&
        mcpServers.some((server) => server.startsWith("my/"))
    ) {
        throw new HTTPException(400, {
            message:
                "Only private agents can use your saved MCP servers (my/…)",
        });
    }
}
