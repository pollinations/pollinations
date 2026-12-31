import { signInApp } from "../auth/api-key-metadata.ts";
import type { OAUTH_SCOPES } from "../auth/authorize-config.ts";
import { DEFAULT_DECISION_MODEL } from "../decision-model.ts";
import {
    type BillingRateDefinition,
    type PublicPriceInfo,
    publicPriceInfo,
} from "./public-pricing.ts";

export const MCP_USAGE_HEADERS = {
    cost: "x-pollinations-mcp-cost",
    tool: "x-pollinations-mcp-tool",
    status: "x-pollinations-mcp-status",
    adjustmentId: "x-pollinations-mcp-adjustment-id",
    adjustmentUnits: "x-pollinations-mcp-adjustment-units",
    error: "x-pollinations-mcp-error",
} as const;

// Gen overwrites this header before forwarding a user-scoped MCP request.
// Private MCP Workers use it to select the caller's connected accounts.
export const MCP_USER_ID_HEADER = "x-pollinations-user-id";

/**
 * The MCP user id for a caller. Each agent and each app a user signed in to
 * gets its own connected accounts and Computer, apart from the owner's. An
 * agent is keyed by its listing id, which never changes: a model name can be
 * renamed away and taken by another agent.
 */
export function mcpUserId(
    userId: string,
    apiKey: Parameters<typeof signInApp>[0],
    managedAgentId?: string,
): string {
    if (managedAgentId) return `${userId}:agent:${managedAgentId}`;
    const app = signInApp(apiKey);
    return app ? `${userId}:app:${app}` : userId;
}
// The caller's linked GitHub account as `id+username`, the local part of its
// noreply address. Gen overwrites it too.
export const MCP_USER_GITHUB_HEADER = "x-pollinations-user-github";

export const COMPOSIO_ROUTER_TOOLS = new Set([
    "COMPOSIO_SEARCH_TOOLS",
    "COMPOSIO_GET_TOOL_SCHEMAS",
    "COMPOSIO_MANAGE_CONNECTIONS",
    "COMPOSIO_MULTI_EXECUTE_TOOL",
]);

type McpServerDefinitionBase = {
    id: string;
    name: string;
    description: string;
    catalogDescription?: string;
    /** Experimental server; uses the same maturity flag as model catalogs. */
    alpha?: boolean;
    /** Forward the caller key only when this server calls Gen on their behalf. */
    forwardAuthorization?: true;
    /** Permissions a client asks for at sign-in; only `generate` by default. */
    oauthScopes?: readonly (typeof OAUTH_SCOPES)[number][];
    binding: McpBindingName;
    pricing: McpPricingDefinition;
    userScoped?: boolean;
    accountPath?: string;
    hasGuide?: true;
    /**
     * Cost to customer price multiplier, as for models. Required on every
     * server — there is no implicit default. Rates and usage receipts carry
     * what a call costs Pollinations; 1 sells at cost, 0 makes the server
     * free while the cost is still recorded.
     */
    priceMultiplier: number;
    /**
     * Fixed per-call costs of receipt-billed tools, priced with the
     * multiplier and checked against the caller's balance before the call;
     * 0 marks a free tool. Tools not listed need a positive balance because
     * their cost is known only afterwards.
     */
    toolCallCosts?: Readonly<Record<string, number>>;
    /**
     * The usage receipt's cost is measured per call (provider-reported or
     * metered). Otherwise Gen takes the cost from the registry rate the
     * receipt names, times its units. Editing this file still redeploys the
     * Workers that watch it, but their receipts stay the same, so deploy order
     * never changes what a caller pays.
     */
    costFromReceipt?: true;
};

type McpPricingDefinition = {
    description?: string;
    rates: readonly BillingRateDefinition[];
    basis?: "model" | "sandbox";
    defaultModel?: string;
};

export type McpPricingInfo = {
    description?: string;
    rates: PublicPriceInfo[];
};

export type McpBindingName =
    | "POLLINATIONS_MCP"
    | "POLLINATIONS_CODE_MCP"
    | "ASK_JEV_MCP"
    | "FFMPEG_MCP"
    | "EXA_MCP"
    | "COMPOSIO_MCP"
    | "COMPUTER_MCP"
    | "MACHINES_MCP"
    | "CALCULATORS_MCP"
    | "NETWORK_MCP"
    | "PACKAGES_MCP"
    | "NEWS_MCP"
    | "RESEARCH_MCP"
    | "REPO_MCP"
    | "VISUALS_MCP"
    | "FILINGS_MCP";

export type McpServerDefinition = McpServerDefinitionBase &
    (
        | { billing: "downstream" }
        | {
              billing: "usage_receipt";
              provider: string;
          }
    );

export const FFMPEG_MCP_PRICE_PER_SECOND =
    0.25 * 0.00002 + 1 * 0.0000025 + 4 * 0.00000007;

