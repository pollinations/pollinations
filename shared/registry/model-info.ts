import { z } from "zod";
import { isCommunityProviderIconUrl } from "../community-provider-icon.ts";
import { SAFETY_FEATURES } from "../schemas/safety.ts";
import { freeModelRpm } from "./free-model-limits.ts";
import { MCP_SERVER_IDS } from "./mcp.ts";
import { publicPriceInfo, toFixedPoint } from "./public-pricing";
import {
    ASPECT_RATIOS,
    type BillingAdjustmentRule,
    getPriceDefinitionForModel,
    getRegistryModelDefinition,
    getVisibleAudioModels,
    getVisibleEmbeddingModels,
    getVisibleImageModels,
    getVisibleModel3dModels,
    getVisibleRealtimeModels,
    getVisibleTextModels,
    MODEL_CATEGORIES,
    MODEL_INPUT_MODALITIES,
    MODEL_OUTPUT_MODALITIES,
    type ModelDefinition,
    type ModelName,
    PRICE_UNITS,
    type PriceDefinition,
    sharesFreeModelLimits,
    VIDEO_CAPABILITIES,
    VIDEO_TASK_TYPES,
} from "./registry";

export const ModelCapabilitySchema = z.enum([
    "tool_calling",
    "reasoning",
    "web_search",
    "code_execution",
    "pollinations_models",
]);

export type ModelCapability = z.infer<typeof ModelCapabilitySchema>;

export const ModelHealthSchema = z
    .object({
        status: z.enum(["healthy", "degraded", "down", "unknown"]).meta({
            description:
                "Healthy above 95% success, degraded above 80% through 95%, down at 80% or below, unknown with fewer than 10 measured requests. An agent whose base model is no longer available is down, with no measured requests.",
        }),
        success_rate: z.number().min(0).max(100).nullable().meta({
            description:
                "Success across the last 50 eligible final requests within seven days for community models and agents, or the last 24 hours for other models; null with no measured requests, except 0 for an agent whose base model is no longer available.",
        }),
        requests: z.number().int().nonnegative().meta({
            description:
                "Number of eligible final responses in the health sample (at most 50 for community models and agents).",
        }),
        listed: z.boolean().meta({
            description:
                "Whether default model lists include this model. Public community models need more than 80% success; once hidden, they return above 85%. Always true for official and private models.",
        }),
    })
    .meta({
        description:
            "Recent gateway reliability: last 50 eligible final requests within seven days for community models and agents, last 24 hours for other models. Refreshed roughly every 60s. Final 4xx are excluded; owner requests, monitor probes, and successful fallback rescues count. Not individual upstream health.",
    });

export type ModelHealth = z.infer<typeof ModelHealthSchema>;

// Pricing uses registry field names directly, filtering out zero/undefined values
// Fields: promptTextTokens, promptCachedTokens, promptCacheWriteTokens,
//         promptAudioTokens, promptAudioSeconds, promptImageTokens,
//         completionTextTokens, completionReasoningTokens, completionAudioTokens,
//         completionImageTokens, completionVideoSeconds, completionVideoTokens
// An agent has no price of its own: callers pay for the model and tool calls
// it makes. Shared by the Pollinations and OpenAI-compatible model schemas.
export const AGENT_FIELD_DESCRIPTIONS = {
    agent: "True for agents. An agent's charges are the model and tool calls it makes, billed to the caller under those models.",
    verified: "True for agents published by an official Pollinations account.",
    base_model:
        "Model a prompt agent runs on; `pricing` shows its rates. Absent when Gen cannot see which models an agent calls.",
    mcp_servers:
        "MCP servers a prompt agent can call tools on, by server id. Absent when Gen cannot see an agent's tools.",
    pricing:
        'Rates in US dollars per billed unit; `currency` is always `"pollen"`, the API\'s name for US dollars. Cached, cache-write and image input tokens without a listed rate bill at `promptTextTokens`; a listed `"0"` means free. Paid tool calls an agent makes are billed on top. An agent without `base_model` lists only `currency`: its charges depend on the calls it makes.',
};

