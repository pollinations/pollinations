import {
    AGENT_RUN_TOKEN_TTL_SECONDS,
    signAgentRunToken,
} from "@shared/auth/agent-run-token.ts";
import {
    COMMUNITY_ENDPOINT_TIMEOUT_MS,
    type CommunityEndpointRuntime,
    isFreeCommunityEndpoint,
    normalizeCommunityEndpointBearerToken,
    usesAgentRunToken,
} from "@shared/community-endpoints.ts";
import { MAX_COMMUNITY_MEDIA_RESPONSE_BYTES } from "@shared/community-media.ts";
import { UpstreamError } from "@shared/error.ts";
import type { ModelDefinition } from "@shared/registry/registry.ts";
import { limitResponseBytes } from "@shared/response-bytes.ts";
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

// JSON.parse can need ~20x a hostile body's size, so a body read whole stays
// small; 2 MiB is twice the largest billable answer (200k completion tokens).
const MAX_COMMUNITY_JSON_BYTES = 2 * 1024 * 1024;

/**
 * Fail a community or agent response body once it outgrows what gen may hold.
 * An answer or error is read whole and parsed at once; a successful stream is
 * parsed per event and may run longer.
 */
export function limitCommunityBody(
    fetcher: typeof fetch,
    stream: boolean,
): typeof fetch {
    return async (input, init) => {
        const response = await fetcher(input, init);
        return limitResponseBytes(
            response,
            stream && response.ok
                ? MAX_COMMUNITY_MEDIA_RESPONSE_BYTES
                : MAX_COMMUNITY_JSON_BYTES,
            () =>
                UpstreamError.fromProvider(502, {
                    message: "Community endpoint response is too large",
                }),
        );
    };
}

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
    parentRequestId,
    secret,
}: {
    endpoint: CommunityEndpointRuntime;
    parentApiKeyId: string | undefined;
    parentRunExpiresAt?: number;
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
    // A token minted inside an agent run expires when that run does. Clock
    // skew can put that expiry just behind us (the run token is accepted for a
    // few seconds past it) or just over a full lifetime ahead, so the issue
    // time is clamped rather than the expiry moved.
    const now = Math.floor(Date.now() / 1000);
    const issuedAt =
        parentRunExpiresAt === undefined
            ? now
            : Math.min(
                  Math.max(
                      now,
                      parentRunExpiresAt - AGENT_RUN_TOKEN_TTL_SECONDS,
                  ),
                  parentRunExpiresAt - 1,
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
        now: issuedAt,
        expiresIn:
            parentRunExpiresAt === undefined
                ? undefined
                : parentRunExpiresAt - issuedAt,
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
}): Promise<TransformOptions> {
    const { messages: _messages, ...requestDataWithoutMessages } = requestData;
    const modelConfig = await communityEndpointModelConfig({
        endpoint,
        secret,
        parentRequestId,
        parentApiKeyId,
        parentRunExpiresAt,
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
}: {
    endpoint: CommunityEndpointRuntime;
    secret: string;
    parentRequestId: string;
    parentApiKeyId?: string;
    parentRunExpiresAt?: number;
}): Promise<Record<string, unknown>> {
    const runToken = await mintDelegatedToken({
        endpoint,
        parentApiKeyId,
        parentRunExpiresAt,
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