const EXA_SEARCH_PRICE_PER_REQUEST = 0.007;
export const EXA_CONTENTS_PRICE_PER_PAGE = 0.001;
export const EXA_MAX_FETCH_URLS = 20;
// What the Connectors and Computer Workers put in their receipts; Gen bills
// from the registry rates below instead.
export const COMPOSIO_TOOL_CALL_PRICE = 0.0002;
export const COMPUTER_TOOL_CALL_PRICE = 0.0002;
// 30-day list-rate estimate per action, to 2026-11-29: 61 app actions from 3
// users, 51 of them Gmail ($0.002 on Composio Pro), ~$0.0019 per action on
// average. A small sample: one heavy YouTube user ($0.01 a call) moved an
// earlier 90-day average to ~$0.0066. Inside Composio's free managed-app
// allowance most actions cost nothing beyond the plan fee, but apps such as
// Google Maps use credits from the first call, even on Hobby; actual spend
// depends on the account terms.
export const COMPOSIO_TOOL_CALL_COST = 0.002;
// Estimate: average Cloudflare cost per billed call over 30 days to
// 2026-11-29 at list rates, ~$2.03 for ~3,500 calls (Worker and Durable
// Object requests, duration, SQLite rows; rows written dominate). Dynamic
// Workers for JavaScript runs are not included.
const COMPUTER_TOOL_CALL_COST = 0.0006;
// Cloudflare AI Search's $0.75 per 1,000 hybrid queries. Pollinations covers
// it: the Repo server's multiplier is 0.
export const REPO_SEARCH_COST = 0.00075;
export const REPO_SEARCH_RATE = "repo.search.v1";
// Cloudflare Browser Run beyond the 10 hours a month Workers Paid includes:
// $0.09 per browser hour. The Visuals server reports measured browser time.
export const VISUALS_BROWSER_PRICE_PER_SECOND = 0.09 / 3600;
const COMPUTER_MCP_PRICING = {
    description: "Preview price",
    rates: [
        {
            id: "computer.tool_call.v1",
            description: "Computer tool call",
            kind: "tool_call",
            unit: "call",
            unitCost: COMPUTER_TOOL_CALL_COST,
            publicPricing: {
                label: "Tool call",
                quantity: 1,
                unit: "call",
            },
        },
    ],
} as const;
const COMPOSIO_MCP_PRICING = {
    description: "Launch price",
    rates: [
        {
            id: "composio.tool_call.v1",
            description: "Connected app tool call",
            kind: "tool_call",
            unit: "call",
            unitCost: COMPOSIO_TOOL_CALL_COST,
            publicPricing: {
                label: "Tool call",
                quantity: 1,
                unit: "call",
            },
        },
    ],
} as const;

