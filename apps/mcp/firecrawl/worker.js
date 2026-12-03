import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";
import { withMcpUsageHeaders } from "../../../shared/mcp-usage.ts";
import {
    FIRECRAWL_CREDIT_COST,
    FIRECRAWL_CREDIT_RATE,
} from "../../../shared/registry/mcp.ts";

const FIRECRAWL_API_URL = "https://api.firecrawl.dev/v2";

class FirecrawlFailure extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

async function callFirecrawl(path, payload, env, fetchImpl) {
    if (!env.FIRECRAWL_API_KEY) {
        throw new FirecrawlFailure(500, "Firecrawl API key is not configured");
    }
    const response = await fetchImpl(`${FIRECRAWL_API_URL}${path}`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${env.FIRECRAWL_API_KEY}`,
        },
        body: JSON.stringify({ ...payload, origin: "pollinations" }),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.success === false) {
        throw new FirecrawlFailure(
            response.ok ||
                response.status >= 500 ||
                [401, 402, 403].includes(response.status)
                ? 502
                : response.status,
            body?.error || `Firecrawl returned HTTP ${response.status}`,
        );
    }
    return body;
}

function reportedCredits(credits) {
    if (!Number.isFinite(credits) || credits < 0) {
        throw new FirecrawlFailure(502, "Firecrawl response is missing usage");
    }
    return credits;
}

function formatSearchResults(results) {
    if (!Array.isArray(results) || results.length === 0) {
        return "No search results found.";
    }
    return results
        .map((result) => {
            const lines = [
                `Title: ${result.title || "Untitled"}`,
                `URL: ${result.url}`,
            ];
            if (result.description) lines.push(result.description);
            return lines.join("\n");
        })
        .join("\n\n---\n\n");
}

function textResult(text) {
    return { content: [{ type: "text", text }] };
}

async function runWithUsage(reportUsage, tool, run) {
    try {
        const { credits, result } = await run();
        reportUsage({
            cost: credits * FIRECRAWL_CREDIT_COST,
            tool,
            status: 200,
            adjustmentId: FIRECRAWL_CREDIT_RATE,
            adjustmentUnits: credits,
        });
        return result;
    } catch (error) {
        const failure =
            error instanceof FirecrawlFailure
                ? error
                : new FirecrawlFailure(502, "Firecrawl request failed");
        reportUsage({
            cost: 0,
            tool,
            status: failure.status,
            adjustmentId: FIRECRAWL_CREDIT_RATE,
            adjustmentUnits: 0,
            error: failure.message,
        });
        throw failure;
    }
}

function buildServer(env, fetchImpl, reportUsage) {
    const server = new McpServer(
        { name: "pollinations-firecrawl-mcp", version: "0.1.0" },
        {
            instructions:
                "Search the web with Firecrawl, then scrape a result as markdown when its description is not enough.",
            capabilities: { tools: {} },
        },
    );

    server.registerTool(
        "firecrawl_search",
        {
            description:
                "Search the web and return relevant pages with titles, URLs and descriptions.",
            inputSchema: z.object({
                query: z.string().min(1),
                limit: z.number().int().min(1).max(10).optional(),
            }),
        },
        (params) =>
            runWithUsage(reportUsage, "firecrawl_search", async () => {
                const body = await callFirecrawl(
                    "/search",
                    { query: params.query, limit: params.limit ?? 10 },
                    env,
                    fetchImpl,
                );
                return {
                    credits: reportedCredits(body.creditsUsed),
                    result: textResult(formatSearchResults(body.data?.web)),
                };
            }),
    );

    server.registerTool(
        "firecrawl_scrape",
        {
            description:
                "Read one known webpage as clean markdown, including pages that need JavaScript to render.",
            inputSchema: z.object({
                url: z.url({ protocol: /^https?$/ }),
                onlyMainContent: z.boolean().optional(),
                maxCharacters: z.number().int().positive().optional(),
            }),
        },
        (params) =>
            runWithUsage(reportUsage, "firecrawl_scrape", async () => {
                const body = await callFirecrawl(
                    "/scrape",
                    {
                        url: params.url,
                        formats: ["markdown"],
                        onlyMainContent: params.onlyMainContent ?? true,
                    },
                    env,
                    fetchImpl,
                );
                const { markdown, metadata } = body.data ?? {};
                return {
                    credits: reportedCredits(metadata?.creditsUsed),
                    result: textResult(
                        [
                            `# ${metadata?.title || "Untitled"}`,
                            `URL: ${metadata?.url || params.url}`,
                            "",
                            markdown?.slice(0, params.maxCharacters ?? 20000) ||
                                "No content found.",
                        ].join("\n"),
                    ),
                };
            }),
    );
    return server;
}

export function createWorker({ fetchImpl }) {
    return {
        async fetch(request, env) {
            if (new URL(request.url).pathname !== "/") {
                return new Response("Not found", { status: 404 });
            }
            const requestBody = await readMcpRequestBody(
                request,
                readRequestBody,
            );
            if (requestBody instanceof Response) return requestBody;

            let usage;
            const handler = createMcpHandler(
                () =>
                    buildServer(env, fetchImpl, (reportedUsage) => {
                        usage = reportedUsage;
                    }),
                { onerror: (error) => console.error(error) },
            );
            const response = await handler.fetch(request, requestBody);
            const body = await response.arrayBuffer();
            return withMcpUsageHeaders(new Response(body, response), usage);
        },
    };
}
