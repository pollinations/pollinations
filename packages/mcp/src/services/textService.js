import { z } from "zod";
import { requireApiKey } from "../utils/authUtils.js";
import {
    createMCPResponse,
    createTextContent,
    postChatCompletion,
} from "../utils/coreUtils.js";
import { validateTextModel } from "../utils/models.js";

async function generateText(params, context) {
    requireApiKey(context);

    const {
        messages,
        system,
        metadata,
        model = "openai",
        temperature,
        max_tokens,
        max_completion_tokens,
        top_p,
        frequency_penalty,
        presence_penalty,
        repetition_penalty,
        seed,
        stop,
        response_format,
        reasoning_effort,
        tools,
        tool_choice,
        parallel_tool_calls,
        functions,
        function_call,
        modalities,
        audio,
        logprobs,
        top_logprobs,
        logit_bias,
        user,
        safe,
        prompt_cache_key,
        prompt_cache_options,
        prompt_cache_retention,
    } = params;

    if (!messages || !Array.isArray(messages) || messages.length === 0) {
        throw new Error("Messages array is required and must not be empty");
    }

    const validation = await validateTextModel(model, context);
    if (!validation.valid) {
        throw new Error(
            `${validation.error} Did you mean: ${validation.suggestions.join(", ")}? ` +
                `Use listModels with type=text to see all ${validation.availableCount} available models.`,
        );
    }

    const requestBody = {
        messages,
        system,
        metadata,
        model,
        temperature,
        max_tokens,
        max_completion_tokens,
        top_p,
        frequency_penalty,
        presence_penalty,
        repetition_penalty,
        seed,
        stop,
        response_format,
        reasoning_effort,
        tools,
        tool_choice,
        parallel_tool_calls,
        functions,
        function_call,
        modalities,
        audio,
        logprobs,
        top_logprobs,
        logit_bias,
        user,
        safe,
        prompt_cache_key,
        prompt_cache_options,
        prompt_cache_retention,
    };

    const result = await postChatCompletion(requestBody, context);

    if (result.error != null) {
        throw new Error(
            typeof result.error === "string"
                ? result.error
                : (result.error.message ?? "Chat completion failed"),
        );
    }

    const choice = result.choices?.[0];
    const assistantMessage = choice?.message;

    // The gateway returns 200 with finish_reason "error" when generation
    // fails part way; don't hand the partial text back as a success.
    if (result.choices?.some((c) => c?.finish_reason === "error")) {
        throw new Error("Chat completion failed");
    }

    const responseContent = [];

    if (assistantMessage?.content) {
        responseContent.push(createTextContent(assistantMessage.content));
    } else if (assistantMessage?.refusal) {
        responseContent.push(createTextContent(assistantMessage.refusal));
    }

    if (assistantMessage?.reasoning_content) {
        responseContent.push(
            createTextContent(
                {
                    reasoning: assistantMessage.reasoning_content,
                },
                true,
            ),
        );
    }

    if (assistantMessage?.tool_calls?.length > 0) {
        responseContent.push(
            createTextContent(
                {
                    tool_calls: assistantMessage.tool_calls,
                },
                true,
            ),
        );
    }

    if (assistantMessage?.function_call) {
        responseContent.push(
            createTextContent(
                {
                    function_call: assistantMessage.function_call,
                },
                true,
            ),
        );
    }

    if (assistantMessage?.audio) {
        const format = audio?.format || "mp3";
        responseContent.push({
            type: "audio",
            data: assistantMessage.audio.data,
            // pcm16 is raw PCM, which the API labels audio/pcm; audio/pcm16
            // is not the media type clients expect.
            mimeType:
                format === "mp3"
                    ? "audio/mpeg"
                    : format === "pcm16"
                      ? "audio/pcm"
                      : `audio/${format}`,
        });
        if (assistantMessage.audio.transcript) {
            responseContent.push(
                createTextContent(
                    {
                        audio_transcript: assistantMessage.audio.transcript,
                    },
                    true,
                ),
            );
        }
    }

    if (result.citations?.length > 0) {
        responseContent.push(
            createTextContent(
                {
                    citations: result.citations,
                },
                true,
            ),
        );
    }

    responseContent.push(
        createTextContent(
            {
                model: result.model,
                finish_reason: choice?.finish_reason,
                usage: result.usage,
                logprobs: choice?.logprobs,
            },
            true,
        ),
    );

    return createMCPResponse(responseContent);
}

