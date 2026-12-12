import { PollinationsError } from "./types.js";

// Parse Retry-After header (can be seconds or HTTP date)
function parseRetryAfter(response: Response): number | undefined {
    const retryAfter = response.headers.get("Retry-After");
    if (!retryAfter) return undefined;

    if (/^\d+$/.test(retryAfter)) {
        const seconds = Number(retryAfter);
        return Number.isFinite(seconds) ? seconds : undefined;
    }

    // Date.parse also accepts arbitrary numeric and non-HTTP date strings.
    // HTTP-date permits IMF-fixdate and the two obsolete date formats.
    const httpDate =
        /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4})$/;
    if (!httpDate.test(retryAfter)) return undefined;
    // asctime dates carry no zone, but HTTP dates are always GMT.
    let dateText = retryAfter.endsWith("GMT")
        ? retryAfter
        : `${retryAfter} GMT`;
    const shortYear = /-(\d{2}) (?=\d{2}:)/.exec(dateText);
    if (shortYear) {
        // RFC 9110: obsolete HTTP dates use a rolling 50-year future limit.
        const cutoff = new Date(Date.now());
        cutoff.setUTCFullYear(cutoff.getUTCFullYear() + 50);
        const suffix = Number(shortYear[1]);
        const year =
            Math.floor((cutoff.getUTCFullYear() - suffix) / 100) * 100 +
            suffix;
        const withYear = (value: number) =>
            dateText.replace(
                shortYear[0],
                `-${String(value).padStart(4, "0")} `,
            );
        const expanded = withYear(year);
        dateText =
            Date.parse(expanded) > cutoff.getTime()
                ? withYear(year - 100)
                : expanded;
    }
    const date = Date.parse(dateText);
    if (!Number.isNaN(date)) {
        const delayMs = date - Date.now();
        return delayMs > 0 ? Math.ceil(delayMs / 1000) : undefined;
    }

    return undefined;
}

/**
 * True when Pollinations failed rather than the request: a 5xx response, or no
 * response at all (status 0). 401 and 403 are not outages.
 */
export function isOutageError(error: unknown): boolean {
    // By shape, not instanceof: the root and React entry points are separate
    // bundles, each with its own PollinationsError class.
    if (!(error instanceof Error) || error.name !== "PollinationsError") {
        return false;
    }
    const { status } = error as PollinationsError;
    return status === 0 || status >= 500;
}

/**
 * Convert a failed HTTP response into a PollinationsError.
 *
 * Understands both the nested `{error: {...}}` envelope the API serves and
 * flat error bodies. Single parser shared by the client and the react hooks.
 */
export async function pollinationsErrorFromResponse(
    response: Response,
): Promise<PollinationsError> {
    let payload: unknown;
    try {
        payload = await response.json();
    } catch {
        payload = null;
    }

    const record =
        payload && typeof payload === "object"
            ? (payload as Record<string, unknown>)
            : {};
    const nested =
        record.error && typeof record.error === "object"
            ? (record.error as Record<string, unknown>)
            : record;

    const message =
        typeof nested.message === "string"
            ? nested.message
            : typeof record.error === "string"
              ? record.error
              : `Request failed with status ${response.status}`;
    const code =
        typeof nested.code === "string"
            ? nested.code
            : response.status === 401
              ? "UNAUTHORIZED"
              : "UNKNOWN_ERROR";
    const details =
        nested.details && typeof nested.details === "object"
            ? (nested.details as Record<string, unknown>)
            : undefined;
    // Prefer the request ID from the error body; fall back to the response's
    // X-Request-Id header so users can always include it in support reports.
    const requestId =
        typeof nested.requestId === "string"
            ? nested.requestId
            : (response.headers.get("X-Request-Id") ?? undefined);
    const retryAfter = parseRetryAfter(response);

    return new PollinationsError(
        message,
        code,
        response.status,
        details,
        requestId,
        retryAfter,
    );
}
