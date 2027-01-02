import {
    COMMUNITY_ENDPOINT_DESCRIPTION_MAX_LENGTH,
    COMMUNITY_ENDPOINT_IMAGE_PRICING_MODES,
    COMMUNITY_ENDPOINT_MODALITIES,
    COMMUNITY_ENDPOINT_PRICE_FIELDS,
    COMMUNITY_ENDPOINT_SPEECH_PRICING_UNITS,
    COMMUNITY_ENDPOINT_TITLE_MAX_LENGTH,
    COMMUNITY_ENDPOINT_VISIBILITIES,
    COMMUNITY_PROVIDER_NAME_MAX_LENGTH,
    COMMUNITY_PROVIDER_URL_MAX_LENGTH,
    CommunityEndpointAdvertisedSchema,
    CommunityEndpointApiSchema,
    type CommunityEndpointPriceKey,
    EndpointAgentListingPayloadSchema,
    MAX_FALLBACK_TARGETS,
    MIN_COMMUNITY_PRICE_PER_MILLION_TOKENS,
    MIN_COMMUNITY_PRICE_PER_TOKEN,
} from "@shared/community-endpoints.ts";
import { isCommunityProviderIconUrl } from "@shared/community-provider-icon.ts";
import { ValidationError } from "@shared/http/validation-error.ts";
import { FREE_MODEL_LIMITS } from "@shared/registry/free-model-limits.ts";
import { MODEL_INPUT_MODALITIES } from "@shared/registry/registry.ts";
import { SAFETY_FEATURES } from "@shared/schemas/safety.ts";
import { z } from "zod";

const ModalitySchema = z
    .enum(COMMUNITY_ENDPOINT_MODALITIES)
    .describe(
        'Upstream API family. Text models select one Chat Completions or Responses endpoint. "image" uses `/v1/images/generations` and optionally `/v1/images/edits`; "video" calls the exact configured URL; "transcription" uses `/v1/audio/transcriptions`; "speech" uses `/v1/audio/speech`.',
    );
const ImagePricingSchema = z
    .enum(COMMUNITY_ENDPOINT_IMAGE_PRICING_MODES)
    .describe(
        'Image models only. "request": the generated-image price is charged once per generation. "tokens": provider-returned OpenAI image token usage is charged against per-token prices. Detected by the endpoint test.',
    );
const SpeechPricingSchema = z
    .enum(COMMUNITY_ENDPOINT_SPEECH_PRICING_UNITS)
    .describe(
        'Speech models only. What `completionAudioPrice` counts in the input text. "character": one UTF-16 code unit. "byte": one UTF-8 byte, so non-Latin text costs more at the same rate (up to 3 bytes for one Chinese or Arabic character, 4 for most emoji).',
    );
const InputModalitySchema = z.enum(MODEL_INPUT_MODALITIES);
const InputModalitiesSchema = z
    .array(InputModalitySchema)
    .min(1)
    .max(MODEL_INPUT_MODALITIES.length)
    .describe(
        "Input types accepted by the model. Select every supported modality so the model catalog can advertise them accurately.",
    );
export const RequiredSafetyFeaturesSchema = z
    .array(z.enum(SAFETY_FEATURES))
    .max(SAFETY_FEATURES.length)
    .describe(
        "Publisher-selected prompt checks that callers cannot disable. Callers pay the safety fee at the rates listed under Safety in the model catalog. An empty array clears the selection.",
    );
const AdvertisedSchema = z
    .object(CommunityEndpointAdvertisedSchema.shape)
    .strict()
    .describe(
        "Owner-declared catalog metadata for text models. `streaming: false` marks an endpoint without SSE; the endpoint test detects it.",
    );
const PriceSchema = z
    .number()
    .finite()
    .min(0)
    .refine((price) => price === 0 || price >= MIN_COMMUNITY_PRICE_PER_TOKEN, {
        message: `Price must be 0 (free) or at least ${MIN_COMMUNITY_PRICE_PER_TOKEN} per token (${MIN_COMMUNITY_PRICE_PER_MILLION_TOKENS} per 1M tokens)`,
    })
    .describe(
        'Price in US dollars. Token rates are per token internally (the dashboard displays per 1M); `completionImagePrice` is per generated image when `imagePricing` is "request"; `completionVideoPrice` is per generated second; for speech models `completionAudioPrice` is per input character or UTF-8 byte, as `speechPricing` selects.',
    );
const UpdatePriceFieldsSchema = Object.fromEntries(
    COMMUNITY_ENDPOINT_PRICE_FIELDS.map((field) => [
        field.key,
        PriceSchema.optional(),
    ]),
) as unknown as Record<
    CommunityEndpointPriceKey,
    z.ZodOptional<z.ZodType<number>>
