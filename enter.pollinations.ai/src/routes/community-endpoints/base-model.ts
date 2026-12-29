import {
    type CommunityEndpointVisibility,
    canAccessCommunityModel,
    effectiveCommunityEndpointVisibility,
    parseCommunityModelId,
    parseListingPayload,
} from "@shared/community-endpoints.ts";
import * as schema from "@shared/db/better-auth.ts";
import { getRegistryModelDefinition } from "@shared/registry/registry.ts";
import { and, eq } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/d1";
import { HTTPException } from "hono/http-exception";
import {
    findReferenceableCommunityModel,
    registryModelId,
} from "./fallbacks.ts";

type Db = ReturnType<typeof drizzle<typeof schema>>;
type CommunityEndpointRow = typeof schema.communityEndpoint.$inferSelect;

/** The visibility the owner chose, including a publication still waiting. */
export function chosenVisibility(
    row: Pick<CommunityEndpointRow, "visibility" | "pendingVisibility">,
): CommunityEndpointVisibility {
    return row.pendingVisibility ?? row.visibility;
}

// Gen resolves baseModel on every call as the agent's caller; an unknown or
// private id would otherwise only surface as a 400 to those callers.
export async function requireValidBaseModel(
    db: Db,
    ownerUserId: string,
    baseModel: string,
    agentVisibility: CommunityEndpointVisibility,
): Promise<void> {
    const invalid = () =>
        new HTTPException(400, {
            message: `baseModel "${baseModel}" is not a callable text model`,
        });
    const registryId = registryModelId(baseModel);
    if (registryId) {
        const definition = getRegistryModelDefinition(registryId);
        if (definition.category !== "text" || definition.fallbackOnly)
            throw invalid();
        return;
    }
    const parsed = parseCommunityModelId(baseModel);
    const target = parsed
        ? await findReferenceableCommunityModel(db, ownerUserId, parsed)
        : undefined;
    if (
        target?.type !== "proxy" ||
        parseListingPayload("proxy", target.payload)?.modality !== "text"
    ) {
        throw invalid();
    }
    const targetVisibility = effectiveCommunityEndpointVisibility(
        target.visibility,
        target.pendingVisibility,
        target.pendingAt,
    );
    if (
        agentVisibility !== "private" &&
        !canAccessCommunityModel({ ownerUserId, visibility: targetVisibility })
    ) {
        throw new HTTPException(400, {
            message: `baseModel "${baseModel}" is private, so only you could call this agent. Make the model unlisted first, or keep the agent private.`,
        });
    }
}

/** A model its owner's shared agents run on cannot go private under them. */
export async function requireNoSharedAgentOnModel(
    db: Db,
    ownerUserId: string,
    ownerGithubUsername: string,
    modelName: string,
): Promise<void> {
    const agents = await db.query.communityEndpoint.findMany({
        where: and(
            eq(schema.communityEndpoint.ownerUserId, ownerUserId),
            eq(schema.communityEndpoint.type, "prompt_agent"),
        ),
    });
    const dependents = agents.filter((agent) => {
        if (chosenVisibility(agent) === "private") return false;
        const payload = parseListingPayload("prompt_agent", agent.payload);
        const base = payload && parseCommunityModelId(payload.baseModel);
        return (
            base?.ownerGithubUsername === ownerGithubUsername &&
            base.modelName === modelName
        );
    });
    if (dependents.length > 0) {
        throw new HTTPException(400, {
            message: `Your shared agents use this model: ${dependents.map((agent) => agent.name).join(", ")}. Make them private or change their base model first.`,
        });
    }
}
