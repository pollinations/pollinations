import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { every } from "hono/combine";
import { resolver as baseResolver, describeRoute } from "hono-openapi";
import type { Env } from "@/env.ts";
import { handleRegisterServer } from "@/image/handler.ts";
import { acceptsMarkdown } from "@/middleware/agent-discovery.ts";
import { auth } from "@/middleware/auth.ts";
import { balance } from "@/middleware/balance.ts";
import { prepareGenerationRequest } from "@/middleware/generation-cache.ts";
import { deduplicateGeneration } from "@/middleware/generation-deduplication.ts";
import { imageCache, model3dCache } from "@/middleware/media-cache.ts";
import { getRequiredSafetyFeatures, resolveModel } from "@/middleware/model.ts";
import { edgeRateLimit } from "@/middleware/rate-limit-edge.ts";
import { perRequestTextCache, textCache } from "@/middleware/text-cache.ts";
import { track } from "@/middleware/track.ts";
import { model3dRequestCost } from "@/model3d/handler.ts";
import { generateOcrResponse, ocrRequestCost } from "@/ocr/handler.ts";
import {
    MediaChatCompletionSchema,
    MediaResponseSchema,
    mediaResponseDescription,
} from "../media/response-output.ts";
import { mediaResponses } from "../media/responses.ts";
import { largeChatBody } from "../middleware/large-chat-body.ts";
import {
    ingestInputs,
    raiseInputError,
} from "../middleware/multipart-inputs.ts";
import { textBalanceNotice } from "../middleware/text-balance-notice.ts";
import { MAX_IMAGE_SIZE } from "../userImage.ts";
import {
    formatOpenAIImageResponse,
    handleImageGeneration,
    MAX_EDIT_IMAGES,
    mediaRequestPrice,
    prepareOpenAIImageEdit,
    prepareOpenAIImageGeneration,
} from "./images.ts";
import { modelListMarkdown } from "./model-list-markdown.ts";

// Wrapper for resolver that enables schema deduplication via $ref
// Schemas with .meta({ $id: "Name" }) will be extracted to components/schemas
const resolver = <T extends Parameters<typeof baseResolver>[0]>(schema: T) =>
    baseResolver(schema, { reused: "ref" });

import { createErrorResponseSchema } from "@shared/error.ts";
import { validator } from "@shared/middleware/validator.ts";
import { getPublicOrigin } from "@shared/public-origin.ts";
import { AUDIO_VOICES } from "@shared/registry/audio.ts";
import {
    DEFAULT_IMAGE_MODEL,
    getImageModelIds,
    getVideoModelIds,
} from "@shared/registry/image.ts";
import { ModelInfoSchema } from "@shared/registry/model-info.ts";
import { keyAllowsModel } from "@shared/registry/model-permissions.ts";
import {
    DEFAULT_3D_MODEL,
    getModel3dModelIds,
} from "@shared/registry/model3d.ts";
import {
    DEFAULT_REALTIME_MODEL,
    REALTIME_MODEL_NAMES,
} from "@shared/registry/realtime.ts";
import { getVisibleImageModels } from "@shared/registry/registry.ts";
import {
    CreateDecisionRequestSchema,
    CreateDecisionResponseSchema,
    DEFAULT_DECISION_MODEL,
} from "@shared/schemas/decisions.ts";
import {
    CreateChatCompletionRequestSchema,
    CreateChatCompletionResponseSchema,
    CreateImageEditRequestSchema,
    CreateImageRequestSchema,
    CreateImageResponseSchema,
    CreateResponseRequestSchema,
    CreateResponseResponseSchema,
    GetModelResponseSchema,
    GetModelsResponseSchema,
} from "@shared/schemas/openai.ts";
import { SafeSchema } from "@shared/schemas/safety.ts";
import {
    errorResponseDescriptions,
    mediaResponseHeaders,
} from "@shared/utils/api-docs.ts";
import { createFactory } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
    CreateEmbeddingRequestSchema,
    CreateEmbeddingResponseSchema,
} from "@/schemas/embeddings.ts";
import {
    FLUX_SIZE_DESCRIPTION,
    GenerateImageRequestQueryParamsSchema,
    GenerateVideoRequestQueryParamsSchema,
    IMAGE_DIMENSIONS_HEADER,
} from "@/schemas/image.ts";
import {
    Generate3dRequestBodySchema,
    Generate3dRequestQueryParamsSchema,
} from "@/schemas/model3d.ts";
import {
    ModelListHeadersSchema,
    ModelListQueryParamsSchema,
} from "@/schemas/models.ts";
import {
    CreateOcrRequestSchema,
    CreateOcrResponseSchema,
} from "@/schemas/ocr.ts";
import { RealtimeRequestQueryParamsSchema } from "@/schemas/realtime.ts";
import { GenerateTextRequestQueryParamsSchema } from "@/schemas/text.ts";
import { generateDecision } from "@/text/decisions/handler.ts";
import { generateCreateResponse } from "@/text/responses/handler.ts";
import { generationAccess } from "@/utils/generation-access.ts";
import {
    type GenerationModelEntry,
    getGenerationModelRegistry,
    getRetiredModelMessage,
} from "../model-registry.ts";
import {
    generateModerationResponse,
    moderationRequestCost,
} from "../moderations/handler.ts";
import {
    CreateModerationRequestSchema,
    CreateModerationResponseSchema,
    DEFAULT_MODERATION_MODEL,
} from "../schemas/moderations.ts";
import { handleSimpleAudio, speechAudioCache } from "./audio.ts";
import {
    generateChatCompletion,
    generateEmbeddingsResponse,
    generateImageVideo,
    generateModel3d,
    generateSimpleText,
    generateTextContent,
    simpleAudioQuerySchema,
    textBodyLimit,
    textRequestCost,
    urlOnlyBodyLimit,
} from "./generation-handlers.ts";
import {
    attachModelHealth,
    filterCatalogEntries,
    getModelHealthLookup,
} from "./model-catalog.ts";
import { handleRealtimeWebSocket } from "./realtime.ts";

const ModelInfoListSchema = z.array(ModelInfoSchema).meta({
    description: "List of models with pricing and metadata",
});

// Multipart edits are parsed manually; describe only the fields that parser reads.
const ImageEditUploadSchema = z.union([
    z.file(),
    z.string(),
    z.array(z.union([z.file(), z.string()])).min(1),
]);
const ImageEditMultipartSchema = z
    .intersection(
        CreateImageEditRequestSchema.omit({ image: true, n: true }),
        z.union([
            z.object({ image: ImageEditUploadSchema }).passthrough(),
            z.object({ "image[]": ImageEditUploadSchema }).passthrough(),
        ]),
    )
    .meta({
        description:
            "Provide source files or URLs using image or image[]. Repeat either field for multiple images.",
    });

// Build dynamic model lists from registry for use in API descriptions,
// leaving out hidden models as /models does
const visibleImageIds = new Set<string>(getVisibleImageModels());
const imageModelNames = getImageModelIds()
    .filter((id) => visibleImageIds.has(id))
    .map((id) => `\`${id}\``)
    .join(", ");

const videoModelNames = getVideoModelIds()
    .filter((id) => visibleImageIds.has(id))
    .map((id) => `\`${id}\``)
    .join(", ");

const model3dModelNames = getModel3dModelIds()
    .map((id) => `\`${id}\``)
    .join(", ");

