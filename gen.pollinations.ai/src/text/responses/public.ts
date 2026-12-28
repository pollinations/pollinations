import { publicSSEStream, publicUsage, withoutPayg } from "../chat/public.ts";
import { isPlainObject } from "../utils/objectCleaners.js";

/**
 * A provider's Responses object without its billing and routing details. A
 * failed one is not charged, so its usage stays private too.
 * Vercel's `provider_metadata` lists every provider it tried and what it
 * charged us; the Responses API defines no such field.
 */
export function publicResponse(response: unknown): unknown {
    if (!isPlainObject(response)) return response;
    const { provider_metadata: _metadata, ...rest } = withoutPayg(response);
    if (rest.status === "failed") {
        const { error } = rest;
        return {
            ...rest,
            usage: null,
            ...(isPlainObject(error) && {
                error: { code: error.code, message: error.message },
            }),
        };
    }
    return {
        ...rest,
        ...("usage" in rest && { usage: publicUsage(rest.usage) }),
    };
}

export function publicResponsesStream(
    body: ReadableStream<Uint8Array<ArrayBuffer>>,
): ReadableStream<Uint8Array<ArrayBuffer>> {
    return publicSSEStream(body, (event) => {
        if (!isPlainObject(event)) return event;
        delete event.unbilledUsage;
        if (event.type === "error") delete event.usage;
        return "response" in event
            ? { ...event, response: publicResponse(event.response) }
            : event;
    });
}
