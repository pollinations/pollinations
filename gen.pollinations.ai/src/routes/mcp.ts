import type { AgentRunClaims } from "@shared/auth/agent-run-token.ts";
import { type AuthUser, extractApiKey } from "@shared/auth/api-key.ts";
import { canGrantKeysByLink } from "@shared/auth/authorize-config.ts";
import { payerBucketToMeter } from "@shared/billing/balance.ts";
import { roundPollenLedgerAmount } from "@shared/billing/precision.ts";
import { handleBalanceDeduction } from "@shared/billing/track-helpers.ts";
import { releaseWalletHold } from "@shared/billing/wallet-holds.ts";
import { isOwnAgentRun } from "@shared/community-endpoints.ts";
import { myMcpServer } from "@shared/db/my-mcp-servers.ts";
import { sendToTinybird } from "@shared/events.ts";
import { MCP_MAX_BODY_BYTES } from "@shared/mcp-request.ts";
import {
    type McpUsageReceipt,
    parseMcpUsageHeaders,
} from "@shared/mcp-usage.ts";
import { fetchMyMcp } from "@shared/my-mcp.ts";
import { getPublicOrigin } from "@shared/public-origin.ts";
import { limit } from "@shared/rate-limit.ts";
import {
    COMPOSIO_TOOL_CALL_COST,
    getMcpPricingInfo,
    getMcpServerDefinition,
    MCP_SERVERS,
    MCP_USAGE_HEADERS,
    MCP_USER_GITHUB_HEADER,
    MCP_USER_ID_HEADER,
    type McpServerDefinition,
    MY_MCP_TOOL_CALL,
} from "@shared/registry/mcp.ts";
import {
    priceToEventParams,
    type TinybirdEvent,
    usageToEventParams,
} from "@shared/schemas/generation-event.ts";
import { decryptSecret } from "@shared/secret-encryption.ts";
import { and, eq } from "drizzle-orm";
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
    server: { id: string; provider: string },
    usage: McpUsageReceipt,
    { cost, price }: { cost: number; price: number },
    startedAt: Date,
    hold?: WalletHold,
): Promise<void> {
    const user = c.var.auth.requireUser();
    const db = drizzle(c.env.DB);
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
    } catch (error) {
        c.var.log.error(
            "MCP billing deduction failed after response; continuing tracking: {error}",
            {
                error: error instanceof Error ? error.message : String(error),
            },
        );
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
        errorSource:
            usage.status >= 400 ? `${server.id}.${usage.tool}` : undefined,
        errorMessage: usage.status >= 400 ? usage.error : undefined,
    };
    c.executionCtx.waitUntil(
        sendToTinybird(
            event,
            c.env.TINYBIRD_INGEST_URL,
            c.env.TINYBIRD_INGEST_TOKEN,
            c.var.log,
        ),
    );
}

const COMPOSIO_MAX_MULTI_EXECUTE_TOOLS = 50;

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
    if (server.id === "composio" && tool === "COMPOSIO_MULTI_EXECUTE_TOOL") {
        const args = params?.arguments;
        const tools =
            args && typeof args === "object" && "tools" in args
                ? args.tools
                : undefined;
        if (
            Array.isArray(tools) &&
            tools.length > COMPOSIO_MAX_MULTI_EXECUTE_TOOLS
        ) {
            throw new HTTPException(400, {
                message: `COMPOSIO_MULTI_EXECUTE_TOOL accepts at most ${COMPOSIO_MAX_MULTI_EXECUTE_TOOLS} tools.`,
            });
        }
        const units = Array.isArray(tools) ? Math.max(1, tools.length) : 1;
        return roundPollenLedgerAmount(
            units * COMPOSIO_TOOL_CALL_COST * multiplier,
        );
    }
    return undefined;
}

type McpMessage = {
    method?: unknown;
    params?: { name?: unknown; arguments?: unknown };
} | null;

// MCP request and response headers that pass between the caller and a saved
// server; everything else, including the caller's key, stays behind.
const MY_MCP_REQUEST_HEADERS = [
    "accept",
    "content-type",
    "last-event-id",
    "mcp-protocol-version",
    "mcp-session-id",
];
const MY_MCP_RESPONSE_HEADERS = [
    "content-type",
    "mcp-protocol-version",
    "mcp-session-id",
];

function pickHeaders(source: Headers, names: string[]): Headers {
    const headers = new Headers();
    for (const name of names) {
        const value = source.get(name);
        if (value) headers.set(name, value);
    }
    return headers;
}

/**
 * Forward to a server the caller saved on their account. Only the owner's own
 * keys and agents reach it: an agent run on someone else's agent is refused,
 * because the agent's author would choose what runs against the caller's
 * server.
 */
