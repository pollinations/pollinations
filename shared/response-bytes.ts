/**
 * Read a response body without ever buffering more than `maxBytes`.
 *
 * Content-Length is checked before streaming, then the running byte count is
 * checked while reading because the header can be absent or incorrect.
 */
export async function readResponseBytes(
    response: Response,
    maxBytes: number,
    tooLarge: (total: number) => Error,
): Promise<Uint8Array<ArrayBuffer>> {
    const contentLength = response.headers.get("content-length");
    if (contentLength) {
        const declaredSize = Number.parseInt(contentLength, 10);
        if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
            await response.body?.cancel().catch(() => undefined);
            throw tooLarge(declaredSize);
        }
    }

    const reader = response.body?.getReader();
    if (!reader) {
        const arrayBuffer = await response.arrayBuffer();
        if (arrayBuffer.byteLength > maxBytes) {
            throw tooLarge(arrayBuffer.byteLength);
        }
        return new Uint8Array(arrayBuffer);
    }

    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => undefined);
                throw tooLarge(total);
            }
            // Copy: a chunk can be a small view over a much larger buffer, and
            // keeping the views would retain far more memory than `total`.
            chunks.push(value.slice());
        }
    } finally {
        reader.releaseLock();
    }

    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return bytes;
}

/** Enforce the byte limit without buffering the body. */
export function limitResponseBytes(
    response: Response,
    maxBytes: number,
    tooLarge: (total: number) => Error,
): Response {
    if (!response.body) return response;
    const declaredSize = Number.parseInt(
        response.headers.get("content-length") ?? "",
        10,
    );
    if (declaredSize > maxBytes) {
        void response.body.cancel().catch(() => undefined);
        throw tooLarge(declaredSize);
    }
    let total = 0;
    // A throwing transform errors the result and cancels the upstream body.
    const body = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
                total += chunk.byteLength;
                if (total > maxBytes) throw tooLarge(total);
                controller.enqueue(chunk);
            },
        }),
    );
    return new Response(body, response);
}

/** Read the first `maxBytes` of a body and cancel the rest. */
export async function readResponsePrefix(
    response: Response,
    maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
    const prefix = new Uint8Array(maxBytes);
    let filled = 0;
    const reader = response.body?.getReader();
    try {
        while (reader && filled < maxBytes) {
            const { done, value } = await reader.read();
            if (done) break;
            const take = Math.min(value.byteLength, maxBytes - filled);
            prefix.set(value.subarray(0, take), filled);
            filled += take;
        }
    } finally {
        // Not awaited: a clone's cancel settles only when the original ends.
        void reader?.cancel().catch(() => undefined);
    }
    return prefix.slice(0, filled);
}

/** Read a bounded response as UTF-8 text without buffering an untrusted body. */
export async function readResponseText(
    response: Response,
    maxBytes: number,
    tooLarge: (total: number) => Error,
): Promise<string> {
    const bytes = await readResponseBytes(response, maxBytes, tooLarge);
    return new TextDecoder().decode(bytes);
}