export const ModelInfoSchema = z.object({
    name: z.string(),
    aliases: z.array(z.string()),
    category: z.enum(MODEL_CATEGORIES),
    publisher: z
        .string()
        .describe("Human-readable model publisher, not the inference provider"),
    brand_url: z.string().url().optional(),
    brand_icon_url: z
        .string()
        .refine(
            isCommunityProviderIconUrl,
            "Invalid community provider icon URL",
        )
        .optional(),
    community: z.boolean(),
    agent: z.boolean().optional().describe(AGENT_FIELD_DESCRIPTIONS.agent),
    verified: z
        .boolean()
        .optional()
        .describe(AGENT_FIELD_DESCRIPTIONS.verified),
    base_model: z
        .string()
        .optional()
        .describe(AGENT_FIELD_DESCRIPTIONS.base_model),
    mcp_servers: z
        .array(z.enum(MCP_SERVER_IDS))
        .optional()
        .describe(AGENT_FIELD_DESCRIPTIONS.mcp_servers),
    per_user_rpm: z.number().positive().nullable().optional(),
    pricing: z
        .record(z.string(), z.string())
        .and(z.object({ currency: z.literal("pollen") }))
        .describe(AGENT_FIELD_DESCRIPTIONS.pricing),
    pricing_variants: z
        .array(
            z.object({
                name: z.string(),
                label: z.string(),
                description: z.string(),
                pricing: z
                    .record(z.string(), z.string())
                    .and(z.object({ currency: z.literal("pollen") })),
            }),
        )
        .optional(),
    pricing_default_label: z.string().optional(),
    pricing_dimensions: z
        .array(
            z.object({
                key: z.string(),
                label: z.string(),
                unit: z.string().optional(),
                values: z
                    .record(z.string(), z.string())
                    .describe(
                        "Display values keyed by pricing variant name; the empty key is base pricing.",
                    ),
            }),
        )
        .optional(),
    pricing_adjustments: z
        .array(
            z.object({
                name: z.string(),
                label: z.string(),
                kind: z.string(),
                price: z.string(),
                currency: z.literal("pollen"),
                quantity: z.number().positive(),
                unit: z.string(),
                suffix: z.string().optional(),
                option: z
                    .object({
                        group: z.string(),
                        value: z.string(),
                        label: z.string(),
                        default: z.boolean().optional(),
                        groupLabel: z.string().optional(),
                        valueLabel: z.string().optional(),
                        unit: z.string().optional(),
                    })
                    .optional(),
            }),
        )
        .optional(),
    resolutions: z.array(z.string()).optional(),
    aspect_ratios: z
        .array(z.enum(ASPECT_RATIOS))
        .optional()
        .describe(
            "Selectable `aspectRatio` values. An empty list means the source sets the ratio. An omitted list means unspecified. A start frame can override the selection. Some models also accept adaptive or map other ratios to a supported shape.",
        ),
    sizes: z
        .array(z.string())
        .optional()
        .describe(
            "The only width×height values the model accepts, as `WxH`; others are rejected. The first entry is the default. Omitted when the model declares none.",
        ),
    title: z.string(),
    description: z.string().optional(),
    input_modalities: z.array(z.enum(MODEL_INPUT_MODALITIES)).optional(),
    output_formats: z
        .record(
            z.string(),
            z.object({
                mode: z
                    .enum(["default", "native", "selectable"])
                    .describe(
                        "Default is returned when output_format is omitted. Native means the model always returns this format and callers omit output_format. For selectable formats, send the format key as output_format.",
                    ),
                input_modalities: z
                    .array(z.enum(MODEL_INPUT_MODALITIES))
                    .describe("Inputs accepted when generating this format."),
                frame_defaults: z
                    .object({
                        frame_count: z.number().int().positive(),
                        frame_duration_ms: z.number().int().positive(),
                    })
                    .optional()
                    .describe(
                        "Suggested values for the required animation request parameters.",
                    ),
            }),
        )
        .optional()
        .describe(
            "Verified format-specific generation options, keyed by output format. Omission means unspecified. Other formats may be available.",
        ),
    output_modalities: z.array(z.enum(MODEL_OUTPUT_MODALITIES)).optional(),
    required_safety: z.array(z.enum(SAFETY_FEATURES)).optional(),
    supported_endpoints: z.array(z.string()).optional(),
    video_capabilities: z.array(z.enum(VIDEO_CAPABILITIES)).optional(),
    video_tasks: z
        .array(z.enum(VIDEO_TASK_TYPES))
        .optional()
        .describe(
            "Values the `task_type` parameter accepts. Omitted when the model takes no task_type.",
        ),
    min_duration: z.number().positive().optional(),
    max_duration: z.number().positive().optional(),
    default_duration: z.number().positive().optional(),
    allowed_durations: z.array(z.number().positive()).optional(),
    duration_step: z.number().positive().optional(),
    max_reference_images: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe(
            "Maximum input images. For video this limits reference_images only. Use start_frame and end_frame in video_capabilities for keyframes. Omitted when unspecified.",
        ),
    frame_conflicts: z
        .enum(["all", "images"])
        .optional()
        .describe(
            "With a first or last frame, 'all' excludes all reference inputs and 'images' excludes only reference_images. Omitted when no conflict is declared.",
        ),
    max_reference_videos: z.number().int().positive().optional(),
    max_reference_audios: z.number().int().positive().optional(),
    audio_input_constraints: z
        .object({
            min_seconds: z
                .number()
                .positive()
                .optional()
                .describe(
                    "Minimum length of each input audio clip, in seconds.",
                ),
            max_seconds: z
                .number()
                .positive()
                .optional()
                .describe(
                    "Maximum length of each input audio clip, in seconds.",
                ),
            max_total_seconds: z
                .number()
                .positive()
                .optional()
                .describe(
                    "Maximum combined length of all input audio clips, in seconds.",
                ),
            max_bytes: z
                .number()
                .int()
                .positive()
                .optional()
                .describe(
                    "Maximum size of each input audio file in bytes. For models that accept uploaded media, this is the submitted media file limit.",
                ),
            requires_reference_visual: z
                .boolean()
                .optional()
                .describe(
                    "Whether reference audio must come with a reference image or video.",
                ),
        })
        .optional()
        .describe(
            "Verified limits on input audio. Omission means unspecified; providers may apply further checks.",
        ),
    max_input_chars: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
            "Maximum characters accepted in audio speech `input` by the model handler. Endpoint-level limits may still apply. Omitted when unspecified.",
        ),
    transcription_options: z
        .array(z.enum(["language", "prompt"]))
        .optional()
        .describe(
            "Optional transcription inputs the model uses. Omission means unspecified. An empty array means it accepts neither language nor prompt.",
        ),
    capabilities: z.array(ModelCapabilitySchema),
    supported_parameters: z
        .array(z.string())
        .optional()
        .describe(
            "Controls honored by this model through `/v1/chat/completions`; omitted when unverified and not applicable to `/v1/responses`.",
        ),
    tools: z.boolean().optional(),
    supports_structured_output: z
        .boolean()
        .optional()
        .describe(
            "Whether JSON and JSON-schema output are supported; omitted when unverified.",
        ),
    max_completion_tokens: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
            "Maximum requested output tokens, including max_tokens, max_completion_tokens and max_output_tokens.",
        ),
    reasoning: z.boolean().optional(),
    supports_streaming: z
        .boolean()
        .optional()
        .describe(
            "False when the upstream does not stream. `stream: true` still returns a valid event stream, but the whole answer arrives at once when generation finishes. Omitted when the model streams.",
        ),
    context_length: z.number().optional(),
    voices: z.array(z.string()).optional(),
    is_specialized: z.boolean().optional(),
    paid_only: z.boolean(),
    pending_change: z
        .object({
            effective_at: z.string().datetime(),
            paid_only: z.boolean(),
            pricing: z
                .record(z.string(), z.string())
                .and(z.object({ currency: z.literal("pollen") })),
        })
        .optional(),
    alpha: z.boolean().optional(),
    flat_rate: z.boolean().optional(),
    pricing_units: z
        .record(
            z.string(),
            z.object({
                unit: z.enum(PRICE_UNITS),
                quantity: z
                    .number()
                    .positive()
                    .optional()
                    .describe("Usage units in one billed unit; defaults to 1."),
            }),
        )
        .optional()
        .describe(
            "Billed unit for pricing fields whose name does not describe it, keyed by pricing field. Rate per unit = pricing[field] × quantity, with quantity defaulting to 1. Example: qwen/qwen-image-2.1 bills completionImageTokens in millionths of a megapixel, so pricing.completionImageTokens 0.00000002 with { unit: megapixel, quantity: 1000000 } is $0.02 per megapixel.",
        ),
    added_date: z.number().optional(),
    health: ModelHealthSchema.optional(),
});

