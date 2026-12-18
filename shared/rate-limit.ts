import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { matchedRoutes, routePath } from "hono/route";
import {
    AGENT_RUN_TOKEN_PREFIX,
    verifyAgentRunToken,
} from "./auth/agent-run-token.ts";
import { extractApiKey } from "./auth/api-key.ts";
import {
    bytesToHex,
    getRealClientIp,
    hashIp,
    stripIPv4MappedPrefix,
} from "./client-ip.ts";
import { sampleWeight, writeRateLimitRefusal } from "./rate-limit-metrics.ts";

type RateLimitEnv = {
    Bindings: {
        EDGE_RATE_LIMITER?: RateLimit;
        EDGE_IP_RATE_LIMITER?: RateLimit;
        ACTION_RATE_LIMITER?: RateLimit;
        BETTER_AUTH_SECRET?: string;
    };
};

/**
 * Cloudflare-native limit that runs before auth, so one flooding key is
 * rejected without reaching D1. Counts per API key, hashed so no lookup is
 * needed. With `byIp`, requests without a key count per client IP instead,
 * and keyed requests also count per IP in `EDGE_IP_RATE_LIMITER`, so
 * rotating made-up keys from one IP cannot dodge the limit. Each Worker's
 * wrangler.toml sets its limits per 10 seconds, matching `Retry-After`.
 * Enter leaves `byIp` off because gen's internal calls arrive without a
 * client IP; it still counts every request that carries a client IP, keyed
 * or not, so public routes such as device codes, app lookup and sign-in
 * cannot be flooded into D1 with made-up keys. Cloudflare counts per
 * location, so this caps floods rather than enforcing an exact quota.
 *
 * A hosted agent's run token (`ag_`) is minted per run, so a genuine one
 * counts against its parent key: a bucket per run token would never fill.
 */
export function rateLimit({ byIp }: { byIp: boolean }) {
    return edgeLimit(byIp, "EDGE_RATE_LIMITER", 10);
}

/** Apply an independent burst limit to an expensive action before authentication. */
export function actionRateLimit(action: string) {
    return edgeLimit(false, "ACTION_RATE_LIMITER", 60, action);
}

// Every Worker's fetch to another zone arrives from this one address
// (developers.cloudflare.com/fundamentals/reference/http-headers). Cloudflare
// sets CF-Worker to the calling Worker's domain and Workers cannot change it,
// so each Worker owner gets its own IP bucket instead of sharing one.
const WORKERS_EGRESS_IP = "2a06:98c0:3600::103";

function ipBucket(c: Context) {
    const ip = getRealClientIp(c);
    const worker = c.req.header("cf-worker");
    return ip === WORKERS_EGRESS_IP && worker ? `worker:${worker}` : ip;
}

function edgeLimit(
    byIp: boolean,
    binding: "EDGE_RATE_LIMITER" | "ACTION_RATE_LIMITER",
    period: number,
    action?: string,
) {
    return createMiddleware<RateLimitEnv>(async (c, next) => {
        const prefix = action ? `${action}:` : "";
        const apiKey = extractApiKey(c.req.raw);
        const ip = `${prefix}ip:${ipBucket(c)}`;
        if (apiKey) {
            const key = await rateLimitKey(apiKey, c.env.BETTER_AUTH_SECRET);
            await limit(c, binding, `${prefix}${key}`, period);
            if (byIp) await limit(c, "EDGE_IP_RATE_LIMITER", ip);
        } else if (byIp) {
            await limit(c, binding, ip, period);
        }
        if (!byIp && c.req.header("cf-connecting-ip")) {
            await limit(c, binding, ip, period);
        }
        await next();
    });
}

/** A genuine run token's parent key; any other key, forged tokens included, as itself. */
async function rateLimitKey(apiKey: string, secret: string | undefined) {
    if (secret && apiKey.startsWith(AGENT_RUN_TOKEN_PREFIX)) {
        const run = await verifyAgentRunToken(apiKey, secret).catch(() => null);
        if (run) return `agent-run:${run.parentApiKeyId}`;
    }
    return `key:${await hashRateLimitKey(apiKey)}`;
}

export async function hashRateLimitKey(value: string) {
    return bytesToHex(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    );
}

export function recordRateLimitRefusal(
    c: Context,
    limiter: string,
    route?: string,
) {
    if (c.env?.REFUSAL_METRICS) {
        writeRateLimitRefusal(
            c.env,
            c.req.raw,
            route ?? routePath(c, -1),
            limiter,
        );
    }
}

/** A 429 once `key` is over `limiter`; `retryAfter` is its period in seconds. */
export async function limit<E extends { Bindings: object }>(
    c: Context<E>,
    binding: keyof E["Bindings"] & `${string}_RATE_LIMITER`,
    key: string,
    retryAfter = 10,
    route?: string,
) {
    const limiter = c.env[binding] as RateLimit | undefined;
    if (limiter && !(await limiter.limit({ key })).success) {
        recordRateLimitRefusal(c, binding, route);
        c.header("Retry-After", String(retryAfter));
        throw new HTTPException(429, {
            message: "Too many requests. Please slow down.",
        });
    }
}

// A limiter can refuse an attempt that ultimately succeeds. Count the final
// response separately, with zero weight in existing limiter totals.
export const recordDenial = createMiddleware<{
    Bindings: {
        REFUSAL_METRICS?: AnalyticsEngineDataset;
        REFUSAL_SERVICE?: string;
        BETTER_AUTH_SECRET: string;
    };
    Variables: { requestId: string };
}>(async (c, next) => {
    await next();
    const status = c.res.status;
    if (status !== 401 && status !== 403 && status !== 429) return;
    const { REFUSAL_METRICS, REFUSAL_SERVICE, BETTER_AUTH_SECRET } = c.env;
    if (!REFUSAL_METRICS || !REFUSAL_SERVICE) return;
    const label = `response:${status}`;
    const weight = sampleWeight(label);
    if (!weight) return;
    try {
        const ip = c.req.header("cf-connecting-ip");
        const ipHash =
            ip && BETTER_AUTH_SECRET
                ? await hashIp(stripIPv4MappedPrefix(ip), BETTER_AUTH_SECRET)
                : undefined;
        // Gen's proxy catch-all can follow the actual endpoint.
        const route = matchedRoutes(c).findLast(
            ({ path }) => path !== "/*" && path !== "*",
        );
        const colo = c.req.raw.cf?.colo;
        REFUSAL_METRICS.writeDataPoint({
            indexes: [`${REFUSAL_SERVICE}:${label}`],
            blobs: [
                REFUSAL_SERVICE,
                route?.path ?? "/*",
                label,
                typeof colo === "string" ? colo : "unknown",
                c.var.requestId,
                ipHash ?? "",
            ],
            doubles: [0, status, weight],
        });
    } catch {
        // A telemetry failure must never replace a denial.
    }
});
