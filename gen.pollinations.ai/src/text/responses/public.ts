import { publicSSEStream, publicUsage, withoutPayg } from "../chat/public.ts";
import { isPlainObject } from "../utils/objectCleaners.js";

/** An error without the provider fields that can hold usage or routing details. */
function publicError(error: unknown): unknown {
    if (!isPlainObject(error)) return error;
    const { type, code, message, param } = error;
    return { type, code, message, param };
}

/** A failed event or response is not charged, so its usage stays private. */
function publicFailure(failure: Record<string, unknown>) {
    return {
        ...failure,
        ...("usage" in failure && { usage: null }),
        ...("error" in failure && { error: publicError(failure.error) }),
    };
}

/**
 * A provider's Responses object without its billing and routing details.
 * Vercel's `provider_metadata` lists every provider it tried and what it
 * charged us; the Responses API defines no such field.
 */
export function publicResponse(response: unknown): unknown {
    if (!isPlainObject(response)) return response;
    const { provider_metadata: _metadata, ...rest } = withoutPayg(response);
    if (rest.status === "failed") return publicFailure(rest);
    return {
        ...rest,
        ...("usage" in rest && { usage: publicUsage(rest.usage) }),
    };
}

export function publicResponsesStream(
    body: ReadableStream<Uint8Array<ArrayBuffer>>,
): ReadableStream<Uint8Array<ArrayBuffer>> {
    return publicSSEStream(body, (event, sseEvent) => {
        if (!isPlainObject(event)) return event;
        delete event.unbilledUsage;
        // Providers can name the event only in the SSE field.
        const type = typeof event.type === "string" ? event.type : sseEvent;
        const failed = type === "error" || type === "response.failed";
        if (failed) {
            delete event.usage;
            if ("error" in event) event.error = publicError(event.error);
        }
        if (!("response" in event)) return event;
        const response = publicResponse(event.response);
        return {
            ...event,
            response:
                failed && isPlainObject(response)
                    ? publicFailure(response)
                    : response,
        };
    });
}
