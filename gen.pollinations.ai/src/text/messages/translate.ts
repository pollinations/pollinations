import { openaiUsageToUsage } from "@shared/registry/usage-headers.ts";
import type {
    CompletionUsage,
    CreateChatCompletionRequest,
    CreateChatCompletionResponse,
} from "@shared/schemas/openai.ts";
import { omitOldestImages } from "../omitOldestImages.ts";
import type {
    CreateMessageRequest,
    CreateMessageResponse,
    MessagesContentBlock,
    MessagesUsage,
} from "./schema.ts";

type ChatMessage = CreateChatCompletionRequest["messages"][number];
type ChatPart = Record<string, unknown>;

// Gemini signs its tool calls and rejects a replayed call without the
// signature, but Anthropic clients replay only thinking signatures. So the
// signature travels in an empty thinking block, prefixed to tell it apart
// from Claude's.
export const GEMINI_SIGNATURE_PREFIX = "gemini:";

export class MessagesRequestError extends Error {
    override readonly name = "MessagesRequestError";
}

const MAX_CACHE_BREAKPOINTS = 4;
const EPHEMERAL_CACHE_CONTROL = { type: "ephemeral" } as const;

function cacheControl(block: { cache_control?: unknown }) {
    return block.cache_control
        ? { cache_control: { ...EPHEMERAL_CACHE_CONTROL } }
        : {};
}

function isCacheablePart(part: ChatPart): boolean {
    if (part.type === "thinking" || part.type === "redacted_thinking") {
        return false;
    }
    if (part.type === "text") {
        return typeof part.text === "string" && part.text.trim().length > 0;
    }
    return true;
}

function countCacheBreakpoints(messages: ChatMessage[]): number {
    let count = 0;
    for (const message of messages) {
        const record = message as Record<string, unknown>;
        if (record.cache_control) count++;
        if (Array.isArray(record.content)) {
            for (const part of record.content) {
                if (
                    part &&
                    typeof part === "object" &&
                    (part as ChatPart).cache_control
                ) {
                    count++;
                }
            }
        }
    }
    return count;
}

// Anthropic's top-level `cache_control` marks the last cacheable block, using
// one of the 4 breakpoint slots. Gateways drop top-level `cache_control`, so
// translate it into a block-level marker that Anthropic, Bedrock, Vertex, and
// Responses all honor (and Fireworks strips).
function applyTopLevelCacheControl(messages: ChatMessage[]): ChatMessage[] {
    if (countCacheBreakpoints(messages) >= MAX_CACHE_BREAKPOINTS) {
        return messages;
    }
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i] as Record<string, unknown>;
        if (message.role === "tool") {
            if (
                message.cache_control ||
                (Array.isArray(message.content) &&
                    message.content.some(
                        (part) =>
                            part &&
                            typeof part === "object" &&
                            (part as ChatPart).cache_control,
                    ))
            ) {
                return messages;
            }
            const next = [...messages];
            next[i] = {
                ...message,
                cache_control: { ...EPHEMERAL_CACHE_CONTROL },
            } as ChatMessage;
            return next;
        }
        if (typeof message.content === "string") {
            if (message.content.trim().length === 0) continue;
            if (message.cache_control) return messages;
            const next = [...messages];
            next[i] = {
                ...message,
                content: [
                    {
                        type: "text",
                        text: message.content,
                        cache_control: { ...EPHEMERAL_CACHE_CONTROL },
                    },
                ],
            } as ChatMessage;
            return next;
        }
        if (Array.isArray(message.content)) {
            const parts = message.content as ChatPart[];
            for (let j = parts.length - 1; j >= 0; j--) {
                const part = parts[j];
                if (!part || typeof part !== "object" || !isCacheablePart(part))
                    continue;
                if (part.cache_control) return messages;
                const nextParts = [...parts];
                nextParts[j] = {
                    ...part,
                    cache_control: { ...EPHEMERAL_CACHE_CONTROL },
                };
                const next = [...messages];
                next[i] = { ...message, content: nextParts } as ChatMessage;
                return next;
            }
        }
    }
    return messages;
}

function imagePart(block: Extract<MessagesContentBlock, { type: "image" }>) {
    const url =
        block.source.type === "base64"
            ? `data:${block.source.media_type};base64,${block.source.data}`
            : block.source.url;
    return { type: "image_url", image_url: { url }, ...cacheControl(block) };
}

