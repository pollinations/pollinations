export const R2_LIFECYCLE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_R2_TTL_REFRESH_AGE_MS = R2_LIFECYCLE_TTL_MS / 2;

export function isR2ObjectExpired(object: R2Object): boolean {
    return Date.now() - object.uploaded.getTime() >= R2_LIFECYCLE_TTL_MS;
}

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
function matchR2UploadTime(object: R2Object): R2Conditional {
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
): ReadableStream {
    // Rewriting resets R2's lifecycle age and incurs a Class A write.
    if (
        Date.now() - object.uploaded.getTime() <
        DEFAULT_R2_TTL_REFRESH_AGE_MS
    ) {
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
