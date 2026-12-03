// Configuration for no-code prompt agents. Enter owns their persisted
// configuration; Gen owns execution.
import {
    BuiltinMcpServerIdSchema,
    PromptAgentConfigSchema,
    PromptAgentInputSchema,
    type PromptAgentListingPayload,
} from "@shared/community-endpoints.ts";

import { HTTPException } from "hono/http-exception";

export { BuiltinMcpServerIdSchema, PromptAgentInputSchema };
export type PromptAgentConfig = PromptAgentListingPayload;
export function serializePromptAgentConfig(config: PromptAgentConfig): string {
    return JSON.stringify(PromptAgentConfigSchema.parse(config));
}

export function requirePrivateGithubIssues(
    visibility: string,
    servers: readonly string[],
) {
    if (visibility !== "private" && servers.includes("github-issues")) {
        throw new HTTPException(400, {
            message:
                "GitHub Issues requires a private prompt agent. Remove it before publishing.",
        });
    }
}