function describeRealtimeWebSocket(path: "/realtime" | "/v1/realtime") {
    return describeRoute({
        tags: ["🎙️ Realtime"],
        summary: "Realtime WebSocket",
        description: [
            "OpenAI-compatible Realtime WebSocket for voice, multimodal, and transcription sessions.",
            "",
            `Connect with \`wss://gen.pollinations.ai${path}?model=${DEFAULT_REALTIME_MODEL}\` and send/receive OpenAI Realtime JSON events over the socket. Selecting \`elevenlabs/scribe-v2-realtime\`, \`elevenlabs/scribe-v3-live\`, or \`google/gemini-3.5-transcribe-live\` opens a transcription session automatically.`,
            "Server clients can authenticate with `Authorization: Bearer <key>`. Browser WebSocket clients pass their user-authorized secret key (`sk_`) in `?key=`.",
            "",
            `**Models:** ${REALTIME_MODEL_NAMES.map((model) => `\`${model}\``).join(", ")}.`,
            "",
            "The handshake checks the account balance and key budget. A budgeted key reserves the estimate until the session closes. Billing is based on actual usage. A budget refusal returns HTTP 402 without a charge.",
        ].join("\n"),
        responses: {
            101: {
                description: "WebSocket connection established",
            },
            ...errorResponseDescriptions(401, 402, 403, 429, 500, 503),
            400: {
                description:
                    "Invalid request or failed WebSocket handshake. A provider can return its own error body.",
                content: {
                    "application/json": {
                        schema: resolver(
                            z.union([
                                createErrorResponseSchema(400),
                                z.object({
                                    error: z.object({
                                        code: z.string(),
                                        message: z.string(),
                                    }),
                                }),
                            ]),
                        ),
                    },
                },
            },
            426: {
                description: "Send a WebSocket upgrade to open a session.",
                content: {
                    "text/plain": { schema: { type: "string" as const } },
                },
            },
        },
    });
}

const factory = createFactory<Env>();

const imageResponseHeaders = {
    ...mediaResponseHeaders,
    [IMAGE_DIMENSIONS_HEADER]: {
        description:
            "Produced FLUX Schnell image dimensions in pixels as WIDTHxHEIGHT. Older cached images may omit this header.",
        schema: { type: "string" as const },
        example: "1024x704",
    },
};

// Shared handler for image and video generation (used by both /image/ and /video/ routes)
const imageVideoHandlers = factory.createHandlers(
    track("generate.image"),
    imageCache,
    every(mediaRequestPrice, generationAccess),
    deduplicateGeneration,
    generateImageVideo,
);

// 3D shares the image event type to avoid changing Tinybird consumers.
const model3dHandlers = factory.createHandlers(
    resolveModel("generate.image", { defaultModel: DEFAULT_3D_MODEL }),
    track("generate.image"),
    model3dCache,
    every(model3dRequestCost, generationAccess),
    deduplicateGeneration,
    generateModel3d,
);

// Group access/coordination to stay within Hono's typed handler-count limit.
const chatCompletionHandlers = factory.createHandlers(
    every(largeChatBody, textBodyLimit),
    validator("json", CreateChatCompletionRequestSchema),
    mediaResponses("chat/completions"),
    resolveModel("generate.text", {
        supportedEndpoint: "/v1/chat/completions",
    }),
    every(textBalanceNotice, track("generate.text")),
    textCache,
    every(textRequestCost, generationAccess, deduplicateGeneration),
    generateChatCompletion,
);

const decisionHandlers = factory.createHandlers(
    textBodyLimit,
    validator("json", CreateDecisionRequestSchema),
    resolveModel("generate.text", {
        defaultModel: DEFAULT_DECISION_MODEL,
        supportedEndpoint: "/alpha/decisions",
    }),
    track("generate.text"),
    textCache,
    every(textRequestCost, generationAccess, deduplicateGeneration),
    generateDecision,
);

// Shared by `/alpha/decisions` and its TypeSafe-path alias `/v1/systemone`.
const decisionResponses = {
    200: {
        description: "Decision answers with token usage",
        content: {
            "application/json": {
                schema: resolver(CreateDecisionResponseSchema),
            },
        },
    },
    ...errorResponseDescriptions(400, 401, 402, 403, 429, 500, 502),
};

const responsesHandlers = factory.createHandlers(
    textBodyLimit,
    validator("json", CreateResponseRequestSchema),
    mediaResponses("responses"),
    resolveModel("generate.text", { supportedEndpoint: "/v1/responses" }),
    every(textBalanceNotice, track("generate.text")),
    textCache,
    every(textRequestCost, generationAccess, deduplicateGeneration),
    generateCreateResponse,
);

// Helper to filter models by API key permissions and paid balance.
function filterEntriesByPermissions(
    entries: GenerationModelEntry[],
    allowedModels: string[] | undefined,
    hasPaidBalance?: boolean,
): GenerationModelEntry[] {
    return entries.filter((entry) => {
        if (!keyAllowsModel(allowedModels, entry.id, entry.definition)) {
            return false;
        }
        if (entry.info.paid_only && hasPaidBalance === false) return false;
        return true;
    });
}

// Check if authenticated user has paid balance (pack > 0)
// Auth middleware already fetches the full user row (SELECT *), so no extra DB query needed.
// Returns undefined if no user (unauthenticated), true/false otherwise.
// biome-ignore lint/suspicious/noExplicitAny: User type doesn't include balance fields from SELECT *
function hasPaidBalance(c: any): boolean | undefined {
    const user = c.var?.auth?.user;
    if (!user) return undefined;
    // A Quest-balance-only key can't use paid-only models whatever the balance.
    if (c.var.auth.apiKey?.questPollenOnly) return false;
    return (user.packBalance ?? 0) > 0;
}

// Factory for model-list endpoints. Permission filtering always happens before
// the optional discovery-only source filter and the default health attach.
const modelsListHandler = (
    getEntries: (
        c: Context<Env>,
    ) => GenerationModelEntry[] | Promise<GenerationModelEntry[]>,
) =>
    [
        validator("query", ModelListQueryParamsSchema),
        validator("header", ModelListHeadersSchema),
        async (c: Context<Env>) => {
            const allowedModels = c.var.auth?.apiKey?.permissions?.models;
            const paidBalance = hasPaidBalance(c);
            const entries = filterEntriesByPermissions(
                await getEntries(c),
                allowedModels,
                paidBalance,
            );
            const catalog = await filterCatalogEntries(c, entries);
            const models = catalog.map((entry) =>
                entry.fallbackEntries?.length
                    ? {
                          ...entry.info,
                          required_safety: getRequiredSafetyFeatures(entry),
                      }
                    : entry.info,
            );
            // An agent picking a model pays for every byte it reads, and the
            // JSON list is hundreds of KB. An explicit `Accept: text/markdown`
            // gets one line per model instead; anything else keeps the JSON.
            // Both bodies depend on Accept, so caches must key on it.
            c.header("Vary", "Accept", { append: true });
            if (
                acceptsMarkdown(
                    c.req.header("accept") ?? "",
                    "application/json",
                )
            ) {
                // The list also depends on the key and the model-filter
                // headers, and Cloudflare ignores Vary, so nothing may store it.
                c.header("Cache-Control", "no-store");
                return c.body(
                    modelListMarkdown(models, getPublicOrigin(c)),
                    200,
                    { "Content-Type": "text/markdown; charset=utf-8" },
                );
            }
            return c.json(models);
        },
    ] as const;

async function getVisibleModelEntries(c: Context<Env>) {
    return (await getGenerationModelRegistry(c.env)).visibleEntries(
        c.var.auth?.user?.id,
    );
}

async function getVisibleModelEntriesForEventType(
    c: Context<Env>,
    eventType: GenerationModelEntry["eventType"],
) {
    return (await getVisibleModelEntries(c)).filter(
        (entry) => entry.eventType === eventType,
    );
}

// "3d" models share the "generate.image" EventType with image/video models
// (see model-registry.ts's eventTypeForCategory), so /3d/models and
// /image/models must additionally split on category.
async function getVisibleModel3dEntries(c: Context<Env>) {
    return (
        await getVisibleModelEntriesForEventType(c, "generate.image")
    ).filter((entry) => entry.definition.category === "3d");
}

async function getVisibleImageAndVideoEntries(c: Context<Env>) {
    return (
        await getVisibleModelEntriesForEventType(c, "generate.image")
    ).filter((entry) => entry.definition.category !== "3d");
}

// Video models share the "generate.image" event type with image models, so
// filter by category to return a video-only list for /video/models.
async function getVisibleVideoModelEntries(c: Context<Env>) {
    return (
        await getVisibleModelEntriesForEventType(c, "generate.image")
    ).filter((entry) => entry.definition.category === "video");
}

// Single OpenAI-compatible mapper shared by /v1/models (list) and
// /v1/models/:model (retrieve). `created` derives from the registry addedDate
// so both endpoints return stable timestamps instead of per-request wall-clock
// values.
function toOpenAIModelEntry(entry: GenerationModelEntry) {
    return {
        id: entry.info.name,
        object: "model" as const,
        created: Math.floor(entry.definition.addedDate / 1000),
        owned_by: entry.info.publisher,
        aliases: entry.info.aliases,
        category: entry.info.category,
        community: entry.info.community,
        // Open WebUI's model tag shape; its model picker filters by these.
        tags: [
            { name: entry.info.category },
            ...(entry.info.community ? [{ name: "community" }] : []),
            ...(entry.info.agent ? [{ name: "agent" }] : []),
        ],
        title: entry.info.title,
        description: entry.info.description,
        input_modalities: entry.info.input_modalities,
        output_formats: entry.info.output_formats,
        output_modalities: entry.info.output_modalities,
        required_safety: getRequiredSafetyFeatures(entry),
        supported_endpoints: entry.supportedEndpoints,
        ...(entry.info.agent && { agent: true }),
        ...(entry.info.base_model && {
            base_model: entry.info.base_model,
        }),
        ...(entry.info.mcp_servers && {
            mcp_servers: entry.info.mcp_servers,
        }),
        paid_only: entry.info.paid_only,
        pricing: entry.info.pricing,
        pricing_units: entry.info.pricing_units,
        ...(entry.info.pricing_variants && {
            pricing_variants: entry.info.pricing_variants,
        }),
        ...(entry.info.pricing_default_label && {
            pricing_default_label: entry.info.pricing_default_label,
        }),
        ...(entry.info.pricing_dimensions && {
            pricing_dimensions: entry.info.pricing_dimensions,
        }),
        ...(entry.info.pricing_adjustments && {
            pricing_adjustments: entry.info.pricing_adjustments,
        }),
        ...(entry.info.flat_rate !== undefined && {
            flat_rate: entry.info.flat_rate,
        }),
        ...(entry.info.is_specialized && { is_specialized: true }),
        top_provider: {
            max_completion_tokens: entry.info.max_completion_tokens ?? null,
        },
        capabilities: entry.info.capabilities,
        supported_parameters: entry.info.supported_parameters,
        ...(entry.info.tools && { tools: entry.info.tools }),
        ...(entry.info.reasoning && { reasoning: entry.info.reasoning }),
        ...(entry.info.alpha && { alpha: entry.info.alpha }),
        ...(entry.info.supports_streaming === false && {
            supports_streaming: false,
        }),
        ...(entry.info.context_length && {
            context_length: entry.info.context_length,
        }),
        ...(entry.info.per_user_rpm !== undefined && {
            per_user_rpm: entry.info.per_user_rpm,
        }),
        video_capabilities: entry.info.video_capabilities,
        min_duration: entry.info.min_duration,
        max_duration: entry.info.max_duration,
        default_duration: entry.info.default_duration,
        allowed_durations: entry.info.allowed_durations,
        resolutions: entry.info.resolutions,
        aspect_ratios: entry.info.aspect_ratios,
        sizes: entry.info.sizes,
        voices: entry.info.voices,
        max_reference_images: entry.info.max_reference_images,
        max_reference_videos: entry.info.max_reference_videos,
        max_reference_audios: entry.info.max_reference_audios,
        audio_input_constraints: entry.info.audio_input_constraints,
        transcription_options: entry.info.transcription_options,
        ...(entry.info.health && { health: entry.info.health }),
    };
}

// Resolve one model by ID or alias against the caller-visible registry view.
// Returns null when unknown, unavailable, or a private community model owned by
// someone else.
async function resolveVisibleModelEntry(
    c: Context<Env>,
    modelId: string,
): Promise<GenerationModelEntry | null> {
    const entry = (await getGenerationModelRegistry(c.env)).resolve(modelId);
    if (!entry) return null;
    if (!entry.visible) {
        const endpoint = entry.communityEndpoint;
        if (
            endpoint?.visibility !== "private" ||
            endpoint.ownerUserId !== c.var.auth?.user?.id
        ) {
            return null;
        }
    }
    return entry;
}

export const proxyRoutes = new Hono<Env>()
    // Edge rate limiter: first line of defense (10 req/s per IP)
    .use("*", edgeRateLimit)
    // These routes parse the body before auth, so cap it first.
    .use("/v1/images/*", textBodyLimit)
    .use("/3d/*", urlOnlyBodyLimit)
    .use(
        "/register",
        bodyLimit({
            maxSize: 64 * 1024,
            onError: () => {
                throw new HTTPException(413, {
                    message:
                        "Request body exceeds the 64 KiB limit. Send only the url and type fields.",
                });
            },
        }),
    )
    // Optional auth for models endpoints - doesn't require auth but uses it if provided
    .use("/v1/models", auth())
    // Canonical IDs contain slashes (`openai/gpt-5-nano`), so match the rest
    // of the path instead of one segment.
    .use("/v1/models/:model{.+}", auth())
    .use("/image/models", auth())
    .use("/3d/models", auth())
    .use("/video/models", auth())
    .use("/text/models", auth())
    .use("/audio/models", auth())
    .use("/embeddings/models", auth())
    .use("/models", auth())
    .get(
        "/v1/models",
        describeRoute({
            tags: ["🤖 Models"],
            security: [],
            summary: "List Models (OpenAI-compatible)",
            description:
                'Returns available models in the OpenAI-compatible format (`{object: "list", data: [...]}`), with Pollinations pricing and capability extensions. Official models are ordered by modality (text, decision, image, video, 3D, audio, realtime, embedding, OCR), with each configured default first, followed by stable and then alpha/preview models from newest to oldest. Community models follow from newest to oldest. Use `/models`, `/text/models`, `/image/models`, `/audio/models`, or `/embeddings/models` for richer metadata. When authenticated: the owner\'s private community models are included, models are filtered by key permissions, and `paid_only` models are hidden if the account has no paid balance or the key only spends the Quest balance. Each entry includes a `health` field (`status`, `success_rate`, `requests`, `listed`) summarizing the last 50 eligible final requests within seven days for community models and agents and the last 24 hours for other models, refreshed roughly every 60s. Public community models and agents with at least 5 requests at or below 80% success, and agents whose base model no longer exists, are omitted from lists; a hidden model returns only above 85%; official models and models with fewer than 5 requests remain listed. Use `?reliability=all` to bypass this reliability filter. Pass `?community=false` to exclude community models or `?community=true` to return only community models.',
            responses: {
                200: {
                    description: "Success",
                    content: {
                        "application/json": {
                            schema: resolver(GetModelsResponseSchema),
                        },
                    },
                },
                ...errorResponseDescriptions(400, 500),
            },
        }),
        validator("query", ModelListQueryParamsSchema),
        validator("header", ModelListHeadersSchema),
        async (c) => {
            const allowedModels = c.var.auth?.apiKey?.permissions?.models;
            const paidBalance = hasPaidBalance(c);
            const modelEntries = await filterCatalogEntries(
                c,
                filterEntriesByPermissions(
                    await getVisibleModelEntries(c),
                    allowedModels,
                    paidBalance,
                ),
            );
            return c.json({
                object: "list" as const,
                data: modelEntries.map(toOpenAIModelEntry),
            });
        },
    )
    .get(
        "/v1/models/:model{.+}",
        describeRoute({
            tags: ["🤖 Models"],
            security: [],
            summary: "Retrieve Model (OpenAI-compatible)",
            description:
                "Returns a single model by ID or alias in the OpenAI-compatible format, resolved to its canonical ID with stable created timestamps and Pollinations pricing and capability extensions. Manual visibility, API-key model permissions, and paid-only rules match the list endpoint. Retrieval does not apply the automatic reliability filter. Metadata matches the `/v1/models?reliability=all` entry, including `health`. Returns 404 when the model does not exist or is not accessible to the caller.",
            responses: {
                200: {
                    description: "Success",
                    content: {
                        "application/json": {
                            schema: resolver(GetModelResponseSchema),
                        },
                    },
                },
                ...errorResponseDescriptions(400, 401, 404, 500),
            },
        }),
        async (c) => {
            // Unknown, hidden, permission-filtered, and unaffordable models
            // all collapse to the same 404 so the endpoint does not leak
            // existence information.
            const modelId = c.req.param("model");
            const visible = await resolveVisibleModelEntry(c, modelId);
            if (!visible) {
                throw new HTTPException(404, {
                    message:
                        getRetiredModelMessage(modelId) ??
                        `Model '${modelId}' not found`,
                });
            }
            // Same permission and paid-only semantics as the list endpoint.
            const [entry] = filterEntriesByPermissions(
                [visible],
                c.var.auth?.apiKey?.permissions?.models,
                hasPaidBalance(c),
            );
            if (!entry) {
                throw new HTTPException(404, {
                    message: `Model '${modelId}' not found`,
                });
            }
            // Same shared mapper as the list endpoint, so retrieve and list
            // return byte-identical entries for the same model.
            const lookup = await getModelHealthLookup(c.env, [entry]);
            return c.json(toOpenAIModelEntry(attachModelHealth(entry, lookup)));
        },
    )
    .get(
        "/models",
        describeRoute({
            tags: ["🤖 Models"],
            security: [],
            summary: "List Models",
            description:
                "Returns all available models with pricing, capabilities, and metadata. Official models are ordered by modality (text, decision, image, video, 3D, audio, realtime, embedding, OCR), with each configured default first, followed by stable and then alpha/preview models from newest to oldest. Community models follow from newest to oldest. When authenticated: the owner's private community models are included, models are filtered by key permissions, and `paid_only` models are hidden if the account has no paid balance or the key only spends the Quest balance. Each entry includes a `health` field (`status`, `success_rate`, `requests`, `listed`) summarizing the last 50 eligible final requests within seven days for community models and agents and the last 24 hours for other models, refreshed roughly every 60s. Public community models and agents with at least 5 requests at or below 80% success, and agents whose base model no longer exists, are omitted from lists; a hidden model returns only above 85%; official models and models with fewer than 5 requests remain listed. Use `?reliability=all` to bypass this reliability filter. Pass `?community=false` to exclude community models or `?community=true` to return only community models.",
            responses: {
                200: {
                    description: "Success",
                    content: {
                        "application/json": {
                            schema: resolver(ModelInfoListSchema),
                        },
                    },
                },
                ...errorResponseDescriptions(400, 500),
            },
        }),
        ...modelsListHandler(getVisibleModelEntries),
    )
    .get(
        "/3d/models",
        describeRoute({
            tags: ["🤖 Models"],
            security: [],
            summary: "List 3D Models",
            description:
                "Returns all available 3D model generation models with pricing, capabilities, and metadata. When authenticated: models are filtered by key permissions, and `paid_only` models are hidden if the account has no paid balance or the key only spends the Quest balance. Each entry includes a `health` field (`status`, `success_rate`, `requests`, `listed`) summarizing the last 50 eligible final requests within seven days for community models and agents and the last 24 hours for other models, refreshed roughly every 60s. Public community models and agents with at least 5 requests at or below 80% success, and agents whose base model no longer exists, are omitted from lists; a hidden model returns only above 85%; official models and models with fewer than 5 requests remain listed. Use `?reliability=all` to bypass this reliability filter. Pass `?community=false` to exclude community models or `?community=true` to return only community models.",
            responses: {
                200: {
                    description: "Success",
                    content: {
                        "application/json": {
                            schema: resolver(ModelInfoListSchema),
                        },
                    },
                },
                ...errorResponseDescriptions(400, 500),
            },
        }),
        ...modelsListHandler(getVisibleModel3dEntries),
    )
    .get(
        "/image/models",
        describeRoute({
            tags: ["🤖 Models"],
            security: [],
            summary: "List Image & Video Models",
            description:
                "Returns all available image and video generation models with pricing, capabilities, and metadata. Video models are included here. Check the `output_modalities` field to distinguish image vs video models. When authenticated: models are filtered by key permissions, and `paid_only` models are hidden if the account has no paid balance or the key only spends the Quest balance. Each entry includes a `health` field (`status`, `success_rate`, `requests`, `listed`) summarizing the last 50 eligible final requests within seven days for community models and agents and the last 24 hours for other models, refreshed roughly every 60s. Public community models and agents with at least 5 requests at or below 80% success, and agents whose base model no longer exists, are omitted from lists; a hidden model returns only above 85%; official models and models with fewer than 5 requests remain listed. Use `?reliability=all` to bypass this reliability filter. Pass `?community=false` to exclude community models or `?community=true` to return only community models.",
            responses: {
                200: {
                    description: "Success",
                    content: {
                        "application/json": {
                            schema: resolver(ModelInfoListSchema),
                        },
                    },
                },
                ...errorResponseDescriptions(400, 500),
            },
        }),
        ...modelsListHandler(getVisibleImageAndVideoEntries),
    )
    .get(
        "/video/models",
        describeRoute({
            tags: ["🤖 Models"],
            security: [],
            summary: "List Video Models",
            description:
                "Returns all available video generation models with pricing, capabilities, and metadata. When authenticated: models are filtered by key permissions, and `paid_only` models are hidden if the account has no paid balance or the key only spends the Quest balance. Each entry includes a `health` field (`status`, `success_rate`, `requests`, `listed`) summarizing the last 50 eligible final requests within seven days for community models and agents and the last 24 hours for other models, refreshed roughly every 60s. Public community models and agents with at least 5 requests at or below 80% success, and agents whose base model no longer exists, are omitted from lists; a hidden model returns only above 85%; official models and models with fewer than 5 requests remain listed. Use `?reliability=all` to bypass this reliability filter. Pass `?community=false` to exclude community models or `?community=true` to return only community models.",
            responses: {
                200: {
                    description: "Success",
                    content: {
                        "application/json": {
                            schema: resolver(ModelInfoListSchema),
                        },
                    },
                },
                ...errorResponseDescriptions(400, 500),
            },
        }),
        ...modelsListHandler(getVisibleVideoModelEntries),
    )
    .get(
        "/text/models",
        describeRoute({
            tags: ["🤖 Models"],
            security: [],
            summary: "List Text Models (Detailed)",
            description:
                "Returns all available text generation and community text models with pricing, capabilities, and metadata including context window size, supported modalities, and tool support. When authenticated: the owner's private community models are included, models are filtered by key permissions, and `paid_only` models are hidden if the account has no paid balance or the key only spends the Quest balance. Each entry includes a `health` field (`status`, `success_rate`, `requests`, `listed`) summarizing the last 50 eligible final requests within seven days for community models and agents and the last 24 hours for other models, refreshed roughly every 60s. Public community models and agents with at least 5 requests at or below 80% success, and agents whose base model no longer exists, are omitted from lists; a hidden model returns only above 85%; official models and models with fewer than 5 requests remain listed. Use `?reliability=all` to bypass this reliability filter. Pass `?community=false` to exclude community models or `?community=true` to return only community models.",
            responses: {
                200: {
                    description: "Success",
                    content: {
                        "application/json": {
                            schema: resolver(ModelInfoListSchema),
                        },
                    },
                },
                ...errorResponseDescriptions(400, 500),
            },
        }),
        ...modelsListHandler((c) =>
            getVisibleModelEntriesForEventType(c, "generate.text"),
        ),
    )
    .get(
        "/audio/models",
        describeRoute({
            tags: ["🤖 Models"],
            security: [],
            summary: "List Audio Models",
            description:
                "Returns all available audio models (text-to-speech, music generation, and transcription) with pricing, capabilities, and metadata. When authenticated: models are filtered by key permissions, and `paid_only` models are hidden if the account has no paid balance or the key only spends the Quest balance. Each entry includes a `health` field (`status`, `success_rate`, `requests`, `listed`) summarizing the last 50 eligible final requests within seven days for community models and agents and the last 24 hours for other models, refreshed roughly every 60s. Public community models and agents with at least 5 requests at or below 80% success, and agents whose base model no longer exists, are omitted from lists; a hidden model returns only above 85%; official models and models with fewer than 5 requests remain listed. Use `?reliability=all` to bypass this reliability filter. Pass `?community=false` to exclude community models or `?community=true` to return only community models.",
            responses: {
                200: {
                    description: "Success",
                    content: {
                        "application/json": {
                            schema: resolver(ModelInfoListSchema),
                        },
                    },
                },
                ...errorResponseDescriptions(400, 500),
            },
        }),
        ...modelsListHandler((c) =>
            getVisibleModelEntriesForEventType(c, "generate.audio"),
        ),
    )
    .get(
        "/embeddings/models",
        describeRoute({
            tags: ["🔢 Embeddings"],
            security: [],
            summary: "List Embedding Models",
            description:
                "Returns available embedding models with pricing, capabilities, and supported input modalities. When authenticated: models are filtered by key permissions, and `paid_only` models are hidden if the account has no paid balance or the key only spends the Quest balance. Each entry includes a `health` field (`status`, `success_rate`, `requests`, `listed`) summarizing the last 50 eligible final requests within seven days for community models and agents and the last 24 hours for other models, refreshed roughly every 60s. Public community models and agents with at least 5 requests at or below 80% success, and agents whose base model no longer exists, are omitted from lists; a hidden model returns only above 85%; official models and models with fewer than 5 requests remain listed. Use `?reliability=all` to bypass this reliability filter. Pass `?community=false` to exclude community models or `?community=true` to return only community models.",
            responses: {
                200: {
                    description: "Success",
                    content: {
                        "application/json": {
                            schema: resolver(ModelInfoListSchema),
                        },
                    },
                },
                ...errorResponseDescriptions(400, 500),
            },
        }),
        ...modelsListHandler((c) =>
            getVisibleModelEntriesForEventType(c, "generate.embedding"),
        ),
    )
    .post("/register", handleRegisterServer)
    .get("/register", handleRegisterServer)
    // Auth required for all endpoints below (API key only - no session cookies)
    .use(auth())
    .use(balance)
    .get(
        "/realtime",
        describeRealtimeWebSocket("/realtime"),
        validator("query", RealtimeRequestQueryParamsSchema),
        resolveModel("generate.realtime", {
            supportedEndpoint: "/realtime",
        }),
        handleRealtimeWebSocket,
    )
    .get(
        "/v1/realtime",
        describeRealtimeWebSocket("/v1/realtime"),
        validator("query", RealtimeRequestQueryParamsSchema),
        resolveModel("generate.realtime", {
            supportedEndpoint: "/v1/realtime",
        }),
        handleRealtimeWebSocket,
    )
    .post(
        "/v1/chat/completions",
        describeRoute({
            tags: ["✍️ Text"],
            summary: "Chat Completions",
            description: [
                "Generate text responses using AI models. Fully compatible with the OpenAI Chat Completions API. Use an OpenAI SDK by pointing it to `https://gen.pollinations.ai/v1`.",
                "",
                "Supports streaming, function calling, vision (image input), structured outputs, and reasoning/thinking modes depending on the model.",
                "JSON request bodies may be up to 100 MiB when inline media use image_url.url, video_url.url, or file.file_url data URIs. Larger requests also accept PDF file_data on OpenRouter models (a PDF data URI or raw base64 with mime_type application/pdf). For requests over 16 MiB, each inline media item may be up to 20 MiB and the chat JSON must shrink below 16 MiB after media are replaced with URLs. Stored media are unlisted but publicly readable for provider access; retention is 30 days.",
                "",
                "Successful text JSON responses contain usage. Text streams contain a usage chunk before `[DONE]`; missing text-provider usage fails the response.",
                "",
                "Metadata is passed unchanged to endpoint agents; see the agent’s documentation for supported keys.",
                "",
                "Identical requests may be answered from a shared cache. Change the prompt or `seed` to get a new answer.",
                "",
                mediaResponseDescription,
            ].join("\n"),
            responses: {
                200: {
                    description: "Chat completion JSON or SSE stream",
                    headers: mediaResponseHeaders,
                    content: {
                        "application/json": {
                            schema: resolver(
                                z.union([
                                    CreateChatCompletionResponseSchema,
                                    MediaChatCompletionSchema,
                                ]),
                            ),
                        },
                        "text/event-stream": {
                            schema: resolver(
                                z.string().meta({
                                    description:
                                        "OpenAI-compatible Chat Completions SSE events ending with data: [DONE]. Text models include a usage chunk; media models omit it.",
                                }),
                            ),
                        },
                    },
                },
                ...errorResponseDescriptions(
                    400,
                    401,
                    402,
                    403,
                    413,
                    429,
                    500,
                    502,
                ),
            },
        }),
        ...chatCompletionHandlers,
    )
    .post(
        "/alpha/decisions",
        describeRoute({
            tags: ["✍️ Text"],
            summary: "Create Decision",
            description: [
                "Answer typed questions about a state and get calibrated probabilities instead of free text. Request-compatible with the OpenRouter decisions API.",
                "",
                "Each question is one of three types. `choice` selects among named options and returns the chosen key with per-option probabilities. `score` rates on an ordered scale and returns a fractional position plus a `legend` mapping each index back to its rung. Read the legend before interpreting the score. `noul` returns the probability that a yes/no proposition is true.",
                "",
                "Questions are answered independently and returned under the keys you supplied. `state`, `instructions`, and criteria values accept a string or arbitrary JSON.",
                "",
                "Confidence can stay high when facts are missing, so supply the facts that matter. Counting, arithmetic, and date comparisons belong in your code, not in a question.",
                "",
                "Models that support this endpoint list `/alpha/decisions` in `supported_endpoints`. The response is JSON only; there is no streaming.",
            ].join("\n"),
            responses: decisionResponses,
        }),
        ...decisionHandlers,
    )
    .post(
        "/v1/systemone",
        describeRoute({
            tags: ["✍️ Text"],
            summary: "Create Decision (System One path)",
            description:
                "TypeSafe's System One path for clients that append `/v1/systemone` to a base URL. Same request, response, models, and billing as `POST /alpha/decisions`.",
            responses: decisionResponses,
        }),
        ...decisionHandlers,
    )
    .post(
        "/v1/responses",
        describeRoute({
            tags: ["✍️ Text"],
            summary: "Create Response",
            description: [
                "Generate a stateless OpenAI-compatible Response through a model that advertises `/v1/responses` in `supported_endpoints`.",
                "JSON request bodies may be up to 32 MiB, including inline images.",
                "",
                "Built-in models use their configured Responses URL. Community text models and endpoint agents registered with the Responses API use their selected URL for both Responses and adapted Chat requests. Managed prompt agents serialize Responses JSON and SSE around their configured prompt and MCP tool loop. Every other text model, including community models registered with Chat Completions, runs through the Chat Completions pipeline with the same billing, key permissions, safety, rate limits, caching and fallback; `max_tool_calls`, automatic `truncation`, `top_logprobs` and hosted tools return 400 on these models.",
                "",
                "OpenAI prompt_cache_options and prompt_cache_breakpoint controls pass through direct Responses requests and Chat requests adapted to Responses. Managed prompt agents preserve caller breakpoints or apply an explicit breakpoint after their configured static prompt.",
                "",
                "Response storage, previous response IDs, conversations, background execution, and item references are not supported; encrypted reasoning items may be replayed in input. Prompt and code agents execute their own tools on the server and return caller-supplied function calls for the client to execute. Replay output items with matching function_call_output results to continue. Completed MCP pairs are history, not client tool requests. Caller tool names must not start with mcp__; tool_choice supports only auto.",
                "",
                "Successful text JSON responses and terminal streaming events contain usage; missing text-provider usage fails the response.",
                "",
                "Metadata is passed unchanged to endpoint agents; see the agent’s documentation for supported keys.",
                "",
                mediaResponseDescription,
            ].join("\n"),
            responses: {
                200: {
                    description: "Responses JSON or semantic Responses SSE",
                    headers: mediaResponseHeaders,
                    content: {
                        "application/json": {
                            schema: resolver(
                                z.union([
                                    CreateResponseResponseSchema,
                                    MediaResponseSchema,
                                ]),
                            ),
                        },
                        "text/event-stream": {
                            schema: resolver(
                                z.string().meta({
                                    description:
                                        "Responses API SSE events ending with response.completed, response.incomplete, or response.failed. Text models include usage; media models return usage: null. A data: [DONE] marker may follow.",
                                }),
                            ),
                        },
                    },
                },
                ...errorResponseDescriptions(
                    400,
                    401,
                    402,
                    403,
                    413,
                    429,
                    500,
                    502,
                ),
            },
        }),
        ...responsesHandlers,
    )
    .post(
        "/v1/embeddings",
        describeRoute({
            tags: ["🔢 Embeddings"],
            summary: "Create Embeddings",
            description: [
                "Generate vector embeddings with an OpenAI-compatible response format.",
                "",
                "**Models:** `google/gemini-embedding-2` supports text, image, audio, and video. `cohere/embed-v4.0` and `cohere/embed-v5.0-fast` support text and one image per input. OpenAI and Qwen embedding models are text-only.",
                "",
                "**Input:** Pass a string, an array of up to 32 strings, or supported multimodal content parts (`text`, `image_url`, `input_audio`, `video_url`) in the `input` field.",
                "",
                "**Retrieval roles:** Use `task_type` with Gemini text input; it is converted to the model's recommended prompt instruction. Use `input_type` (`query` or `document`) with Cohere.",
                "",
                "**Billing:** Gemini task instructions count toward prompt token usage. Cohere Embed 5 Fast bills text and image tokens at their respective rates. Cohere Embed 4 bills the combined usage for requests containing an image at the image-input rate.",
                "",
                "**Gemini migration:** `google/gemini-embedding-2` uses the GA embedding space. Do not mix preview-era and GA vectors; re-embed stored `google/gemini-embedding-2` data before comparing it with new results.",
                "",
                "**Dimensions:** Defaults are model-specific. Qwen supports up to 4096; Gemini and OpenAI large up to 3072; OpenAI small up to 1536; Cohere Embed 4 supports 256, 512, 1024, or 1536. Embed 5 Fast also supports 768 and 2048.",
            ].join("\n"),
            responses: {
                200: {
                    description: "Success",
                    content: {
                        "application/json": {
                            schema: resolver(CreateEmbeddingResponseSchema),
                        },
                    },
                },
                ...errorResponseDescriptions(400, 401, 402, 403, 429, 500),
            },
        }),
        textBodyLimit,
        validator("json", CreateEmbeddingRequestSchema),
        resolveModel("generate.embedding"),
        track("generate.embedding"),
        prepareGenerationRequest,
        textCache,
        generationAccess,
        deduplicateGeneration,
        generateEmbeddingsResponse,
    )
    .post(
        "/v1/moderations",
        describeRoute({
            tags: ["Safety"],
            summary: "Create Moderation",
            description: [
                "Classify a string or up to 32 strings in order. Text only. Paid credit is required. Each completed input is billed even if a later input fails.",
                "The default `qwen-safety` flags Unsafe and Controversial verdicts. It reports violence, illicit, sexual and self-harm with binary scores (0 or 1) and bills by token.",
                "`guardrails` checks up to 50,000 characters per input and bills each input in units of up to 1,000 characters. It maps hate, insults (harassment), sexual content, violence and misconduct (illicit) when assessed. Confidence scores are 0, 0.33, 0.66 or 1. Only detected or blocked categories set `flagged`. Prompt attacks are excluded.",
                "Other categories have empty applied input types and zero scores. An input may be flagged without a matching category.",
            ].join("\n\n"),
            responses: {
                200: {
                    description: "Success",
                    content: {
                        "application/json": {
                            schema: resolver(CreateModerationResponseSchema),
                        },
                    },
                },
                ...errorResponseDescriptions(
                    400,
                    401,
                    402,
                    403,
                    413,
                    429,
                    500,
                    502,
                ),
            },
        }),
        textBodyLimit,
        validator("json", CreateModerationRequestSchema),
        resolveModel("generate.text", {
            defaultModel: DEFAULT_MODERATION_MODEL,
            supportedEndpoint: "/v1/moderations",
        }),
        track("generate.text"),
        every(moderationRequestCost, generationAccess),
        generateModerationResponse,
    )
    .post(
        "/alpha/ocr",
        describeRoute({
            tags: ["📄 OCR"],
            summary: "Optical Character Recognition (experimental)",
            description: [
                "Extract structured content from documents and images and get Markdown with layout and bounding boxes for embedded images. The request and response follow Mistral's OCR API, but `/alpha/ocr` is experimental and may change without a version bump.",
                "",
                "**Input:** Pass a document via `document_url` (PDF or image URL) or `image_url` (base64 image data URL). Use `include_image_base64` to embed extracted images as base64. `document_url` must be a public https URL that the upstream can fetch, or a base64 PDF data URL (`data:application/pdf;base64,...`); private hosts and embedded credentials are rejected. Requesting only pages the document does not have returns 400.",
                "",
                "**Models:** `mistralai/mistral-ocr-4.1` is the only listing today. Defaults to `mistralai/mistral-ocr-4.1`.",
                "",
                "**Billing:** $0.004 per page reported in `usage_info.pages_processed`. The returned Markdown is included in that per-page price.",
            ].join("\n"),
            responses: {
                200: {
                    description: "Success",
                    content: {
                        "application/json": {
                            schema: resolver(CreateOcrResponseSchema),
                        },
                    },
                },
                ...errorResponseDescriptions(
                    400,
                    401,
                    402,
                    403,
                    413,
                    429,
                    500,
                    502,
                ),
            },
        }),
        textBodyLimit,
        validator("json", CreateOcrRequestSchema),
        resolveModel("generate.ocr", { supportedEndpoint: "/alpha/ocr" }),
        track("generate.ocr"),
        prepareGenerationRequest,
        perRequestTextCache,
        every(ocrRequestCost, generationAccess),
        deduplicateGeneration,
        generateOcrResponse,
    )
    .post(
        "/text",
        describeRoute({
            tags: ["✍️ Text"],
            summary: "Text Generation With Messages",
            description: [
                "Generate text from an OpenAI-style messages array and return the assistant content directly.",
                "",
                "Use `/v1/chat/completions` when you need the full OpenAI-compatible JSON response.",
                "",
                "Identical requests may be answered from a shared cache. Change the prompt or `seed` to get a new answer.",
            ].join("\n"),
            responses: {
                200: {
                    description:
                        "Generated text response, audio bytes, JSON message object, or SSE when stream=true",
                },
                ...errorResponseDescriptions(400, 401, 402, 403, 429, 500),
            },
        }),
        textBodyLimit,
        validator("json", CreateChatCompletionRequestSchema),
        resolveModel("generate.text", { supportedEndpoint: "/text" }),
        every(textBalanceNotice, track("generate.text")),
        textCache,
        every(textRequestCost, generationAccess),
        deduplicateGeneration,
        generateTextContent,
    )
    .get(
        "/text/:prompt{[\\s\\S]+}",
        describeRoute({
            tags: ["✍️ Text"],
            summary: "Simple Text Generation",
            description: [
                "Generate text from a prompt via a simple GET request. Returns plain text.",
                "",
                "This is a simplified alternative to the OpenAI-compatible `/v1/chat/completions` endpoint for quick prototyping or simple integrations.",
                "",
                "Identical requests may be answered from a shared cache. Change the prompt or `seed` to get a new answer.",
            ].join("\n"),
            responses: {
                200: {
                    description: "Generated text response",
                    content: {
                        "text/plain": {
                            schema: { type: "string" },
                        },
                    },
                },
                ...errorResponseDescriptions(400, 401, 402, 403, 429, 500),
            },
        }),
        validator(
            "param",
            z.object({
                prompt: z.string().min(1).meta({
                    description: "Text prompt for generation",
                    example: "Write a haiku about coding",
                }),
            }),
        ),
        validator("query", GenerateTextRequestQueryParamsSchema),
        resolveModel("generate.text", { supportedEndpoint: "/text/{prompt}" }),
        every(textBalanceNotice, track("generate.text")),
        textCache,
        every(textRequestCost, generationAccess),
        deduplicateGeneration,
        generateSimpleText,
    )
    .get(
        // Use :prompt{[\\s\\S]+} regex to capture everything including slashes AND newlines
        // .+ doesn't match newlines, but [\s\S]+ matches any character including \n
        // This creates a named param for OpenAPI docs while matching any characters
        "/image/:prompt{[\\s\\S]+}",
        describeRoute({
            tags: ["🖼️ Image"],
            summary: "Generate Image",
            description: [
                "Generate an image from a text prompt. Returns JPEG, PNG, WebP, GIF, or SVG depending on the selected model.",
                "",
                "Identical requests may be answered from a shared cache. Change the prompt or `seed` to get a new image.",
                "",
                `**Available models:** ${imageModelNames}. \`${DEFAULT_IMAGE_MODEL}\` is the default.`,
                "",
                "Browse all available models and their capabilities at [`/image/models`](https://gen.pollinations.ai/image/models).",
            ].join("\n"),
            responses: {
                200: {
                    description: "Success - Returns the generated image",
                    headers: imageResponseHeaders,
                    content: {
                        "image/jpeg": {
                            schema: {
                                type: "string",
                                format: "binary",
                            },
                        },
                        "image/png": {
                            schema: {
                                type: "string",
                                format: "binary",
                            },
                        },
                        "image/webp": {
                            schema: {
                                type: "string",
                                format: "binary",
                            },
                        },
                        "image/gif": {
                            schema: {
                                type: "string",
                                format: "binary",
                            },
                        },
                        "image/svg+xml": {
                            schema: {
                                type: "string",
                                format: "binary",
                            },
                        },
                    },
                },
                ...errorResponseDescriptions(400, 401, 402, 403, 429, 500),
            },
        }),
        validator(
            "param",
            z.object({
                prompt: z.string().min(1).meta({
                    description: "Text description of the image to generate",
                    example: "a beautiful sunset over mountains",
                }),
            }),
        ),
        validator("query", GenerateImageRequestQueryParamsSchema),
        resolveModel("generate.image"),
        ...imageVideoHandlers,
    )
    .get(
        "/video/:prompt{[\\s\\S]+}",
        describeRoute({
            tags: ["🎬 Video"],
            summary: "Generate Video",
            description: [
                "Generate a video from a text prompt. Returns MP4.",
                "",
                `**Available models:** ${videoModelNames}.`,
                "",
                "Use `duration` to set video length, `aspectRatio` for orientation, and `audio` where the selected model supports audio output.",
                "",
                "You can pass reference images via the `image` parameter: `image[0]` is the start frame, and `image[1]` is the end frame for models with `end_frame` in `video_capabilities`.",
                "",
                "Models with `reference_images`, `reference_videos` or `reference_audios` in `video_capabilities` accept those URLs for guidance distinct from frame controls. Separate URLs with `|`; commas inside URLs are preserved.",
                "",
                "Models with `video_tasks` take `task_type` to choose how the reference media is used: `edit` changes the first reference video, `extend` continues it. The model description says how long the output is and whether extend returns the whole clip or only the new part.",
                "",
                "HappyWan and HappyWan Prime accept the same reference media. Set `task_type=edit` to restyle the first reference video at its own length, or `task_type=extend` to continue it.",
                "",
                "`mirelo/sfx-2.0` adds sound effects to an existing video: pass exactly one `reference_videos` URL and describe the sound in the prompt. The output keeps the source dimensions. It covers the first 120 seconds, or the whole video if shorter; set `duration` to cover less. Billing is per returned second.",
                "",
                "Browse all available models and their `video_capabilities` at [`/image/models`](https://gen.pollinations.ai/image/models).",
            ].join("\n"),
            responses: {
                200: {
                    description: "Success - Returns the generated video",
                    headers: mediaResponseHeaders,
                    content: {
                        "video/mp4": {
                            schema: {
                                type: "string",
                                format: "binary",
                            },
                        },
                    },
                },
                ...errorResponseDescriptions(400, 401, 402, 403, 429, 500),
            },
        }),
        validator(
            "param",
            z.object({
                prompt: z.string().min(1).meta({
                    description: "Text description of the video to generate",
                    example: "a sunset timelapse over the ocean",
                }),
            }),
        ),
        validator("query", GenerateVideoRequestQueryParamsSchema),
        resolveModel("generate.image", { defaultModel: "google/veo-3.1-fast" }),
        ...imageVideoHandlers,
    )
    .get(
        "/3d/:prompt{[\\s\\S]+}",
        describeRoute({
            tags: ["🧊 3D"],
            summary: "Generate 3D Model",
            description: [
                "Generate a 3D model from a text prompt or reference image(s). Returns GLB by default. `nvidia/asset-harvester` returns PLY.",
                "",
                `**Available models:** ${model3dModelNames}. \`${DEFAULT_3D_MODEL}\` is the default.`,
                "",
                "Pass reference image URL(s) via the `image` parameter for image-to-3D models (`microsoft/trellis-2`, `nvidia/asset-harvester`). Separate multiple URLs with `|` or `,`. `hyper3d/rodin-2.5` accepts both images and a text prompt.",
                "",
                "Browse all available models and their input requirements at [`/3d/models`](https://gen.pollinations.ai/3d/models).",
            ].join("\n"),
            responses: {
                200: {
                    description: "Success - Returns the generated 3D model",
                    headers: mediaResponseHeaders,
                    content: {
                        "model/gltf-binary": {
                            schema: {
                                type: "string",
                                format: "binary",
                            },
                        },
                    },
                },
                ...errorResponseDescriptions(400, 401, 402, 403, 429, 500),
            },
        }),
        validator(
            "param",
            z.object({
                prompt: z.string().min(1).meta({
                    description:
                        "Text description of the 3D model to generate (required for text-to-3D models such as Hyper3D Rodin; ignored by image-only models such as Trellis 2)",
                    example: "a low-poly treasure chest",
                }),
            }),
        ),
        validator("query", Generate3dRequestQueryParamsSchema),
        ...model3dHandlers,
    )
    .post(
        "/3d/:prompt{[\\s\\S]+}",
        describeRoute({
            tags: ["🧊 3D"],
            summary: "Generate 3D Model With JSON",
            description:
                "Generate a 3D model from a text prompt or reference image using JSON parameters. `microsoft/trellis-2` supports `low`, `medium`, and `high` resolution with variable pricing. `nvidia/asset-harvester` returns PLY.",
            responses: {
                200: {
                    description: "Success - Returns the generated 3D model",
                    headers: mediaResponseHeaders,
                    content: {
                        "model/gltf-binary": {
                            schema: {
                                type: "string",
                                format: "binary",
                            },
                        },
                    },
                },
                ...errorResponseDescriptions(400, 401, 402, 403, 429, 500),
            },
        }),
        validator(
            "param",
            z.object({
                prompt: z.string().min(1).meta({
                    description:
                        "Text description of the 3D model to generate (required for text-to-3D models; ignored by image-only models)",
                    example: "a low-poly treasure chest",
                }),
            }),
        ),
        validator(
            "query",
            z
                .object({
                    key: z.string().optional().meta({
                        description:
                            "Secret key (alternative to Authorization header)",
                    }),
                    safe: SafeSchema,
                })
                .strict(),
        ),
        validator("json", Generate3dRequestBodySchema),
        resolveModel("generate.image", { defaultModel: DEFAULT_3D_MODEL }),
        track("generate.image"),
        every(prepareGenerationRequest, model3dCache),
        every(model3dRequestCost, generationAccess),
        deduplicateGeneration,
        generateModel3d,
    )
    .get(
        "/audio/:text",
        describeRoute({
            tags: ["🔊 Audio"],
            summary: "Generate Audio",
            description: [
                "Generate speech, dialogue, music, or sound effects from text via a simple GET request.",
                "",
                "**Text-to-speech (default):** Returns spoken audio in the selected voice and format.",
                "",
                `**Known voice presets:** ${AUDIO_VOICES.join(", ")}. ElevenLabs models also accept a custom voice ID.`,
                "",
                "**Output formats:** Model-dependent. Defaults to mp3 except Gemini TTS (wav); Gemini TTS supports wav and raw 24 kHz pcm and rejects other explicit formats. Other available formats include opus, aac, and flac.",
                "",
                "**Dialogue:** Set `model=elevenlabs/eleven-v3:dialogue`; provide one `<voice>: <text>` turn per line.",
                "",
                "**Music generation:** Set `model=elevenlabs/music-v2`, `elevenlabs/music-v2.5`, `google/lyria-3-clip-preview`, `google/lyria-3.5`, `stability-ai/stable-audio-3-medium`, or `stability-ai/stable-audio-3` to generate music instead of speech. `google/lyria-3.5` returns MP3 songs with approximate length described in the prompt and does not accept `duration`; `google/lyria-3-clip-preview` returns a fixed 30-second MP3 clip; the ElevenLabs Music models support `duration` (3-300 seconds) and `instrumental` mode; the Stable Audio models support `seconds` (1-380), `steps`, `seed`, and `negative_prompt`. Pass any publicly accessible audio URL as `reference_audio` to `POST /v1/audio/speech`.",
                "",
                "**Sound effects for a video:** Set `model=sonilo/sonilo-1.1-sfx` and pass the video's public URL as `reference_video`; describe the sound in the prompt. Returns one MP3 track timed to the whole video, billed per second of video.",
            ].join("\n"),
            responses: {
                200: {
                    description: "Success - Returns audio data",
                    headers: mediaResponseHeaders,
                    content: {
                        "audio/mpeg": {
                            schema: { type: "string", format: "binary" },
                        },
                    },
                },
                ...errorResponseDescriptions(400, 401, 402, 403, 429, 500),
            },
        }),
        validator(
            "param",
            z.object({
                text: z.string().min(1).meta({
                    description:
                        "Text or prompt to generate. Dialogue operation expects one `voice: text` turn per line.",
                    example: "Hello, welcome to Pollinations!",
                }),
            }),
        ),
        validator("query", simpleAudioQuerySchema),
        resolveModel("generate.audio", {
            supportedEndpoint: "/audio/{text}",
        }),
        track("generate.audio"),
        speechAudioCache,
        generationAccess,
        deduplicateGeneration,
        handleSimpleAudio,
    )
    .post(
        "/v1/images/generations",
        describeRoute({
            tags: ["🖼️ Image"],
            summary: "Generate Image (OpenAI-compatible)",
            description: [
                "OpenAI-compatible image generation endpoint.",
                "",
                'Generate images from text prompts. Supports `response_format: "url"` (returns the stored media URL; fetching it never generates an image) or `"b64_json"` (returns base64-encoded image data, default).',
                "`hotshotco/hotshot-xl` returns a 512×512 animated GIF when selected. Omit `output_format` for this model.",
                "",
                FLUX_SIZE_DESCRIPTION,
                "",
                "**Authentication:** Include your secret key as `Authorization: Bearer YOUR_API_KEY`.",
            ].join("\n"),
            responses: {
                200: {
                    description: "Success",
                    headers: imageResponseHeaders,
                    content: {
                        "application/json": {
                            schema: resolver(CreateImageResponseSchema),
                        },
                    },
                },
                ...errorResponseDescriptions(400, 401, 402, 403, 413, 429, 500),
            },
        }),
        // Validation errors on this route are not tracked, so Media's refusal
        // is raised before validation replaces it.
        every(
            ingestInputs({
                fileFields: [],
                jsonFields: ["image"],
                maxFiles: MAX_EDIT_IMAGES,
                maxFileSize: MAX_IMAGE_SIZE,
            }),
            raiseInputError,
        ),
        validator("json", CreateImageRequestSchema),
        resolveModel("generate.image"),
        track("generate.image"),
        every(prepareOpenAIImageGeneration, formatOpenAIImageResponse),
        imageCache,
        every(mediaRequestPrice, generationAccess),
        deduplicateGeneration,
        handleImageGeneration,
    )
    .post(
        "/v1/images/edits",
        describeRoute({
            tags: ["🖼️ Image"],
            summary: "Edit Image (OpenAI-compatible)",
            requestBody: {
                required: true,
                content: {
                    "application/json": {
                        // @ts-expect-error hono-openapi's request-body types lag JSON Schema 2020-12.
                        schema: z.toJSONSchema(CreateImageEditRequestSchema, {
                            io: "input",
                        }),
                    },
                    "multipart/form-data": {
                        // @ts-expect-error hono-openapi's request-body types lag JSON Schema 2020-12.
                        schema: z.toJSONSchema(ImageEditMultipartSchema, {
                            io: "input",
                        }),
                    },
                },
            },
            description: [
                "OpenAI-compatible image editing endpoint.",
                "",
                "Edit images using a text prompt and one or more source images.",
                "Accepts JSON with image URLs or multipart/form-data with file uploads.",
                "Uploaded files, and base64 data URIs in JSON bodies over 1 MiB, (up to 20 MiB each) are stored at an unlisted media URL for about two days, as described under Media Storage.",
                "Video models that advertise this endpoint in `/models` use the images as frame inputs. The Pollinations extensions `duration` (seconds) and `audio` (boolean) are forwarded in both JSON and multipart requests; supported values depend on the model.",
                'Set response_format to "url" for a stored media URL, or "b64_json" for base64 image data (default).',
                "Community image models forward edits to the registrant's OpenAI-compatible endpoint as multipart form data.",
                "",
                "**Authentication:** Include your secret key as `Authorization: Bearer YOUR_API_KEY`.",
            ].join("\n"),
            responses: {
                200: {
                    description: "Success",
                    headers: mediaResponseHeaders,
                    content: {
                        "application/json": {
                            schema: resolver(CreateImageResponseSchema),
                        },
                    },
                },
                ...errorResponseDescriptions(400, 401, 402, 403, 413, 429, 500),
            },
        }),
        every(
            ingestInputs({
                fileFields: ["image", "image[]"],
                jsonFields: ["image", "image_url"],
                maxFiles: MAX_EDIT_IMAGES,
                maxFileSize: MAX_IMAGE_SIZE,
            }),
            // Editing defaults to a cheap model that reads the source image; the
            // generation default (schnell) is text-only and would drop it.
            resolveModel("generate.image", {
                defaultModel: "openai/gpt-image-1-mini",
            }),
        ),
        track("generate.image"),
        // Raised after tracking starts, so a refusal counts for the model.
        every(
            raiseInputError,
            prepareOpenAIImageEdit,
            formatOpenAIImageResponse,
        ),
        imageCache,
        every(mediaRequestPrice, generationAccess),
        deduplicateGeneration,
        handleImageGeneration,
    );