const messageSchema = z.object({
    role: z
        .enum(["system", "user", "assistant", "tool", "function", "developer"])
        .describe(
            "Message role: system (set behavior), user (your input), assistant (AI response), tool (tool result)",
        ),
    content: z
        .union([z.string(), z.array(z.any())])
        .nullish()
        .describe(
            "Message content. String for text, or array for multimodal (images, audio, video). May be null or omitted for assistant tool calls",
        ),
    refusal: z
        .string()
        .nullish()
        .describe("Refusal text from an earlier assistant response"),
    reasoning_content: z
        .string()
        .nullish()
        .describe("Reasoning context returned by a previous assistant turn"),
    name: z
        .string()
        .optional()
        .describe("Participant name for multi-user conversations"),
    function_call: z
        .object({ name: z.string(), arguments: z.string() })
        .optional()
        .describe(
            "Legacy function call from assistant (for continuing function use)",
        ),
    tool_call_id: z
        .string()
        .optional()
        .describe("Tool call ID (required for tool role messages)"),
    tool_calls: z
        .array(z.any())
        .optional()
        .describe("Tool calls from assistant (for continuing tool use)"),
});

const toolSchema = z.object({
    type: z
        .enum([
            "function",
            "code_execution",
            "google_search",
            "google_maps",
            "url_context",
            "file_search",
        ])
        .describe(
            "Tool type. 'function' for custom functions, others are Gemini built-in tools",
        ),
    function: z
        .object({
            name: z.string().describe("Function name"),
            description: z
                .string()
                .optional()
                .describe("Function description for the model"),
            parameters: z
                .record(z.any())
                .optional()
                .describe("JSON Schema for function parameters"),
            strict: z
                .boolean()
                .optional()
                .describe("Strict parameter validation"),
        })
        .optional()
        .describe("Function definition (required for type='function')"),
});

const audioOptionsSchema = z.object({
    voice: z
        .string()
        .describe(
            "Voice for audio output. Use listModels with type=audio to inspect live voice metadata.",
        ),
    format: z
        .enum(["wav", "mp3", "flac", "opus", "pcm16"])
        .describe("Audio format"),
});

const responseFormatSchema = z.object({
    type: z
        .enum(["text", "json_object", "json_schema"])
        .describe("Response format type"),
    json_schema: z
        .object({
            name: z.string().optional(),
            description: z.string().optional(),
            schema: z.record(z.any()),
            strict: z.boolean().optional(),
        })
        .optional()
        .describe(
            "JSON schema for structured output (when type='json_schema')",
        ),
});

