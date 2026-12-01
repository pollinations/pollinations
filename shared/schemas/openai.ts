// AI generated based on `https://github.com/Portkey-AI/openapi/blob/master/openapi.yaml` and adaped

import { z } from "zod";
import {
    AGENT_FIELD_DESCRIPTIONS,
    ModelHealthSchema,
    ModelInfoSchema,
} from "../registry/model-info.ts";
import { MODEL_CATEGORIES } from "../registry/registry.ts";
import { AUDIO_VOICES, DEFAULT_TEXT_MODEL } from "../registry/text.ts";
import { SafeSchema } from "./safety.ts";

const FunctionParametersSchema = z.record(z.string(), z.any());

const FunctionObjectSchema = z.object({
    description: z.string().optional(),
    name: z.string(),
    parameters: FunctionParametersSchema.optional(),
    strict: z.boolean().nullable().default(false).optional(),
});

const ChatCompletionFunctionsSchema = z
    .object({
        description: z.string().optional(),
        name: z.string(),
        parameters: FunctionParametersSchema.optional(),
    })
    .strict();

const ChatCompletionFunctionCallOptionSchema = z.object({
    name: z.string(),
});

// Standard OpenAI function tool
const FunctionToolSchema = z.object({
    type: z.literal("function"),
    function: FunctionObjectSchema,
});

// Gemini-specific built-in tools (no additional config needed)
// See: https://ai.google.dev/gemini-api/docs/tools
const GeminiBuiltInToolSchema = z.object({
    type: z.enum([
        "code_execution", // Run Python code in sandbox
        "google_search", // Real-time web search grounding
        "google_maps", // Location/maps grounding
        "url_context", // Read/ground on specific URLs
        "computer_use", // Browser automation (Preview)
        "file_search", // Search uploaded files
    ]),
});

const ChatCompletionToolSchema = z.union([
    FunctionToolSchema,
    GeminiBuiltInToolSchema,
]);

const ChatCompletionNamedToolChoiceSchema = z.object({
    type: z.literal("function"),
    function: z.object({ name: z.string() }),
});

const ChatCompletionToolChoiceOptionSchema = z.union([
    z.enum(["none", "auto", "required"]),
    ChatCompletionNamedToolChoiceSchema,
]);

const PromptCacheBreakpointSchema = z
    .object({ mode: z.literal("explicit") })
    .strict()
    .optional()
    .describe(
        "Marks the end of a static prompt prefix when prompt_cache_options.mode is explicit.",
    )
    .meta({ $id: "PromptCacheBreakpoint" });

const PromptCacheOptionsSchema = z
    .object({
        mode: z.enum(["implicit", "explicit"]).optional(),
        ttl: z.literal("30m").optional(),
    })
    .strict()
    .optional()
    .meta({ $id: "PromptCacheOptions" });

const ChatCompletionRequestMessageContentPartImageSchema = z.object({
    type: z.literal("image_url"),
    image_url: z.object({
        url: z.string(),
        detail: z.enum(["auto", "low", "high"]).optional(),
        mime_type: z.string().optional(), // For explicit MIME type (e.g., "image/jpeg")
    }),
    prompt_cache_breakpoint: PromptCacheBreakpointSchema,
});

// Video URL content type. Gemini models accept YouTube/gs:// URLs natively;
// OpenRouter video-capable models (e.g. inclusionai/ling-3.0-flash-vl) accept
// https:// and data: URIs.
const ChatCompletionRequestMessageContentPartVideoSchema = z.object({
    type: z.literal("video_url"),
    video_url: z.object({
        url: z.string(), // Supports YouTube URLs, gs://, https://, or data: URLs
        mime_type: z.string().optional(), // Auto-detected for YouTube URLs as "video/mp4"
    }),
});

// Anthropic prompt caching support
const CacheControlSchema = z
    .object({
        type: z.enum(["ephemeral"]),
    })
    .describe(
        "Marks the end of a static prompt prefix to cache (Gemini, Claude, and Nova models). Place on the final content block of the prefix; repeat requests bill the cached prefix at ~10% of the input rate. See Text Generation → Prompt caching.",
    )
    .optional()
    .meta({ $id: "CacheControl" });

const ChatCompletionRequestMessageContentPartTextSchema = z.object({
    type: z.literal("text"),
    text: z.string(),
    cache_control: CacheControlSchema,
    prompt_cache_breakpoint: PromptCacheBreakpointSchema,
});

const ChatCompletionRequestMessageContentPartAudioSchema = z.object({
    type: z.literal("input_audio"),
    input_audio: z.object({
        data: z.string(), // base64 encoded audio
        format: z.enum(["wav", "mp3", "flac", "opus", "pcm16"]),
    }),
    cache_control: CacheControlSchema,
    prompt_cache_breakpoint: PromptCacheBreakpointSchema,
});

// File content for document/file uploads
const ChatCompletionRequestMessageContentPartFileSchema = z.object({
    type: z.literal("file"),
    file: z.object({
        file_data: z.string().optional(),
        file_id: z.string().optional(),
        file_name: z.string().optional(),
        file_url: z.string().optional(),
        filename: z.string().optional(),
        mime_type: z.string().optional(),
    }),
    cache_control: CacheControlSchema,
    prompt_cache_breakpoint: PromptCacheBreakpointSchema,
});

