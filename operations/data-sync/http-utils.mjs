export const FETCH_TIMEOUT_MS = 30_000;
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export const MAX_ERROR_BYTES = 4096;

export function fetchWithTimeout(
    url,
    options = {},
    { fetchImpl = fetch, timeoutMs = FETCH_TIMEOUT_MS } = {},
) {
    return fetchImpl(url, {
        ...options,
        signal: options.signal ?? AbortSignal.timeout(timeoutMs),
    });
}

export async function readBoundedText(res, maxBytes = MAX_RESPONSE_BYTES) {
    const contentLength = Number(res.headers?.get?.("content-length"));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await res.body?.cancel?.().catch?.(() => {});
        throw new Error(`Response exceeded ${maxBytes} bytes`);
    }
    if (!res.body) {
        const text = await res.text();
        if (new TextEncoder().encode(text).byteLength > maxBytes) {
            throw new Error(`Response exceeded ${maxBytes} bytes`);
        }
        return text;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let total = 0;
    let text = "";
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel("Response exceeded byte limit");
                throw new Error(`Response exceeded ${maxBytes} bytes`);
            }
            text += decoder.decode(value, { stream: true });
        }
        text += decoder.decode();
        return text;
    } finally {
        reader.releaseLock();
    }
}