export const MCP_SERVERS = [
    {
        id: "pollinations",
        hasGuide: true,
        alpha: true,
        forwardAuthorization: true,
        name: "Pollinations",
        description:
            "Access Pollinations models and API capabilities through agent tools.",
        catalogDescription:
            "Generate images, video, audio, and text. Discover models and check your credit balance.",
        binding: "POLLINATIONS_MCP",
        priceMultiplier: 1,
        billing: "downstream",
        pricing: {
            basis: "model",
            description:
                "Generation tools use each selected model's listed rate. Discovery and account tools are free.",
            rates: [],
        },
    },
    {
        id: "ask-jev",
        hasGuide: true,
        alpha: true,
        forwardAuthorization: true,
        name: "Ask Jev",
        description:
            "Evaluate state with typed choice, score, and probability questions.",
        catalogDescription:
            "Ask choice, scoring, and probability questions about a situation and get structured answers with confidence scores.",
        binding: "ASK_JEV_MCP",
        priceMultiplier: 1,
        billing: "downstream",
        pricing: {
            basis: "model",
            defaultModel: DEFAULT_DECISION_MODEL,
            description:
                "Decision tools use the selected decision model's listed rate, Jev by default. No additional MCP fee.",
            rates: [],
        },
    },
    {
        id: "ffmpeg",
        hasGuide: true,
        alpha: true,
        name: "FFmpeg",
        description:
            "Trim, convert, resize, compress, and remix audio and video.",
        catalogDescription:
            "Trim, convert, resize, and remix audio or video. Inspect duration, dimensions, codecs, and streams.",
        binding: "FFMPEG_MCP",
        priceMultiplier: 1,
        costFromReceipt: true,
        billing: "usage_receipt",
        provider: "cloudflare",
        pricing: {
            rates: [
                {
                    id: "cloudflare.container.basic_runtime.v1",
                    description: "Cloudflare container runtime",
                    kind: "compute",
                    unit: "second",
                    unitCost: FFMPEG_MCP_PRICE_PER_SECOND,
                    publicPricing: {
                        label: "Runtime",
                        quantity: 1,
                        unit: "second",
                    },
                },
            ],
        },
    },
    {
        id: "exa",
        hasGuide: true,
        alpha: true,
        name: "Exa Search",
        description:
            "Search the live web and fetch clean content from source pages.",
        catalogDescription:
            "Search the live web with highlights, or fetch clean text from specific pages.",
        binding: "EXA_MCP",
        priceMultiplier: 1,
        // Holds the list rate up front; Exa's reported cost settles the call.
        toolCallCosts: { web_search_exa: EXA_SEARCH_PRICE_PER_REQUEST },
        costFromReceipt: true,
        billing: "usage_receipt",
        provider: "exa",
        pricing: {
            rates: [
                {
                    id: "exa.search.v1",
                    description: "Exa auto search request",
                    kind: "search_request",
                    unit: "request",
                    unitCost: EXA_SEARCH_PRICE_PER_REQUEST,
                    publicPricing: {
                        label: "Search",
                        quantity: 1,
                        unit: "request",
                        suffix: "up to 10 results",
                    },
                },
                {
                    id: "exa.contents.text.v1",
                    description: "Exa text contents page",
                    kind: "page",
                    unit: "page",
                    unitCost: EXA_CONTENTS_PRICE_PER_PAGE,
                    publicPricing: {
                        label: "Fetch",
                        quantity: 1,
                        unit: "page",
                    },
                },
            ],
        },
    },
    {
        id: "composio",
        hasGuide: true,
        alpha: true,
        name: "Connectors",
        description:
            "Read Gmail, read and commit to GitHub, update Sheets, and post to Slack through Composio. Each user connects their own accounts when needed.",
        catalogDescription:
            "Connect your accounts to read Gmail, commit to GitHub, update Sheets, and post to Slack from your MCP client.",
        binding: "COMPOSIO_MCP",
        // Keeps the 0.0002 launch price, below the estimated cost.
        priceMultiplier: COMPOSIO_TOOL_CALL_PRICE / COMPOSIO_TOOL_CALL_COST,
        billing: "usage_receipt",
        // Only multi-execute is billed; discovery holds nothing.
        toolCallCosts: {
            COMPOSIO_SEARCH_TOOLS: 0,
            COMPOSIO_GET_TOOL_SCHEMAS: 0,
            COMPOSIO_MANAGE_CONNECTIONS: 0,
        },
        provider: "composio",
        userScoped: true,
        accountPath: "/account#connectors",
        pricing: COMPOSIO_MCP_PRICING,
    },
    {
        id: "computer",
        hasGuide: true,
        alpha: true,
        name: "Computer",
        description:
            "A private persistent computer: files that survive between runs, a bash shell and JavaScript.",
        binding: "COMPUTER_MCP",
        // Keeps the 0.0002 preview price, below the estimated cost.
        priceMultiplier: COMPUTER_TOOL_CALL_PRICE / COMPUTER_TOOL_CALL_COST,
        billing: "usage_receipt",
        // One command per call, so the hold is its price.
        toolCallCosts: {
            bash: COMPUTER_TOOL_CALL_COST,
            javascript: COMPUTER_TOOL_CALL_COST,
        },
        provider: "cloudflare",
        userScoped: true,
        pricing: COMPUTER_MCP_PRICING,
    },
    {
        id: "machines",
        hasGuide: true,
        alpha: true,
        forwardAuthorization: true,
        oauthScopes: ["generate", "machines"],
        name: "Machines",
        description:
            "Start, pause, resume, and run commands and file operations in Linux sandboxes.",
        binding: "MACHINES_MCP",
        priceMultiplier: 1,
        billing: "downstream",
        pricing: {
            basis: "sandbox",
            description:
                "Sandboxes bill per running second while active; paused sandboxes cost nothing. No additional MCP fee.",
            rates: [],
        },
    },
    {
        id: "calculators",
        alpha: true,
        name: "Calculators",
        description:
            "Time, cron schedules, Unicode, color contrast, QR codes, hashes, version ordering, and ECB rates.",
        binding: "CALCULATORS_MCP",
        priceMultiplier: 1,
        billing: "downstream",
        pricing: {
            description: "Local utilities and public ECB rates. Free.",
            rates: [],
        },
    },
    {
        id: "network",
        alpha: true,
        name: "Network",
        description:
            "Public DNS records, HTTP diagnostics, IPv4/IPv6 subnets and RDAP registration data.",
        binding: "NETWORK_MCP",
        priceMultiplier: 1,
        billing: "downstream",
        pricing: {
            description: "Network diagnostics. Free.",
            rates: [],
        },
    },
    {
        id: "packages",
        alpha: true,
        name: "Packages",
        description:
            "Package versions, known vulnerabilities and public Hugging Face models and Spaces.",
        binding: "PACKAGES_MCP",
        priceMultiplier: 1,
        billing: "downstream",
        pricing: {
            description: "Public registry lookups. Free.",
            rates: [],
        },
    },
    {
        id: "news",
        alpha: true,
        name: "News & Feeds",
        description:
            "Hacker News, RSS/Atom feeds, archived snapshots and USGS earthquakes.",
        binding: "NEWS_MCP",
        priceMultiplier: 1,
        billing: "downstream",
        pricing: {
            description: "Free public sources. Upstream limits apply.",
            rates: [],
        },
    },
    {
        id: "research",
        alpha: true,
        name: "Research",
        description:
            "Wikipedia, Wiktionary, Wikidata, RFCs, biomedical literature, arXiv, Crossref and World Bank data.",
        binding: "RESEARCH_MCP",
        priceMultiplier: 1,
        billing: "downstream",
        pricing: {
            description: "Research lookups are free. No additional MCP fee.",
            rates: [],
        },
    },
    {
        id: "pollinations-code",
        alpha: true,
        forwardAuthorization: true,
        // Scripts can call the Machines server.
        oauthScopes: ["generate", "machines"],
        name: "Pollinations Code",
        description:
            "Run JavaScript that combines the tools of every other hosted MCP server.",
        binding: "POLLINATIONS_CODE_MCP",
        priceMultiplier: 1,
        billing: "downstream",
        pricing: {
            description:
                "Each call inside the code is billed at that server's rate. No additional execution fee.",
            rates: [],
        },
    },
    {
        id: "repo",
        alpha: true,
        name: "Pollinations Repo",
        description:
            "Keyword and semantic search plus file reading over the pollinations/pollinations repository on main.",
        binding: "REPO_MCP",
        billing: "usage_receipt",
        provider: "cloudflare",
        priceMultiplier: 0,
        toolCallCosts: { search_code: REPO_SEARCH_COST, read_file: 0 },
        pricing: {
            rates: [
                {
                    id: REPO_SEARCH_RATE,
                    description: "Repo search",
                    kind: "search_request",
                    unit: "request",
                    unitCost: REPO_SEARCH_COST,
                    publicPricing: {
                        label: "Search",
                        quantity: 1,
                        unit: "request",
                        suffix: "up to 10 results",
                    },
                },
                {
                    id: "repo.read_file.v1",
                    description: "Repo file read",
                    kind: "tool_call",
                    unit: "call",
                    unitCost: 0,
                    publicPricing: {
                        label: "Read file",
                        quantity: 1,
                        unit: "call",
                    },
                },
            ],
        },
    },
    {
        id: "visuals",
        alpha: true,
        name: "Visuals",
        description:
            "Render charts, Mermaid diagrams and tables as hosted PNG images.",
        binding: "VISUALS_MCP",
        priceMultiplier: 1,
        costFromReceipt: true,
        billing: "usage_receipt",
        provider: "cloudflare",
        pricing: {
            rates: [
                {
                    id: "cloudflare.browser_run.v1",
                    description: "Cloudflare Browser Run time",
                    kind: "compute",
                    unit: "second",
                    unitCost: VISUALS_BROWSER_PRICE_PER_SECOND,
                    publicPricing: {
                        label: "Rendering",
                        quantity: 1,
                        unit: "second",
                    },
                },
            ],
        },
    },
    {
        id: "filings",
        alpha: true,
        name: "SEC Filings",
        description:
            "US company filings, full-text search and XBRL facts from SEC EDGAR.",
        catalogDescription:
            "Search SEC filings in full text, list a company's recent filings, and read reported XBRL financials such as Assets and NetIncomeLoss.",
        binding: "FILINGS_MCP",
        priceMultiplier: 1,
        billing: "downstream",
        pricing: {
            description: "SEC EDGAR public data. Free.",
            rates: [],
        },
    },
] as const satisfies readonly McpServerDefinition[];

export type McpServerId = (typeof MCP_SERVERS)[number]["id"];

export const MCP_SERVER_IDS = MCP_SERVERS.map(({ id }) => id) as [
    McpServerId,
    ...McpServerId[],
];

export function getMcpServerDefinition(
    id: string,
): McpServerDefinition | undefined {
    return MCP_SERVERS.find((server) => server.id === id);
}

export function getMcpOAuthScopes(
    server: McpServerDefinition,
): NonNullable<McpServerDefinition["oauthScopes"]> {
    return server.oauthScopes ?? ["generate"];
}

export function getMcpPricingInfo(server: McpServerDefinition): McpPricingInfo {
    return {
        description: server.pricing.description,
        rates: server.pricing.rates.map((rate) =>
            publicPriceInfo(rate, server.priceMultiplier),
        ),
    };
}