const ChatCompletionRequestMessageContentPartSchema = z
    .union([
        ChatCompletionRequestMessageContentPartTextSchema,
        ChatCompletionRequestMessageContentPartImageSchema,
        ChatCompletionRequestMessageContentPartVideoSchema,
        ChatCompletionRequestMessageContentPartAudioSchema,
        ChatCompletionRequestMessageContentPartFileSchema,
        // Allow any other content types for provider-specific extensions
        z.object({ type: z.string() }).passthrough(),
    ])
    .meta({ $id: "MessageContentPart" });

export type MessageContentPart = z.infer<
    typeof ChatCompletionRequestMessageContentPartSchema
>;

// Provider response content blocks. These are not request-level controls.
const ChatCompletionMessageContentPartThinkingSchema = z.object({
    type: z.literal("thinking"),
    thinking: z.string(),
    signature: z.string().optional(),
});

const ChatCompletionMessageContentPartRedactedThinkingSchema = z.object({
    type: z.literal("redacted_thinking"),
    data: z.string(),
});

const ChatCompletionRequestSystemMessageSchema = z
    .object({
        content: z.union([
            z.string(),
            z.array(ChatCompletionRequestMessageContentPartSchema).min(1),
        ]),
        role: z.literal("system"),
        name: z.string().optional(),
        cache_control: CacheControlSchema,
    })
    .passthrough();

const ChatCompletionRequestDeveloperMessageSchema = z
    .object({
        content: z.union([
            z.string(),
            z.array(ChatCompletionRequestMessageContentPartSchema).min(1),
        ]),
        role: z.literal("developer"),
        name: z.string().optional(),
        cache_control: CacheControlSchema,
    })
    .passthrough();

const ChatCompletionRequestUserMessageSchema = z
    .object({
        content: z.union([
            z.string(),
            z.array(ChatCompletionRequestMessageContentPartSchema).min(1),
        ]),
        role: z.literal("user"),
        name: z.string().optional(),
    })
    .passthrough();

const ChatCompletionMessageToolCallSchema = z
    .object({
        id: z.string(),
        type: z.literal("function"),
        function: z.object({
            name: z.string(),
            arguments: z.string(),
            thought_signature: z.string().optional(),
        }),
        // Google's OpenAI-compatible field for the same Gemini signature.
        // Malformed values are dropped so they never fail a request or a
        // provider response parsed with this schema.
        extra_content: z
            .object({
                google: z
                    .object({ thought_signature: z.string().optional() })
                    .optional(),
            })
            .nullish()
            .catch(undefined),
    })
    .transform(({ extra_content, ...call }) => {
        const thought_signature =
            call.function.thought_signature ??
            extra_content?.google?.thought_signature;
        return thought_signature
            ? { ...call, function: { ...call.function, thought_signature } }
            : call;
    });

const ChatCompletionMessageToolCallsSchema = z.array(
    ChatCompletionMessageToolCallSchema,
);

const ChatCompletionRequestAssistantMessageSchema = z
    .object({
        content: z
            .union([
                z.string(),
                z.array(ChatCompletionRequestMessageContentPartSchema).min(1),
            ])
            .nullable()
            .optional(),
        role: z.literal("assistant"),
        name: z.string().optional(),
        tool_calls: ChatCompletionMessageToolCallsSchema.optional(),
        function_call: z
            .object({
                arguments: z.string(),
                name: z.string(),
            })
            .nullable()
            .optional(),
        cache_control: CacheControlSchema,
    })
    .passthrough();

const ChatCompletionRequestToolMessageSchema = z
    .object({
        role: z.literal("tool"),
        content: z
            .union([
                z.string(),
                z.array(ChatCompletionRequestMessageContentPartSchema).min(1),
            ])
            .nullable(),
        tool_call_id: z.string(),
        name: z.string().optional(),
        cache_control: CacheControlSchema,
    })
    .passthrough();

const ChatCompletionRequestFunctionMessageSchema = z
    .object({
        role: z.literal("function"),
        content: z.string().nullable(),
        name: z.string(),
    })
    .passthrough();

const ChatCompletionRequestMessageSchema = z.union([
    ChatCompletionRequestSystemMessageSchema,
    ChatCompletionRequestDeveloperMessageSchema,
    ChatCompletionRequestUserMessageSchema,
    ChatCompletionRequestAssistantMessageSchema,
    ChatCompletionRequestToolMessageSchema,
    ChatCompletionRequestFunctionMessageSchema,
]);

const ResponseFormatTextSchema = z.object({ type: z.literal("text") });

const ResponseFormatJsonObjectSchema = z.object({
    type: z.literal("json_object"),
});

const ResponseFormatJsonSchemaSchema = z.record(z.string(), z.any());

const ResponseFormatJsonSchemaSchemaContainer = z.object({
    type: z.literal("json_schema"),
    json_schema: z.object({
        description: z.string().optional(),
        name: z.string().optional(),
        schema: ResponseFormatJsonSchemaSchema,
        strict: z.boolean().nullable().default(false).optional(),
    }),
});

