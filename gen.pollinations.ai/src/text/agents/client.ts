import { signAgentRunToken } from "@shared/auth/agent-run-token.ts";
import { getRealClientIp } from "@shared/client-ip.ts";
import {
    type PromptAgentCommunityEndpointRuntime,
    parseListingPayload,
} from "@shared/community-endpoints.ts";
import * as schema from "@shared/db/better-auth.ts";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Env } from "@/env.ts";
import type { DirectResponsesTarget } from "../responses/client.ts";
import {
    handlePromptAgentResponsesRequest,
    PromptAgentResponsesRequestSchema,
} from "./responses.ts";
import type { PromptAgentRuntime } from "./runtime.ts";

type PromptAgentResponsesClient = {
    fetcher: typeof fetch;
    target: DirectResponsesTarget;
};

async function loadPromptAgentRuntime(
    c: Context<Env>,
    endpoint: PromptAgentCommunityEndpointRuntime,
    apiKey: string,
): Promise<PromptAgentRuntime> {
    const db = drizzle(c.env.DB, { schema });
    const row = await db.query.communityEndpoint.findFirst({
        columns: { payload: true, ownerUserId: true, visibility: true },
        where: and(
            eq(schema.communityEndpoint.id, endpoint.id),
            eq(schema.communityEndpoint.type, "prompt_agent"),
        ),
    });
    if (!row) throw new Error(`Agent ${endpoint.id} was not found`);

    const config = parseListingPayload("prompt_agent", row.payload);
    if (!config)
        throw new Error(`Agent ${endpoint.id} has invalid configuration`);

    // Only the GitHub Issues transport gets this token. Models, other MCP
    // servers and nested agents keep their ordinary run token.
    let githubIssueToken: string | undefined;
    if (config.mcpServers.includes("github-issues")) {
        const { user, apiKey: callerKey, agentRun } = c.var.auth;
        if (
            endpoint.visibility !== "private" ||
            row.visibility !== "private" ||
            row.ownerUserId !== user?.id ||
            agentRun ||
            !callerKey ||
            callerKey.byopClientKeyId ||
            c.var.model?.communityEndpoint?.id !== endpoint.id
        ) {
            throw new HTTPException(403, {
                message:
                    "Run your own private prompt agent directly to use GitHub Issues.",
            });
        }
        githubIssueToken = await signAgentRunToken({
            secret: c.env.BETTER_AUTH_SECRET,
            parentApiKeyId: callerKey.id,
            parentRequestId: c.get("requestId"),
            managedAgentId: endpoint.id,
            agentModelId: endpoint.modelId,
            githubIssueRead: true,
        });
    }
    const clientIp = getRealClientIp(c);
    const fetcher: typeof fetch = (input, init) => {
        const request = new Request(input, init);
        request.headers.set("x-real-ip", clientIp);
        return fetch(request);
    };

    return {
        config,
        apiKey,
        githubIssueToken,
        genBaseUrl: new URL(c.req.url).origin,
        fetcher,
        finishAfterImage:
            endpoint.modelId === "community/pollinations-ai/catgpt",
    };
}

/** Execute a managed prompt agent locally while retaining the Responses client contract. */
export async function createPromptAgentResponsesClient(
    c: Context<Env>,
    endpoint: PromptAgentCommunityEndpointRuntime,
    apiKey: string,
): Promise<PromptAgentResponsesClient> {
    const runtime = await loadPromptAgentRuntime(c, endpoint, apiKey);
    const target: DirectResponsesTarget = {
        authConfigured: true,
        callerFacingStatus: true,
        endpoint: `${new URL(c.req.url).origin}/v1/responses`,
        headers: { Authorization: `Bearer ${apiKey}` },
        model: endpoint.id,
        defaults: {},
    };
    const fetcher: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        const body = await request.json().catch(() => null);
        const parsed = PromptAgentResponsesRequestSchema.safeParse(body);
        if (!parsed.success) {
            return Response.json(
                {
                    error: {
                        message: "Managed agent request contract is invalid",
                    },
                },
                { status: 400 },
            );
        }
        return handlePromptAgentResponsesRequest(
            parsed.data,
            c.req.raw.signal,
            runtime,
        );
    };
    return { fetcher, target };
}
