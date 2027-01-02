import { useEffect, useState } from "react";

export type LinkedMedia = { buffer: ArrayBuffer; contentType: string };

/**
 * Fetches a media link and turns it into a result, revoking the result's blob
 * URL when the link changes. Undefined while loading, null when it cannot load.
 * `toResult` must be a stable function.
 */
export function useLinkedResult<T extends object>(
    url: string,
    toResult: (media: LinkedMedia) => T,
): T | null | undefined {
    const [result, setResult] = useState<T | null>();
    useEffect(() => {
        let objectUrl: string | undefined;
        let active = true;
        const request = new AbortController();
        fetch(url, {
            credentials: "omit",
            referrerPolicy: "no-referrer",
            signal: request.signal,
        })
            .then(async (response) => {
                if (!response.ok) throw new Error(response.statusText);
                const next = toResult({
                    buffer: await response.arrayBuffer(),
                    contentType: response.headers.get("content-type") ?? "",
                });
                if ("url" in next && typeof next.url === "string")
                    objectUrl = next.url;
                if (active) setResult(next);
                else if (objectUrl) URL.revokeObjectURL(objectUrl);
            })
            .catch(() => {
                if (active) setResult(null);
            });
        return () => {
            active = false;
            request.abort();
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    }, [url, toResult]);
    return result;
}
