import { providerErrorType } from "@shared/error.ts";
import type { Usage } from "@shared/registry/registry.ts";
import {
    hasExplicitPromptCacheHit,
    responsesUsageToUsage,
} from "@shared/registry/usage-headers.ts";
import {
    ResponseTerminalEventSchema,
    ResponseUsageSchema,
} from "@shared/schemas/openai.ts";
import { CONTENT_POLICY_STATUS } from "../../image/utils/contentModeration.ts";
import { textProviderRejection } from "../errors.js";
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

/** The objects in an `error` or `response.failed` event that can describe it. */
function failureLayers(event: Record<string, unknown>): unknown[] {
    const { response } = event;
    return [
        event,
        response,
        event.error,
        isPlainObject(response) ? response.error : undefined,
    ];
}

/** The valid usage a failed event or response reports, in whichever layer. */
export function failureUsage(event: Record<string, unknown>) {
    for (const layer of failureLayers(event)) {
        if (!isPlainObject(layer)) continue;
        const usage = ResponseUsageSchema.safeParse(layer.usage);
        if (usage.success) return usage.data;
    }
}

/**
 * The provider's failure from an `error` or `response.failed` event. The event,
 * its response object and the `error` inside each can all describe it, so
 * classify them one by one: a refusal in any of them must not reach another
 * provider. Only the code, message and type leave here; other fields can hold
 * usage.
 */
export function reportedFailure(
    event: Record<string, unknown>,
    status?: number,
) {
    const layers = failureLayers(event)
        .map((layer) =>
            typeof layer === "string" ? { message: layer } : layer,
        )
        .filter(isPlainObject);
    const text = (value: unknown) =>
        typeof value === "string" ? value : undefined;
    const first = (read: (layer: Record<string, unknown>) => unknown) =>
        layers.map((layer) => text(read(layer))).find(Boolean);
    const code = first((layer) => layer.code);
    const message = first((layer) => layer.message);
    const errorType = first(providerErrorType);

    const failures = layers.map((layer) => {
        const failure = {
            error: {
                code: text(layer.code) ?? code,
                message: text(layer.message) ?? message,
            },
            error_type: providerErrorType(layer) ?? errorType,
        };
        const rejection = textProviderRejection(
            {
                ...failure,
                error: { ...failure.error, metadata: layer.metadata },
            },
            status,
        );
        return { failure, rejection };
    });
    const isRefusal = (rejection: ReturnType<typeof textProviderRejection>) =>
        rejection?.status === CONTENT_POLICY_STATUS;
    const refusal = failures.find(({ rejection }) =>
        isRefusal(rejection),
    )?.failure;
    // The refusal can be named only in the raw provider error dropped above.
    if (refusal && !isRefusal(textProviderRejection(refusal, status)))
        return { ...refusal, error_type: "refusal" };
    // A residency limit rules out the backup, whatever the other layers say.
    const residency = failures.find(
        ({ failure }) => failure.error.code === "data_residency_mismatch",
    )?.failure;
    return (
        refusal ??
        residency ??
        failures.find(({ rejection }) => rejection?.status === 400)?.failure ??
        failures.find(({ rejection }) => rejection)?.failure ??
        failures[0].failure
    );
}

export function getResponsesEventUsage(event: unknown): {
    model?: string;
    usage: Usage;
    hasExplicitCacheHit: boolean;
} | null {
    if (
        isPlainObject(event) &&
        (event.type === "error" || event.type === "response.failed")
    ) {
        event = {
            type: "response.failed",
            response: {
                ...(isPlainObject(event.response) && event.response),
                usage: event.unbilledUsage ?? failureUsage(event) ?? null,
            },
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

/**
 * Error fields for an unusable answer whose model declined the request. A
 * refusal must not reach another provider, whatever else is wrong with it.
 */
export function responsesRefusal(response: unknown) {
    if (!isPlainObject(response)) return;
    const { incomplete_details: details, output } = response;
    const refused =
        (isPlainObject(details) && details.reason === "content_filter") ||
        (Array.isArray(output) &&
            output.some(
                (item) =>
                    Array.isArray(item?.content) &&
                    item.content.some(
                        (part: { type?: unknown } | null) =>
                            part?.type === "refusal",
                    ),
            ));
    return refused
        ? textProviderRejection({ code: "content_filter" })
        : undefined;
}

/** Whether a stream event shows a refusal, even before any refusal text. */
export function isRefusalEvent(event: Record<string, unknown>, type?: string) {
    return (
        !!type?.startsWith("response.refusal.") ||
        (!!type?.startsWith("response.content_part.") &&
            isPlainObject(event.part) &&
            event.part.type === "refusal") ||
        !!responsesRefusal(event.response) ||
        !!responsesRefusal({ output: [event.item] })
    );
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
