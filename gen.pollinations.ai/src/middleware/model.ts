import {
    type CommunityEndpointRuntime,
    isOwnAgentRun,
    usesAgentRunToken,
} from "@shared/community-endpoints.ts";
import { DEFAULT_AUDIO_MODEL } from "@shared/registry/audio.ts";
import { DEFAULT_EMBEDDING_MODEL } from "@shared/registry/embeddings.ts";
import { DEFAULT_IMAGE_MODEL } from "@shared/registry/image.ts";
import { keyAllowsModel } from "@shared/registry/model-permissions.ts";
import { DEFAULT_REALTIME_MODEL } from "@shared/registry/realtime.ts";
import type { ModelDefinition } from "@shared/registry/registry.ts";
import { DEFAULT_TEXT_MODEL } from "@shared/registry/text.ts";
import { MODEL_REQUESTED_HEADER } from "@shared/registry/usage-headers.ts";
import type { EventType } from "@shared/schemas/generation-event.ts";
import type { SafetyFeature } from "@shared/schemas/safety.ts";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import {
    type GenerationModelEntry,
    type GenerationModelRegistry,
    getGenerationModelRegistry,
    getRetiredModelMessage,
} from "../model-registry.ts";
import type { AuthVariables } from "./auth.ts";

const ENDPOINT_LABEL: Record<EventType, string> = {
    "generate.text": "text",
    "generate.image": "image",
    "generate.audio": "audio",
    "generate.embedding": "embeddings",
    "generate.realtime": "realtime",
};

export type ModelVariables = {
    freeModelAdmitted?: boolean;
    model: {
        /** The model string from the request (before resolution) */
        requested: string;
        /** The resolved canonical model name */
        resolved: string;
        /** Static registry definition, or a dynamic definition resolved from D1. */
        definition: ModelDefinition;
        communityEndpoint?: CommunityEndpointRuntime;
        /** The endpoint the route resolved the model for, when it names one. */
        endpoint?: string;
        /**
         * Extra cache-key scope for models whose output is not shareable
         * between callers. Unset means the response is cacheable platform-wide,
         * which is the default for every static and external community model.
         */
        cacheScope?: string;
        /** Entry that serves the request when this model's upstream fails. */
        fallbackEntries?: GenerationModelEntry[];
        /** The key excluded at least one linked publisher fallback. */
        filteredFallbacks?: boolean;
    };
    formData?: FormData;
};

/** Required checks for every provider this request may reach. */
export function getRequiredSafetyFeatures(
    model:
        | Pick<ModelVariables["model"], "definition" | "fallbackEntries">
        | undefined,
): SafetyFeature[] {
    const features = new Set(model?.definition.requiredSafetyFeatures ?? []);
    for (const fallback of model?.fallbackEntries ?? []) {
        for (const feature of fallback.definition.requiredSafetyFeatures ??
            []) {
            features.add(feature);
        }
    }
    return [...features].sort();
}

type ResolveModelOptions = {
    defaultModel?: string;
    supportedEndpoint?: string;
};

function hasJsonContentType(contentType: string): boolean {
    return /\bjson\b/i.test(contentType);
}

function getValidatedJsonBody<T>(req: {
    valid: (target: never) => unknown;
}): T | undefined {
    try {
        return req.valid("json" as never) as T | undefined;
    } catch {
        return undefined;
    }
}

/**
 * A caller names their own fallback chain by listing models: "a,b,c" serves
 * with a and tries b, then c, if it fails. Capped because every extra entry is
 * one more upstream attempt the caller's own request waits on.
 */
const MAX_REQUESTED_MODELS = 4;

/** The models a caller asked for, in the order they want them tried. */
export function requestedModelIds(model: string): string[] {
    if (!model.includes(",")) return [model];
    const ids = model
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
    if (ids.length === 0) {
        throw new HTTPException(400, {
            message: `Invalid model or alias: "${model}". Must be a valid model name or alias.`,
        });
    }
    if (ids.length > MAX_REQUESTED_MODELS) {
        throw new HTTPException(400, {
            message: `Too many models: "${model}" lists ${ids.length}, at most ${MAX_REQUESTED_MODELS} are tried.`,
        });
    }
    return ids;
}

