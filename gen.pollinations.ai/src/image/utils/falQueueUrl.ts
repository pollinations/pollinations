import { UpstreamError } from "@shared/error.ts";

/**
 * fal's queue API returns the status/response URLs we subsequently fetch
 * with the FAL_KEY Authorization header. Pin them to fal's queue origin so
 * a compromised or redirected upstream response can never aim a
 * credentialed request at another host. Companion to the model3d falClient
 * guard (issue 232's class), covering the image/video fal queue clients.
 */
export function assertFalQueueUrl(rawUrl: string, label: string): string {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw UpstreamError.fromProvider(502, {
            message: `${label} returned an invalid queue URL`,
        });
    }
    const host = parsed.hostname.toLowerCase();
    if (
        parsed.protocol !== "https:" ||
        parsed.username ||
        parsed.password ||
        (host !== "queue.fal.run" && !host.endsWith(".fal.run"))
    ) {
        throw UpstreamError.fromProvider(502, {
            message: `${label} returned a queue URL outside *.fal.run`,
        });
    }
    return parsed.toString();
}
