import {
    COMMUNITY_ENDPOINT_PRICE_FIELDS,
    type CommunityEndpointImagePricing,
    type CommunityEndpointModality,
    type CommunityEndpointPrices,
    type CommunityEndpointSpeechPricing,
    type CommunityModelParts,
    canAccessCommunityModel,
    communityModelId,
    effectiveCommunityEndpointVisibility,
    isCommunityFallbackBalanceAllowed,
    isCommunityFallbackPricingAllowed,
    normalizeCommunityEndpointInputModalities,
    parseCommunityModelId,
    parseListingPayload,
    resolveEffectiveProxyListing,
    staticFallbackRejection,
} from "@shared/community-endpoints.ts";
import * as schema from "@shared/db/better-auth.ts";
import {
    getRegistryModelDefinition,
    type ModelInputModality,
    type ModelName,
    resolveModelName,
} from "@shared/registry/registry.ts";
import { and, eq, sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/d1";
import { HTTPException } from "hono/http-exception";

type Db = ReturnType<typeof drizzle<typeof schema>>;
type CommunityEndpointRow = typeof schema.communityEndpoint.$inferSelect;

export type FallbackPrimary = {
    modelId: string;
    ownerUserId: string;
    modality: CommunityEndpointModality;
    imagePricing: CommunityEndpointImagePricing;
    speechPricing: CommunityEndpointSpeechPricing;
    paidOnly: boolean;
    prices: CommunityEndpointPrices;
    inputModalities?: readonly ModelInputModality[] | null;
};

const SELF_FALLBACK_MESSAGE = "Fallback target cannot be the model itself";

function missingTargetMessage(modelId: string): string {
    return `Fallback target ${modelId} does not exist`;
}

// Nonpublic rows owned by someone else must look identical to a missing row:
// unlisted listings are never third-party fallbacks, and distinct validation
// errors would expose whether a private model exists.
function shouldConcealTarget(
    ownerUserId: string,
    target: CommunityEndpointRow,
): boolean {
    return (
        target.ownerUserId !== ownerUserId &&
        effectiveCommunityEndpointVisibility(
            target.visibility,
            target.pendingVisibility,
            target.pendingAt,
        ) !== "public"
    );
}

/** Shared eligibility rule for candidate discovery and write validation. */
export function fallbackTargetRejection(
    primary: FallbackPrimary,
    modelId: string,
    target: CommunityEndpointRow,
): string | null {
    if (modelId === primary.modelId) return SELF_FALLBACK_MESSAGE;
    if (shouldConcealTarget(primary.ownerUserId, target))
        return missingTargetMessage(modelId);
    if (target.type !== "proxy") {
        return `Fallback target ${modelId} cannot delegate generation`;
    }
    const currentPayload = parseListingPayload("proxy", target.payload);
    if (!currentPayload) {
        return `Fallback target ${modelId} has invalid configuration`;
    }
    const payload = resolveEffectiveProxyListing({
        visibility: target.visibility,
        payload: currentPayload,
        pendingVisibility: target.pendingVisibility,
        pendingPayload: parseListingPayload("proxy", target.pendingPayload),
        pendingAt: target.pendingAt,
    }).payload;
    if (payload.modality !== primary.modality) {
        return `Fallback target ${modelId} is a ${payload.modality} model, not ${primary.modality}`;
    }
    if (
        primary.modality === "image" &&
        payload.imagePricing !== primary.imagePricing
    ) {
        return `Fallback target ${modelId} bills images per ${payload.imagePricing}, not per ${primary.imagePricing}`;
    }
    if (
        primary.modality === "speech" &&
        payload.speechPricing !== primary.speechPricing
    ) {
        return `Fallback target ${modelId} bills speech per ${payload.speechPricing}, not per ${primary.speechPricing}`;
    }
    const primaryInputs = normalizeCommunityEndpointInputModalities(
        primary.inputModalities,
        primary.modality,
    );
    const targetInputs = normalizeCommunityEndpointInputModalities(
        payload.inputModalities,
        payload.modality,
    );
    if (
        primary.modality === "image" &&
        primaryInputs.includes("image") &&
        !targetInputs.includes("image")
    ) {
        return `Fallback target ${modelId} does not support image edits`;
    }
    if (!isCommunityFallbackBalanceAllowed(primary, payload)) {
        return `Fallback target ${modelId} accepts only the paid balance, which this model does not require`;
    }
    if (!isCommunityFallbackPricingAllowed(primary.prices, payload.prices)) {
        const excesses = COMMUNITY_ENDPOINT_PRICE_FIELDS.filter(
            (field) => payload.prices[field.key] > primary.prices[field.key],
        ).map(
            (field) =>
                `${field.key} (${payload.prices[field.key]}) exceeds this model's (${primary.prices[field.key]})`,
        );
        return `Fallback target ${modelId} ${excesses.join(", ")}`;
    }
    return null;
}

/** The canonical id of a bundled Pollinations model or alias, if it is one. */
export function registryModelId(requested: string): ModelName | null {
    try {
        return resolveModelName(requested);
    } catch {
        return null;
    }
}

/** The community model ownerUserId may reference; hidden ones look missing. */
export async function findReferenceableCommunityModel(
    db: Db,
    ownerUserId: string,
    parsed: CommunityModelParts,
): Promise<CommunityEndpointRow | undefined> {
    // The unique index is on lower(github_username); keep the exact match.
    const owner = await db.query.user.findFirst({
        columns: { id: true },
        where: and(
            sql`lower(${schema.user.githubUsername}) = lower(${parsed.ownerGithubUsername})`,
            eq(schema.user.githubUsername, parsed.ownerGithubUsername),
        ),
    });
    const target = owner
        ? await db.query.communityEndpoint.findFirst({
              where: and(
                  eq(schema.communityEndpoint.ownerUserId, owner.id),
                  eq(schema.communityEndpoint.name, parsed.modelName),
              ),
          })
        : undefined;
    return target &&
        canAccessCommunityModel(
            {
                ownerUserId: target.ownerUserId,
                visibility: effectiveCommunityEndpointVisibility(
                    target.visibility,
                    target.pendingVisibility,
                    target.pendingAt,
                ),
            },
            ownerUserId,
        )
        ? target
        : undefined;
}

async function resolveFallback(
    db: Db,
    requested: string,
    primary: FallbackPrimary,
): Promise<string> {
    // Bundled ids win, as in gen; community names cannot collide with them.
    const registryId = registryModelId(requested);
    if (registryId) {
        const rejection = staticFallbackRejection(
            primary,
            getRegistryModelDefinition(registryId),
        );
        if (rejection) {
            throw new HTTPException(400, {
                message: `Fallback target ${registryId} ${rejection}`,
            });
        }
        return registryId;
    }
    const parsed = parseCommunityModelId(requested);
    if (!parsed) {
        throw new HTTPException(400, {
            message: `Fallback target ${requested} must be a Pollinations model id or a community model id in the form community/<owner>/<name>`,
        });
    }
    const modelId = communityModelId(
        parsed.ownerGithubUsername,
        parsed.modelName,
    );
    if (modelId === primary.modelId) {
        throw new HTTPException(400, { message: SELF_FALLBACK_MESSAGE });
    }

    const target = await findReferenceableCommunityModel(
        db,
        primary.ownerUserId,
        parsed,
    );
    if (!target) {
        throw new HTTPException(400, {
            message: missingTargetMessage(modelId),
        });
    }
    const rejection = fallbackTargetRejection(primary, modelId, target);
    if (rejection) throw new HTTPException(400, { message: rejection });
    return modelId;
}

/** Resolve canonical ids in declared order and reject duplicates. */
export async function resolveFallbacks(
    db: Db,
    requested: string[],
    primary: FallbackPrimary,
): Promise<string[]> {
    const resolved: string[] = [];
    for (const requestedId of requested) {
        const modelId = await resolveFallback(db, requestedId, primary);
        if (resolved.includes(modelId)) {
            throw new HTTPException(400, {
                message: `Fallback target ${modelId} is listed more than once`,
            });
        }
        resolved.push(modelId);
    }
    return resolved;
}