const chatParamsSchema = {
    messages: z
        .array(messageSchema)
        .describe(
            "Array of messages in the conversation. Include system message first to set behavior",
        ),
    model: z
        .string()
        .optional()
        .describe(
            "Canonical text model or agent name returned by listModels with type=text",
        ),
    metadata: z
        .record(z.string(), z.string())
        .optional()
        .describe("Caller metadata for endpoint agents, using documented keys"),
    temperature: z
        .number()
        .min(0)
        .max(2)
        .optional()
        .describe(
            "Creativity level (0-2, default: 1). Lower = more focused, higher = more creative",
        ),
    max_tokens: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Maximum tokens to generate"),
    max_completion_tokens: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Maximum completion tokens, including reasoning"),
    top_p: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Nucleus sampling (0-1). Alternative to temperature"),
    frequency_penalty: z
        .number()
        .min(-2)
        .max(2)
        .optional()
        .describe("Reduce repetition of tokens (-2 to 2)"),
    presence_penalty: z
        .number()
        .min(-2)
        .max(2)
        .optional()
        .describe("Reduce repetition of topics (-2 to 2)"),
    repetition_penalty: z
        .number()
        .min(0)
        .max(2)
        .optional()
        .describe("Alternative repetition penalty (0-2)"),
    seed: z
        .number()
        .int()
        .min(-1)
        .optional()
        .describe(
            "Random seed for reproducibility. -1 requests a fresh random seed and generation for each request.",
        ),
    stop: z
        .union([z.string(), z.array(z.string()).max(4)])
        .optional()
        .describe(
            "Stop sequences. Generation stops when these are encountered. Max 4 sequences",
        ),
    response_format: responseFormatSchema
        .optional()
        .describe(
            "Response format. Use 'json_object' for JSON output, 'json_schema' for structured data",
        ),
    safe: z
        .union([z.string(), z.boolean()])
        .optional()
        .describe(
            "Enable safety filters: true, or a comma-separated list of features",
        ),
    reasoning_effort: z
        .enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
        .optional()
        .describe(
            "Reasoning effort level. Use 'none' to request no reasoning on supported models",
        ),
    tools: z
        .array(toolSchema)
        .optional()
        .describe(
            "Tools available to the model. For function calling or Gemini built-in tools",
        ),
    tool_choice: z
        .union([
            z.enum(["none", "auto", "required"]),
            z.object({
                type: z.literal("function"),
                function: z.object({ name: z.string() }),
            }),
        ])
        .optional()
        .describe(
            "How to handle tools: 'none' (don't use), 'auto' (model decides), 'required' (must use), or specific function",
        ),
    parallel_tool_calls: z
        .boolean()
        .optional()
        .describe("Allow parallel tool calls when supported by the model"),
    functions: z
        .array(
            z.object({
                name: z.string(),
                description: z.string().optional(),
                parameters: z.record(z.any()).optional(),
            }),
        )
        .optional()
        .describe(
            "Legacy function definitions (deprecated, use 'tools' instead)",
        ),
    function_call: z
        .union([z.enum(["none", "auto"]), z.object({ name: z.string() })])
        .optional()
        .describe(
            "Legacy function call option (deprecated, use 'tool_choice' instead)",
        ),
    modalities: z
        .array(z.enum(["text", "audio"]))
        .optional()
        .describe(
            "Output modalities. Include 'audio' for voice output (openai-audio model)",
        ),
    audio: audioOptionsSchema
        .optional()
        .describe(
            "Audio output options. Requires modalities to include 'audio'",
        ),
    logprobs: z
        .boolean()
        .optional()
        .describe("Return log probabilities of tokens (default: false)"),
    top_logprobs: z
        .number()
        .int()
        .min(0)
        .max(20)
        .optional()
        .describe("Number of top logprobs to return (0-20)"),
    logit_bias: z
        .record(z.number().int())
        .optional()
        .describe(
            "Token ID to bias mapping. Adjust likelihood of specific tokens",
        ),
    user: z
        .string()
        .optional()
        .describe("Unique user identifier for tracking/abuse prevention"),
    system: z
        .string()
        .optional()
        .describe("System prompt prepended before messages"),
    prompt_cache_key: z
        .string()
        .optional()
        .describe("Key that groups requests sharing a cached prompt prefix"),
    prompt_cache_options: z
        .object({
            mode: z.enum(["implicit", "explicit"]).optional(),
            ttl: z.literal("30m").optional(),
        })
        .strict()
        .optional()
        .describe("Prompt caching mode and lifetime"),
    prompt_cache_retention: z
        .enum(["in_memory", "24h"])
        .optional()
        .describe("How long the provider keeps the cached prompt"),
};

export const textTools = [
    [
        "generateText",
        "Run a completion through any text model or agent in the live Pollinations registry. To delegate to an agent, call listModels with type=text and agent=true, then pass its canonical name. For any named model or provider, call listModels first. Supports search, multimodal input, tool calling, structured output, reasoning, and audio output.",
        chatParamsSchema,
        generateText,
    ],
];