const ResponseFormatUnionSchema = z.union([
    ResponseFormatTextSchema,
    ResponseFormatJsonSchemaSchemaContainer,
    ResponseFormatJsonObjectSchema,
]);

const ChatCompletionStreamOptionsSchema = z
    .object({
        include_usage: z.boolean().optional(),
    })
    .nullable()
    .optional();

const ChatOutputTokenLimitSchema = z
    .number()
    .int()
    .min(0)
    .nullish()
    .describe(
        "Maximum generated tokens, including reasoning. When an explicit limit is exhausted and every choice has no answer, non-streaming requests return 400 output_token_limit_exceeded. Provider-reported usage, including reasoning tokens, is billed. Increase the limit or reduce reasoning effort.",
    );

export const CreateChatCompletionRequestSchema = z
    .object({
        messages: z.array(ChatCompletionRequestMessageSchema),
        model: z.string().min(1).optional().default(DEFAULT_TEXT_MODEL).meta({
            description:
                "AI model for text generation. See /v1/models for full list. List up to four comma-separated models of the same category to try in order, including repeated models. This replaces configured fallbacks; the model that serves determines the price and whether the paid balance is required. Single-model requests keep their configured fallbacks and original pricing rules.",
        }),
        system: z
            .string()
            .nullish()
            .describe(
                "Optional system prompt prepended before `messages` (same extension as GET /text).",
            ),
        metadata: z
            .record(z.string(), z.string())
            .nullish()
            .describe(
                "Passed unchanged to endpoint agents. Each agent documents the metadata keys it accepts.",
            ),
        modalities: z.array(z.enum(["text", "audio"])).optional(),
        audio: z
            .object({
                voice: z.enum(AUDIO_VOICES),
                format: z.enum(["wav", "mp3", "flac", "opus", "pcm16"]),
            })
            .optional(),
        frequency_penalty: z.number().min(-2).max(2).nullable().optional(),
        repetition_penalty: z.number().min(0).max(2).nullable().optional(),
        logit_bias: z
            .record(z.string(), z.number().int())
            .nullable()
            .optional()
            .default(null),
        logprobs: z.boolean().nullable().optional(),
        top_logprobs: z.number().int().min(0).max(20).nullable().optional(),
        max_tokens: ChatOutputTokenLimitSchema,
        max_completion_tokens: ChatOutputTokenLimitSchema,
        presence_penalty: z.number().min(-2).max(2).nullable().optional(),
        response_format: ResponseFormatUnionSchema.optional(),
        seed: z
            .number()
            .int()
            .min(-1)
            .max(2147483647)
            .nullable()
            .optional()
            .meta({
                description:
                    "Seed for reproducible text generation on supported models. -1 requests a fresh random seed and generation for each request.",
            }),
        stop: z
            .union([z.string().nullable(), z.array(z.string()).min(1).max(4)])
            .optional(),
        stream: z.boolean().nullable().optional().default(false),
        stream_options: ChatCompletionStreamOptionsSchema,
        safe: SafeSchema,
        reasoning_effort: z
            .enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
            .describe(
                'Requests reasoning depth for models that support adjustable reasoning. "none" requests no reasoning.',
            )
            .optional(),
        web_search_options: z
            .object({
                search_context_size: z.enum(["low", "medium", "high"]),
            })
            .describe(
                "Perplexity Sonar search context size: how much page content each web search reads. Larger sizes use more input tokens.",
            )
            .optional(),
        verbosity: z
            .enum(["low", "medium", "high"])
            .describe(
                'GPT-5 family response length control: "low" favors brevity, "high" favors thoroughness. Supported by models listing verbosity in supported_parameters on /v1/models.',
            )
            .optional(),
        top_k: z
            .number()
            .int()
            .positive()
            .describe(
                "Limit sampling to the top_k most likely tokens. Supported by models listing top_k in supported_parameters on /v1/models.",
            )
            .optional(),
        min_p: z
            .number()
            .min(0)
            .max(1)
            .describe(
                "Floor sampling: tokens below min_p times the top token's probability are excluded. Supported by models listing min_p in supported_parameters on /v1/models.",
            )
            .optional(),
        n: z
            .number()
            .int()
            .min(1)
            .describe(
                "Number of chat completion choices to generate for each input message. Supported by models listing n in supported_parameters on /v1/models.",
            )
            .optional(),
        prediction: z
            .object({
                type: z.enum(["content"]),
                content: z.string(),
            })
            .describe(
                "Predicted output content for a known continuation, so the provider can regenerate only the differing part.",
            )
            .optional(),
        reasoning: z
            .object({
                effort: z.enum(["low", "medium", "high"]).optional(),
                max_tokens: z.number().int().positive().optional(),
                exclude: z.boolean().optional(),
            })
            .describe(
                "Reasoning controls for models listing reasoning in supported_parameters on /v1/models (OpenRouter-style); Azure/OpenAI GPT models use reasoning_effort instead.",
            )
            .optional(),
        include_reasoning: z
            .boolean()
            .describe(
                "Include the model's reasoning trace in the response for models listing include_reasoning in supported_parameters on /v1/models.",
            )
            .optional(),
        structured_outputs: z
            .record(z.string(), z.any())
            .describe(
                "Model-specific structured-output tuning for models listing structured_outputs in supported_parameters on /v1/models.",
            )
            .optional(),
        search_domain_filter: z
            .array(z.string())
            .describe(
                "Perplexity Sonar: restrict web search results to these domains.",
            )
            .optional(),
        search_recency_filter: z
            .enum(["day", "week", "month", "year"])
            .describe(
                "Perplexity Sonar: limit search results to content published within this window.",
            )
            .optional(),
        temperature: z
            .number()
            .min(0)
            .max(2)
            .nullable()
            .optional()
            .describe(
                "Sampling controls are ignored for model families that do not consistently support them, regardless of reasoning mode.",
            ),
        top_p: z.number().min(0).max(1).nullable().optional(),
        tools: z.array(ChatCompletionToolSchema).optional(),
        tool_choice: ChatCompletionToolChoiceOptionSchema.optional(),
        parallel_tool_calls: z.boolean().optional(),
        user: z.string().optional(),
        prompt_cache_key: z.string().optional(),
        prompt_cache_options: PromptCacheOptionsSchema,
        prompt_cache_retention: z.enum(["in_memory", "24h"]).optional(),
        function_call: z
            .union([
                z.enum(["none", "auto"]),
                ChatCompletionFunctionCallOptionSchema,
            ])
            .optional(), // deprecated, supported
        functions: z
            .array(ChatCompletionFunctionsSchema)
            .min(1)
            .max(128)
            .optional(), // deprecated, supported
    })
    .passthrough()
    .superRefine((value, ctx) => {
        if (value.tool_choice === "required" && !value.tools?.length) {
            ctx.addIssue({
                code: "custom",
                path: ["tools"],
                message:
                    'tool_choice "required" requires at least one tool in tools.',
            });
        }
    });

