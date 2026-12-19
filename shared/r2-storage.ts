export const R2_LIFECYCLE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RETRYABLE_R2_CODES = new Set(["10001", "10043", "10058"]);

export const DEFAULT_R2_TTL_REFRESH_AGE_MS = R2_LIFECYCLE_TTL_MS / 2;

function r2ErrorCode(error: unknown): string | undefined {
    return error instanceof Error
        ? /\((\d+)\)$/.exec(error.message)?.[1]
        : undefined;
}

/** Retry an R2 call that failed with an internal, unavailable or rate-limit error. */
export async function retryTransientR2<T>(
    action: string,
    details: Record<string, unknown>,
    run: () => Promise<T>,
): Promise<T> {
    for (let attempt = 1; ; attempt++) {
        try {
            return await run();
        } catch (error) {
            const code = r2ErrorCode(error);
            if (attempt === 3 || !RETRYABLE_R2_CODES.has(code ?? "")) {
                throw error;
            }
            console.warn(`Retrying R2 ${action}`, {
                ...details,
                attempt,
                code,
            });
            // R2 limits writes to the same key to one per second.
            const minDelayMs =
                code === "10058" ? 1000 : 250 * 2 ** (attempt - 1);
            const delayMs = minDelayMs * (1 + Math.random());
            await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
    }
}

/** Retry only the R2 put: the provider response is already fully buffered. */
export async function putGenerationResult(
    bucket: R2Bucket,
    key: string,
    bytes: ArrayBuffer | Uint8Array,
    options: R2PutOptions,
    binding: "TEXT_BUCKET" | "MEDIA_BUCKET",
    requestId: string | undefined,
): Promise<void> {
    let attempt = 0;
    try {
        await retryTransientR2(
            "generation write",
            { requestId, binding },
            async () => {
                attempt++;
                await bucket.put(key, bytes, options);
            },
        );
    } catch (error) {
        console.error("Failed to save generation result", {
            requestId,
            binding,
            attempt,
            code: r2ErrorCode(error),
        });
        throw error;
    }
}

type RefreshR2ObjectTtlOptions = {
    minRefreshAgeMs?: number;
    now?: () => Date;
};

async function writeReadableToWritable(
    readable: ReadableStream<Uint8Array>,
    writable: WritableStream<ArrayBuffer | ArrayBufferView>,
): Promise<void> {
    const reader = readable.getReader();
    const writer = writable.getWriter();

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            await writer.write(value);
        }
        await writer.close();
    } catch (error) {
        await writer.abort(error).catch(() => undefined);
        throw error;
    } finally {
        reader.releaseLock();
        writer.releaseLock();
    }
}

// A renewal may only rewrite the exact upload it read. A new generation can
// have identical bytes (and ETag). R2 gives ETag checks precedence over date
// checks, so match the millisecond upload time alone. uploadedAfter also
// requires the key to still exist, making concurrent deletion win.
export function matchR2UploadTime(object: R2Object): R2Conditional {
    const time = object.uploaded.getTime();
    return {
        uploadedAfter: new Date(time - 1),
        uploadedBefore: new Date(time + 1),
        secondsGranularity: false,
    };
}

export function refreshR2ObjectTtl(
    bucket: R2Bucket,
    key: string,
    object: R2ObjectBody,
    waitUntil: (promise: Promise<unknown>) => void,
    onError: (error: unknown) => void,
    options: RefreshR2ObjectTtlOptions = {},
): ReadableStream {
    const minRefreshAgeMs =
        options.minRefreshAgeMs ?? DEFAULT_R2_TTL_REFRESH_AGE_MS;
    const ageMs =
        (options.now?.() ?? new Date()).getTime() - object.uploaded.getTime();

    // R2 has no metadata-only touch; rewriting resets lifecycle age but is a
    // Class A write, so refresh only after half of the fixed 30-day lifecycle.
    if (ageMs < minRefreshAgeMs) {
        return object.body;
    }

    const [responseBody, refreshBody] = object.body.tee();
    const fixedLengthStream = new FixedLengthStream(object.size);

    waitUntil(
        Promise.all([
            writeReadableToWritable(
                refreshBody as ReadableStream<Uint8Array>,
                fixedLengthStream.writable,
            ),
            bucket.put(key, fixedLengthStream.readable, {
                httpMetadata: object.httpMetadata,
                customMetadata: object.customMetadata,
                storageClass: object.storageClass,
                // Rewrite only while the object is still these exact bytes:
                // a concurrent delete (or replacement) must win, or the
                // refresh would silently resurrect an object that can no
                // longer be deleted through any API.
                onlyIf: matchR2UploadTime(object),
            }),
        ])
            .then(() => undefined)
            .catch(onError),
    );

    return responseBody;
}
