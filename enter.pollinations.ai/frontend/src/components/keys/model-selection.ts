import { MCP_SERVERS } from "@shared/registry/mcp.ts";
import { MODEL_CATEGORY_ORDER } from "../models/model-categories.ts";
import type { ModelCategory } from "../models/types.ts";

export type ModelSelection = {
    categories: Set<ModelCategory>;
    mcpServers: Set<string>;
    /** Model IDs the key allows beside its categories and MCP servers. */
    models: string[];
};

const MCP_SERVER_IDS = MCP_SERVERS.map((server) => server.id);
const MCP_SERVER_ID_SET = new Set<string>(MCP_SERVER_IDS);

const isCategory = (value: string): value is ModelCategory =>
    MODEL_CATEGORY_ORDER.includes(value as ModelCategory);

const isMcpServer = (value: string): boolean => MCP_SERVER_ID_SET.has(value);

/**
 * Splits a key's model permissions into categories, MCP servers, and model
 * IDs; null allows every category and MCP server. The dashboard toggles
 * categories and MCP servers and can only remove model IDs, so saving never
 * widens a key limited to specific models.
 */
export function readModelSelection(
    allowedModels: string[] | null,
): ModelSelection {
    if (allowedModels === null) {
        return {
            categories: new Set(MODEL_CATEGORY_ORDER),
            mcpServers: new Set(MCP_SERVER_IDS),
            models: [],
        };
    }
    return {
        categories: new Set(allowedModels.filter(isCategory)),
        mcpServers: new Set(allowedModels.filter(isMcpServer)),
        models: allowedModels.filter(
            (value) => !isCategory(value) && !isMcpServer(value),
        ),
    };
}

/** The categories a selection allows: Text also covers the safety models. */
export function allowedCategories(
    categories: ReadonlySet<string>,
): ReadonlySet<string> {
    return categories.has("text")
        ? new Set([...categories, "safety"])
        : categories;
}

/**
 * Whether a key's model permissions already allow a category or model ID.
 * `category` is the requested model's own category, when known.
 */
export function keyAllowsEntry(
    models: string[] | null | undefined,
    entry: string,
    category?: string,
): boolean {
    if (!models) return true;
    const allowed = allowedCategories(new Set(models));
    return (
        allowed.has(entry) || (category !== undefined && allowed.has(category))
    );
}

/** Every category and MCP server selected allows everything, so it is stored as null. */
export function writeModelSelection({
    categories,
    mcpServers,
    models,
}: ModelSelection): string[] | null {
    if (
        allowedCategories(categories).size === MODEL_CATEGORY_ORDER.length &&
        mcpServers.size === MCP_SERVER_IDS.length
    ) {
        return null;
    }
    return [
        ...MODEL_CATEGORY_ORDER.filter((category) => categories.has(category)),
        ...MCP_SERVER_IDS.filter((id) => mcpServers.has(id)),
        ...models,
    ];
}