export type ModelInfo = z.infer<typeof ModelInfoSchema>;

function getCapabilities(service: ModelDefinition): ModelCapability[] {
    const capabilities: ModelCapability[] = [];
    if (service.tools) capabilities.push("tool_calling");
    if (service.reasoning) capabilities.push("reasoning");
    if (service.search) capabilities.push("web_search");
    if (service.codeExecution) capabilities.push("code_execution");
    return capabilities;
}

type ModelInfoOptions = {
    community?: boolean;
    agent?: boolean;
    verified?: boolean;
};

// Rates that bill at `promptTextTokens` when a sheet leaves them out.
const INPUT_RATE_DEFAULTS = new Set([
    "promptCachedTokens",
    "promptCacheWriteTokens",
    "promptImageTokens",
]);

function pricingInfoFromDefinition(
    priceDefinition: PriceDefinition,
): Record<string, string> & { currency: "pollen" } {
    const pricing: Record<string, string> & { currency: "pollen" } = {
        currency: "pollen",
    };
    const hasInputRate = (priceDefinition.promptTextTokens ?? 0) > 0;
    for (const [key, value] of Object.entries(priceDefinition)) {
        if (typeof value !== "number") continue;
        // An explicit 0 for a rate that would otherwise bill at input is shown.
        if (
            value > 0 ||
            (value === 0 && hasInputRate && INPUT_RATE_DEFAULTS.has(key))
        ) {
            pricing[key] = toFixedPoint(value);
        }
    }
    return pricing;
}

