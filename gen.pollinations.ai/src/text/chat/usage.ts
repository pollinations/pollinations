import { UpstreamError } from "@shared/error.ts";
import {
    type CompletionUsage,
    CompletionUsageSchema,
} from "@shared/schemas/openai.ts";
import { createParser } from "eventsource-parser";
import {
    CONTENT_POLICY_ERROR_CODE,
    CONTENT_POLICY_STATUS,
} from "../../image/utils/contentModeration.ts";
import type { ChatCompletion, RequestData } from "../types.js";
import { validatedSSEStream } from "../validatedSSEStream.js";
import { hasReasoningText } from "./public.ts";

// Without usage, a filtered reply is the provider's rejection, not a missing count.
export const CONTENT_FILTERED_MESSAGE =
    "Upstream rejected generation for content policy";

export function requireChatCompletionUsage(
    completion: ChatCompletion,
): CompletionUsage {
    const usage = CompletionUsageSchema.safeParse(completion.usage);
    if (usage.success) return usage.data;

    if (
        completion.choices?.some(
            ({ finish_reason }) => finish_reason === "content_filter",
        )
    ) {
        throw new UpstreamError(CONTENT_POLICY_STATUS, {
            message: CONTENT_FILTERED_MESSAGE,
            errorCode: CONTENT_POLICY_ERROR_CODE,
            requestUrl: completion.upstreamRequestUrl,
        });
    }
    throw new UpstreamError(502, {
        message:
            "Chat Completions provider returned an invalid response or omitted usage",
        requestUrl: completion.upstreamRequestUrl,
    });
}

export class ChatUsageError extends Error {
    override readonly name = "ChatUsageError";
    readonly code: string;
    readonly status?: number;

    constructor(message: string, code = "usage_missing", status?: number) {
        super(message);
        this.code = code;
        this.status = status;
    }
}

// Tracking reads this off the emitted error event: the validator drops the
// provider's [DONE] when usage is missing there, so the message is the only
// record that the sentinel arrived.
export const CHAT_USAGE_MISSING_AT_DONE_MESSAGE =
    "Chat Completions provider returned invalid or omitted terminal usage";

export function hasChatOutput(message?: Record<string, unknown>): boolean {
    if (!message) return false;
    return Boolean(
        (typeof message.content === "string"
            ? message.content.trim()
            : Array.isArray(message.content) && message.content.length) ||
            (typeof message.refusal === "string" && message.refusal.trim()) ||
            (Array.isArray(message.tool_calls) && message.tool_calls.length) ||
            message.function_call ||
            message.audio,
    );
}

type ChoiceFinish = {
    finish_reason?: string | null;
    native_finish_reason?: unknown;
};

// OpenRouter charges nothing for an answer with an error finish, or with a
// blank finish and no completion tokens (its zero completion insurance).
export function openRouterWaives(
    upstreamUrl: URL | undefined,
    finishes: ChoiceFinish[],
    usage: CompletionUsage,
): boolean {
    return (
        upstreamUrl?.hostname === "openrouter.ai" &&
        finishes.every(
            ({ finish_reason }) =>
                finish_reason === "error" ||
                (!finish_reason && !(usage.completion_tokens > 0)),
        )
    );
}

// Compare the labels so native "STOP" and normalized "stop" agree.
export function emptyChatDiagnostic(
    choices: ChoiceFinish[],
): UpstreamError["diagnostic"] {
    const [first, ...others] = choices.map(emptyChoiceDiagnostic);
    return first && others.every((label) => label === first)
        ? first
        : "chat_empty_unknown";
}

