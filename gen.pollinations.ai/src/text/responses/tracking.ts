import type { Usage } from "@shared/registry/registry.ts";
import {
    hasExplicitPromptCacheHit,
    responsesUsageToUsage,
} from "@shared/registry/usage-headers.ts";
import { ResponseTerminalEventSchema } from "@shared/schemas/openai.ts";
import { isPlainObject } from "../utils/objectCleaners.js";

export const RESPONSE_TERMINAL_EVENT_TYPES = new Set([
    "response.completed",
    "response.incomplete",
    "response.failed",
]);

export function normalizeResponsesTerminalEvent(
    event: unknown,
    sseEvent?: string,
): unknown {
    if (
        !sseEvent ||
        (sseEvent !== "error" &&
            !RESPONSE_TERMINAL_EVENT_TYPES.has(sseEvent)) ||
        !event ||
        typeof event !== "object" ||
        typeof (event as { type?: unknown }).type === "string"
    ) {
        return event;
    }
    return { ...(event as Record<string, unknown>), type: sseEvent };
}

// Errors can carry usage directly or inside their response envelope.
export function responsesErrorEnvelope(event: Record<string, unknown>) {
    return isPlainObject(event.response) && event.response.usage != null
        ? event.response
        : event;
}

export function getResponsesEventUsage(event: unknown): {
    model?: string;
    usage: Usage;
    hasExplicitCacheHit: boolean;
} | null {
    if (isPlainObject(event) && event.type === "error") {
        event = {
            type: "response.failed",
            response: event.unbilledUsage
                ? { usage: event.unbilledUsage }
                : responsesErrorEnvelope(event),
        };
    }
    const parsed = ResponseTerminalEventSchema.safeParse(event);
    if (!parsed.success) return null;
    if (!parsed.data.response.usage) return null;
    return {
        ...(parsed.data.response.model
            ? { model: parsed.data.response.model }
            : {}),
        usage: responsesUsageToUsage(parsed.data.response.usage),
        hasExplicitCacheHit: hasExplicitPromptCacheHit(
            parsed.data.response.usage,
        ),
    };
}

export function isResponsesFailure(value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    const event = value as {
        type?: unknown;
        status?: unknown;
        response?: { status?: unknown };
    };
    return (
        event.type === "error" ||
        event.type === "response.failed" ||
        event.status === "failed" ||
        event.response?.status === "failed"
    );
}