function resolveModelEntry(
    registry: GenerationModelRegistry,
    model: string,
    eventType: EventType,
    callerUserId?: string,
    supportedEndpoint?: string,
): GenerationModelEntry {
    const entry = registry.resolve(model);
    if (!entry) {
        throw new HTTPException(400, {
            message:
                getRetiredModelMessage(model) ??
                `Invalid model or alias: "${model}". Must be a valid model name or alias.`,
        });
    }

    // Provider routes are registry entries so fallback linking and billing can
    // use them, but callers must select the public model they belong to.
    if (entry.definition.fallbackOnly === true) {
        throw new HTTPException(400, {
            message: `Invalid model or alias: "${model}". Must be a valid model name or alias.`,
        });
    }

    // A private community endpoint or a reserved registry model is owner-only:
    // to everyone else it doesn't exist. Reuse the same "invalid model" response as an unknown name so
    // private models aren't discoverable by probing.
    const community = entry.communityEndpoint;
    const ownerUserId =
        community?.visibility === "public"
            ? undefined
            : (community?.ownerUserId ?? entry.definition.ownerUserId);
    if (ownerUserId !== undefined && ownerUserId !== callerUserId) {
        throw new HTTPException(400, {
            message: `Invalid model or alias: "${model}". Must be a valid model name or alias.`,
        });
    }

    if (entry.eventType !== eventType) {
        const actualLabel = ENDPOINT_LABEL[entry.eventType];
        throw new HTTPException(400, {
            message: `Model "${model}" is a ${actualLabel} model and cannot be used on the ${ENDPOINT_LABEL[eventType]} endpoint. Use the ${actualLabel} endpoint instead.`,
        });
    }
    if (entry.definition.supportedEndpoints && !supportedEndpoint) {
        throw new HTTPException(400, {
            message: `Model "${model}" is available only on: ${entry.supportedEndpoints.join(", ")}.`,
        });
    }
    if (
        supportedEndpoint &&
        !entry.supportedEndpoints.includes(supportedEndpoint)
    ) {
        throw new HTTPException(400, {
            message: `Model "${model}" cannot be used on ${supportedEndpoint}. Supported endpoints: ${entry.supportedEndpoints.join(", ")}.`,
        });
    }

    return entry;
}

export async function resolveModelDefinition(
    model: string,
    eventType: EventType,
    env: CloudflareBindings,
    callerUserId?: string,
    supportedEndpoint?: string,
    keyAllows: (entry: GenerationModelEntry) => boolean = () => true,
): Promise<ModelVariables["model"]> {
    const registry = await getGenerationModelRegistry(env);
    const ids = requestedModelIds(model);
    const entries = ids.map((id) =>
        resolveModelEntry(
            registry,
            id,
            eventType,
            callerUserId,
            supportedEndpoint,
        ),
    );
    const mismatched = entries.find(
        (other) => other.definition.category !== entries[0].definition.category,
    );
    if (mismatched) {
        throw new HTTPException(400, {
            message: `Model lists must use the same model category: "${entries[0].id}" is ${entries[0].definition.category}, but "${mismatched.id}" is ${mismatched.definition.category}.`,
        });
    }
    // A caller's list skips the models their key may not use. When it may
    // use none, the first model stays to answer with the permission error.
    const callerList = ids.length > 1;
    const permitted = callerList ? entries.filter(keyAllows) : entries;
    const [entry, ...alternates] =
        permitted.length > 0 ? permitted : entries.slice(0, 1);
    // Publishers choose distinct models. Internal provider routes instead
    // serve the authorized public model under its existing permission.
    const configured = entry.fallbackEntries ?? [];
    const fallbackEntries = callerList
        ? alternates
        : entry.communityEndpoint
          ? configured.filter(keyAllows)
          : configured;
    // An agent run executes tools and spends the caller's balance, so its
    // answer belongs to that caller and must never be replayed to another —
    // whether it serves as the primary or as someone's listed alternate.
    const agent = entries.find(
        (candidate) =>
            candidate.communityEndpoint &&
            usesAgentRunToken(candidate.communityEndpoint),
    );
    return {
        // A lone trailing comma ("a,") names one model, not a list.
        requested: ids.join(","),
        resolved: entry.id,
        definition: entry.definition,
        ...(supportedEndpoint && { endpoint: supportedEndpoint }),
        ...(entry.communityEndpoint && {
            communityEndpoint: entry.communityEndpoint,
        }),
        ...(agent && { cacheScope: `agent:${agent.id}` }),
        ...(!callerList &&
            fallbackEntries.length < configured.length && {
                filteredFallbacks: true,
            }),
        ...(fallbackEntries.length > 0 && { fallbackEntries }),
    };
}