async function forwardMyMcp(
    c: Context<Env>,
    name: string,
    message: McpMessage,
) {
    const user = c.var.auth.requireUser();
    if (!isOwnAgentRun(user.githubUsername, c.var.auth.agentRun)) {
        throw new HTTPException(403, {
            message: "Only your own agents can use your MCP servers",
        });
    }
    // A key an app got through sign-in acts for that app, not for you.
    const apiKey = c.var.auth.apiKey;
    if (
        apiKey?.byopClientKeyId ||
        !canGrantKeysByLink(apiKey?.metadata?.redirectOrigin)
    ) {
        throw new HTTPException(403, {
            message: "Keys given to apps can't use your MCP servers",
        });
    }
    if (c.req.method !== "POST") {
        throw new HTTPException(405, {
            message: "Saved MCP servers accept POST only",
        });
    }
    // Gen bills by the parsed message, so the server must get that message.
    if (!message) {
        throw new HTTPException(400, { message: "Invalid MCP message" });
    }
    const [server] = await drizzle(c.env.DB)
        .select()
        .from(myMcpServer)
        .where(and(eq(myMcpServer.userId, user.id), eq(myMcpServer.name, name)))
        .limit(1);
    if (!server) {
        throw new HTTPException(404, {
            message: `MCP server my/${name} not found`,
        });
    }
    const headers = pickHeaders(c.req.raw.headers, MY_MCP_REQUEST_HEADERS);
    if (server.headerName && server.headerValueCiphertext) {
        headers.set(
            server.headerName,
            await decryptSecret(
                server.headerValueCiphertext,
                c.env.BETTER_AUTH_SECRET,
            ),
        );
    }
    const isToolCall = message.method === "tools/call";
    const hold = isToolCall
        ? await requireAccountFunds(c, MY_MCP_TOOL_CALL.price)
        : undefined;
    const releaseHold = async () => {
        if (hold) await releaseWalletHold(drizzle(c.env.DB), user.id, hold.id);
    };
    const startedAt = new Date();
    let upstream: Response;
    try {
        upstream = await fetchMyMcp(
            server.url,
            headers,
            await c.req.text(),
            c.req.raw.signal,
        );
    } catch (error) {
        await releaseHold();
        throw new HTTPException(502, {
            message: `MCP server my/${name} failed: ${error instanceof Error ? error.message : String(error)}`,
        });
    }
    // A call the server answered is billed; its own errors are its owner's.
    if (isToolCall && upstream.ok) {
        try {
            await settleUsage(
                c,
                { id: "my", provider: "user" },
                {
                    cost: MY_MCP_TOOL_CALL.cost,
                    tool: String(message.params?.name),
                    status: upstream.status,
                    adjustmentId: MY_MCP_TOOL_CALL.rate,
                    adjustmentUnits: 1,
                },
                { cost: MY_MCP_TOOL_CALL.cost, price: MY_MCP_TOOL_CALL.price },
                startedAt,
                hold,
            );
        } catch (error) {
            c.var.log.error("MCP billing failed: {error}", {
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }
    await releaseHold();
    return new Response(upstream.body, {
        status: upstream.status,
        headers: pickHeaders(upstream.headers, MY_MCP_RESPONSE_HEADERS),
    });
}

const bodyLimitedMcpServers = new Set([
    "ask-jev",
    "composio",
    "computer",
    "exa",
    "ffmpeg",
    "pollinations",
    "pollinations-code",
    "visuals",
]);
const limitMcpBody = bodyLimit({ maxSize: MCP_MAX_BODY_BYTES });

export const mcpRoutes = new Hono<Env>()
    .use("/mcp", edgeRateLimit)
    .use("/mcp/*", edgeRateLimit)
    .get("/mcp", (c) =>
        c.json({
            data: MCP_SERVERS.map((server) => ({
                id: server.id,
                name: server.name,
                description: server.description,
                alpha: server.alpha,
                url: `${getPublicOrigin(c)}/mcp/${server.id}`,
                pricing: getMcpPricingInfo(server),
            })),
        }),
    )
    .use("/mcp/my/:name", auth())
    .post("/mcp/my/:name", async (c, next) => {
        c.var.auth.requireUser();
        return limitMcpBody(c, next);
    })
    .all("/mcp/my/:name", (c) => handleMcp(c, `my/${c.req.param("name")}`))
    .use("/mcp/:serverId", auth())
    .post("/mcp/:serverId", async (c, next) => {
        const serverId = c.req.param("serverId");
        if (!bodyLimitedMcpServers.has(serverId) && !serverId.startsWith("my/"))
            return next();
        c.var.auth.requireUser();
        return limitMcpBody(c, next);
    })
    .all("/mcp/:serverId", (c) => handleMcp(c, c.req.param("serverId")));

async function handleMcp(c: Context<Env>, serverId: string) {
    const user = c.var.auth.requireUser();
    const message =
        c.req.method === "POST"
            ? await c.req.raw
                  .clone()
                  .json<McpMessage>()
                  .catch(() => null)
            : null;
    if (Array.isArray(message)) {
        throw new HTTPException(400, {
            message: "MCP batch requests are not supported",
        });
    }
    // Code agents encode the slash, so my/<name> also arrives here.
    if (serverId.startsWith("my/")) {
        return forwardMyMcp(c, serverId.slice(3), message);
    }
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
            await limit(c, "REPO_SEARCH_RATE_LIMITER", `user:${user.id}`, 60);
        }
        if (price !== 0) hold = await requireAccountFunds(c, price);
    }
    const binding = c.env[server.binding] as Fetcher;

    const startedAt = new Date();
    const releaseHold = async () => {
        if (hold) await releaseWalletHold(drizzle(c.env.DB), user.id, hold.id);
    };
    const response = await binding
        .fetch(requestForMcp(c.req.raw, server, user, c.var.auth.agentRun))
        .catch(async (error) => {
            await releaseHold();
            throw error;
        });
    if (server.billing === "usage_receipt") {
        const usage = parseMcpUsageHeaders(response.headers);
        if (usage) {
            try {
                const cost = usageCost(server, usage);
                await settleUsage(
                    c,
                    server,
                    usage,
                    { cost, price: cost * server.priceMultiplier },
                    startedAt,
                    hold,
                );
            } catch (error) {
                c.var.log.error("MCP billing failed: {error}", {
                    error:
                        error instanceof Error ? error.message : String(error),
                });
            }
        }
    }
    // Whatever the receipt didn't charge goes back.
    await releaseHold();
    return responseForCaller(response);
}
