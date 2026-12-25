import type { AgentRunClaims, Grant } from "@shared/auth/agent-run-token.ts";
import {
    type AuthenticatedApiKey,
    type AuthUser,
    authenticateApiKeyRequest,
    BannedAccountError,
    extractApiKey,
    StagingAccessDeniedError,
} from "@shared/auth/api-key.ts";
import { SESSION_TOKEN_PREFIX } from "@shared/auth/session-token.ts";
import type { CommunityEndpointRuntime } from "@shared/community-endpoints.ts";
import {
    AUTHENTICATION_REQUIRED_MESSAGE,
    type RefusalContext,
} from "@shared/http/fix-link.ts";
import { permissionRequired } from "@shared/http/permission-required-error.ts";
import { recordRateLimitRefusal } from "@shared/rate-limit.ts";
import {
    getMcpServerDefinition,
    type McpServerDefinition,
} from "@shared/registry/mcp.ts";
import {
    isModelCategory,
    keyAllowsMcpServer,
    keyAllowsModel,
} from "@shared/registry/model-permissions.ts";
import type { ModelDefinition } from "@shared/registry/registry.ts";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { appOrigin } from "../utils/refusals.ts";
import type { LoggerVariables } from "./logger.ts";

type ModelVariables = {
    model: {
        requested: string;
        resolved: string;
        definition: Pick<ModelDefinition, "category" | "aliases">;
        communityEndpoint?: CommunityEndpointRuntime;
        endpoint?: string;
    };
};

export type AuthVariables = {
    auth: {
        user?: AuthUser;
        apiKey?: AuthenticatedApiKey;
        requireUser: () => AuthUser;
        requireModelAccess: () => void;
        agentRun?: AgentRunClaims;
        /** Where links that fix a refusal send the owner back to. */
        appOrigin?: string;
    };
};

export type GenerationAuthSnapshot = {
    user: Pick<AuthUser, "id" | "tier">;
    apiKey?: Omit<AuthenticatedApiKey, "rawKey">;
    agentRun?: AgentRunClaims;
};

export type AuthEnv = {
    Bindings: CloudflareBindings;
    Variables: LoggerVariables & AuthVariables & Partial<ModelVariables>;
};

function refuseModelAccess(
    c: RefusalContext,
    models: readonly string[] | undefined,
    grant: Extract<Grant, { category: string } | { model: string }>,
    target: string,
): never {
    const allowed = models?.length
        ? `is limited to ${models.join(", ")}`
        : "allows no models";
    throw permissionRequired(
        c,
        grant,
        `${target} is not allowed for this API key, which ${allowed}.`,
    );
}

/**
 * Checks that a key with a model list explicitly includes `server.id` (no
 * category fallback). Keys without a model list are allowed.
 */
export function requireMcpAccess(
    c: RefusalContext,
    server: Pick<McpServerDefinition, "id">,
): void {
    const apiKey = c.var.auth?.apiKey;
    if (!apiKey) return;
    const models = apiKey.permissions?.models;
    if (!keyAllowsMcpServer(models, server.id)) {
        refuseModelAccess(
            c,
            models,
            { model: server.id },
            `MCP server '${server.id}'`,
        );
    }
}

function installAuth(
    c: Context<AuthEnv>,
    authResult: {
        user?: AuthUser;
        apiKey?: AuthenticatedApiKey;
        agentRun?: AgentRunClaims;
    },
): void {
    const { user, apiKey, agentRun } = authResult;

    const requireUser = (): AuthUser => {
        if (!user) {
            throw new HTTPException(401, {
                message: AUTHENTICATION_REQUIRED_MESSAGE,
            });
        }
        return user;
    };

    function requireModelAccess(): void {
        const model = c.var.model;
        if (!model) return;

        if (!apiKey) return;

        const models = apiKey.permissions?.models;
        if (
            !keyAllowsModel(
                models,
                model.resolved,
                model.definition,
                model.endpoint,
            )
        ) {
            // A key limited to specific models asks for this one model; a key
            // limited to categories (ignoring MCP server IDs) asks for the
            // model's category.
            const grant = models?.some(
                (value) =>
                    !isModelCategory(value) && !getMcpServerDefinition(value),
            )
                ? { model: model.resolved }
                : { category: model.definition.category };
            refuseModelAccess(c, models, grant, `Model '${model.requested}'`);
        }
    }

    c.set("auth", {
        user,
        apiKey,
        requireUser,
        requireModelAccess,
        ...(agentRun && { agentRun }),
        appOrigin: appOrigin(apiKey, c.req.header("referer")),
    });
}

// The dashboard calls gen with its session token only for sandboxes; the
// account API forwards to Enter unauthenticated. Elsewhere a session token is
// refused before D1, so a flood of them cannot read the user table.
export const auth = ({ allowSessionToken = false } = {}) =>
    createMiddleware<AuthEnv>(async (c, next) => {
        if (
            !allowSessionToken &&
            extractApiKey(c.req.raw)?.startsWith(SESSION_TOKEN_PREFIX)
        ) {
            throw new HTTPException(401, {
                message:
                    "Dashboard session tokens don't work here. Use an API key from https://enter.pollinations.ai/keys.",
            });
        }
        let authResult: Awaited<ReturnType<typeof authenticateApiKeyRequest>>;
        try {
            authResult = await authenticateApiKeyRequest({
                onKeyGuessingBlock: () =>
                    recordRateLimitRefusal(c, "INVALID_KEY_RATE_LIMITER"),
                rememberValid: true,
                request: c.req.raw,
                env: c.env,
                ctx: c.executionCtx,
            });
        } catch (error) {
            if (
                error instanceof BannedAccountError ||
                error instanceof StagingAccessDeniedError
            ) {
                throw new HTTPException(403, {
                    message: error.message,
                });
            }
            throw error;
        }
        installAuth(c, authResult || {});
        await next();
    });

export const authFromSnapshot = (snapshot: GenerationAuthSnapshot) =>
    createMiddleware<AuthEnv>(async (c, next) => {
        installAuth(c, {
            user: snapshot.user as AuthUser,
            apiKey: snapshot.apiKey as AuthenticatedApiKey | undefined,
            agentRun: snapshot.agentRun,
        });
        await next();
    });