function pricingAdjustmentInfoFromRule(
    rule: BillingAdjustmentRule,
    service: ModelDefinition,
) {
    return publicPriceInfo(rule, service.priceMultiplier);
}

export function modelInfoFromDefinition(
    name: string,
    service: ModelDefinition,
    options: ModelInfoOptions = {},
): ModelInfo {
    return {
        name,
        aliases: service.aliases,
        category: service.category,
        publisher: service.publisher,
        brand_url: service.brandUrl,
        brand_icon_url: service.brandIconUrl,
        community: options.community ?? false,
        agent: options.agent || undefined,
        verified: options.verified || undefined,
        per_user_rpm: sharesFreeModelLimits(service, options.agent)
            ? freeModelRpm(service.perUserRpm)
            : service.perUserRpm,
        pricing: pricingInfoFromDefinition(getPriceDefinitionForModel(service)),
        pricing_variants:
            service.costVariants && service.costVariantMetadata
                ? Object.keys(service.costVariants).map((name) => {
                      const metadata = service.costVariantMetadata?.[name];
                      return {
                          name,
                          label: metadata?.label ?? name,
                          description: metadata?.description ?? name,
                          pricing: pricingInfoFromDefinition(
                              getPriceDefinitionForModel(service, name),
                          ),
                      };
                  })
                : undefined,
        pricing_default_label: service.defaultCostVariantLabel,
        pricing_dimensions: service.pricingDimensions,
        pricing_adjustments: service.billing?.adjustments?.map((rule) =>
            pricingAdjustmentInfoFromRule(rule, service),
        ),
        resolutions: service.resolutions ? [...service.resolutions] : undefined,
        aspect_ratios: (
            service.aspectRatios ?? service.selectableAspectRatios
        )?.slice(),
        sizes: service.sizes,
        // User-facing metadata from service definition
        title: service.title,
        description: service.description,
        input_modalities: service.inputModalities,
        output_formats: service.outputFormats,
        output_modalities: service.outputModalities,
        required_safety: service.requiredSafetyFeatures,
        supported_endpoints: service.supportedEndpoints,
        video_capabilities: service.videoCapabilities,
        video_tasks: service.videoTasks,
        min_duration: service.minDuration,
        max_duration: service.maxDuration,
        default_duration: service.defaultDuration,
        allowed_durations: service.allowedDurations
            ? [...service.allowedDurations]
            : undefined,
        duration_step: service.durationStep,
        max_reference_images: service.maxReferenceImages,
        frame_conflicts: service.frameConflicts,
        max_reference_videos: service.maxReferenceVideos,
        max_reference_audios: service.maxReferenceAudios,
        audio_input_constraints: service.audioInputConstraints,
        max_input_chars: service.maxInputChars,
        transcription_options: service.transcriptionOptions,
        capabilities: getCapabilities(service),
        supported_parameters: service.supportedParameters,
        tools: service.tools,
        supports_structured_output: service.supportsStructuredOutput,
        max_completion_tokens: service.maxCompletionTokens,
        reasoning: service.reasoning,
        supports_streaming: service.supportsStreaming,
        context_length: service.contextLength,
        voices: service.voices,
        is_specialized: service.isSpecialized,
        paid_only: service.paidOnly,
        alpha: service.alpha,
        flat_rate:
            service.flatRate ??
            (service.category === "image"
                ? service.cost.promptTextTokens === undefined
                : undefined),
        pricing_units: service.priceUnits,
        added_date: service.addedDate,
    };
}

/**
 * Get enriched model information for a service
 * Combines pricing from price definitions with metadata from service definition
 */
function getModelInfo(modelName: ModelName): ModelInfo {
    const service = getRegistryModelDefinition(modelName);
    return modelInfoFromDefinition(modelName, service);
}

/**
 * Get all text models with enriched information
 */
export function getTextModelsInfo(): ModelInfo[] {
    return getVisibleTextModels().map(getModelInfo);
}

/**
 * Get all image models with enriched information
 */
export function getImageModelsInfo(): ModelInfo[] {
    return getVisibleImageModels().map(getModelInfo);
}

/**
 * Get all audio models with enriched information
 */
export function getAudioModelsInfo(): ModelInfo[] {
    return getVisibleAudioModels().map(getModelInfo);
}

/**
 * Get all embedding models with enriched information
 */
export function getEmbeddingModelsInfo(): ModelInfo[] {
    return getVisibleEmbeddingModels().map(getModelInfo);
}

/**
 * Get all realtime models with enriched information
 */
export function getRealtimeModelsInfo(): ModelInfo[] {
    return getVisibleRealtimeModels().map(getModelInfo);
}

/**
 * Get all 3D models with enriched information
 */
export function getModel3dModelsInfo(): ModelInfo[] {
    return getVisibleModel3dModels().map(getModelInfo);
}
