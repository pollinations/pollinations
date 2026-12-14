import { UpstreamError } from "@shared/error.ts";

/**
 * Pin provider-returned fal queue URLs (status_url / response_url) to
 * HTTPS *.fal.run with no credentials before sending Authorization: Key $FAL_KEY.
 */
export function assertFalQueueUrl(rawUrl: string, providerLabel: string): URL {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw UpstreamError.fromProvider(502, {
            message: `${providerLabel} returned queue URL outside *.fal.run`,
        });
    }
    const hostname = parsed.hostname.replace(/\.+$/, "").toLowerCase();
    const isFalRun = hostname === "fal.run" || hostname.endsWith(".fal.run");
    if (
        parsed.protocol !== "https:" ||
        parsed.username !== "" ||
        parsed.password !== "" ||
        (parsed.port !== "" && parsed.port !== "443") ||
        !isFalRun
    ) {
        throw UpstreamError.fromProvider(502, {
            message: `${providerLabel} returned queue URL outside *.fal.run`,
        });
    }
    return parsed;
}
