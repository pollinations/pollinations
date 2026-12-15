import { readResponseText } from "../../../shared/response-bytes.ts";

// Only tool-owned fixed endpoints reach this helper, never caller URLs/headers.
export async function fetchText(url, body, maxMiB = 8) {
    const response = await fetch(url, {
        method: body === undefined ? "GET" : "POST",
        headers: {
            Accept: "application/json",
            "User-Agent": "Pollinations-Packages/0.1 (hello@pollinations.ai)",
            ...(body === undefined
                ? {}
                : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "follow",
        // OSV may take 20 seconds before returning a continuation token.
        signal: AbortSignal.timeout(25000),
    });
    try {
        if (!response.ok)
            throw new Error(
                `${new URL(url).hostname} returned HTTP ${response.status}`,
            );
        return await readResponseText(
            response,
            maxMiB * 1024 * 1024,
            () =>
                new Error(
                    `Upstream response exceeds ${maxMiB} MiB; request a specific version or narrower query`,
                ),
        );
    } finally {
        await response.body?.cancel().catch(() => undefined);
    }
}
export async function fetchJson(url, body, maxMiB) {
    return JSON.parse(await fetchText(url, body, maxMiB));
}