>;
const FallbacksSchema = z
    .array(z.string().trim().min(1))
    .max(MAX_FALLBACK_TARGETS)
    .describe(
        'Model ids tried in order when this model\'s upstream fails, or an empty array to clear them. Each must be a Pollinations model id or another registered community model ("community/<owner>/<name>") that is public or owned by you, with the same modality and billing unit and priced at or below this model on every price field.',
    );
const VisibilitySchema = z
    .enum(COMMUNITY_ENDPOINT_VISIBILITIES)
    .describe(
        '"private": owner-only with a $0 generation price. The owner still pays the safety fee for selected safety checks; saved prices and fallbacks are retained. "unlisted": callable by anyone who knows the model ID but not listed; generation costs $0, callers pay for agent usage and safety checks, and the owner covers upstream charges. IDs are easy to guess, so keep confidential listings private. "public": callable by anyone and listed in the catalog when reliability permits. Publishing requires an allowlisted account.',
    );
const PaidOnlySchema = z
    .boolean()
    .describe(
        "Require a paid balance for this model. At zero price, any positive paid balance qualifies and no credit is deducted. Shared limits still apply at zero price.",
    );
const PerUserRpmSchema = z
    .number()
    .finite()
    .positive()
    .nullable()
    .describe(
        `Optional per-account limit for this model in requests per minute. ${FREE_MODEL_LIMITS} A higher value or null cannot raise the shared limits.`,
    );
const EndpointFieldsSchema = {
    name: z
        .string()
        .trim()
        .min(1)
        .max(120)
        .regex(
            /^[A-Za-z0-9._:-]+$/,
            "Model name may only contain letters, numbers, periods, underscores, colons, and hyphens",
        ),
    title: z
        .string()
        .trim()
        .min(1)
        .max(COMMUNITY_ENDPOINT_TITLE_MAX_LENGTH)
        .describe("Display name shown in the model catalog."),
    description: z
        .string()
        .trim()
        .max(
            COMMUNITY_ENDPOINT_DESCRIPTION_MAX_LENGTH,
            `Description must be at most ${COMMUNITY_ENDPOINT_DESCRIPTION_MAX_LENGTH} characters`,
        )
        .optional(),
    baseUrl: z
        .string()
        .max(2048)
        .url()
        .describe(
            "Media API base URL or full endpoint URL. For video, the exact generation URL.",
        ),
    url: z
        .string()
        .max(2048)
        .url()
        .describe(
            "Exact upstream endpoint URL for the selected text API, including its path and query parameters.",
        ),
    upstreamModel: z.string().trim().min(1).max(253).optional(),
    bearerToken: z.string().min(1).max(4096),
} as const;

function validateEndpointUpdate(
    input: { api?: string; url?: string; baseUrl?: string },
    ctx: z.RefinementCtx,
): void {
    if (
        (input.api === undefined) !== (input.url === undefined) ||
        (input.api !== undefined && input.baseUrl !== undefined)
    ) {
        ctx.addIssue({
            code: "custom",
            path: ["url"],
            message: "Supply api and url together, without baseUrl",
        });
    }
}

const ProxyCreateFieldsSchema = {
    name: EndpointFieldsSchema.name,
    title: EndpointFieldsSchema.title,
    description: EndpointFieldsSchema.description,
    visibility: VisibilitySchema.optional().default("private"),
    bearerToken: EndpointFieldsSchema.bearerToken,
    upstreamModel: EndpointFieldsSchema.upstreamModel,
    imagePricing: ImagePricingSchema.optional().default("request"),
    speechPricing: SpeechPricingSchema.optional().default("character"),
    inputModalities: InputModalitiesSchema.optional(),
    requiredSafetyFeatures: RequiredSafetyFeaturesSchema.optional().default([]),
    advertised: AdvertisedSchema.optional(),
    perUserRpm: PerUserRpmSchema.optional(),
    paidOnly: PaidOnlySchema.optional().default(false),
    fallbacks: FallbacksSchema.optional(),
    ...UpdatePriceFieldsSchema,
};
const ProxyCreateSchema = z.union([
    z
        .object({
            ...ProxyCreateFieldsSchema,
            modality: z.literal("text").default("text"),
            api: CommunityEndpointApiSchema,
            url: EndpointFieldsSchema.url,
        })
        .strict(),
    z
        .object({
            ...ProxyCreateFieldsSchema,
            modality: ModalitySchema.exclude(["text"]),
            baseUrl: EndpointFieldsSchema.baseUrl,
        })
        .strict(),
]);
export const CreateEndpointSchema = ProxyCreateSchema;
export type ProxyCreateInput = z.infer<typeof ProxyCreateSchema>;