export type CreateChatCompletionRequest = z.infer<
    typeof CreateChatCompletionRequestSchema
>;

const StatelessResponseIncludeSchema = z.enum([
    "reasoning.encrypted_content",
    "web_search_call.action.sources",
    "code_interpreter_call.outputs",
    "computer_call_output.output.image_url",
    "file_search_call.results",
    "message.input_image.image_url",
    "message.output_text.logprobs",
]);

const ResponseFunctionToolSchema = z
    .object({
        type: z.literal("function"),
        name: z.string(),
        description: z.string().nullish(),
        parameters: FunctionParametersSchema.nullish(),
        strict: z.boolean().nullable().optional(),
    })
    .passthrough();

/**
 * Stateless subset of OpenAI's create Response request.
 *
 * Stateful fields accept only their inert SDK defaults so clients may send
 * `store: false` / nulls without opting Pollinations into response storage.
 */
export const CreateResponseRequestSchema = z
    .object({
        model: z.string().min(1).optional().default(DEFAULT_TEXT_MODEL),
        input: z.union([z.string(), z.array(z.unknown()).min(1)]),
        instructions: z.string().nullish(),
        reasoning: z.record(z.string(), z.any()).nullish(),
        max_output_tokens: z
            .number()
            .int()
            .positive()
            .nullish()
            .describe(
                "Maximum generated tokens, including reasoning. For models served through Chat Completions, non-streaming requests that exhaust an explicit limit without an answer return 400 output_token_limit_exceeded; reported usage, including reasoning tokens, is billed. Increase the limit or reduce reasoning effort. Native Responses models can instead return status incomplete with reason max_output_tokens.",
            ),
        max_tool_calls: z.number().int().positive().nullish(),
        stream: z.boolean().optional().default(false),
        stream_options: z
            .object({ include_obfuscation: z.boolean().optional() })
            .strict()
            .nullish(),
        store: z.literal(false).optional().default(false),
        previous_response_id: z.null().optional(),
        conversation: z.null().optional(),
        background: z.literal(false).nullish(),
        include: z.array(StatelessResponseIncludeSchema).nullish(),
        context_management: z.array(z.never()).max(0).nullish(),
        prompt: z.null().optional(),
        text: z.record(z.string(), z.any()).optional(),
        tools: z.array(ResponseFunctionToolSchema).optional(),
        tool_choice: z.any().optional(),
        parallel_tool_calls: z.boolean().optional(),
        metadata: z.record(z.string(), z.string()).nullish(),
        // Codex session telemetry; accepted, never sent upstream.
        client_metadata: z.record(z.string(), z.string()).nullish(),
        user: z.string().optional(),
        safety_identifier: z.string().max(64).optional(),
        prompt_cache_key: z.string().optional(),
        prompt_cache_options: PromptCacheOptionsSchema,
        prompt_cache_retention: z.enum(["in_memory", "24h"]).optional(),
        service_tier: z.string().optional(),
        temperature: z.number().min(0).max(2).nullish(),
        top_p: z.number().min(0).max(1).nullish(),
        top_logprobs: z.number().int().min(0).max(20).nullish(),
        frequency_penalty: z.number().min(-2).max(2).nullish(),
        presence_penalty: z.number().min(-2).max(2).nullish(),
        truncation: z.enum(["auto", "disabled"]).nullish(),
        safe: SafeSchema,
    })
    .strict();

