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
import type { ChatCompletion } from "../types.js";
import { validatedSSEStream } from "../validatedSSEStream.js";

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

    constructor(message: string, code = "usage_missing") {
        super(message);
        this.code = code;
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

export type ChoiceFinish = {
    finish_reason?: string | null;
    native_finish_reason?: unknown;
};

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

export function createChatStreamUsageValidator() {
    const decoder = new TextDecoder();
    let lastUsage: unknown;
    let doneSeen = false;
    let errorSeen = false;
    let contentFiltered = false;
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
            },
        })}\n\n`,
    );
}

export function requireChatStreamUsage(
    body: ReadableStream<Uint8Array<ArrayBuffer>>,
): ReadableStream<Uint8Array<ArrayBuffer>> {
    return validatedSSEStream(
        body,
        createChatStreamUsageValidator(),
        (error) => {
            if (!(error instanceof ChatUsageError)) throw error;
            return chatUsageErrorEvent(error);
        },
    );
}
