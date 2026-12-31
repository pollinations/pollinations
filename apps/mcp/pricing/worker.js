import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { buildUrl } from "../../../packages/mcp/src/utils/coreUtils.js";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";
import {
    compareCosts,
    describeWorkload,
    estimateCost,
    listOf,
    PRESETS,
    planBudget,
    resolveModel,
    USAGE_FIELDS,
    USAGE_NOTES,
} from "./tools/pricing.js";

const SERVER_NAME = "pollinations-pricing-mcp";

const CATEGORIES = [
    "all",
    "text",
    "decision",
    "image",
    "video",
    "audio",
    "3d",
    "embedding",
    "realtime",
    "safety",
];

/** Usage fields shared by all three tools. */
function usageShape() {
    const shape = {
        preset: z
            .enum(Object.keys(PRESETS))
            .optional()
            .describe(
                "Named workload instead of explicit units: text_short (1,000 prompt + 300 completion text tokens), text_long (10,000 + 2,000), transcribe_1min (60 prompt audio seconds). Explicit fields override the preset.",
            ),
    };
    for (const [field, pricingKey, , unit] of USAGE_FIELDS) {
        shape[field] = z
            .number()
            .min(0)
            .optional()
            .describe(
                `Usage in ${unit}s billed at pricing.${pricingKey}. Tokens, seconds, or megapixels where the catalog says so.`,
            );
    }
    shape.megapixels = z
        .number()
        .positive()
        .max(100)
        .optional()
        .describe(
            "Output image size in megapixels for models whose image rate is listed per megapixel (pricing_units.unit = megapixel). Defaults to 1.",
        );
    shape.input_images = z
        .number()
        .int()
        .min(0)
        .max(20)
        .optional()
        .describe(
            "Input images for a flat-rate image model, billed per input image (or per input megapixel). For token-metered models pass prompt_image_tokens instead.",
        );
    shape.requests = z
        .number()
        .int()
        .min(1)
        .max(1000000)
        .optional()
        .describe("Number of identical calls to price. Default 1.");
    return shape;
}

function catalogFilters() {
    return {
        type: z
            .enum(CATEGORIES)
            .optional()
            .describe("Only models of this category (default all)."),
        quest_credit: z
            .boolean()
            .optional()
            .describe(
                "True to keep only models Quest credit can pay for (paid_only is not true).",
            ),
        endpoint: z
            .string()
            .optional()
            .describe(
                'Only models whose supported_endpoints include this path, for example "/v1/images/edits", "/v1/embeddings" or "/v1/chat/completions".',
            ),
        models: z
            .array(z.string())
            .max(25)
            .optional()
            .describe(
                "Explicit model names or aliases to price instead of filtering the catalog. Unknown names are reported.",
            ),
        limit: z
            .number()
            .int()
            .min(1)
            .max(25)
            .optional()
            .describe("Maximum rows to return (default 8, max 25)."),
    };
}

const ESTIMATE_INPUT = z.object({
    model: z
        .string()
        .min(1)
        .describe(
            "Model name or alias from the live catalog, for example openai/gpt-5.4-nano or openai/text-embedding-3-small. Tools on the Pollinations server (listModels) or compare_model_costs find names.",
        ),
    variant: z
        .string()
        .optional()
        .describe(
            "Pricing variant name defined by the model, for example edit, 1080p or long_context. Omit for base rates. The response lists the model's variants.",
        ),
    ...usageShape(),
});

const COMPARE_INPUT = z.object({
    ...catalogFilters(),
    ...usageShape(),
});

const PLAN_INPUT = z.object({
    budget_pollen: z
        .number()
        .positive()
        .describe("Budget in pollen (1 pollen = 1 US dollar)."),
    ...catalogFilters(),
    ...usageShape(),
});

async function fetchJson(url, headers) {
    const response = await fetch(url, { headers });
    if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(
            `Catalog request failed with HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`,
        );
    }
    return response.json();
}

/**
 * Load the public catalog and, when the caller has a key, the catalog Gen
 * filters for that key. The keyed list tells which models the caller can use
 * now (paid-only models are hidden for Quest-only keys).
 */
async function loadCatalog(context) {
    const url = buildUrl("/models", { reliability: "all" });
    const token = context?.http?.authInfo?.token;
    const [publicResult, keyedResult] = await Promise.allSettled([
        fetchJson(url),
        token
            ? fetchJson(url, { Authorization: `Bearer ${token}` })
            : Promise.reject(new Error("No caller key in this request.")),
    ]);
    const publicModels =
        publicResult.status === "fulfilled" ? listOf(publicResult.value) : null;
    const keyedModels =
        keyedResult.status === "fulfilled" ? listOf(keyedResult.value) : null;
    const models = publicModels ?? keyedModels;
    if (!models) {
        const reason =
            publicResult.status === "rejected" ? publicResult.reason : null;
        throw new Error(
            `Could not load the Pollinations model catalog: ${
                reason instanceof Error ? reason.message : "unknown error"
            }`,
        );
    }
    const keyedNames = keyedModels
        ? new Set(keyedModels.map((model) => model.name))
        : null;
    return { models, keyedNames };
}

async function estimateCallCost(input, context) {
    const { models, keyedNames } = await loadCatalog(context);
    const model = resolveModel(models, input.model);
    if (!model) {
        throw new Error(
            `Unknown model "${input.model}". Call listModels on the Pollinations MCP server or compare_model_costs to see live names.`,
        );
    }
    return estimateCost(model, input, { keyedNames });
}

