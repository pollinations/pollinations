import {
    COMMUNITY_ENDPOINT_CHANGE_DELAY_MS,
    communityModelId,
    effectiveCommunityEndpointVisibility,
    normalizeCommunityEndpointAdvertised,
    parseListingPayload,
    pendingCommunityEndpointChangeIsReady,
    resolveEffectiveProxyListing,
} from "@shared/community-endpoints.ts";
import type * as schema from "@shared/db/better-auth.ts";
import {
    NO_SUCCESS_GRACE_MS,
    noSuccessSince,
} from "../../services/community-model-health.ts";
import {
    type CommunityEndpointResponse,
    CommunityEndpointResponseSchema,
} from "./schemas.ts";

type CommunityEndpointRow = typeof schema.communityEndpoint.$inferSelect;

export function toCommunityEndpointResponse(
    row: CommunityEndpointRow,
    ownerGithubUsername: string,
): CommunityEndpointResponse {
    const modelId = communityModelId(ownerGithubUsername, row.name);
    let proxyState: ReturnType<typeof resolveEffectiveProxyListing> | null =
        null;
    if (row.type === "proxy") {
        const payload = parseListingPayload("proxy", row.payload);
        if (!payload) throw new Error(`Invalid proxy payload for ${row.id}`);
        proxyState = resolveEffectiveProxyListing({
            visibility: row.visibility,
            payload,
            pendingVisibility: row.pendingVisibility,
            pendingPayload: parseListingPayload("proxy", row.pendingPayload),
            pendingAt: row.pendingAt,
        });
    }
    const pendingReady =
        proxyState?.pendingReady ??
        pendingCommunityEndpointChangeIsReady(row.pendingAt);
    const pendingAt = row.pendingAt;
    const hasPending =
        proxyState !== null
            ? proxyState.pending !== null
            : !pendingReady &&
              pendingAt !== null &&
              (row.pendingVisibility !== null || row.pendingPayload !== null);
    const pendingEffectiveAt =
        proxyState?.pending?.effectiveAt ??
        (pendingAt
            ? new Date(pendingAt.getTime() + COMMUNITY_ENDPOINT_CHANGE_DELAY_MS)
            : null);
    const pendingBase =
        hasPending && pendingEffectiveAt
            ? {
                  effectiveAt: pendingEffectiveAt.toISOString(),
                  ...(row.pendingVisibility === "public"
                      ? { visibility: "public" as const }
                      : {}),
              }
            : null;
    const since = noSuccessSince(row);
    const common = {
        id: row.id,
        modelId,
        name: row.name,
        title: row.title,
        description: row.description,
        requiredSafetyFeatures: row.requiredSafetyFeatures,
        visibility:
            proxyState?.visibility ??
            effectiveCommunityEndpointVisibility(
                row.visibility,
                row.pendingVisibility,
                row.pendingAt,
            ),
        pending: pendingBase,
        noSuccess: since && {
            since: since.toISOString(),
            unpublishAt: new Date(
                since.getTime() + NO_SUCCESS_GRACE_MS,
            ).toISOString(),
        },
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
    };

    if (row.type === "prompt_agent" || row.type === "code_agent") {
        return CommunityEndpointResponseSchema.parse({
            ...common,
            type: row.type,
        });
    }
    if (row.type === "endpoint_agent") {
        const payload = parseListingPayload("endpoint_agent", row.payload);
        if (!payload) {
            throw new Error(`Invalid endpoint_agent payload for ${row.id}`);
        }
        return CommunityEndpointResponseSchema.parse({
            ...common,
            type: row.type,
            perUserRpm: payload.perUserRpm,
            api: payload.api,
            inputModalities: payload.inputModalities,
            outputModalities: payload.outputModalities,
            capabilities: payload.capabilities,
            url: row.baseUrl,
            upstreamModel: row.upstreamModel,
        });
    }

    if (!proxyState) throw new Error(`Invalid proxy payload for ${row.id}`);
    const payload = proxyState.payload;
    const pendingPayload = proxyState.pending?.payload ?? null;
    const {
        bearerTokenCiphertext: _credential,
        prices,
        api,
        ...proxy
    } = payload;
    return CommunityEndpointResponseSchema.parse({
        ...common,
        type: row.type,
        ...proxy,
        ...(payload.modality === "text"
            ? { api, url: row.baseUrl }
            : { baseUrl: row.baseUrl }),
        upstreamModel: row.upstreamModel,
        advertised: normalizeCommunityEndpointAdvertised(
            payload.advertised,
            payload.modality,
        ),
        ...prices,
        pending:
            pendingBase && pendingPayload
                ? {
                      ...pendingBase,
                      paidOnly: pendingPayload.paidOnly,
                      imagePricing: pendingPayload.imagePricing,
                      speechPricing: pendingPayload.speechPricing,
                      ...pendingPayload.prices,
                  }
                : pendingBase,
    });
}