export type CreateResponseRequest = z.infer<typeof CreateResponseRequestSchema>;

export const ResponseUsageSchema = z
    .object({
        input_tokens: z.number().int().nonnegative(),
        input_tokens_details: z
            .object({
                cached_tokens: z.number().int().nonnegative().nullish(),
                cache_write_tokens: z.number().int().nonnegative().nullish(),
                audio_tokens: z.number().int().nonnegative().nullish(),
                image_tokens: z.number().int().nonnegative().nullish(),
                video_tokens: z.number().int().nonnegative().nullish(),
            })
            .passthrough()
            .nullish(),
        output_tokens: z.number().int().nonnegative(),
        output_tokens_details: z
            .object({
                reasoning_tokens: z.number().int().nonnegative().nullish(),
                audio_tokens: z.number().int().nonnegative().nullish(),
                image_tokens: z.number().int().nonnegative().nullish(),
                accepted_prediction_tokens: z
                    .number()
                    .int()
                    .nonnegative()
                    .nullish(),
                rejected_prediction_tokens: z
                    .number()
                    .int()
                    .nonnegative()
                    .nullish(),
            })
            .passthrough()
            .nullish(),
        total_tokens: z.number().int().nonnegative(),
    })
    .passthrough();

export type ResponseUsage = z.infer<typeof ResponseUsageSchema>;

export const CreateResponseResponseSchema = z
    .object({
        id: z.string(),
        object: z.literal("response"),
        created_at: z.number().int().optional(),
        model: z.string(),
        status: z.enum([
            "completed",
            "failed",
            "in_progress",
            "cancelled",
            "queued",
            "incomplete",
        ]),
        output: z.array(z.object({ type: z.string() }).passthrough()),
        usage: ResponseUsageSchema.nullable(),
    })
    .passthrough()
    .superRefine((response, context) => {
        if (
            (response.status === "completed" ||
                response.status === "incomplete") &&
            response.usage === null
        ) {
            context.addIssue({
                code: "custom",
                path: ["usage"],
                message: "Successful Responses must include valid usage",
            });
        }
    })
    .meta({ $id: "CreateResponseResponse" });

export type CreateResponseResponse = z.infer<
    typeof CreateResponseResponseSchema
>;

export const ResponseTerminalEventSchema = z
    .object({
        type: z.enum([
            "response.completed",
            "response.incomplete",
            "response.failed",
        ]),
        response: z
            .object({
                model: z.string().optional(),
                usage: ResponseUsageSchema.nullable(),
            })
            .passthrough(),
    })
    .passthrough()
    .superRefine((event, context) => {
        if (event.type !== "response.failed" && event.response.usage === null) {
            context.addIssue({
                code: "custom",
                path: ["response", "usage"],
                message: "Successful Responses must include valid usage",
            });
        }
    });

const ChatCompletionMessageContentBlockSchema = z.union([
    ChatCompletionRequestMessageContentPartTextSchema,
    ChatCompletionRequestMessageContentPartImageSchema,
    ChatCompletionMessageContentPartThinkingSchema,
    ChatCompletionMessageContentPartRedactedThinkingSchema,
    // Allow any other content types for provider-specific extensions (video, audio, file, etc.)
    z.object({ type: z.string() }).passthrough(),
]);

const ChatCompletionResponseMessageSchema = z.object({
    content: z.string().nullish(),
    refusal: z.string().nullish(),
    tool_calls: ChatCompletionMessageToolCallsSchema.nullish(),
    role: z.literal("assistant"),
    function_call: z
        .object({
            arguments: z.string(),
            name: z.string(),
        })
        .nullish(),
    content_blocks: z.array(ChatCompletionMessageContentBlockSchema).nullish(),
    audio: z
        .object({
            transcript: z.string(),
            data: z.string(), // base64 encoded audio
            id: z.string().optional(),
            expires_at: z.number().int().optional(),
        })
        .nullish(),
    // DeepSeek reasoning format
    reasoning_content: z.string().nullish(),
});

const ChatCompletionTokenTopLogprobSchema = z.object({
    token: z.string(),
    logprob: z.number(),
    bytes: z.array(z.number().int()).nullable(),
});

const ChatCompletionTokenLogprobSchema = z.object({
    token: z.string(),
    logprob: z.number(),
    bytes: z.array(z.number().int()).nullable(),
    top_logprobs: z.array(ChatCompletionTokenTopLogprobSchema),
});

const ChatCompletionChoiceLogprobsSchema = z
    .object({
        content: z.array(ChatCompletionTokenLogprobSchema).nullable(),
    })
    .nullable();

