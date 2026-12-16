import { UpstreamError } from "@shared/error.ts";
import { CompletionUsageSchema } from "@shared/schemas/openai.ts";
import { createParser } from "eventsource-parser";
import {
    CONTENT_POLICY_ERROR_CODE,
    CONTENT_POLICY_STATUS,
} from "../../image/utils/contentModeration.ts";
import type { ChatCompletion } from "../types.js";
import { validatedSSEStream } from "../validatedSSEStream.js";

// Without usage, a filtered reply is the provider's rejection, not a missing count.
const CONTENT_FILTERED_MESSAGE =
    "Upstream rejected generation for content policy";

export function requireChatCompletionUsage(completion: ChatCompletion): void {
    if (CompletionUsageSchema.safeParse(completion.usage).success) return;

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
                if (
                    !errorSeen &&
                    !CompletionUsageSchema.safeParse(lastUsage).success
                ) {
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
