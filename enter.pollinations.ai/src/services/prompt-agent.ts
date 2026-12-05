// Configuration for no-code prompt agents. Enter owns their persisted
// configuration; Gen owns execution.
import {
    BuiltinMcpServerIdSchema,
    PromptAgentConfigSchema,
    PromptAgentInputSchema,
    type PromptAgentListingPayload,
} from "@shared/community-endpoints.ts";

export { BuiltinMcpServerIdSchema, PromptAgentInputSchema };
export type PromptAgentConfig = PromptAgentListingPayload;
export function serializePromptAgentConfig(config: PromptAgentConfig): string {
    return JSON.stringify(PromptAgentConfigSchema.parse(config));
}