const EndpointAgentModalityFields = EndpointAgentListingPayloadSchema.pick({
    inputModalities: true,
    outputModalities: true,
    capabilities: true,
}).shape;

export const CreateEndpointAgentSchema = z
    .object({
        ...EndpointAgentModalityFields,
        name: EndpointFieldsSchema.name,
        title: EndpointFieldsSchema.title,
        description: EndpointFieldsSchema.description,
        visibility: VisibilitySchema.optional().default("private"),
        api: CommunityEndpointApiSchema,
        url: EndpointFieldsSchema.url,
        upstreamModel: EndpointFieldsSchema.upstreamModel,
        requiredSafetyFeatures: RequiredSafetyFeaturesSchema.optional().default(
            [],
        ),
        perUserRpm: PerUserRpmSchema.optional().default(null),
    })
    .strict();

const CommonUpdateFieldsSchema = {
    name: EndpointFieldsSchema.name.optional(),
    title: EndpointFieldsSchema.title.optional(),
    description: EndpointFieldsSchema.description,
    visibility: VisibilitySchema.optional(),
    requiredSafetyFeatures: RequiredSafetyFeaturesSchema.optional(),
} as const;
const ProxyUpdateSchema = z
    .object({
        ...CommonUpdateFieldsSchema,
        baseUrl: EndpointFieldsSchema.baseUrl.optional(),
        api: CommunityEndpointApiSchema.optional(),
        url: EndpointFieldsSchema.url.optional(),
        upstreamModel: EndpointFieldsSchema.upstreamModel,
        bearerToken: EndpointFieldsSchema.bearerToken.optional(),
        perUserRpm: PerUserRpmSchema.optional(),
        paidOnly: PaidOnlySchema.optional(),
        imagePricing: ImagePricingSchema.optional(),
        speechPricing: SpeechPricingSchema.optional(),
        inputModalities: InputModalitiesSchema.optional(),
        advertised: AdvertisedSchema.optional(),
        fallbacks: FallbacksSchema.optional(),
        ...UpdatePriceFieldsSchema,
    })
    .strict()
    .superRefine(validateEndpointUpdate);
export type ProxyUpdateInput = z.infer<typeof ProxyUpdateSchema>;
const PromptAgentUpdateSchema = z.object(CommonUpdateFieldsSchema).strict();
export const CodeAgentUpdateSchema = z
    .object({
        description: z
            .literal("")
            .optional()
            .describe(
                "An empty value is ignored; the description comes from GitHub.",
            ),
        visibility: VisibilitySchema.optional(),
        requiredSafetyFeatures: RequiredSafetyFeaturesSchema.optional(),
    })
    .strict();
const EndpointAgentUpdateSchema = z
    .object({
        ...CommonUpdateFieldsSchema,
        ...EndpointAgentModalityFields,
        api: CommunityEndpointApiSchema.optional(),
        url: EndpointFieldsSchema.url.optional(),
        upstreamModel: EndpointFieldsSchema.upstreamModel,
        perUserRpm: PerUserRpmSchema.optional(),
    })
    .strict()
    .superRefine(validateEndpointUpdate);

export const UpdateEndpointSchema = ProxyUpdateSchema.safeExtend({
    outputModalities: EndpointAgentModalityFields.outputModalities,
    capabilities: EndpointAgentModalityFields.capabilities,
});

const UPDATE_SCHEMA_BY_TYPE = {
    proxy: ProxyUpdateSchema,
    prompt_agent: PromptAgentUpdateSchema,
    code_agent: CodeAgentUpdateSchema,
    endpoint_agent: EndpointAgentUpdateSchema,
} as const;

export function assertValidUpdate(
    type: keyof typeof UPDATE_SCHEMA_BY_TYPE,
    input: unknown,
): void {
    const result = UPDATE_SCHEMA_BY_TYPE[type].safeParse(input);
    if (!result.success) throw new ValidationError(result.error, "json");
}

export const FallbackCandidatesResponseSchema = z.object({
    data: z.array(z.string()),
});
export const ModelListSchema = z
    .object({
        baseUrl: z.string().url(),
        bearerToken: z.string().min(1),
    })
    .strict();
