import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import {
    type AgentRunClaims,
    verifyAgentRunToken,
} from "./auth/agent-run-token.ts";
import { extractApiKey } from "./auth/api-key.ts";
import { bytesToHex, getRealClientIp } from "./client-ip.ts";

type RateLimitEnv = {
    Bindings: {
        EDGE_RATE_LIMITER?: RateLimit;
        EDGE_IP_RATE_LIMITER?: RateLimit;
        BETTER_AUTH_SECRET?: string;
    };
};

/**
 * The claims of a hosted agent's `ag_` run token, or null. The signature is
 * verified with the same secret auth uses, so only a genuine run token is
 * attributed to a parent key; a forged `ag_` bearer is limited like any other
 * junk key below.
 */
async function agentRunClaims(
    apiKey: string,
    secret: string | undefined,
): Promise<AgentRunClaims | null> {
    if (!secret || !apiKey.startsWith("ag_")) return null;
    try {
        return await verifyAgentRunToken(apiKey, secret);
    } catch {
        return null;
    }
}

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
 * A hosted agent's run token (`ag_`) is minted per run, and the run's model
 * and MCP hops are gen → gen self-fetches that bill to the parent key. They
 * therefore count against the parent key here too — a fresh bucket per run
 * token would never trip — and against the client IP the token was minted
 * for, since the self-fetch itself arrives from the shared Workers egress IP
 * that every tenant's inner hops share. Tokens minted before the claim
 * existed carry no IP and skip that bucket; they expire within 30 minutes.
 */
export function rateLimit({ byIp }: { byIp: boolean }) {
    return createMiddleware<RateLimitEnv>(async (c, next) => {
        const apiKey = extractApiKey(c.req.raw);
        const ip = `ip:${getRealClientIp(c)}`;
        if (apiKey) {
            const run = await agentRunClaims(apiKey, c.env.BETTER_AUTH_SECRET);
            if (run) {
                await limit(
                    c,
                    c.env.EDGE_RATE_LIMITER,
                    `agent-run:${run.parentApiKeyId}`,
                );
                if (byIp && run.callerIp) {
                    await limit(
                        c,
                        c.env.EDGE_IP_RATE_LIMITER,
                        `ip:${run.callerIp}`,
                    );
                }
            } else {
                const digest = await crypto.subtle.digest(
                    "SHA-256",
                    new TextEncoder().encode(apiKey),
                );
                await limit(
                    c,
                    c.env.EDGE_RATE_LIMITER,
                    `key:${bytesToHex(digest)}`,
                );
                if (byIp) await limit(c, c.env.EDGE_IP_RATE_LIMITER, ip);
            }
        } else if (byIp) {
            await limit(c, c.env.EDGE_RATE_LIMITER, ip);
        }
        if (!byIp && c.req.header("cf-connecting-ip")) {
            await limit(c, c.env.EDGE_RATE_LIMITER, ip);
        }
        await next();
    });
}

/** A 429 once `key` is over `limiter`; `retryAfter` is its period in seconds. */
export async function limit(
    c: Context,
    limiter: RateLimit | undefined,
    key: string,
    retryAfter = 10,
) {
    if (limiter && !(await limiter.limit({ key })).success) {
        c.header("Retry-After", String(retryAfter));
        throw new HTTPException(429, {
            message: "Too many requests. Please slow down.",
        });
    }
}
