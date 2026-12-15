import { z } from "zod";
import {
    buildUrl,
    createMCPResponse,
    createTextContent,
    fetchJsonWithAuth,
} from "../utils/coreUtils.js";
import { getModels } from "../utils/models.js";

async function listModels(params, context) {
    const { type, capabilities, ...filters } = params;
    const models = await getModels(type || "all", context, {
        ...filters,
        capabilities: capabilities?.join(","),
    });
    return createMCPResponse([createTextContent(models, true)]);
}

async function listMcpServers(_params, context) {
    const catalog = await fetchJsonWithAuth(buildUrl("/mcp"), {}, context);
    return createMCPResponse([createTextContent(catalog, true)]);
}

async function listSkills() {
    const index = await fetchJsonWithAuth(
        buildUrl("/.well-known/agent-skills/index.json"),
    );
    return createMCPResponse([createTextContent(index, true)]);
}

async function getModelStatus(params, context) {
    const status = await fetchJsonWithAuth(
        buildUrl("/models/status", { minutes: params.minutes }),
        {},
        context,
    );
    return createMCPResponse([createTextContent(status, true)]);
}

export const discoveryTools = [
    [
        "listModels",
        "Call before claiming that a named model or agent is unavailable. Returns live canonical names, aliases, modalities, capabilities, voices, supported endpoints, agent status, and pricing in US dollars. Agents add no charge of their own: the caller pays for every model and tool call an agent makes, so an agent is free only when those calls are free (for example a prompt agent on a free base_model with free or no tools). An agent without base_model lists only a currency because its cost depends on those calls. Gen filters the catalog server-side, so narrow with query, capabilities, agent, community, free and limit instead of fetching every model.",
        {
            type: z
                .enum([
                    "all",
                    "text",
                    "image",
                    "video",
                    "audio",
                    "embedding",
                    "3d",
                ])
                .optional()
                .describe("Model type (default: all)"),
            reliability: z
                .enum(["reliable", "all"])
                .optional()
                .describe(
                    "Discovery reliability filter; all keeps accessible models",
                ),
            min_success_rate: z
                .number()
                .min(0)
                .max(100)
                .optional()
                .describe(
                    "Minimum measured community model success rate (0-100)",
                ),
            community: z
                .boolean()
                .optional()
                .describe(
                    "True for community models only, false for official models only",
                ),
            free: z
                .boolean()
                .optional()
                .describe(
                    "True for zero-price models without surcharges; excludes agents and paid-only models. False for the rest. A positive usable balance is still required",
                ),
            agent: z
                .boolean()
                .optional()
                .describe("True for agents only, false to exclude agents"),
            query: z
                .string()
                .optional()
                .describe(
                    "Search name, aliases, title, description and publisher; every word must match",
                ),
            capabilities: z
                .array(z.string())
                .optional()
                .describe(
                    "Keep models with all of these capabilities, e.g. tool_calling, reasoning, web_search",
                ),
            limit: z
                .number()
                .int()
                .min(1)
                .max(500)
                .optional()
                .describe("Return at most this many models"),
        },
        listModels,
    ],
    [
        "getModelStatus",
        "Return recent per-model and per-route request counts, errors, fallback rescues, and latency from GET /models/status.",
        {
            minutes: z
                .number()
                .int()
                .min(1)
                .max(10080)
                .optional()
                .describe("Rolling window in minutes (default: 60)"),
        },
        getModelStatus,
    ],
    [
        "listMcpServers",
        "List the other MCP servers Pollinations hosts, with their endpoints and pricing, so the host can offer them next to this one. Fetch this before telling the user that Pollinations has no server for a task.",
        {},
        listMcpServers,
    ],
    [
        "listSkills",
        "List Pollinations' published Agent Skills with their descriptions, artifact URLs, and SHA-256 digests.",
        {},
        listSkills,
    ],
];
