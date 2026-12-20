import { completedFunctionCalls } from "@shared/schemas/response-function-items.ts";
import { createParser } from "eventsource-parser";
import { validatedSSEStream } from "../validatedSSEStream.js";
import {
    getResponsesEventUsage,
    normalizeResponsesTerminalEvent,
    RESPONSE_TERMINAL_EVENT_TYPES,
} from "./tracking.js";

export class ResponsesStreamError extends Error {
    override readonly name = "ResponsesStreamError";
    constructor(
        message: string,
        readonly code = "usage_missing",
    ) {
        super(message);
    }
}

function eventType(value: unknown): string | undefined {
    if (!value || typeof value !== "object") return undefined;
    const type = (value as { type?: unknown }).type;
    return typeof type === "string" ? type : undefined;
}

export function createResponsesStreamUsageValidator() {
    const decoder = new TextDecoder();
    let terminalSeen = false;
    let sequenceNumber = -1;
    let validationError: ResponsesStreamError | undefined;
    const functionItems: Record<string, unknown>[] = [];

    const parser = createParser({
        onEvent(message) {
            let event: unknown;
            try {
                event = JSON.parse(message.data);
            } catch {
                if (
                    message.event &&
                    RESPONSE_TERMINAL_EVENT_TYPES.has(message.event)
                ) {
                    validationError = new ResponsesStreamError(
                        "Responses provider returned a malformed terminal event",
                    );
                }
                return;
            }

            if (
                event &&
                typeof event === "object" &&
                "sequence_number" in event
            ) {
                const value = event.sequence_number;
                if (typeof value === "number" && Number.isSafeInteger(value)) {
                    sequenceNumber = Math.max(sequenceNumber, value);
                }
            }
            const type = eventType(event) ?? message.event;
            if (type === "response.output_item.done") {
                // Clients send these items back as history, so one gen
                // would reject there must not reach them at all. Only
                // function items carry those rules.
                const item = (event as { item?: unknown } | null)?.item;
                try {
                    if (!item || typeof item !== "object") throw new Error();
                    const itemType = (item as { type?: unknown }).type;
                    if (
                        itemType === "function_call" ||
                        itemType === "function_call_output"
                    ) {
                        functionItems.push(item as Record<string, unknown>);
                        completedFunctionCalls(functionItems);
                    }
                } catch {
                    validationError = new ResponsesStreamError(
                        "Responses provider returned an invalid output item",
                        "invalid_output_item",
                    );
                }
                return;
            }
            if (type === "error" || type === "response.failed") {
                terminalSeen = true;
                return;
            }
            if (!type || !RESPONSE_TERMINAL_EVENT_TYPES.has(type)) return;
            terminalSeen = true;

            const normalizedEvent = normalizeResponsesTerminalEvent(
                event,
                message.event,
            );
            if (!getResponsesEventUsage(normalizedEvent)) {
                validationError = new ResponsesStreamError(
                    "Responses provider omitted valid terminal usage",
                );
            }
        },
    });

    return {
        get nextSequenceNumber() {
            return sequenceNumber + 1;
        },
        // A terminal event without valid usage already failed validation.
        get ended() {
            return terminalSeen;
        },
        feed(chunk: Uint8Array) {
            parser.feed(decoder.decode(chunk, { stream: true }));
            if (validationError) throw validationError;
        },
        finish() {
            // Accept a final event closed by EOF instead of an empty SSE
            // separator without adding bytes to the client stream.
            parser.feed(`${decoder.decode()}\n\n`);
            parser.reset({ consume: true });
            if (validationError) throw validationError;
            if (!terminalSeen) {
                throw new ResponsesStreamError(
                    "Responses provider ended without a terminal usage event",
                );
            }
        },
    };
}

/**
 * Preserve valid upstream SSE bytes and end invalid streams with a Responses
 * error event when the provider omits terminal usage or sends a bad item.
 */
function responsesStreamErrorEvent(
    error: ResponsesStreamError,
    sequenceNumber: number,
): Uint8Array<ArrayBuffer> {
    return new TextEncoder().encode(
        `event: error\ndata: ${JSON.stringify({
            type: "error",
            code: error.code,
            message: error.message,
            param: null,
            sequence_number: sequenceNumber,
        })}\n\n`,
    );
}

export function requireResponsesStreamUsage(
    body: ReadableStream<Uint8Array<ArrayBuffer>>,
): ReadableStream<Uint8Array<ArrayBuffer>> {
    const validator = createResponsesStreamUsageValidator();

    return validatedSSEStream(body, validator, (error) => {
        if (!(error instanceof ResponsesStreamError)) throw error;
        return responsesStreamErrorEvent(error, validator.nextSequenceNumber);
    });
}
