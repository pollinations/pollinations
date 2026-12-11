import type { AgentRunClaims } from "@shared/auth/agent-run-token.ts";
import {
    type AuthenticatedApiKey,
    type AuthUser,
    assertNotBanned,
    assertStagingAccess,
    authenticateApiKeyRequest,
    BannedAccountError,
    extractApiKey,
    StagingAccessDeniedError,
} from "@shared/auth/api-key.ts";
import {
    SESSION_TOKEN_PREFIX,
    verifySessionToken,
} from "@shared/auth/session-token.ts";
import { AUTHENTICATION_REQUIRED_MESSAGE } from "@shared/http/fix-link.ts";
import { limit, recordRateLimitRefusal } from "@shared/rate-limit.ts";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";
import type { Session, User } from "../auth.ts";
import { createAuth } from "../auth.ts";
import type { Env } from "../env.ts";
import type { LoggerVariables } from "./logger.ts";

// Only bearer authentication loads the full D1 user row.
type RequestUser = User &
    Partial<Pick<AuthUser, "tierBalance" | "packBalance">>;

export type AuthVariables = {
    auth: {
        client: ReturnType<typeof createAuth>;
        user?: RequestUser;
        session?: Session;
        apiKey?: AuthenticatedApiKey;
        rawApiKey?: string;
        agentRun?: AgentRunClaims;
        requireAuthorization: (options?: { message?: string }) => Promise<void>;
        requireUser: () => RequestUser;
    };
    /** Set by `sessionTokenRateLimit`, so the account is counted once. */
    accountLimitChecked?: boolean;
};

export type AuthEnv = {
    Bindings: CloudflareBindings;
    Variables: LoggerVariables & AuthVariables;
};

export type AuthOptions = {
    allowSessionCookie: boolean;
    allowApiKey: boolean;
    /**
     * Requests that may reuse a key lookup from the last 10 seconds. Only
     * reads qualify: a revoked key must fail anything that writes at once.
     */
    rememberValidKey?: (c: Context) => boolean;
};

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * The browser attaches Enter's session cookie to requests that any other page
 * sends, and pages on other pollinations.ai hosts count as the same site, so
 * SameSite=Lax does not stop them. Only Enter's own pages may change anything
 * with the cookie. Browsers without Sec-Fetch-Site still send Origin.
 */
function sentByAnotherOrigin(request: Request): boolean {
    if (SAFE_METHODS.has(request.method)) return false;
    const site = request.headers.get("sec-fetch-site");
    if (site) return site !== "same-origin" && site !== "none";
    const origin = request.headers.get("origin");
    return origin !== null && origin !== new URL(request.url).origin;
}

interface AuthResult {
    user?: RequestUser;
    session?: Session;
    apiKey?: AuthenticatedApiKey;
    rawApiKey?: string;
    agentRun?: AgentRunClaims;
}

export const auth = (options: AuthOptions) =>
    createMiddleware<AuthEnv>(async (c, next) => {
        const client = createAuth(c.env);

        const authenticateSession = async (): Promise<AuthResult | null> => {
            if (!options.allowSessionCookie) return null;
            if (sentByAnotherOrigin(c.req.raw)) return null;
            const result = await client.api.getSession({
                headers: c.req.raw.headers,
            });
            if (!result?.user) return null;

            try {
                assertNotBanned(result.user);
                assertStagingAccess(c.env, result.user);
            } catch (error) {
                if (
                    error instanceof BannedAccountError ||
                    error instanceof StagingAccessDeniedError
                ) {
                    throw new HTTPException(403, { message: error.message });
                }
                throw error;
            }

            return {
                user: result?.user,
                session: result?.session,
            };
        };

        const authenticateApiKey = async (): Promise<AuthResult | null> => {
            if (!options.allowApiKey) return null;
            try {
                const result = await authenticateApiKeyRequest({
                    rememberValid: options.rememberValidKey?.(c),
                    onKeyGuessingBlock: () =>
                        recordRateLimitRefusal(c, "INVALID_KEY_RATE_LIMITER"),
                    // Shadow labels stay out of the refusal totals.
                    onKeyLookupOverBudget: (outcome) =>
                        recordRateLimitRefusal(
                            c,
                            `shadow:KEY_LOOKUP_BUDGET:${outcome}`,
                        ),
                    request: c.req.raw,
                    env: c.env,
                    ctx: c.executionCtx,
                });
                if (!result) return null;
                return {
                    user: result.user as User,
                    apiKey: result.apiKey,
                    rawApiKey: result.rawApiKey,
                    agentRun: result.agentRun,
                };
            } catch (error) {
                if (
                    error instanceof BannedAccountError ||
                    error instanceof StagingAccessDeniedError
                ) {
                    throw new HTTPException(403, { message: error.message });
                }
                throw error;
            }
        };

        // Try session authentication first, then API key
        let authResult = await authenticateSession();
        if (!authResult) {
            authResult = await authenticateApiKey();
        }
        const { user, session, apiKey, rawApiKey, agentRun } = authResult || {};

        const requireAuthorization = async (options?: {
            message?: string;
        }): Promise<void> => {
            if (!user) {
                throw new HTTPException(401, {
                    message:
                        options?.message ?? AUTHENTICATION_REQUIRED_MESSAGE,
                });
            }
        };

        const requireUser = (): RequestUser => {
            if (!user) {
                throw new HTTPException(401, {
                    message: AUTHENTICATION_REQUIRED_MESSAGE,
                });
            }
            return user;
        };

        c.set("auth", {
            client,
            user,
            session,
            apiKey,
            rawApiKey,
            agentRun,
            requireAuthorization,
            requireUser,
        });

        await next();
    });

async function limitAccount(c: Context<Env & AuthEnv>, userId: string) {
    try {
        await limit(c, "ACCOUNT_RATE_LIMITER", userId, 60);
    } catch (error) {
        if (error instanceof HTTPException && error.status === 429) {
            c.var.log.info("Account request", {
                userId,
                path: routePath(c, -1),
                status: 429,
                accountRateLimited: true,
                sampleRate: 1,
            });
        }
        throw error;
    }
}

/**
 * Goes before `auth`. A signed session token names its account without D1, so
 * an account over its allowance is refused before auth reads its user row:
 * a dashboard burst was 60% of D1's calls in the 2026-12-03 overload.
 */
export const sessionTokenRateLimit = createMiddleware<Env & AuthEnv>(
    async (c, next) => {
        const token = extractApiKey(c.req.raw);
        // Without a signing secret no session token is valid, as in auth.
        if (
            c.env.BETTER_AUTH_SECRET &&
            token?.startsWith(SESSION_TOKEN_PREFIX)
        ) {
            const userId = await verifySessionToken(
                token,
                c.env.BETTER_AUTH_SECRET,
            ).catch(() => undefined);
            if (userId) {
                await limitAccount(c, userId);
                c.set("accountLimitChecked", true);
            }
        }
        await next();
    },
);

/** All credentials of an authenticated account share its route allowance. */
export const accountRateLimit = createMiddleware<Env & AuthEnv>(
    async (c, next) => {
        const user = c.var.auth.user;
        if (!user) return next();
        if (!c.var.accountLimitChecked) await limitAccount(c, user.id);
        await next();
        const sampleRate = c.res.status === 429 ? 1 : 0.01;
        if (sampleRate < 1 && Math.random() >= sampleRate) return;
        c.var.log.info("Account request", {
            sampleRate,
            userId: user.id,
            path: routePath(c, -1),
            status: c.res.status,
        });
    },
);
