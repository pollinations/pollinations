import { type AuthUser, extractApiKey } from "@shared/auth/api-key.ts";
import {
    isPrepaidKey,
    PREPAID_KEY_REFUSAL,
} from "@shared/auth/api-key-metadata.ts";
import { payerBucketToMeter } from "@shared/billing/balance.ts";
import { roundPollenLedgerAmount } from "@shared/billing/precision.ts";
import {
    handleBalanceDeduction,
    paidBalanceBeforeCharge,
} from "@shared/billing/track-helpers.ts";
import { getErrorCode } from "@shared/error.ts";
import { sendToTinybird } from "@shared/events.ts";
import {
    COMPOSIO_FIXED_TOOLS,
    COMPUTER_FIXED_TOOLS,
} from "@shared/mcp-fixed-tools.ts";
import { MCP_MAX_BODY_BYTES } from "@shared/mcp-request.ts";
import {
    type McpUsageReceipt,
    parseMcpUsageHeaders,
} from "@shared/mcp-usage.ts";
import { getPublicOrigin } from "@shared/public-origin.ts";
import { limit } from "@shared/rate-limit.ts";
import {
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
    mcpUserId,
} from "@shared/registry/mcp.ts";
import {
    priceToEventParams,
    type TinybirdEvent,
    usageToEventParams,
} from "@shared/schemas/generation-event.ts";
import { drizzle } from "drizzle-orm/d1";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import type { Env } from "@/env.ts";
import { auth } from "@/middleware/auth.ts";
import { edgeRateLimit } from "@/middleware/rate-limit-edge.ts";
import { requestIdentity } from "@/middleware/track.ts";
import {
    requireAccountFunds,
    requiresPaidBalance,
} from "@/utils/generation-access.ts";
import {
    releaseFunds,
    settleAfterDisconnect,
    type WalletHold,
} from "../utils/wallet-hold.ts";

function requestForMcp(
    request: Request,
    server: McpServerDefinition,
    user: AuthUser,
    mcpUser: string,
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
        headers.set(MCP_USER_ID_HEADER, mcpUser);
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
    const paidBefore = deduction ? paidBalanceBeforeCharge(deduction) : null;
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
        ...(paidBefore != null && {
            balances: { "v1:meter:pack": paidBefore },
        }),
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

const limitMcpBody = bodyLimit({ maxSize: MCP_MAX_BODY_BYTES });

const MCP_TOOL_LIST_TIMEOUT_MS = 3_000;
const MCP_TOOL_LIST_TTL_MS = 60 * 60 * 1000;

type ListedMcpTool = {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
};

// A service binding object is the same for the life of the Worker isolate, so
// a successful list is reused without leaking across test environments.
const toolListCache = new WeakMap<
    object,
    { expiresAt: number; tools: ListedMcpTool[] }
>();

function fixedMcpTools(serverId: string): ListedMcpTool[] | undefined {
    if (serverId === "composio") return [...COMPOSIO_FIXED_TOOLS];
    if (serverId === "computer") return [...COMPUTER_FIXED_TOOLS];
    return undefined;
}

function parseMcpTools(payload: unknown): ListedMcpTool[] | undefined {
    if (!payload || typeof payload !== "object") return undefined;
    const result = (payload as { result?: unknown }).result;
    if (!result || typeof result !== "object") return undefined;
    const rawTools = (result as { tools?: unknown }).tools;
    if (!Array.isArray(rawTools) || rawTools.length === 0) return undefined;
    const tools: ListedMcpTool[] = [];
    for (const rawTool of rawTools) {
        if (!rawTool || typeof rawTool !== "object") return undefined;
        const name = (rawTool as { name?: unknown }).name;
        const description = (rawTool as { description?: unknown }).description;
        const inputSchema = (rawTool as { inputSchema?: unknown }).inputSchema;
        if (typeof name !== "string" || name.length === 0) return undefined;
        if (
            !inputSchema ||
            typeof inputSchema !== "object" ||
            Array.isArray(inputSchema)
        ) {
            return undefined;
        }
        tools.push({
            name,
            description: typeof description === "string" ? description : "",
            inputSchema: inputSchema as Record<string, unknown>,
        });
    }
    return tools;
}

function parseMcpEventStream(text: string): unknown[] {
    const messages: unknown[] = [];
    const data: string[] = [];
    for (const line of text.split(/\r?\n/)) {
        if (line.startsWith("data:")) {
            data.push(line.slice(5).trimStart());
        } else if (line.length === 0 && data.length > 0) {
            const value = data.join("\n");
            data.length = 0;
            try {
                messages.push(JSON.parse(value));
            } catch {
                // Ignore an event that is not a JSON-RPC payload.
            }
        }
    }
    if (data.length > 0) {
        try {
            messages.push(JSON.parse(data.join("\n")));
        } catch {
            // Ignore an event that is not a JSON-RPC payload.
        }
    }
    return messages;
}

async function listServerTools(
    env: Env["Bindings"],
    server: McpServerDefinition,
): Promise<ListedMcpTool[] | undefined> {
    const binding = env[server.binding] as Fetcher | undefined;
    if (!binding) return fixedMcpTools(server.id);
    const cached = toolListCache.get(binding);
    if (cached && cached.expiresAt > Date.now()) return cached.tools;
    try {
        const request = new Request("https://mcp.internal/", {
            method: "POST",
            headers: {
                accept: "application/json, text/event-stream",
                "content-type": "application/json",
            },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/list",
            }),
        });
        const response = await binding.fetch(request, {
            signal: AbortSignal.timeout(MCP_TOOL_LIST_TIMEOUT_MS),
        });
        if (!response.ok) return fixedMcpTools(server.id);
        const text = await response.text();
        const contentType = response.headers.get("content-type") ?? "";
        const payloads = contentType.includes("text/event-stream")
            ? parseMcpEventStream(text)
            : (() => {
                  try {
                      return [JSON.parse(text) as unknown];
                  } catch {
                      return [];
                  }
              })();
        let tools: ListedMcpTool[] | undefined;
        for (const payload of payloads) {
            tools = parseMcpTools(payload);
            if (tools) break;
        }
        if (tools) {
            toolListCache.set(binding, {
                expiresAt: Date.now() + MCP_TOOL_LIST_TTL_MS,
                tools,
            });
            return tools;
        }
    } catch {
        // A refusal, a timeout or malformed upstream list leaves this server
        // without tools; its fixed definitions (if any) still apply.
    }
    return fixedMcpTools(server.id);
}