export const CompletionUsageSchema = z
    .object({
        cached_input_tokens: z.number().int().nonnegative().nullish(),
        cache_creation_input_tokens: z.number().int().nonnegative().nullish(),
        cache_read_input_tokens: z.number().int().nonnegative().nullish(),
        completion_tokens: z.number().int().nonnegative(),
        completion_tokens_details: z
            .object({
                accepted_prediction_tokens: z
                    .number()
                    .int()
                    .nonnegative()
                    .nullish(),
                audio_tokens: z.number().int().nonnegative().nullish(),
                reasoning_tokens: z.number().int().nonnegative().nullish(),
                rejected_prediction_tokens: z
                    .number()
                    .int()
                    .nonnegative()
                    .nullish(),
            })
            .nullish(),
        prompt_tokens: z.number().int().nonnegative(),
        prompt_tokens_details: z
            .object({
                audio_tokens: z.number().int().nonnegative().nullish(),
                cache_write_tokens: z.number().int().nonnegative().nullish(),
                cached_tokens: z.number().int().nonnegative().nullish(),
                cache_creation_input_tokens: z
                    .number()
                    .int()
                    .nonnegative()
                    .nullish(),
                cache_type: z.string().nullish(),
                image_tokens: z.number().int().nonnegative().nullish(),
            })
            .nullish(),
        reasoning_tokens: z.number().int().nonnegative().nullish(),
        total_tokens: z.number().int().nonnegative(),
    })
    .meta({ $id: "CompletionUsage" });

export type CompletionUsage = z.infer<typeof CompletionUsageSchema>;

export const ContentFilterSeveritySchema = z
    .enum(["safe", "low", "medium", "high"])
    .meta({ $id: "ContentFilterSeverity" });

export type ContentFilterSeverity = z.infer<typeof ContentFilterSeveritySchema>;

export const ContentFilterResultSchema = z
    .object({
        hate: z.object({
            filtered: z.boolean(),
            severity: ContentFilterSeveritySchema,
        }),
        self_harm: z.object({
            filtered: z.boolean(),
            severity: ContentFilterSeveritySchema,
        }),
        sexual: z.object({
            filtered: z.boolean(),
            severity: ContentFilterSeveritySchema,
        }),
        violence: z.object({
            filtered: z.boolean(),
            severity: ContentFilterSeveritySchema,
        }),
        jailbreak: z.object({
            filtered: z.boolean(),
            detected: z.boolean(),
        }),
        protected_material_text: z.object({
            filtered: z.boolean(),
            detected: z.boolean(),
        }),
        protected_material_code: z.object({
            filtered: z.boolean(),
            detected: z.boolean(),
        }),
    })
    .partial()
    .meta({ $id: "ContentFilterResult" });

export type ContentFilterResult = z.infer<typeof ContentFilterResultSchema>;

export const PromptFilterResultSchema = z.array(
    z.object({
        prompt_index: z.number().int().nonnegative(),
        content_filter_results: ContentFilterResultSchema.optional(),
    }),
);

const CompletionChoiceSchema = z.object({
    // Accept any string - backends may return various values (stop, length, error, max_tokens, etc.)
    finish_reason: z.string().nullable().optional(),
    index: z.number().int().nonnegative().optional(), // Optional for non-OpenAI providers
    message: ChatCompletionResponseMessageSchema.optional(), // Optional for non-OpenAI providers
    logprobs: ChatCompletionChoiceLogprobsSchema.nullish(),
    content_filter_results: ContentFilterResultSchema.nullish(),
});

export const CreateChatCompletionResponseSchema = z.object({
    id: z.string(),
    choices: z.array(CompletionChoiceSchema),
    prompt_filter_results: PromptFilterResultSchema.nullish(),
    created: z.number().int(),
    model: z.string().optional(),
    system_fingerprint: z.string().nullish(),
    object: z.literal("chat.completion"),
    usage: CompletionUsageSchema,
    citations: z.array(z.string()).optional(), // Perplexity citations
});

export type CreateChatCompletionResponse = z.infer<
    typeof CreateChatCompletionResponseSchema
>;

