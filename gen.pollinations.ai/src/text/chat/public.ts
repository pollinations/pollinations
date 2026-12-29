import { createParser } from "eventsource-parser";
import type { ChatCompletion, CompletionChoice, ToolCall } from "../types.ts";
import { isPlainObject } from "../utils/objectCleaners.js";

// Gemini signs its tool calls. Clients written for Google's OpenAI-compatible
// API read and resend the signature from `extra_content.google`.
function withGoogleSignatures<T extends Record<string, unknown>>(
    message: T,
): T {
    if (!Array.isArray(message.tool_calls)) return message;
    return {
        ...message,
        tool_calls: message.tool_calls.map((call: ToolCall) => {
            const thought_signature = call?.function?.thought_signature;
            return typeof thought_signature === "string"
                ? { ...call, extra_content: { google: { thought_signature } } }
                : call;
        }),
    };
}

function publicMessage<T extends Record<string, unknown>>(
    input: T | undefined,
): T | undefined {
    if (!input) return input;
    const message = withGoogleSignatures(input);
    const metadata = message.provider_metadata as
        | Record<string, unknown>
        | undefined;
    if (!metadata || typeof metadata !== "object" || !("gateway" in metadata))
        return message;
    const { gateway: _gateway, ...rest } = metadata;
    return {
        ...message,
        provider_metadata: Object.keys(rest).length ? rest : undefined,
    };
}

// InferencePort's `payg_*` fields hold its ledger entry, including our account
// balance.
export function withoutPayg<T extends object>(value: T): T {
    return Object.fromEntries(
        Object.entries(value).filter(([key]) => !key.startsWith("payg_")),
    ) as T;
}

// Provider billing fields stay internal. The cost fields are what we paid:
// OpenRouter's `cost` and `cost_details`, Vercel's `gateway_cost` and
// `market_cost`, and Perplexity's nested `cost_usd`.
function isPrivateUsageKey(key: string): boolean {
    return (
        key.split("_").includes("cost") ||
        key === "search_context_size" ||
        key.startsWith("payg_")
    );
}

export function publicUsage<T>(usage: T): T {
    if (!isPlainObject(usage)) return usage;
    return Object.fromEntries(
        Object.entries(usage)
            .filter(([key]) => !isPrivateUsageKey(key))
            .map(([key, value]) => [key, publicUsage(value)]),
    ) as T;
}

// Gateway tool counters stay on the tracking branch, not the client response.
export function publicChatChoice(choice: CompletionChoice): CompletionChoice {
    return {
        ...choice,
        message: publicMessage(choice.message),
        delta: publicMessage(choice.delta),
    };
}

export function publicChatChoices(
    choices: ChatCompletion["choices"],
): ChatCompletion["choices"] {
    return choices?.map(publicChatChoice);
}

export function publicChatStream(
    body: ReadableStream<Uint8Array<ArrayBuffer>>,
): ReadableStream<Uint8Array<ArrayBuffer>> {
    return publicSSEStream(body, (data) => {
        const chunk = withoutPayg(data as ChatCompletion);
        // Failed Responses attempts carry usage only for internal cost tracking.
        delete chunk.unbilledUsage;
        return {
            ...chunk,
            ...(chunk.usage && { usage: publicUsage(chunk.usage) }),
            choices: publicChatChoices(chunk.choices),
        };
    });
}

/** Rewrite each JSON event of an SSE stream before the client sees it. */
export function publicSSEStream(
    body: ReadableStream<Uint8Array<ArrayBuffer>>,
    toPublic: (data: unknown, sseEvent?: string) => unknown,
): ReadableStream<Uint8Array<ArrayBuffer>> {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let parser: ReturnType<typeof createParser>;
    return body.pipeThrough(
        new TransformStream({
            start(controller) {
                parser = createParser({
                    onRetry(milliseconds) {
                        controller.enqueue(
                            encoder.encode(`retry: ${milliseconds}\n\n`),
                        );
                    },
                    onComment(comment) {
                        controller.enqueue(encoder.encode(`: ${comment}\n\n`));
                    },
                    onEvent(event) {
                        let data = event.data;
                        let parsed: unknown;
                        try {
                            parsed = JSON.parse(data);
                        } catch {
                            // Leave non-JSON events such as [DONE] unchanged; validation happens before the tee.
                        }
                        // A filter failure ends the stream: the original
                        // event may hold what the filter removes.
                        if (parsed)
                            data = JSON.stringify(
                                toPublic(parsed, event.event),
                            );
                        const lines = data
                            .split(/\r\n|\r|\n/)
                            .map((line) => `data: ${line}`)
                            .join("\n");
                        controller.enqueue(
                            encoder.encode(
                                `${event.id !== undefined ? `id: ${event.id}\n` : ""}${event.event ? `event: ${event.event}\n` : ""}${lines}\n\n`,
                            ),
                        );
                    },
                });
            },
            transform(chunk) {
                parser.feed(decoder.decode(chunk, { stream: true }));
            },
            flush() {
                parser.feed(`${decoder.decode()}\n\n`);
                parser.reset({ consume: true });
            },
        }),
    );
}
