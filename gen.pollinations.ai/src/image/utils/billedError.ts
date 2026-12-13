import { UpstreamError } from "@shared/error.ts";
import type { Usage } from "@shared/registry/registry.ts";

/**
 * Preserves provider-billed usage on an error thrown after a paid upstream
 * generation has already succeeded (for example, malformed output metadata or a
 * failed media download), so `track.ts` settles the provider spend instead of
 * releasing the hold at $0.
 */
export function withBilledUsage(
    error: unknown,
    billedUsage: Usage | undefined,
    fallbackMessage: string,
): UpstreamError {
    if (error instanceof UpstreamError) {
        if (!billedUsage || error.billedUsage) return error;
        return new UpstreamError(error.status, {
            message: error.message,
            cause: error.cause ?? error,
            requestUrl: error.requestUrl,
            requestBody: error.requestBody,
            upstreamStatus: error.upstreamStatus,
            responseBody: error.responseBody,
            upstreamHeaders: error.upstreamHeaders,
            errorCode: error.errorCode,
            billedUsage,
            billedPricingInput: error.billedPricingInput,
        });
    }
    return UpstreamError.fromProvider(502, {
        message:
            error instanceof Error && error.message
                ? error.message
                : fallbackMessage,
        cause: error,
        ...(billedUsage ? { billedUsage } : {}),
    });
}