// OpenRouter can preserve a more specific provider reason alongside "stop".
// Never copy a provider string into telemetry.
function emptyChoiceDiagnostic(
    choice: ChoiceFinish,
): UpstreamError["diagnostic"] {
    switch (choice.native_finish_reason ?? choice.finish_reason) {
        case "STOP":
        case "stop":
        case "end_turn":
        case "completed":
            return "chat_empty_stop";
        case "MAX_TOKENS":
        case "max_tokens":
        case "length":
            return "chat_empty_length";
        case "tool_calls":
        case "tool_use":
        case "function_call":
            return "chat_empty_tool_calls";
        case "MALFORMED_FUNCTION_CALL":
        case "UNEXPECTED_TOOL_CALL":
            return "chat_empty_invalid_tool_call";
        case "SAFETY":
        case "PROHIBITED_CONTENT":
        case "BLOCKLIST":
        case "SPII":
        case "MODEL_ARMOR":
            return "chat_empty_filtered";
        case "RECITATION":
            return "chat_empty_recitation";
        default:
            return "chat_empty_unknown";
    }
}

export function emptyChatError(
    request: RequestData,
    endedOnLength: boolean,
    model: string,
    usage: CompletionUsage,
    sawReasoning: boolean,
) {
    const deepSeekLimit =
        endedOnLength &&
        (model === "deepseek/deepseek-v4.1-flash-1017" ||
            model === "deepseek/deepseek-v4.1-flash-1017:fireworks") &&
        (sawReasoning ||
            usage.completion_tokens_details?.reasoning_tokens ||
            usage.reasoning_tokens);
    const retry = deepSeekLimit
        ? "DeepSeek exhausted the output token limit during reasoning before producing an answer. Raise max_tokens or set reasoning_effort=none and retry."
        : undefined;
    if (
        endedOnLength &&
        (request.max_tokens != null || request.max_completion_tokens != null)
    ) {
        return {
            status: 400,
            message:
                retry ??
                "The model exhausted its output token limit before producing an answer. Increase the token limit or reduce reasoning effort before retrying.",
            errorCode: "output_token_limit_exceeded",
        } as const;
    }

    const message =
        retry ??
        (endedOnLength
            ? "The model reached its output limit before answering. Retry the request with a higher output limit or lower reasoning effort where supported."
            : "Chat Completions provider returned an empty response. Retry the request.");
    return { status: 502, message, errorCode: "empty_response" } as const;
}

export type EmptyChatError = ReturnType<typeof emptyChatError>;
// Returns undefined when an empty stop is the answer the caller asked for.
type OnEmptyFinish = (
    finishes: ChoiceFinish[],
    sawReasoning: boolean,
    usage: CompletionUsage,
) => EmptyChatError | undefined;

