import {
    type EventSourceMessage,
    EventSourceParserStream,
} from "eventsource-parser/stream";
import type { ChatCompletion } from "./types.js";

const COHERE_CONTROL_TOKENS = [
    "<|START_THINKING|>",
    "<|END_THINKING|>",
    "<|START_TEXT|>",
    "<|END_TEXT|>",
    "<|START_RESPONSE|>",
    "<|END_RESPONSE|>",
] as const;

function stripBoundaryControlTokens(
    text: string,
    boundary: "start" | "end",
): string {
    let cleaned = text;
    while (true) {
        const token = COHERE_CONTROL_TOKENS.find((value) =>
            boundary === "start"
                ? cleaned.startsWith(value)
                : cleaned.endsWith(value),
        );
        if (!token) return cleaned;
        cleaned =
            boundary === "start"
                ? cleaned.slice(token.length)
                : cleaned.slice(0, -token.length);
    }
}

function isControlTokenPrefixAt(text: string, start: number): boolean {
    // Is text[start..] a strict prefix of some control token? "<" occurs
    // only at index 0 inside every control token, so a strict-prefix tail
    // of the text (if any) must start at the text's last "<".
    const length = text.length - start;
    for (const token of COHERE_CONTROL_TOKENS) {
        if (length >= token.length) continue;
        let matches = true;
        for (let offset = 0; offset < length; offset += 1) {
            if (
                text.charCodeAt(start + offset) !== token.charCodeAt(offset)
            ) {
                matches = false;
                break;
            }
        }
        if (matches) return true;
    }
    return false;
}

function possibleTrailingControlLength(text: string): number {
    // The trailing "possibly control" region is a run of whole control
    // tokens optionally followed by a partial control-token prefix. Compute
    // it in a single right-to-left pass instead of re-stripping tokens from
    // every suffix, which was O(length^2) on token-heavy completions:
    // 1. The optional partial prefix can only start at the last "<" in
    //    the text ("<" appears nowhere else inside a control token).
    // 2. Whole control tokens are then chopped off the end of whatever
    //    precedes it (at most one token can end at any given position).
    let cut = text.length;
    const lastLt = text.lastIndexOf("<");
    if (lastLt >= 0 && isControlTokenPrefixAt(text, lastLt)) {
        cut = lastLt;
    }
    let chopped = true;
    while (chopped && cut > 0) {
        chopped = false;
        for (const token of COHERE_CONTROL_TOKENS) {
            const start = cut - token.length;
            if (start >= 0 && text.startsWith(token, start)) {
                cut = start;
                chopped = true;
                break;
            }
        }
    }
    return text.length - cut;
}

class CohereContentSanitizer {
    private pending = "";
    private atStart = true;

    push(text: string): string {
        this.pending += text;

        if (this.atStart) {
            this.pending = stripBoundaryControlTokens(this.pending, "start");
            if (!this.pending) return "";
            if (
                COHERE_CONTROL_TOKENS.some((token) =>
                    token.startsWith(this.pending),
                )
            ) {
                return "";
            }
            this.atStart = false;
        }

        const retainedLength = possibleTrailingControlLength(this.pending);
        const ready =
            retainedLength > 0
                ? this.pending.slice(0, -retainedLength)
                : this.pending;
        this.pending =
            retainedLength > 0 ? this.pending.slice(-retainedLength) : "";
        return ready;
    }

    finish(): string {
        let ready = this.pending;
        if (this.atStart) ready = stripBoundaryControlTokens(ready, "start");
        ready = stripBoundaryControlTokens(ready, "end");
        this.pending = "";
        this.atStart = false;
        return ready;
    }
}

function sanitizeContent(text: string): string {
    const sanitizer = new CohereContentSanitizer();
    return sanitizer.push(text) + sanitizer.finish();
}

function sanitizeStream(
    source: ReadableStream<Uint8Array<ArrayBuffer>>,
): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    const contentSanitizers = new Map<number, CohereContentSanitizer>();
    let lastChunkMetadata: Record<string, unknown> = {};

    function sanitizerFor(index: number): CohereContentSanitizer {
        const existing = contentSanitizers.get(index);
        if (existing) return existing;
        const sanitizer = new CohereContentSanitizer();
        contentSanitizers.set(index, sanitizer);
        return sanitizer;
    }

    function encodeEvent(event: EventSourceMessage, data = event.data) {
        const fields: string[] = [];
        if (event.event !== undefined) fields.push(`event: ${event.event}`);
        if (event.id !== undefined) fields.push(`id: ${event.id}`);
        for (const line of data.split("\n")) fields.push(`data: ${line}`);
        return encoder.encode(`${fields.join("\n")}\n\n`);
    }

    function flushPendingContent(): EventSourceMessage[] {
        const events: EventSourceMessage[] = [];
        for (const [index, sanitizer] of contentSanitizers) {
            const content = sanitizer.finish();
            if (!content) continue;
            events.push({
                data: JSON.stringify({
                    ...lastChunkMetadata,
                    choices: [
                        {
                            index,
                            delta: { content },
                            finish_reason: null,
                        },
                    ],
                }),
            });
        }
        contentSanitizers.clear();
        return events;
    }

    function sanitizeEvent(event: EventSourceMessage): EventSourceMessage[] {
        if (event.data === "[DONE]") {
            return [...flushPendingContent(), event];
        }

        let chunk: Record<string, unknown>;
        try {
            chunk = JSON.parse(event.data) as Record<string, unknown>;
        } catch {
            return [event];
        }

        const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
        const { choices: _choices, ...metadata } = chunk;
        lastChunkMetadata = metadata;

        for (const [choicePosition, choiceValue] of choices.entries()) {
            if (!choiceValue || typeof choiceValue !== "object") continue;
            const choice = choiceValue as Record<string, unknown>;
            const index =
                typeof choice.index === "number"
                    ? choice.index
                    : choicePosition;
            const sanitizer = sanitizerFor(index);
            const delta =
                choice.delta && typeof choice.delta === "object"
                    ? (choice.delta as Record<string, unknown>)
                    : undefined;

            if (delta && typeof delta.content === "string") {
                delta.content = sanitizer.push(delta.content);
            }

            if (
                choice.finish_reason !== undefined &&
                choice.finish_reason !== null
            ) {
                const remaining = sanitizer.finish();
                if (remaining) {
                    choice.delta = {
                        ...delta,
                        content: `${
                            typeof delta?.content === "string"
                                ? delta.content
                                : ""
                        }${remaining}`,
                    };
                }
                contentSanitizers.delete(index);
            }
        }

        return [{ ...event, data: JSON.stringify(chunk) }];
    }

    return source
        .pipeThrough(new TextDecoderStream())
        .pipeThrough(new EventSourceParserStream())
        .pipeThrough(
            new TransformStream<EventSourceMessage, Uint8Array>({
                transform(event, controller) {
                    for (const ready of sanitizeEvent(event)) {
                        controller.enqueue(encodeEvent(ready));
                    }
                },
                flush(controller) {
                    for (const ready of flushPendingContent()) {
                        controller.enqueue(encodeEvent(ready));
                    }
                },
            }),
        );
}

export function sanitizeCohereResponse(
    completion: ChatCompletion,
): ChatCompletion {
    if (completion.stream && completion.responseStream) {
        completion.responseStream = sanitizeStream(
            completion.responseStream as ReadableStream<
                Uint8Array<ArrayBuffer>
            >,
        );
        return completion;
    }

    for (const choice of completion.choices ?? []) {
        const message = choice.message;
        if (message && typeof message.content === "string") {
            message.content = sanitizeContent(message.content);
        }
    }
    return completion;
}