export const mcpRoutes = new Hono<Env>()
    .use("/mcp", edgeRateLimit)
    .use("/mcp/*", edgeRateLimit)
    .get("/mcp", async (c) => {
        const servers = await Promise.all(
            MCP_SERVERS.map(async (server) => ({
                server,
                tools: await listServerTools(c.env, server),
            })),
        );
        const complete = servers.every(({ tools }) => tools !== undefined);
        return c.json(
            {
                data: servers.map(({ server, tools }) => ({
                    id: server.id,
                    name: server.name,
                    description: server.description,
                    alpha: server.alpha,
                    url: `${getPublicOrigin(c)}/mcp/${server.id}`,
                    pricing: getMcpPricingInfo(server),
                    ...(tools ? { tools } : {}),
                })),
            },
            200,
            {
                "Cache-Control": complete ? "public, max-age=300" : "no-store",
            },
        );
    })
    .use("/mcp/:serverId", auth())
    // The cap must cover every method that can carry a body, not only POST:
    // the proxy handler below forwards request.body for PUT/PATCH/DELETE too
    // (requestForMcp drops bodies only for GET/HEAD), so a .post-only cap
    // left non-POST requests unbounded. bodyLimit is a no-op for bodyless
    // GET/HEAD, so mounting it here is safe for every method.
    .use("/mcp/:serverId", async (c, next) => {
        c.var.auth.requireUser();
        return limitMcpBody(c, next);
    })
    .all("/mcp/:serverId", settleAfterDisconnect, async (c) => {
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
        // A tool call reserves its fixed price (cost × multiplier) up front,
        // from the wallet and the key's budget; a cost known only from the
        // receipt reserves an unsized hold. Free servers and tools,
        // initialization and discovery need nothing.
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
            // Each FFmpeg call starts its own container from a pool of 100,
            // so one account may not keep the whole pool busy.
            if (server.id === "ffmpeg") {
                await limit(c, "FFMPEG_RATE_LIMITER", `user:${user.id}`, 60);
            }
            if (price !== 0) hold = await requireAccountFunds(c, price);
        }
        const binding = c.env[server.binding] as Fetcher;

        const startedAt = new Date();
        // Whatever the receipt didn't charge goes back, however the call ends.
        try {
            const mcpUser = mcpUserId(
                user.id,
                c.var.auth.apiKey,
                c.var.auth.agentRun?.managedAgentId,
            );
            const response = await binding.fetch(
                requestForMcp(c.req.raw, server, user, mcpUser),
            );
            if (server.billing === "usage_receipt") {
                // A receipt Gen can't bill is the server's bug: fail the call
                // loudly and charge nothing, so the server gets fixed.
                let usage: McpUsageReceipt | undefined;
                let cost = 0;
                try {
                    usage = parseMcpUsageHeaders(response.headers);
                    if (usage) cost = usageCost(server, usage);
                } catch {
                    c.var.log.error("Invalid MCP usage receipt for {server}", {
                        server: server.id,
                    });
                    throw new HTTPException(502, {
                        message: `${server.name} returned an invalid usage receipt, so this call was not charged.`,
                    });
                }
                if (usage) {
                    try {
                        await settleUsage(
                            c,
                            server,
                            usage,
                            cost,
                            startedAt,
                            hold,
                        );
                    } catch {
                        c.var.log.error("MCP billing failed for {server}", {
                            server: server.id,
                        });
                    }
                }
            }
            return responseForCaller(response);
        } finally {
            await releaseFunds(c, hold);
        }
    });
