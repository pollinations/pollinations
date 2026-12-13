import type { AgentRunClaims } from "@shared/auth/agent-run-token.ts";
import { type AuthUser, extractApiKey } from "@shared/auth/api-key.ts";
import {
    isPrepaidKey,
    PREPAID_KEY_REFUSAL,
} from "@shared/auth/api-key-metadata.ts";
import { payerBucketToMeter } from "@shared/billing/balance.ts";
import { roundPollenLedgerAmount } from "@shared/billing/precision.ts";
import { handleBalanceDeduction } from "@shared/billing/track-helpers.ts";
import { releaseWalletHold } from "@shared/billing/wallet-holds.ts";
import { getErrorCode } from "@shared/error.ts";
import { sendToTinybird } from "@shared/events.ts";
import { MCP_MAX_BODY_BYTES } from "@shared/mcp-request.ts";
import {
    type McpUsageReceipt,
    parseMcpUsageHeaders,
} from "@shared/mcp-usage.ts";
import { getPublicOrigin } from "@shared/public-origin.ts";
import { limit } from "@shared/rate-limit.ts";
import {
    AGENT_MCP_SERVER_IDS,
    COMPOSIO_ROUTER_TOOLS,
    COMPOSIO_TOOL_CALL_COST,
    EXA_CONTENTS_PRICE_PER_PAGE,
    EXA_MAX_FETCH_URLS,
    getMcpPricingInfo,
    getMcpServerDefinition,
    MCP_SERVERS,
    MCP_USAGE_HEADERS,
    MCP_USER_GITHUB_HEADER,
    MCP_USER_ID_HEADER,
    type McpServerDefinition,
} from "@shared/registry/mcp.ts";
import { PublicPriceInfoSchema } from "@shared/registry/model-info.ts";
import {
    priceToEventParams,
    type TinybirdEvent,
    usageToEventParams,
} from "@shared/schemas/generation-event.ts";
import { drizzle } from "drizzle-orm/d1";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import type { Env } from "@/env.ts";
import { auth } from "@/middleware/auth.ts";
import { edgeRateLimit } from "@/middleware/rate-limit-edge.ts";
import { requestIdentity } from "@/middleware/track.ts";
import {
    requireAccountFunds,
    requiresPaidBalance,
} from "@/utils/generation-access.ts";
import type { WalletHold } from "@/utils/wallet-hold.ts";

function requestForMcp(
    request: Request,
    server: McpServerDefinition,
    user: AuthUser,
    agentRun: AgentRunClaims | undefined,
): Request {
    const headers = new Headers(request.headers);
    // Gen accepts the key as a Bearer token, X-API-Key or ?key=. Servers that
    // call Gen for the caller get it as a Bearer token; others get no key.
    const key = extractApiKey(request);
    headers.delete("authorization");
    headers.delete("x-api-key");
    if (server.forwardAuthorization === true && key) {
        headers.set("authorization", `Bearer ${key}`);
    }
    headers.delete("cookie");
    headers.delete(MCP_USER_ID_HEADER);
    headers.delete(MCP_USER_GITHUB_HEADER);
    if (server.userScoped) {
        // Each agent gets its own state on the account, apart from the
        // account owner's.
        headers.set(
            MCP_USER_ID_HEADER,
            agentRun ? `${user.id}:agent:${agentRun.agentModelId}` : user.id,
        );
        if (user.githubId && user.githubUsername) {
            headers.set(
                MCP_USER_GITHUB_HEADER,
                `${user.githubId}+${user.githubUsername}`,
            );
        }
    }
    for (const header of Object.values(MCP_USAGE_HEADERS)) {
        headers.delete(header);
    }
    const url = new URL(request.url);
    url.protocol = "https:";
    url.host = "mcp.internal";
    url.pathname = "/";
    url.searchParams.delete("key");
    return new Request(url, {
        method: request.method,
        headers,
        body:
            request.method === "GET" || request.method === "HEAD"
                ? undefined
                : request.body,
        redirect: "manual",
    });
}

