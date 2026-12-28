import type { BillingRules } from "./registry";

// Agent API web_search, per invocation. A request can search any number of
// times, including none.
const WEB_SEARCH_COST_PER_THOUSAND = 2.5;

type SearchUsage = {
    cost?: unknown;
    tool_calls_details?: { search_web?: { invocation?: unknown } };
    server_tool_use_details?: { web_search_requests?: unknown };
};

type UsageEvent = {
    usage?: SearchUsage | null;
    response?: { usage?: SearchUsage | null };
};

/**
 * Searches the provider reported. Native Responses usage (a response or its
 * `response.completed` event) carries `tool_calls_details`; the Chat adapter
 * passes the same count on as `server_tool_use_details`.
 */
function receipts(output: unknown) {
    const o = output as { streamEvents?: unknown } | undefined;
    const events = (
        Array.isArray(o?.streamEvents) ? o.streamEvents : [output]
    ) as UsageEvent[];
    return events
        .map((event) => event?.usage ?? event?.response?.usage)
        .reverse();
}

function countWebSearches(output: unknown): number {
    for (const usage of receipts(output)) {
        const count =
            usage?.tool_calls_details?.search_web?.invocation ??
            usage?.server_tool_use_details?.web_search_requests;
        if (typeof count === "number" && Number.isInteger(count) && count > 0)
            return count;
    }
    return 0;
}

export const PERPLEXITY_WEB_SEARCH_BILLING: BillingRules = {
    adjustments: [
        {
            id: "perplexity.web_search.v1",
            description: `Perplexity web search adds $${WEB_SEARCH_COST_PER_THOUSAND} / 1K searches.`,
            kind: "search_request",
            unit: "request",
            unitCost: WEB_SEARCH_COST_PER_THOUSAND / 1_000,
            publicPricing: {
                label: "Search",
                quantity: 1_000,
                unit: "searches",
            },
            countUnits: countWebSearches,
        },
    ],
};

// JSON and terminal SSE use the gateway's actual charge, including searches.
export function vercelSonarCost(output: unknown): number | undefined {
    for (const usage of receipts(output)) {
        const cost = usage?.cost;
        const total =
            cost && typeof cost === "object" && "total_cost" in cost
                ? cost.total_cost
                : cost;
        if (typeof total === "number" && Number.isFinite(total) && total >= 0)
            return total;
    }
    return undefined;
}