export const OpenAIModelSchema = z
    .object({
        id: z.string(),
        object: z.literal("model"),
        created: z.number(),
        owned_by: z.string(),
        aliases: z.array(z.string()),
        category: z.enum(MODEL_CATEGORIES),
        community: z.boolean(),
        tags: z
            .array(z.object({ name: z.string() }))
            .describe(
                "Filter tags in Open WebUI's model tag format: the model category, plus `community` for community models and `agent` for agents.",
            ),
        title: z.string(),
        description: z.string().optional(),
        input_modalities: z.array(z.string()).optional(),
        output_modalities: z.array(z.string()).optional(),
        required_safety: ModelInfoSchema.shape.required_safety.describe(
            "Safety checks the gateway always applies to text input for this model; callers cannot disable them.",
        ),
        supported_endpoints: z.array(z.string()).optional(),
        agent: z.boolean().optional().describe(AGENT_FIELD_DESCRIPTIONS.agent),
        base_model: z
            .string()
            .optional()
            .describe(AGENT_FIELD_DESCRIPTIONS.base_model),
        mcp_servers: ModelInfoSchema.shape.mcp_servers,
        paid_only: z
            .boolean()
            .describe(
                "True when the model needs the paid balance; the Quest balance can't pay for it. Same field as on `/models`.",
            ),
        pricing: z
            .record(z.string(), z.string())
            .optional()
            .describe(AGENT_FIELD_DESCRIPTIONS.pricing),
        pricing_units: ModelInfoSchema.shape.pricing_units,
        pricing_adjustments: ModelInfoSchema.shape.pricing_adjustments.describe(
            "Per-use surcharges on top of the token price, such as Gemini search queries or cache storage; omitted for models with no surcharges.",
        ),
        top_provider: z.object({
            max_completion_tokens: ModelInfoSchema.shape.max_completion_tokens
                .unwrap()
                .nullable()
                .describe(
                    "Maximum output tokens; null when no limit is declared.",
                ),
        }),
        capabilities: z.array(z.string()).optional(),
        supported_parameters: z
            .array(z.string())
            .optional()
            .describe(
                "Controls honored by this model through `/v1/chat/completions`; omitted when unverified and not applicable to `/v1/responses`.",
            ),
        tools: z.boolean().optional(),
        reasoning: z.boolean().optional(),
        alpha: ModelInfoSchema.shape.alpha.describe(
            "True for experimental models with potential instability; omitted for stable models.",
        ),
        supports_streaming: z
            .boolean()
            .optional()
            .describe(
                "False when the upstream does not stream. `stream: true` still returns a valid event stream, but the whole answer arrives at once when generation finishes. Omitted when the model streams.",
            ),
        context_length: z.number().optional(),
        video_capabilities: ModelInfoSchema.shape.video_capabilities.describe(
            "Video controls the model accepts, such as `start_frame`, `end_frame` or `audio_output`. Omitted for models that generate no video.",
        ),
        min_duration: ModelInfoSchema.shape.min_duration.describe(
            "Shortest accepted video or audio `duration` in seconds.",
        ),
        max_duration: ModelInfoSchema.shape.max_duration.describe(
            "Longest accepted video or audio `duration` in seconds.",
        ),
        default_duration: ModelInfoSchema.shape.default_duration.describe(
            "Video length in seconds when the request omits `duration`.",
        ),
        allowed_durations: ModelInfoSchema.shape.allowed_durations.describe(
            "Exact `duration` values in seconds when the model accepts a fixed set instead of a range.",
        ),
        resolutions: ModelInfoSchema.shape.resolutions.describe(
            "Output resolutions the model accepts for the `resolution` parameter, such as `1k`, `2k` or `1080p`. The first entry is the default. Omitted when the model declares none.",
        ),
        per_user_rpm: z.number().positive().nullable().optional(),
        max_reference_images:
            ModelInfoSchema.shape.max_reference_images.describe(
                "Most reference or input images one request accepts. Omitted when the model declares none.",
            ),
        max_reference_videos:
            ModelInfoSchema.shape.max_reference_videos.describe(
                "Most reference or input videos one request accepts. Omitted when the model declares none.",
            ),
        health: ModelHealthSchema.optional(),
        voices: ModelInfoSchema.shape.voices.describe(
            "Preset voice names for the `voice` parameter. Omitted when the model lists none.",
        ),
    })
    .meta({
        description: "OpenAI-compatible model object with capability metadata",
    });

export const GetModelResponseSchema = OpenAIModelSchema;

export const GetModelsResponseSchema = z
    .object({
        object: z.literal("list"),
        data: z.array(OpenAIModelSchema),
    })
    .meta({
        description: "OpenAI-compatible list of available models.",
    });

// OpenAI Images API Schemas

// Shared fields between image generation and editing requests
const imageModelField = z
    .string()
    .min(1)
    .optional()
    .default("black-forest-labs/flux.1-schnell")
    .meta({
        description: "The model to use for image generation",
    });
// Edits need a model that reads the source image; schnell is text-only.
const imageEditModelField = z
    .string()
    .min(1)
    .optional()
    .default("openai/gpt-image-1-mini")
    .meta({
        description:
            "The model to use for image editing. It must list image in input_modalities.",
    });
const imageNField = z
    .number()
    .int()
    .min(1)
    .max(1)
    .optional()
    .default(1)
    .meta({ description: "Number of images to generate (currently max 1)" });
const imageSizeMeta = {
    description:
        "Image size as WIDTHxHEIGHT (e.g., 1024x1024, 512x512), or `auto` for the model default",
};
// At most 15 digits per side, so each side parses to an exact integer.
const IMAGE_SIZE_PATTERN = /^\s*(?:auto|\d{1,15}\s*[xX]\s*\d{1,15})\s*$/;
// Reject an unparseable size instead of letting `resolveParams()` drop it and
// generate (and bill) a 1024x1024 default the caller never asked for.
const imageSizeValues = z
    .string()
    .regex(
        IMAGE_SIZE_PATTERN,
        "size must be `auto` or WIDTHxHEIGHT, e.g. 1024x1024",
    );
const imageSizeField = imageSizeValues
    .optional()
    .default("1024x1024")
    .meta(imageSizeMeta);