function documentPart(
    block: Extract<MessagesContentBlock, { type: "document" }>,
): ChatPart {
    const { source } = block;
    if (source.type === "base64") {
        return {
            type: "file",
            file: {
                file_data: `data:${source.media_type};base64,${source.data}`,
            },
            ...cacheControl(block),
        };
    }
    if (source.type === "text") {
        return { type: "text", text: source.data, ...cacheControl(block) };
    }
    throw new MessagesRequestError(
        `A document with a ${source.type} source is not supported; send PDFs as base64 and text as a text source`,
    );
}

function contentPart(block: MessagesContentBlock): ChatPart {
    if (block.type === "text") {
        return { type: "text", text: block.text, ...cacheControl(block) };
    }
    if (block.type === "image") return imagePart(block);
    if (block.type === "document") return documentPart(block);
    // Chat lists deferred tools from the start (see tools()), so the model
    // only needs to know which ones tool search loaded.
    if (block.type === "tool_reference") {
        return { type: "text", text: `Tool loaded: ${block.tool_name}` };
    }
    throw new MessagesRequestError(
        `A ${block.type} block is not allowed in this message`,
    );
}

function userMessages(content: MessagesContentBlock[]): ChatMessage[] {
    // Chat carries each tool result as its own `tool` message; Anthropic puts
    // them at the start of the user turn, so they keep their order. Chat tool
    // messages carry text only, so a result's images and PDFs open the user
    // message.
    const toolMessages: ChatMessage[] = [];
    const toolMedia: ChatPart[] = [];
    const parts: ChatPart[] = [];
    for (const block of content) {
        if (block.type !== "tool_result") {
            parts.push(contentPart(block));
            continue;
        }
        const result = block.content ?? "";
        const resultParts =
            typeof result === "string" ? [] : result.map(contentPart);
        const text =
            typeof result === "string"
                ? result
                : resultParts.filter((part) => part.type === "text");
        toolMedia.push(...resultParts.filter((part) => part.type !== "text"));
        toolMessages.push({
            role: "tool",
            tool_call_id: block.tool_use_id,
            content: text.length ? text : "",
            ...cacheControl(block),
        } as ChatMessage);
    }
    const userParts = [...toolMedia, ...parts];
    return [
        ...toolMessages,
        ...(userParts.length
            ? [{ role: "user", content: userParts } as ChatMessage]
            : []),
    ];
}

function assistantMessage(content: MessagesContentBlock[]): ChatMessage {
    const parts: ChatPart[] = [];
    const toolCalls: {
        id: string;
        type: "function";
        function: {
            name: string;
            arguments: string;
            thought_signature?: string;
        };
    }[] = [];
    let thoughtSignature: string | undefined;
    for (const block of content) {
        if (block.type === "tool_use") {
            toolCalls.push({
                id: block.id,
                type: "function",
                function: {
                    name: block.name,
                    arguments: JSON.stringify(block.input ?? {}),
                },
            });
        } else if (block.type === "thinking") {
            if (block.signature?.startsWith(GEMINI_SIGNATURE_PREFIX)) {
                thoughtSignature = block.signature.slice(
                    GEMINI_SIGNATURE_PREFIX.length,
                );
            } else if (block.signature) {
                // Claude needs its signed thinking replayed; other providers
                // reject a thinking part.
                parts.push({
                    type: "thinking",
                    thinking: block.thinking,
                    signature: block.signature,
                });
            }
        } else if (block.type === "redacted_thinking") {
            parts.push({ type: "redacted_thinking", data: block.data });
        } else {
            parts.push(contentPart(block));
        }
    }
    // Gemini signs only the first call of a step.
    if (thoughtSignature && toolCalls[0]) {
        toolCalls[0].function.thought_signature = thoughtSignature;
    }
    // Plain text stays a string, which every provider accepts.
    const plain = parts.every(
        (part) => part.type === "text" && !part.cache_control,
    );
    return {
        role: "assistant",
        content: plain
            ? parts.map((part) => part.text).join("") || null
            : parts,
        ...(toolCalls.length && { tool_calls: toolCalls }),
    } as ChatMessage;
}

function chatMessages(
    message: CreateMessageRequest["messages"][number],
): ChatMessage[] {
    if (typeof message.content === "string") {
        return [
            { role: message.role, content: message.content } as ChatMessage,
        ];
    }
    if (message.role === "assistant")
        return [assistantMessage(message.content)];
    if (message.role === "system") {
        // Tool changes reach Chat through `tools` (see tools()).
        const content = message.content.filter(
            (block) =>
                block.type !== "tool_addition" && block.type !== "tool_removal",
        );
        return content.length
            ? [
                  {
                      role: "system",
                      content: content.map(contentPart),
                  } as ChatMessage,
              ]
            : [];
    }
    return userMessages(message.content);
}