/**
 * An explicit empty model must fail instead of silently using the default;
 * only an absent field may fall back. A value of any other type is a caller
 * error too: passing it on used to reach string methods and surface as a 500.
 */
function parseRawModel(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    if (typeof value !== "string") {
        throw new HTTPException(400, {
            message: "model: Invalid input: expected string",
        });
    }
    if (value === "") {
        throw new HTTPException(400, {
            message: "model: Too small: expected string to have >=1 characters",
        });
    }
    return value;
}

/**
 * Middleware that extracts, defaults, and resolves the model from the request.
 * Must run after auth and before track so private endpoints can be owner-gated.
 */
export function resolveModel(
    eventType: EventType,
    options?: ResolveModelOptions,
) {
    return createMiddleware<{
        Bindings: CloudflareBindings;
        Variables: ModelVariables & Partial<AuthVariables>;
    }>(async (c, next) => {
        // Extract model from request
        let rawModel: string | null = null;

        // Hono dispatches HEAD to the GET handler, so the query carries the
        // model for both; reading GET alone made HEAD generate the default.
        if (c.req.method === "GET" || c.req.method === "HEAD") {
            rawModel = c.req.query("model") || null;
        } else if (c.req.method === "POST") {
            const contentType = c.req.header("content-type") || "";
            if (contentType.includes("multipart/form-data")) {
                let formData = c.var.formData;
                try {
                    formData ??= await c.req.formData();
                } catch {
                    // Form parsing failed, use default
                }
                if (formData) {
                    rawModel = parseRawModel(formData.get("model"));
                    // Store formData to avoid re-parsing in route handlers
                    c.set("formData", formData);
                }
            } else if (hasJsonContentType(contentType)) {
                let body: { model?: string } | undefined;
                try {
                    body =
                        getValidatedJsonBody<{ model?: string }>(c.req) ||
                        ((await c.req.raw.clone().json()) as
                            | { model?: string }
                            | undefined);
                } catch {
                    throw new HTTPException(400, {
                        message: "Invalid JSON body",
                    });
                }
                rawModel = parseRawModel(body?.model);
            }
        }

        // Apply default based on event type
        const defaultModel =
            options?.defaultModel ||
            (eventType === "generate.text"
                ? DEFAULT_TEXT_MODEL
                : eventType === "generate.audio"
                  ? DEFAULT_AUDIO_MODEL
                  : eventType === "generate.embedding"
                    ? DEFAULT_EMBEDDING_MODEL
                    : eventType === "generate.realtime"
                      ? DEFAULT_REALTIME_MODEL
                      : DEFAULT_IMAGE_MODEL);
        const model = rawModel || defaultModel;
        // auth() runs before resolveModel on the authenticated generation
        // routes, so the caller identity is available to gate private
        // endpoints. If it isn't (unauthenticated path), callerUserId is
        // undefined and a private endpoint fails closed — never exposed.
        // Caller-selected models need their own permission. Declared
        // provider routes retain the public model's existing permission.
        const allowedModels = c.var.auth?.apiKey?.permissions?.models;
        // Another owner's agent running on the caller's key isn't the caller.
        const resolved = await resolveModelDefinition(
            model,
            eventType,
            c.env,
            isOwnAgentRun(
                c.var.auth?.user?.githubUsername,
                c.var.auth?.agentRun,
            )
                ? c.var.auth?.user?.id
                : undefined,
            options?.supportedEndpoint,
            (entry) =>
                keyAllowsModel(
                    allowedModels,
                    entry.id,
                    entry.definition,
                    options?.supportedEndpoint,
                ),
        );
        c.set("model", resolved);
        c.header(MODEL_REQUESTED_HEADER, resolved.resolved);
        await next();
    });
}
