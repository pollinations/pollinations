import { HTTPException } from "hono/http-exception";
import {
    AGENT_RUN_TOKEN_TTL_SECONDS,
    type AgentRunClaims,
    MAX_AGENT_CALL_DEPTH,
    signAgentRunToken,
} from "@shared/auth/agent-run-token.ts";
import {
    COMMUNITY_ENDPOINT_TIMEOUT_MS,
    type CommunityEndpointRuntime,
    isFreeCommunityEndpoint,
    normalizeCommunityEndpointBearerToken,
    usesAgentRunToken,
} from "@shared/community-endpoints.ts";
import type { ModelDefinition } from "@shared/registry/registry.ts";
import { decryptSecret } from "@shared/secret-encryption.ts";
import type { RequestData, TransformOptions } from "./types.js";

/** Bound the wait for headers on each external community text attempt. */
export const communityEndpointFetch: typeof fetch = async (input, init) => {
    const deadline = new AbortController();
    const callerSignal = init?.signal;
    const signal = callerSignal
        ? AbortSignal.any([callerSignal, deadline.signal])
        : deadline.signal;
    const timer = setTimeout(() => {
        deadline.abort(
            new DOMException(
                "Community endpoint response timed out",
                "TimeoutError",
            ),
        );
    }, COMMUNITY_ENDPOINT_TIMEOUT_MS);
    try {
        return await fetch(input, { ...init, signal });
    } finally {
        // Once headers arrive, let the response body finish streaming.
        clearTimeout(timer);
    }
};

/**
 * The run token a delegating endpoint authenticates with, or undefined.
 *
 * Agent-style endpoints call back into the generation API on the caller's
 * behalf, so they need spend authority — but never the caller's own key. They
 * get a run token: short-lived, with the caller key's permissions, billed to it.
 *
 * It replaces the endpoint's saved bearer rather than riding alongside it, so a
 * delegating endpoint stays a plain OpenAI-compatible server with no
 * Pollinations-specific header to implement, and never holds a credential it
 * could spend as its own. It is not a weaker proof of origin than the static
 * secret it replaces: the endpoint can verify it against `/account/key`, which
 * a shared string cannot do.
 *
 * Every agent kind delegates and a proxy never does — the listing's type says
 * so, and no flag can make a proxy delegate. The other two conditions are
 * invariants, so they throw: the endpoint must be free, since charging a
 * wrapper price on top of the generation it bills the caller for is double
 * billing, and the request must carry a key to bill, since falling back to the
 * saved bearer would quietly move the cost of the agent's work onto the
 * endpoint owner.
 */
async function mintDelegatedToken({
    endpoint,
    parentApiKeyId,
    parentRunExpiresAt,
    parentAgentRun,
    parentRequestId,
    secret,
}: {
    endpoint: CommunityEndpointRuntime;
    parentApiKeyId: string | undefined;
    parentRunExpiresAt?: number;
    parentAgentRun?: AgentRunClaims;
    parentRequestId: string;
    secret: string;
}): Promise<string | undefined> {
    if (!usesAgentRunToken(endpoint)) return undefined;
    if (!isFreeCommunityEndpoint(endpoint)) {
        throw new Error(
            `Community endpoint '${endpoint.modelId}' delegates generation but is not free`,
        );
    }
    if (!parentApiKeyId) {
        throw new Error(
            `Community endpoint '${endpoint.modelId}' delegates generation but the request has no API key to bill`,
        );
    }
    const ancestors =
        parentAgentRun?.callChain ??
        (parentAgentRun?.agentModelId ? [parentAgentRun.agentModelId] : []);
    if (ancestors.includes(endpoint.modelId)) {
        throw new HTTPException(400, {
            message: `Recursive agent invocation cycle detected for '${endpoint.modelId}'`,
        });
    }
    if (ancestors.length >= MAX_AGENT_CALL_DEPTH) {
        throw new HTTPException(400, {
            message: `Maximum agent call depth (${MAX_AGENT_CALL_DEPTH}) exceeded`,
        });
    }
    const effectiveExpiresAt = parentAgentRun?.expiresAt ?? parentRunExpiresAt;
    // A token minted inside an agent run expires when that run does. Clock
    // skew can put that expiry just behind us (the run token is accepted for a
    // few seconds past it) or just over a full lifetime ahead, so the issue
    // time is clamped rather than the expiry moved.
    const now = Math.floor(Date.now() / 1000);
    const issuedAt =
        effectiveExpiresAt === undefined
            ? now
            : Math.min(
                  Math.max(
                      now,
                      effectiveExpiresAt - AGENT_RUN_TOKEN_TTL_SECONDS,
                  ),
                  effectiveExpiresAt - 1,
              );
    return signAgentRunToken({
        secret,
        parentApiKeyId,
        parentRequestId,
        // The managed runtime uses the listing id (also its upstream model) to
        // select the prompt config. An external agent only needs spend scope.
        managedAgentId:
            endpoint.type === "prompt_agent" || endpoint.type === "code_agent"
                ? endpoint.id
                : undefined,
        agentModelId: endpoint.modelId,
        callChain: [...ancestors, endpoint.modelId],
        now: issuedAt,
        expiresIn:
            effectiveExpiresAt === undefined
                ? undefined
                : effectiveExpiresAt - issuedAt,
    });
}