function responseForCaller(response: Response): Response {
    const result = new Response(response.body, response);
    for (const header of Object.values(MCP_USAGE_HEADERS)) {
        result.headers.delete(header);
    }
    return result;
}

// What a call cost us: the receipt's measured cost, or the registry rate the
// receipt names times its units. The multiplier then turns it into a price.
function usageCost(
    server: Extract<McpServerDefinition, { billing: "usage_receipt" }>,
    usage: McpUsageReceipt,
): number {
    if (server.costFromReceipt) return usage.cost;
    const rate = server.pricing.rates.find(
        ({ id }) => id === usage.adjustmentId,
    );
    if (!rate) {
        throw new Error(
            `${server.id} reported unknown rate ${usage.adjustmentId}`,
        );
    }
    return rate.unitCost * usage.adjustmentUnits;
}

async function settleUsage(
    c: Context<Env>,
    server: Extract<McpServerDefinition, { billing: "usage_receipt" }>,
    usage: McpUsageReceipt,
    cost: number,
    startedAt: Date,
    hold?: WalletHold,
): Promise<void> {
    const user = c.var.auth.requireUser();
    const db = drizzle(c.env.DB);
    const price = cost * server.priceMultiplier;
    let deduction: Awaited<ReturnType<typeof handleBalanceDeduction>> | null =
        null;
    try {
        deduction = await handleBalanceDeduction({
            db: db as unknown as Parameters<
                typeof handleBalanceDeduction
            >[0]["db"],
            isBilledUsage: price > 0,
            totalPrice: price,
            userId: user.id,
            apiKeyId: c.var.auth.apiKey?.id,
            apiKeyPollenBalance: c.var.auth.apiKey?.pollenBalance,
            // Tool cost is known only after execution. Reconcile the final
            // receipt directly instead of inventing a maximum-cost preflight.
            apiKeyReservedAmount: 0,
            byopClientKeyId: c.var.auth.apiKey?.byopClientKeyId,
            modelPaidOnly: requiresPaidBalance(false, Boolean(hold)),
            questPollenOnly: c.var.auth.apiKey?.questPollenOnly,
            walletHoldId: hold?.id,
        });
    } catch {
        c.var.log.error("MCP billing deduction failed for {server}", {
            server: server.id,
        });
    }
    const endedAt = new Date();
    const event: TinybirdEvent = {
        id: crypto.randomUUID(),
        requestId: c.get("requestId"),
        requestPath: `/mcp/${server.id}`,
        startTime: startedAt,
        endTime: endedAt,
        responseTime: endedAt.getTime() - startedAt.getTime(),
        responseStatus: usage.status,
        environment: c.env.ENVIRONMENT,
        eventType: "mcp.call",
        ...requestIdentity(c.var.auth),
        ...(deduction?.payerBucket
            ? payerBucketToMeter(deduction.payerBucket)
            : {}),
        modelRequested: server.id,
        resolvedModelRequested: server.id,
        modelUsed: server.id,
        modelProviderUsed: server.provider,
        fallbackUsed: false,
        isFinal: true,
        isBilledUsage: price > 0,
        adjustmentCosts: { [usage.adjustmentId]: cost },
        adjustmentUnits: { [usage.adjustmentId]: usage.adjustmentUnits },
        ...priceToEventParams(),
        ...usageToEventParams(),
        totalCost: cost,
        totalPrice: deduction?.billedPrice ?? 0,
        devPrice: price,
        markupRate: deduction?.markup?.markupRate ?? 0,
        errorResponseCode:
            usage.status >= 400 ? String(usage.status) : undefined,
        // The receipt's tool name and error text can come from the caller.
        errorSource: usage.status >= 400 ? server.id : undefined,
        errorMessage:
            usage.status >= 400
                ? `MCP ${server.id} failed (${usage.status} ${getErrorCode(usage.status)})`
                : undefined,
    };
    if (event.errorSource && isRegisteredTool(server, usage.tool)) {
        event.errorSource += `.${usage.tool}`;
    }
    c.executionCtx.waitUntil(
        sendToTinybird(
            event,
            c.env.TINYBIRD_INGEST_URL,
            c.env.TINYBIRD_INGEST_TOKEN,
            c.var.log,
        ),
    );
}

