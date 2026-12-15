import { PollinationsError } from "./types.js";

const MONTHS = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
];

const RFC850_DATE =
    /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;

// RFC 9110 section 5.6.7: a two-digit year more than 50 years in the future
// means the most recent past year with the same last two digits.
function resolveTwoDigitYear(twoDigitYear: number, nowMs: number): number {
    const currentYear = new Date(nowMs).getUTCFullYear();
    let year = Math.floor(currentYear / 100) * 100 + twoDigitYear;
    if (year - currentYear > 50) year -= 100;
    return year;
}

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

    const nowMs = Date.now();
    let date: number;
    const rfc850 = retryAfter.match(RFC850_DATE);
    if (rfc850) {
        const [, day, monthName, yy, hour, minute, second] = rfc850;
        const month = MONTHS.indexOf(monthName);
        const year = resolveTwoDigitYear(Number(yy), nowMs);
        const parsed = new Date(
            Date.UTC(
                year,
                month,
                Number(day),
                Number(hour),
                Number(minute),
                Number(second),
            ),
        );
        if (
            parsed.getUTCFullYear() !== year ||
            parsed.getUTCMonth() !== month ||
            parsed.getUTCDate() !== Number(day) ||
            parsed.getUTCHours() !== Number(hour) ||
            parsed.getUTCMinutes() !== Number(minute) ||
            parsed.getUTCSeconds() !== Number(second)
        ) {
            return undefined;
        }
        date = parsed.getTime();
    } else {
        // asctime dates carry no zone, but HTTP dates are always GMT.
        date = Date.parse(
            retryAfter.endsWith("GMT") ? retryAfter : `${retryAfter} GMT`,
        );
    }
    if (!Number.isNaN(date)) {
        const delayMs = date - nowMs;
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