export const TestEndpointSchema = z
    .union([
        z
            .object({
                api: CommunityEndpointApiSchema,
                url: EndpointFieldsSchema.url,
                bearerToken: EndpointFieldsSchema.bearerToken,
                model: EndpointFieldsSchema.upstreamModel.unwrap(),
                modality: z.literal("text").default("text"),
            })
            .strict(),
        z
            .object({
                baseUrl: EndpointFieldsSchema.baseUrl,
                bearerToken: EndpointFieldsSchema.bearerToken,
                model: EndpointFieldsSchema.upstreamModel,
                modality: ModalitySchema.exclude(["text"]),
                speechPricing: SpeechPricingSchema.optional(),
            })
            .strict(),
    ])
    .superRefine((input, ctx) => {
        if (input.modality !== "video" && !input.model) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["model"],
                message: "model is required unless modality is video",
            });
        }
    });
export type TestEndpointInput = z.infer<typeof TestEndpointSchema>;
const ResponsePriceFieldsSchema = Object.fromEntries(
    COMMUNITY_ENDPOINT_PRICE_FIELDS.map((field) => [field.key, z.number()]),
) as unknown as Record<CommunityEndpointPriceKey, z.ZodType<number>>;
const PendingCommunityEndpointChangeSchema = z
    .object({
        effectiveAt: z.string().datetime(),
        visibility: z.literal("public").optional(),
        paidOnly: z.boolean().optional(),
        imagePricing: ImagePricingSchema.optional(),
        speechPricing: SpeechPricingSchema.optional(),
        ...Object.fromEntries(
            COMMUNITY_ENDPOINT_PRICE_FIELDS.map((field) => [
                field.key,
                z.number().optional(),
            ]),
        ),
    })
    .strict()
    .nullable();
const CommunityEndpointResponseFieldsSchema = {
    id: z.string(),
    modelId: z.string(),
    name: z.string(),
    title: z.string(),
    description: z.string().nullable(),
    visibility: VisibilitySchema,
    requiredSafetyFeatures: RequiredSafetyFeaturesSchema,
    pending: PendingCommunityEndpointChangeSchema,
    // Set while a public model is warned for having no successful call, and
    // kept after the warning made it private, until the owner changes its
    // visibility or name.
    noSuccess: z
        .object({
            since: z.string().datetime(),
            unpublishAt: z.string().datetime(),
        })
        .strict()
        .nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
} as const;
const ProxyEndpointResponseFieldsSchema = {
    ...CommunityEndpointResponseFieldsSchema,
    type: z.literal("proxy"),
    upstreamModel: z.string().min(1),
    imagePricing: ImagePricingSchema,
    speechPricing: SpeechPricingSchema,
    inputModalities: z.array(InputModalitySchema),
    advertised: AdvertisedSchema,
    perUserRpm: PerUserRpmSchema,
    paidOnly: z.boolean(),
    fallbacks: z.array(z.string()),
    ...ResponsePriceFieldsSchema,
};
const ProxyEndpointResponseSchema = z.union([
    z
        .object({
            ...ProxyEndpointResponseFieldsSchema,
            modality: z.literal("text"),
            api: CommunityEndpointApiSchema,
            url: EndpointFieldsSchema.url,
        })
        .strict(),
    z
        .object({
            ...ProxyEndpointResponseFieldsSchema,
            modality: ModalitySchema.exclude(["text"]),
            baseUrl: EndpointFieldsSchema.baseUrl,
        })
        .strict(),
]);
const PromptAgentEndpointResponseSchema = z
    .object({
        ...CommunityEndpointResponseFieldsSchema,
        type: z.literal("prompt_agent"),
    })
    .strict();
const CodeAgentEndpointResponseSchema = z
    .object({
        ...CommunityEndpointResponseFieldsSchema,
        type: z.literal("code_agent"),
    })
    .strict();
export const EndpointAgentResponseSchema = z
    .object({
        ...CommunityEndpointResponseFieldsSchema,
        ...EndpointAgentModalityFields,
        type: z.literal("endpoint_agent"),
        api: CommunityEndpointApiSchema,
        url: EndpointFieldsSchema.url,
        upstreamModel: z.string().min(1),
        perUserRpm: PerUserRpmSchema,
    })
    .strict();
export const CommunityEndpointResponseSchema = z.union([
    ProxyEndpointResponseSchema,
    PromptAgentEndpointResponseSchema,
    CodeAgentEndpointResponseSchema,
    EndpointAgentResponseSchema,
]);
export type CommunityEndpointResponse = z.infer<
    typeof CommunityEndpointResponseSchema