// Tools that act on every item of one array argument: the hold covers each
// item, and a call with more than `max` items is refused before it runs.
const perItemToolCosts: Partial<
    Record<
        string,
        { tool: string; argument: string; max: number; unitCost: number }
    >
> = {
    composio: {
        tool: "COMPOSIO_MULTI_EXECUTE_TOOL",
        argument: "tools",
        max: 50,
        unitCost: COMPOSIO_TOOL_CALL_COST,
    },
    exa: {
        tool: "web_fetch_exa",
        argument: "urls",
        max: EXA_MAX_FETCH_URLS,
        unitCost: EXA_CONTENTS_PRICE_PER_PAGE,
    },
};

// Metered tools need no fixed-price entry. Never infer a name from a
// receipt's adjustment ID or trust a tool registered on a different server.
const meteredTools: Partial<Record<string, ReadonlySet<string>>> = {
    composio: COMPOSIO_ROUTER_TOOLS,
    computer: new Set(["bash", "javascript"]),
    ffmpeg: new Set(["runFfmpeg", "probeMedia"]),
    visuals: new Set(["renderChart", "renderDiagram", "renderTable"]),
};

function isRegisteredTool(server: McpServerDefinition, tool: string) {
    return (
        Object.hasOwn(server.toolCallCosts ?? {}, tool) ||
        perItemToolCosts[server.id]?.tool === tool ||
        meteredTools[server.id]?.has(tool)
    );
}

function mcpToolCallHoldPrice(
    server: Extract<McpServerDefinition, { billing: "usage_receipt" }>,
    params: { name?: unknown; arguments?: unknown } | undefined,
): number | undefined {
    const multiplier = server.priceMultiplier;
    if (multiplier === 0) return 0;
    const tool = params?.name;
    if (typeof tool !== "string") return undefined;
    const costs = server.toolCallCosts ?? {};
    if (Object.hasOwn(costs, tool)) {
        return roundPollenLedgerAmount(costs[tool] * multiplier);
    }
    const perItem = perItemToolCosts[server.id];
    if (perItem?.tool === tool) {
        const items = (
            params?.arguments as Record<string, unknown> | null | undefined
        )?.[perItem.argument];
        if (Array.isArray(items) && items.length > perItem.max) {
            throw new HTTPException(400, {
                message: `${tool} accepts at most ${perItem.max} ${perItem.argument}.`,
            });
        }
        const units = Array.isArray(items) ? Math.max(1, items.length) : 1;
        return roundPollenLedgerAmount(units * perItem.unitCost * multiplier);
    }
    return undefined;
}

const McpCatalogSchema = z.object({
    data: z.array(
        z.object({
            id: z.string(),
            name: z.string(),
            description: z.string(),
            alpha: z.boolean().optional(),
            agents: z
                .boolean()
                .describe(
                    "True if this server can be selected in a prompt agent's mcpServers list.",
                ),
            url: z.url(),
            pricing: z.object({
                description: z.string().optional(),
                rates: z.array(PublicPriceInfoSchema),
            }),
        }),
    ),
});

const limitMcpBody = bodyLimit({ maxSize: MCP_MAX_BODY_BYTES });

