import { ResponseUsageSchema } from "@shared/schemas/openai.ts";
import { completedFunctionCalls } from "@shared/schemas/response-function-items.ts";
import { createParser } from "eventsource-parser";
import { isPlainObject } from "../utils/objectCleaners.js";
import { validatedSSEStream } from "../validatedSSEStream.js";
import {
    getResponsesEventUsage,
    isRefusalEvent,
    normalizeResponsesTerminalEvent,
    RESPONSE_TERMINAL_EVENT_TYPES,
    responsesErrorEnvelope,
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

// An SSE provider may report tools as individual items, in the final
// response, or both. Validate each representation independently.
export function validFunctionOutput(output: Record<string, unknown>[]) {
    try {
        completedFunctionCalls(output);
        return true;
    } catch {
        return false;
    }
}

export function outputItemValidator() {
    const items: Record<string, unknown>[] = [];
    return (item: unknown) => {
        if (!isPlainObject(item)) return false;
        if (
            item.type !== "function_call" &&
            item.type !== "function_call_output"
        )
            return true;
        items.push(item);
        return validFunctionOutput(items);
    };
}

export function createResponsesStreamUsageValidator() {
    const decoder = new TextDecoder();
    let terminalSeen = false;
    let refused = false;
    let sequenceNumber = -1;
    let validationError: ResponsesStreamError | undefined;
    let rejectedItem: ResponsesStreamError | undefined;
    let unbilledUsage: unknown;
    const validItem = outputItemValidator();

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
            refused ||= isPlainObject(event) && isRefusalEvent(event, type);
            const response =
                isPlainObject(event) && isPlainObject(event.response)
                    ? event.response
                    : undefined;
            if (
                !rejectedItem &&
                ((type === "response.output_item.done" &&
                    !validItem(
                        isPlainObject(event) ? event.item : undefined,
                    )) ||
                    ((type === "response.completed" ||
                        type === "response.incomplete") &&
                        Array.isArray(response?.output) &&
                        !validFunctionOutput(response.output)))
            ) {
                rejectedItem = new ResponsesStreamError(
                    "Responses provider returned an invalid output item",
                    "invalid_output_item",
                );
            }
            // Withhold the rejected item and every later event. Only the
            // provider's terminal receipt can tell us what this failure cost.
            if (rejectedItem) {
                if (
                    type &&
                    (type === "error" ||
                        RESPONSE_TERMINAL_EVENT_TYPES.has(type))
                ) {
                    terminalSeen = true;
                    if (event && typeof event === "object") {
                        unbilledUsage = ResponseUsageSchema.safeParse(
                            responsesErrorEnvelope(
                                event as Record<string, unknown>,
                            ).usage,
                        ).data;
                    }
                    validationError = rejectedItem;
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
        get unbilledUsage() {
            return unbilledUsage;
        },
        get nextSequenceNumber() {
            return sequenceNumber + 1;
        },
        // A terminal event without valid usage already failed validation.
        get ended() {
            return terminalSeen;
        },
        get refused() {
            return refused;
        },
        feed(chunk: Uint8Array) {
            parser.feed(decoder.decode(chunk, { stream: true }));
            if (validationError) throw validationError;
        },
        get suppressOutput() {
            return !!rejectedItem;
        },
        finish() {
            // Accept a final event closed by EOF instead of an empty SSE
            // separator without adding bytes to the client stream.
            parser.feed(`${decoder.decode()}\n\n`);
            parser.reset({ consume: true });
            if (validationError) throw validationError;
            if (rejectedItem) throw rejectedItem;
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
    unbilledUsage: unknown,
): Uint8Array<ArrayBuffer> {
    return new TextEncoder().encode(
        `event: error\ndata: ${JSON.stringify({
            type: "error",
            code: error.code,
            message: error.message,
            param: null,
            sequence_number: sequenceNumber,
            unbilledUsage,
        })}\n\n`,
    );
}

export function requireResponsesStreamUsage(
    body: ReadableStream<Uint8Array<ArrayBuffer>>,
): ReadableStream<Uint8Array<ArrayBuffer>> {
    const validator = createResponsesStreamUsageValidator();

    return validatedSSEStream(body, validator, (error) => {
        if (!(error instanceof ResponsesStreamError)) throw error;
        return responsesStreamErrorEvent(
            error,
            validator.nextSequenceNumber,
            validator.unbilledUsage,
        );
    });
}