const imageEditSizeField = imageSizeValues.optional().meta(imageSizeMeta);
// Same bounds as the GET image route and the chat route: out-of-range seeds
// are rejected here instead of being silently replaced with seed 42 by the
// generation pipeline.
const imageSeedField = z
    .number()
    .int()
    .min(-1)
    .max(2147483647)
    .nullable()
    .optional()
    .meta({
        description:
            "Seed for reproducible results. -1 maps to the stable compatibility seed.",
    });
const imageQualityField = z
    .enum(["standard", "hd", "low", "medium", "high", "auto"])
    .optional()
    .default("medium")
    .meta({
        description:
            "Image quality. OpenAI 'standard'/'hd' mapped to Pollinations equivalents",
    });
const imageResolutionField = z
    .enum(["1k", "2k", "360p", "480p", "720p", "768p", "1080p", "4k"])
    .optional()
    .meta({
        description:
            "Output resolution for resolution-priced image and video models (Pollinations extension)",
    });
const imageOutputFormatField = z.enum(["png", "webp", "gif"]).optional().meta({
    description:
        "GIF generation is supported by GPT Image 2.6 Flare and Sunburst and requires frame_count and frame_duration_ms. WebP is supported by Flare.",
});
const imageFrameCountField = z.number().int().min(2).max(16).optional();
const imageFrameDurationField = z.number().int().min(20).max(2000).optional();
const imageBackgroundField = z
    .enum(["auto", "opaque", "transparent"])
    .optional();

const imageResponseFormatField = z
    .enum(["url", "b64_json"])
    .optional()
    .default("b64_json")
    .meta({
        description:
            'Return format. "url" returns a stored media.pollinations.ai URL, "b64_json" returns base64-encoded image data',
    });

export const CreateImageRequestSchema = z
    .object({
        prompt: z.string().min(1).max(32000).meta({
            description: "A text description of the desired image(s)",
        }),
        model: imageModelField,
        n: imageNField,
        size: imageSizeField,
        aspect_ratio: z
            .enum(["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3"])
            .optional()
            .meta({
                description:
                    "Optional aspect ratio when size is omitted or defaulted. Supported by GPT Image 2.6 Flare and by Sunburst for GIF generation.",
            }),
        quality: imageQualityField,
        output_format: imageOutputFormatField,
        frame_count: imageFrameCountField,
        frame_duration_ms: imageFrameDurationField,
        background: imageBackgroundField,
        seed: imageSeedField,
        response_format: imageResponseFormatField,
        user: z.string().optional().meta({
            description: "End-user identifier for abuse tracking",
        }),
        image: z
            .union([z.string(), z.array(z.string())])
            .optional()
            .meta({
                description:
                    "Reference image URL(s) for image-to-image generation (Pollinations extension)",
            }),
        // Reference media is supported only by the native GET image/video
        // routes. Keep these keys explicit so the passthrough extension
        // policy cannot accidentally expose them on OpenAI POST requests.
        reference_images: z.never().optional(),
        reference_videos: z.never().optional(),
        reference_audios: z.never().optional(),
        resolution: imageResolutionField,
        safe: SafeSchema,
    })
    .passthrough() // Allow Pollinations extensions: seed, safe, etc.
    .meta({ $id: "CreateImageRequest" });

export type CreateImageRequest = z.infer<typeof CreateImageRequestSchema>;

const ImageDataSchema = z.object({
    url: z.string().optional(),
    b64_json: z.string().optional(),
    media_type: z.string().optional().meta({
        description:
            "MIME type of the returned media, included in both URL and base64 responses.",
    }),
    revised_prompt: z.string().optional(),
});

export const ImageUsageSchema = z.object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    total_tokens: z.number().int().nonnegative(),
    input_tokens_details: z.object({
        text_tokens: z.number().int().nonnegative(),
        image_tokens: z.number().int().nonnegative(),
    }),
});

export const CreateImageResponseSchema = z
    .object({
        created: z.number().int(),
        data: z.array(ImageDataSchema),
        usage: ImageUsageSchema,
    })
    .meta({ $id: "CreateImageResponse" });

// Schema for JSON-based image edit requests
// For multipart/form-data requests, parsing is done manually in the route handler
export const CreateImageEditRequestSchema = z
    .object({
        prompt: z.string().min(1).max(32000).meta({
            description: "A text description of the desired edit",
        }),
        image: z
            .union([
                z.string().meta({ description: "Image URL" }),
                z.array(
                    z.object({
                        image_url: z.string().meta({
                            description:
                                "URL or base64 data URI of the source image",
                        }),
                    }),
                ),
            ])
            .meta({
                description:
                    "Source image(s). A URL string, or an array of {image_url} objects (OpenAI format)",
            }),
        model: imageEditModelField,
        n: imageNField,
        size: imageEditSizeField,
        quality: imageQualityField,
        output_format: imageOutputFormatField,
        frame_count: imageFrameCountField,
        frame_duration_ms: imageFrameDurationField,
        background: imageBackgroundField,
        seed: imageSeedField,
        response_format: imageResponseFormatField,
        resolution: imageResolutionField,
        safe: SafeSchema,
    })
    .passthrough()
    .meta({ $id: "CreateImageEditRequest" });

export type CreateImageEditRequest = z.infer<
    typeof CreateImageEditRequestSchema
>;