export const mcpRoutes = new Hono<Env>()
    .use("/mcp", edgeRateLimit)
    .use("/mcp/*", edgeRateLimit)
    .get(
        "/mcp",
        describeRoute({
            tags: ["MCP Servers"],
            security: [],
            summary: "List Hosted MCP Servers",
            responses: {
                200: {
                    description: "MCP servers with endpoint URLs and pricing",
                    content: {
                        "application/json": {
                            schema: resolver(McpCatalogSchema),
                        },
                    },
                },
            },
        }),
        (c) =>
            c.json({
                data: MCP_SERVERS.map((server) => ({
                    id: server.id,
                    name: server.name,
                    description: server.description,
                    alpha: server.alpha,
                    agents: AGENT_MCP_SERVER_IDS.includes(server.id),
                    url: `${getPublicOrigin(c)}/mcp/${server.id}`,
                    pricing: getMcpPricingInfo(server),
                })),
            }),
    )
    .use("/mcp/:serverId", auth())
    .post("/mcp/:serverId", async (c, next) => {
        c.var.auth.requireUser();
        return limitMcpBody(c, next);
    })
    .all("/mcp/:serverId", async (c) => {
        const user = c.var.auth.requireUser();
        // Prepaid keys share one holding account, which every MCP server
        // would act on for all buyers alike.
        if (isPrepaidKey(c.var.auth.apiKey)) {
            throw new HTTPException(403, { message: PREPAID_KEY_REFUSAL });
        }
        const message =
            c.req.method === "POST"
                ? await c.req.raw
                      .clone()
                      .json<{
                          method?: unknown;
                          params?: { name?: unknown; arguments?: unknown };
                      } | null>()
                      .catch(() => null)
                : null;
        if (Array.isArray(message)) {
            throw new HTTPException(400, {
                message: "MCP batch requests are not supported",
            });
        }
        const serverId = c.req.param("serverId");
        const server = getMcpServerDefinition(serverId);
        if (!server) {
            throw new HTTPException(404, { message: "MCP server not found" });
        }
        if (server.agents === false && c.var.auth.agentRun) {
            throw new HTTPException(403, {
                message: `Agents can't use ${server.name}`,
            });
        }
        // Code Mode runs a sandbox per call: an API key (not a session) and a
        // per-account limit, then a spendable balance like any paid call.
        if (server.id === "pollinations-code") {
            if (!c.var.auth.apiKey) {
                throw new HTTPException(401, {
                    message: "Pollinations API key required",
                });
            }
            if (message?.method === "tools/call") {
                await limit(
                    c,
                    "ACTION_RATE_LIMITER",
                    `code-mode:user:${user.id}`,
                    60,
                );
                await requireAccountFunds(c, 0);
            }
        }
        // A tool call reserves its fixed price (cost × multiplier) up front;
        // a cost known only from the receipt needs a positive paid balance.
        // Free servers and tools, initialization and discovery need nothing.
        let hold: WalletHold | undefined;
        if (
            server.billing === "usage_receipt" &&
            message?.method === "tools/call"
        ) {
            const tool = message.params?.name;
            const price = mcpToolCallHoldPrice(server, message.params);
            // Repo searches are free; this caps what one account can cost us.
            if (server.id === "repo" && tool === "search_code") {
                await limit(
                    c,
                    "REPO_SEARCH_RATE_LIMITER",
                    `user:${user.id}`,
                    60,
                );
            }
            if (price !== 0) hold = await requireAccountFunds(c, price);
        }
        const binding = c.env[server.binding] as Fetcher;

        const startedAt = new Date();
        const releaseHold = async () => {
            if (hold)
                await releaseWalletHold(drizzle(c.env.DB), user.id, hold.id);
        };
        const response = await binding
            .fetch(requestForMcp(c.req.raw, server, user, c.var.auth.agentRun))
            .catch(async (error) => {
                await releaseHold();
                throw error;
            });
        if (server.billing === "usage_receipt") {
            // A receipt Gen can't bill is the server's bug: fail the call
            // loudly and charge nothing, so the server gets fixed.
            let usage: McpUsageReceipt | undefined;
            let cost = 0;
            try {
                usage = parseMcpUsageHeaders(response.headers);
                if (usage) cost = usageCost(server, usage);
            } catch {
                await releaseHold();
                c.var.log.error("Invalid MCP usage receipt for {server}", {
                    server: server.id,
                });
                throw new HTTPException(502, {
                    message: `${server.name} returned an invalid usage receipt, so this call was not charged.`,
                });
            }
            if (usage) {
                try {
                    await settleUsage(c, server, usage, cost, startedAt, hold);
                } catch {
                    c.var.log.error("MCP billing failed for {server}", {
                        server: server.id,
                    });
                }
            }
        }
        // Whatever the receipt didn't charge goes back.
        await releaseHold();
        return responseForCaller(response);
    });
