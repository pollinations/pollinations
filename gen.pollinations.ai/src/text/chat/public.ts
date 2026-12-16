import { createParser } from "eventsource-parser";
import type { ChatCompletion, ToolCall } from "../types.ts";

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

// Provider billing fields stay internal: OpenRouter's `cost` and `cost_details`
// are what it charged us.
function isPrivateUsageKey(key: string): boolean {
    return (
        key === "cost" ||
        key === "cost_details" ||
        key === "search_context_size" ||
        key.startsWith("payg_")
    );
}

export function publicUsage(
    usage: ChatCompletion["usage"],
): ChatCompletion["usage"] {
    if (!usage || !Object.keys(usage).some(isPrivateUsageKey)) return usage;
    return Object.fromEntries(
        Object.entries(usage).filter(([key]) => !isPrivateUsageKey(key)),
    );
}

// Gateway tool counters stay on the tracking branch, not the client response.
export function publicChatChoices(
    choices: ChatCompletion["choices"],
): ChatCompletion["choices"] {
    return choices?.map((choice) => ({
        ...choice,
        message: publicMessage(choice.message),
        delta: publicMessage(choice.delta),
    }));
}

export function hasReasoningText(
    delta: Record<string, unknown> | undefined,
): boolean {
    if (!delta) return false;
    const text = (value: unknown) =>
        typeof value === "string" && value.trim().length > 0;
    return (
        text(delta.reasoning_content) ||
        text(delta.reasoning) ||
        (Array.isArray(delta.reasoning_details) &&
            delta.reasoning_details.some((detail) => text(detail?.text))) ||
        (Array.isArray(delta.content_blocks) &&
            delta.content_blocks.some((block) => text(block?.delta?.thinking)))
    );
}

export function publicChatStream(
    body: ReadableStream<Uint8Array<ArrayBuffer>>,
    reportReasoning?: (forwarded: boolean) => void,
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
                        let choices: ChatCompletion["choices"];
                        if (data.trim() !== "[DONE]") {
                            try {
                                const chunk = withoutPayg(
                                    JSON.parse(data) as ChatCompletion,
                                );
                                choices = publicChatChoices(chunk.choices);
                                data = JSON.stringify({
                                    ...chunk,
                                    ...(chunk.usage && {
                                        usage: publicUsage(chunk.usage),
                                    }),
                                    choices,
                                });
                            } catch {
                                // Leave non-JSON events unchanged; validation happens before the tee.
                            }
                        }
                        const lines = data
                            .split(/\r\n|\r|\n/)
                            .map((line) => `data: ${line}`)
                            .join("\n");
                        controller.enqueue(
                            encoder.encode(
                                `${event.id !== undefined ? `id: ${event.id}\n` : ""}${event.event ? `event: ${event.event}\n` : ""}${lines}\n\n`,
                            ),
                        );
                        if (
                            reportReasoning &&
                            choices?.some((choice) =>
                                hasReasoningText(choice.delta),
                            )
                        ) {
                            reportReasoning(true);
                            reportReasoning = undefined;
                        }
                    },
                });
            },
            transform(chunk) {
                parser.feed(decoder.decode(chunk, { stream: true }));
            },
            flush() {
                parser.feed(`${decoder.decode()}\n\n`);
                parser.reset({ consume: true });
                reportReasoning?.(false);
            },
            cancel() {
                reportReasoning?.(false);
            },
        }),
    );
}