// Adapted Responses use their own response.incomplete event for length finishes.
export function createChatStreamUsageValidator(onEmptyFinish?: OnEmptyFinish) {
    const decoder = new TextDecoder();
    let lastUsage: unknown;
    let doneSeen = false;
    let errorSeen = false;
    let contentFiltered = false;
    let hasOutputOrFailure = false;
    let sawReasoning = false;
    const finishes = new Map<number, ChoiceFinish>();
    const missingUsage = (message: string) =>
        contentFiltered && !CompletionUsageSchema.safeParse(lastUsage).success
            ? new ChatUsageError(
                  CONTENT_FILTERED_MESSAGE,
                  CONTENT_POLICY_ERROR_CODE,
              )
            : new ChatUsageError(message);

    const parser = createParser({
        onEvent(message) {
            if (doneSeen) return;
            if (message.data.trim() === "[DONE]") {
                if (errorSeen) {
                    doneSeen = true;
                    return;
                }
                const finalUsage = CompletionUsageSchema.safeParse(lastUsage);
                if (!finalUsage.success) {
                    throw missingUsage(CHAT_USAGE_MISSING_AT_DONE_MESSAGE);
                }
                const ended = [...finishes.values()];
                // Like a non-streaming answer, a stream whose choices all
                // finished without any output is a failed attempt, not a reply.
                const error =
                    onEmptyFinish &&
                    !contentFiltered &&
                    !hasOutputOrFailure &&
                    ended.length > 0 &&
                    ended.every(({ finish_reason }) => finish_reason != null)
                        ? onEmptyFinish(ended, sawReasoning, finalUsage.data)
                        : undefined;
                if (error) {
                    throw new ChatUsageError(
                        error.message,
                        error.errorCode,
                        error.status,
                    );
                }
                doneSeen = true;
                return;
            }

            let event: unknown;
            try {
                event = JSON.parse(message.data);
            } catch {
                return;
            }
            if (!event || typeof event !== "object") return;
            const { usage, error, choices } = event as {
                usage?: unknown;
                error?: unknown;
                choices?: unknown;
            };
            if (error && typeof error === "object") errorSeen = true;
            if (
                Array.isArray(choices) &&
                choices.some(
                    (choice) => choice?.finish_reason === "content_filter",
                )
            ) {
                contentFiltered = true;
            }
            if (
                onEmptyFinish &&
                !hasOutputOrFailure &&
                Array.isArray(choices)
            ) {
                for (const choice of choices as NonNullable<
                    ChatCompletion["choices"]
                >) {
                    if (!choice) continue;
                    if (
                        choice.error ||
                        choice.finish_reason === "error" ||
                        hasChatOutput(choice.delta)
                    ) {
                        hasOutputOrFailure = true;
                        break;
                    }
                    sawReasoning ||= hasReasoningText(choice.delta);
                    const index = choice.index ?? 0;
                    if (choice.finish_reason != null) {
                        // A repeated finish chunk may omit the native reason.
                        const previous = finishes.get(index);
                        finishes.set(index, {
                            finish_reason: choice.finish_reason,
                            native_finish_reason:
                                (choice as ChoiceFinish).native_finish_reason ??
                                (previous?.finish_reason ===
                                choice.finish_reason
                                    ? previous.native_finish_reason
                                    : undefined),
                        });
                    } else if (!finishes.has(index)) {
                        finishes.set(index, { finish_reason: null });
                    }
                }
            }
            // Some providers append cost/cache metadata after their token totals.
            // It is not a new token count; billing also uses the last complete usage.
            if (
                usage &&
                typeof usage === "object" &&
                !Array.isArray(usage) &&
                !["prompt_tokens", "completion_tokens", "total_tokens"].some(
                    (key) => key in usage,
                )
            ) {
                return;
            }
            // Providers may send provisional counts; only the last update is final.
            if (usage !== null && usage !== undefined) lastUsage = usage;
        },
    });

    return {
        feed(chunk: Uint8Array) {
            parser.feed(decoder.decode(chunk, { stream: true }));
        },
        // [DONE] arrives only after the final usage was validated.
        get ended() {
            return doneSeen || errorSeen;
        },
        finish() {
            // Some compatible providers close after one newline instead of an
            // empty SSE separator. Flush that final event for validation only;
            // the client still receives the exact upstream bytes.
            parser.feed(`${decoder.decode()}\n\n`);
            parser.reset({ consume: true });
            if (!errorSeen && !doneSeen) {
                throw missingUsage(
                    "Chat Completions provider ended without terminal usage",
                );
            }
        },
    };
}

function chatUsageErrorEvent(error: ChatUsageError): Uint8Array<ArrayBuffer> {
    return new TextEncoder().encode(
        `data: ${JSON.stringify({
            error: {
                message: error.message,
                type: "upstream_error",
                code: error.code,
                status: error.status,
            },
        })}\n\n`,
    );
}

export function requireChatStreamUsage(
    body: ReadableStream<Uint8Array<ArrayBuffer>>,
    onEmptyFinish?: OnEmptyFinish,
): ReadableStream<Uint8Array<ArrayBuffer>> {
    return validatedSSEStream(
        body,
        createChatStreamUsageValidator(onEmptyFinish),
        (error) => {
            if (!(error instanceof ChatUsageError)) throw error;
            return chatUsageErrorEvent(error);
        },
    );
}