export async function communityEndpointGatewayContext({
    endpoint,
    modelDefinition,
    requestData,
    secret,
    portkeyGatewayUrl,
    userApiKey,
    parentRequestId,
    parentApiKeyId,
    parentRunExpiresAt,
    parentAgentRun,
}: {
    endpoint: CommunityEndpointRuntime;
    modelDefinition: ModelDefinition;
    requestData: RequestData;
    secret: string;
    portkeyGatewayUrl: string;
    userApiKey: string;
    parentRequestId: string;
    parentApiKeyId?: string;
    parentRunExpiresAt?: number;
    parentAgentRun?: AgentRunClaims;
}): Promise<TransformOptions> {
    const { messages: _messages, ...requestDataWithoutMessages } = requestData;
    const modelConfig = await communityEndpointModelConfig({
        endpoint,
        secret,
        parentRequestId,
        parentApiKeyId,
        parentRunExpiresAt,
        parentAgentRun,
    });
    return {
        ...requestDataWithoutMessages,
        modelConfig,
        modelDef: modelDefinition,
        requestedModel: endpoint.modelId,
        portkeyGatewayUrl,
        userApiKey,
    };
}

export async function communityEndpointModelConfig({
    endpoint,
    secret,
    parentRequestId,
    parentApiKeyId,
    parentRunExpiresAt,
    parentAgentRun,
}: {
    endpoint: CommunityEndpointRuntime;
    secret: string;
    parentRequestId: string;
    parentApiKeyId?: string;
    parentRunExpiresAt?: number;
    parentAgentRun?: AgentRunClaims;
}): Promise<Record<string, unknown>> {
    const runToken = await mintDelegatedToken({
        endpoint,
        parentApiKeyId,
        parentRunExpiresAt,
        parentAgentRun,
        parentRequestId,
        secret,
    });
    // Only a proxy stores and receives its registered upstream bearer secret.
    // Neither agent kind receives a Pollinations API key: each gets a
    // short-lived run token instead. mintDelegatedToken always returns one for
    // an agent, so a missing token means the caller had no key to bill.
    const authKey =
        endpoint.type === "proxy"
            ? normalizeCommunityEndpointBearerToken(
                  await decryptSecret(endpoint.bearerTokenCiphertext, secret),
              )
            : runToken;
    if (!authKey) throw new Error("Agent request has no agent run token");

    return {
        provider: "openai",
        authKey,
        model: endpoint.upstreamModel,
        ...(endpoint.api === "responses"
            ? { responsesEndpoint: endpoint.baseUrl }
            : { directEndpoint: endpoint.baseUrl }),
    };
}
