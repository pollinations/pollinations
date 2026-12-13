/** Maximum bytes buffered from an upstream/community error response body. */
export const MAX_UPSTREAM_ERROR_BYTES = 64 * 1024;

/** Maximum bytes buffered from a non-streaming upstream/community 2xx text body. */
export const MAX_UPSTREAM_BODY_BYTES = 16 * 1024 * 1024;

/**
 * Read a Response body as UTF-8 text with a strict byte cap so an oversized
 * upstream or community-endpoint response cannot OOM the Worker isolate.
 *
 * When `truncate` is true (error bodies), returns the decoded prefix and cancels
 * the remaining stream. When `truncate` is false (2xx JSON/SSE bodies), cancels
 * the stream and throws a 502 error if the payload exceeds `maxBytes`.
 */
export async function readBoundedText(
    response: Response,
    maxBytes: number,
    options?: { truncate?: boolean },
): Promise<string> {
    const truncate = options?.truncate ?? false;
    if (!response.body) {
        const text = await response.text();
        if (text.length <= maxBytes) return text;
        if (truncate) return text.slice(0, maxBytes);
        const error = new Error(
            `Upstream response body exceeded ${maxBytes} bytes`,
        ) as Error & { status?: number };
        error.status = 502;
        throw error;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    let totalBytes = 0;
    let output = "";

    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;

            if (totalBytes + value.byteLength > maxBytes) {
                const remaining = maxBytes - totalBytes;
                if (truncate) {
                    if (remaining > 0) {
                        output += decoder.decode(value.subarray(0, remaining), {
                            stream: true,
                        });
                    }
                    await reader.cancel().catch(() => undefined);
                    output += decoder.decode();
                    return output;
                }
                await reader.cancel().catch(() => undefined);
                const error = new Error(
                    `Upstream response body exceeded ${maxBytes} bytes`,
                ) as Error & { status?: number };
                error.status = 502;
                throw error;
            }

            totalBytes += value.byteLength;
            output += decoder.decode(value, { stream: true });
        }
        output += decoder.decode();
        return output;
    } finally {
        reader.releaseLock();
    }
}