>;
export const CommunityEndpointListResponseSchema = z.object({
    data: z.array(CommunityEndpointResponseSchema),
    provider: z.object({
        name: z.string().nullable(),
        url: z.string().url().nullable(),
        iconUrl: z.string().refine(isCommunityProviderIconUrl).nullable(),
    }),
});
export const CommunityProviderProfileInputSchema = z
    .object({
        name: z.string().trim().max(COMMUNITY_PROVIDER_NAME_MAX_LENGTH),
        url: z.string().trim().max(COMMUNITY_PROVIDER_URL_MAX_LENGTH),
        iconUrl: z
            .string()
            .trim()
            .refine(isCommunityProviderIconUrl, "Invalid media icon URL")
            .nullable()
            .optional(),
    })
    .strict();
export const CommunityProviderProfileResponseSchema = z.object({
    name: z.string().nullable(),
    url: z.string().url().nullable(),
    iconUrl: z.string().refine(isCommunityProviderIconUrl).nullable(),
});
export const CommunityEndpointModelsResponseSchema = z.object({
    data: z.array(z.string()),
});
export const CommunityEndpointTestResponseSchema = z
    .object({
        ok: z.boolean(),
        message: z.string(),
        usage: z
            .record(z.string(), z.unknown())
            .describe(
                "Raw provider usage, or `{ images: 1 }` when an image provider returns no token usage.",
            ),
        billableUsage: z
            .record(z.string(), z.number())
            .describe(
                "Normalized billable usage fields used to reveal applicable prices.",
            ),
        imagePricing: ImagePricingSchema.optional().describe(
            "Image tests only: pricing mode detected from the provider response.",
        ),
        imageEditError: z
            .string()
            .optional()
            .describe(
                "Image tests only: edit-test failure details. Generation succeeded; this does not establish that editing is unsupported.",
            ),
        inputModalities: z
            .array(InputModalitySchema)
            .optional()
            .describe(
                "Image tests only: input types detected from generation and edit probes.",
            ),
        streaming: z
            .literal(false)
            .optional()
            .describe(
                "Text tests only: the endpoint answered `stream: false` but sent no SSE. Register it with `advertised.streaming: false`.",
            ),
        streamingError: z
            .string()
            .optional()
            .describe(
                "Text tests only: why the streaming request found no SSE.",
            ),
    })
    .passthrough();
export const CommunityEndpointHealthResponseSchema = z.object({
    days: z
        .array(
            z.object({
                day: z.string().describe("UTC date, YYYY-MM-DD."),
                succeeded: z.number().describe("2xx answers."),
                failed: z.number().describe("5xx answers."),
            }),
        )
        .describe("The last seven UTC days, oldest first."),
    failures: z
        .array(
            z.object({
                status: z.number().describe("HTTP status of the failed call."),
                code: z.string().describe("Pollinations error code."),
                host: z
                    .string()
                    .describe(
                        "Upstream hostname Gen recorded, or empty when the failure has none.",
                    ),
                failures: z.number(),
                counted: z
                    .number()
                    .describe(
                        "Failures that were the final answer to a caller; the rest were retried. Listing health uses only the latest 50 final calls.",
                    ),
                fromPollinations: z
                    .number()
                    .describe(
                        "Failures on calls from Pollinations monitors and bots.",
                    ),
                fromOwner: z.number().describe("Failures on your own calls."),
                lastAt: z.string().describe("Latest failure, ISO 8601."),
                message: z
                    .string()
                    .describe("Latest error message, up to 300 characters."),
            }),
        )
        .describe("Up to 10 failure groups, newest first."),
    runs: z
        .array(
            z.object({
                id: z.string().describe("Request ID of the call."),
                startedAt: z.string().describe("ISO 8601."),
                status: z.number().describe("HTTP status returned to you."),
                durationMs: z.number(),
                keyName: z
                    .string()
                    .describe(
                        "Name of the API key used, or empty for the dashboard.",
                    ),
                cost: z
                    .number()
                    .describe(
                        "Amount charged, in US dollars, for the call and everything it ran.",
                    ),
                modelCalls: z
                    .number()
                    .describe("Text and media generations the agent made."),
                toolCalls: z
                    .number()
                    .describe("MCP tool calls the agent made."),
                failedCalls: z
                    .number()
                    .describe("Generations and tool calls that failed."),
                error: z
                    .string()
                    .describe(
                        "The call's error, or else the latest failed step's, up to 300 characters.",
                    ),
            }),
        )
        .describe(
            "Agents only, empty for models: your own calls in the last seven days, newest first, up to 50. Other callers' runs are left out.",
        ),
});
export const CommunityEndpointDeleteResponseSchema = z.object({
    id: z.string(),
});