// Chat's reasoning_effort is normalized per model downstream, so a thinking
// request only needs to become the nearest effort level.
function reasoningEffort(
    request: CreateMessageRequest,
): CreateChatCompletionRequest["reasoning_effort"] {
    const { thinking, output_config } = request;
    if (!thinking) return undefined;
    if (thinking.type === "disabled") return "none";
    if (thinking.type === "enabled") {
        const budget = thinking.budget_tokens ?? 0;
        if (budget <= 1024) return "low";
        if (budget <= 2048) return "medium";
        if (budget <= 4096) return "high";
        return "xhigh";
    }
    const effort = output_config?.effort;
    return effort === "low" ||
        effort === "medium" ||
        effort === "high" ||
        effort === "xhigh" ||
        effort === "max"
        ? effort
        : undefined;
}

function toolChoice(choice: CreateMessageRequest["tool_choice"]) {
    if (!choice) return {};
    const parallel =
        choice.disable_parallel_tool_use === true
            ? { parallel_tool_calls: false }
            : {};
    if (choice.type === "any") return { tool_choice: "required", ...parallel };
    if (choice.type === "tool" && choice.name) {
        return {
            tool_choice: { type: "function", function: { name: choice.name } },
            ...parallel,
        };
    }
    return {
        tool_choice: choice.type === "none" ? "none" : "auto",
        ...parallel,
    };
}

function tools(request: CreateMessageRequest) {
    for (const tool of request.tools ?? []) {
        if (tool.type && tool.type !== "custom") {
            // Claude Code drops a server tool when the rejection names its tag.
            throw new MessagesRequestError(
                `Input tag '${tool.type}' found using 'type' does not match any of the expected tags: 'custom'`,
            );
        }
    }
    // Chat has one tool list per request. Deferred tools are on it from the
    // start, a tool added mid-conversation by definition joins it (replacing
    // one of that name), and a removed tool stays, so earlier calls to it
    // stay valid; Claude Code answers a call to it with an error.
    const listed = new Map(
        (request.tools ?? []).map((tool) => [tool.name, tool]),
    );
    for (const message of request.messages) {
        if (typeof message.content === "string") continue;
        for (const block of message.content) {
            if (
                block.type === "tool_addition" &&
                block.tool.type === "tool_definition"
            ) {
                listed.set(block.tool.definition.name, block.tool.definition);
            }
        }
    }
    if (!listed.size) return {};
    return {
        tools: [...listed.values()].map((tool) => ({
            type: "function" as const,
            function: {
                name: tool.name,
                ...(tool.description && { description: tool.description }),
                parameters: tool.input_schema ?? { type: "object" },
            },
        })),
    };
}

/**
 * Translate a Messages request into the Chat Completions request it runs as.
 * `maxImages` is the model's declared image limit.
 */
export function messagesToChatRequest(
    request: CreateMessageRequest,
    maxImages = Number.POSITIVE_INFINITY,
): CreateChatCompletionRequest {
    const system =
        request.system === undefined
            ? []
            : [
                  {
                      role: "system",
                      content:
                          typeof request.system === "string"
                              ? request.system
                              : request.system.map(contentPart),
                  } as ChatMessage,
              ];
    const effort = reasoningEffort(request);
    const translatedMessages = [
        ...system,
        ...omitOldestImages(request.messages, maxImages, {
            image: "image",
            text: "text",
            newestFrom:
                request.messages.findLastIndex(
                    ({ role }) => role === "assistant",
                ) + 1,
            trimNewest: true,
        }).flatMap(chatMessages),
    ];
    const messages = request.cache_control
        ? applyTopLevelCacheControl(translatedMessages)
        : translatedMessages;
    return {
        model: request.model,
        messages,
        // Claude Code checks a model with max_tokens 1 (start-up, /model, key
        // and quota checks), but OpenAI Responses models reject fewer than 16.
        max_tokens: Math.max(request.max_tokens, 16),
        stream: request.stream ?? false,
        ...(request.stop_sequences?.length && {
            stop: request.stop_sequences,
        }),
        ...(request.temperature !== undefined && {
            temperature: request.temperature,
        }),
        ...(request.top_p !== undefined && { top_p: request.top_p }),
        ...(effort
            ? { reasoning_effort: effort }
            : // Leaves the level to the model that runs.
              request.thinking && { thinking: { type: "adaptive" } }),
        ...tools(request),
        ...toolChoice(request.tool_choice),
    } as CreateChatCompletionRequest;
}