function compareNotes(pricedCount) {
    return [
        "Prices are the catalog's listed rates read at call time; the actual charge is rounded by the ledger and can be higher for provider-metered models.",
        "Workload units are applied to every model; a model with no rate for a unit is skipped or noted.",
        pricedCount === 0
            ? "No model matched this workload and filter. Check the filter, or try other usage units."
            : "Pass models or narrow with type, quest_credit and endpoint to see more.",
    ];
}

async function compareModelCosts(input, context) {
    const { models, keyedNames } = await loadCatalog(context);
    const result = compareCosts(models, input, { keyedNames });
    return {
        workload: describeWorkload(input),
        compared: result.compared,
        cheapest: result.compared[0] ?? null,
        skipped: result.skipped.slice(0, 20),
        skipped_count: result.skipped.length,
        unknown_models: result.unknown_models,
        priced_count: result.priced_count,
        notes: compareNotes(result.priced_count),
    };
}

async function planBudgetTool(input, context) {
    const { models, keyedNames } = await loadCatalog(context);
    const result = planBudget(models, input, { keyedNames });
    return {
        budget_pollen: result.budget_pollen,
        workload: describeWorkload(input),
        plans: result.plans,
        best_value: result.plans[0] ?? null,
        skipped: result.skipped.slice(0, 20),
        skipped_count: result.skipped.length,
        unknown_models: result.unknown_models,
        priced_count: result.priced_count,
        notes: [
            "calls_affordable is the whole number of identical calls the budget buys at the listed price; null means the workload is free on that model.",
            "Leave room for provider-metered models or surcharges that only appear after a call.",
        ],
    };
}

function toolResult(payload) {
    return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
    };
}

const TOOLS = [
    {
        name: "estimate_call_cost",
        description:
            "Estimate what one Pollinations call costs in pollen (1 pollen = 1 US dollar), itemised by pricing field, from the live model catalog. Give a model name or alias and the usage units you expect (tokens, audio seconds, megapixels, input images) or a preset. Handles flat-rate image models, per-megapixel rates, and named pricing variants such as edit or long_context. Stated price is a list-price estimate, not a bill. " +
            USAGE_NOTES,
        input: ESTIMATE_INPUT,
        run: estimateCallCost,
    },
    {
        name: "compare_model_costs",
        description:
            "Compare Pollinations models for the same workload, cheapest first, and see which the caller's key can use now. Filter by category (text, image, video, audio, embedding, 3d, realtime, decision, safety), quest_credit (models Quest credit can pay for), endpoint (for example /v1/images/edits) or an explicit model list. Use before picking a model or explaining cost differences. " +
            USAGE_NOTES,
        input: COMPARE_INPUT,
        run: compareModelCosts,
    },
    {
        name: "plan_budget",
        description:
            "Plan a pollen budget (1 pollen = 1 US dollar): for each matching model, how many calls of one workload the budget buys, what those calls spend, and what is left. Useful for sizing a run or choosing the cheapest model that fits a fixed credit. " +
            USAGE_NOTES,
        input: PLAN_INPUT,
        run: planBudgetTool,
    },
];

function buildServer() {
    const server = new McpServer(
        { name: SERVER_NAME, title: "Pricing MCP", version: "0.1.0" },
        { capabilities: { tools: {} } },
    );
    for (const tool of TOOLS) {
        server.registerTool(
            tool.name,
            {
                description: tool.description,
                inputSchema: tool.input,
                annotations: {
                    readOnlyHint: true,
                    openWorldHint: false,
                },
            },
            async (args, context) => toolResult(await tool.run(args, context)),
        );
    }
    return server;
}

const handler = createMcpHandler(() => buildServer(), {
    legacy: "stateless",
});

function readBearerToken(request) {
    const authorization = request.headers.get("authorization");
    if (!authorization) return null;
    const [scheme, token] = authorization.trim().split(/\s+/, 2);
    if (scheme?.toLowerCase() !== "bearer" || !token) return null;
    return token;
}

function unauthorizedResponse() {
    return Response.json(
        {
            error: "unauthorized",
            message: "Send a Pollinations API key as a bearer token.",
        },
        {
            status: 401,
            headers: {
                "WWW-Authenticate": 'Bearer realm="gen.pollinations.ai"',
            },
        },
    );
}

// Private service binding only. Gen owns authentication, quotas and billing;
// the caller's key is forwarded only to read the catalog filtered for that key.
export default {
    async fetch(request) {
        const url = new URL(request.url);

        if (url.pathname === "/health" && request.method === "GET") {
            return Response.json({
                name: SERVER_NAME,
                transport: "streamable-http",
                endpoint: "/",
                stateless: true,
            });
        }

        if (url.pathname !== "/") {
            return new Response("Not found", { status: 404 });
        }

        const token = readBearerToken(request);
        if (!token) return unauthorizedResponse();

        const body = await readMcpRequestBody(request, readRequestBody);
        if (body instanceof Response) return body;

        return handler.fetch(request, {
            ...body,
            authInfo: {
                token,
                clientId: "pollinations-api-key",
                scopes: [],
            },
        });
    },
};

export { buildServer, loadCatalog };