/** Anthropic's usage split, from the same normalizer billing uses. */
export function messagesUsage(usage: CompletionUsage): MessagesUsage {
    const normalized = openaiUsageToUsage(usage);
    return {
        input_tokens:
            (normalized.promptTextTokens ?? 0) +
            (normalized.promptAudioTokens ?? 0) +
            (normalized.promptImageTokens ?? 0) +
            (normalized.promptVideoTokens ?? 0),
        output_tokens:
            (normalized.completionTextTokens ?? 0) +
            (normalized.completionReasoningTokens ?? 0) +
            (normalized.completionAudioTokens ?? 0) +
            (normalized.completionImageTokens ?? 0),
        cache_read_input_tokens: normalized.promptCachedTokens ?? 0,
        cache_creation_input_tokens: normalized.promptCacheWriteTokens ?? 0,
    };
}

export function stopReason(
    finishReason: string | null | undefined,
    hasToolUse: boolean,
): string {
    if (finishReason === "length") return "max_tokens";
    if (hasToolUse) return "tool_use";
    if (finishReason === "content_filter") return "refusal";
    return "end_turn";
}

export function toolUseInput(argumentsJson: string): unknown {
    return JSON.parse(argumentsJson || "{}");
}

/**
 * Anthropic tool_use blocks from provider tool calls.
 *
 * Unlike native Anthropic partial-input objects, this adapter omits invalid or
 * empty arguments cut off by the token limit. The caller sees max_tokens and
 * can retry with a higher budget; we do not retry or invent executable input.
 * Complete content is preserved. Malformed arguments at other stops still fail.
 */
export function toolUseBlocks(
    calls: { id: string; name: string; arguments: string }[],
    truncated: boolean,
): CreateMessageResponse["content"] {
    return calls.flatMap((call) => {
        if (truncated && !call.arguments) return [];
        try {
            return [
                {
                    type: "tool_use" as const,
                    id: call.id,
                    name: call.name,
                    input: toolUseInput(call.arguments),
                },
            ];
        } catch (error) {
            if (truncated) return [];
            throw error;
        }
    });
}

/** Translate a Chat Completions response into a Messages response. */
export function chatToMessagesResponse(
    completion: CreateChatCompletionResponse,
    model: string,
): CreateMessageResponse {
    const choice = completion.choices[0];
    const message = choice?.message;
    const content: CreateMessageResponse["content"] = [];
    const providerThinking = (message?.content_blocks ?? []).filter(
        (block) =>
            block.type === "thinking" || block.type === "redacted_thinking",
    ) as CreateMessageResponse["content"];
    if (providerThinking.length) {
        content.push(...providerThinking);
    } else if (message?.reasoning_content) {
        content.push({
            type: "thinking",
            thinking: message.reasoning_content,
            signature: "",
        });
    }
    if (message?.content) content.push({ type: "text", text: message.content });
    if (message?.refusal) content.push({ type: "text", text: message.refusal });
    const thoughtSignature = message?.tool_calls?.find(
        (call) => call.function.thought_signature,
    )?.function.thought_signature;
    if (thoughtSignature) {
        content.push({
            type: "thinking",
            thinking: "",
            signature: GEMINI_SIGNATURE_PREFIX + thoughtSignature,
        });
    }
    const toolUses = toolUseBlocks(
        (message?.tool_calls ?? []).map((call) => ({
            id: call.id,
            name: call.function.name,
            arguments: call.function.arguments,
        })),
        choice?.finish_reason === "length",
    );
    content.push(...toolUses);
    const hasToolUse = toolUses.length > 0;
    return {
        id: completion.id,
        type: "message",
        role: "assistant",
        model,
        content,
        stop_reason: stopReason(choice?.finish_reason, hasToolUse),
        stop_sequence: null,
        usage: messagesUsage(completion.usage),
    };
}

const ERROR_TYPES: Record<number, string> = {
    400: "invalid_request_error",
    401: "authentication_error",
    402: "billing_error",
    403: "permission_error",
    404: "not_found_error",
    413: "request_too_large",
    429: "rate_limit_error",
    503: "overloaded_error",
    504: "timeout_error",
    529: "overloaded_error",
};

export function messagesError(status: number, message: string) {
    return {
        type: "error" as const,
        error: {
            type:
                ERROR_TYPES[status] ??
                (status >= 500 ? "api_error" : "invalid_request_error"),
            message,
        },
    };
}
