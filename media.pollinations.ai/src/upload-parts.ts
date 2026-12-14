const PART_SIZE = 8 * 1024 * 1024;
const INITIAL_BUFFER_SIZE = 64 * 1024;

export type UploadBody =
    | { bytes: Uint8Array<ArrayBuffer>; temporaryKey?: never }
    | { temporaryKey: string; bytes?: never };

export function multipartUploadError(status: 400 | 413, message: string) {
    return Object.assign(new Error(message), { status });
}

export async function* readChunks(body: ReadableStream<Uint8Array>) {
    const reader = body.getReader();
    try {
        while (true) {
            const chunk = await reader.read();
            if (chunk.done) return;
            yield chunk.value;
        }
    } finally {
        await reader.cancel().catch(() => undefined);
    }
}

export async function stageFile(
    file: AsyncIterable<Uint8Array>,
    bucket: R2Bucket,
    maxSize: number,
    destination?: { key: string; options: R2PutOptions },
): Promise<{ size: number } & UploadBody> {
    let part = new Uint8Array(INITIAL_BUFFER_SIZE);
    let partSize = 0;
    let size = 0;
    let upload: R2MultipartUpload | undefined;
    const uploadedParts: R2UploadedPart[] = [];
    const key = destination?.key ?? `pending/${crypto.randomUUID()}`;

    try {
        for await (const bytes of file) {
            size += bytes.byteLength;
            if (size > maxSize) {
                throw multipartUploadError(
                    413,
                    `File too large. Max size: ${maxSize / 1024 / 1024}MB`,
                );
            }

            let offset = 0;
            while (offset < bytes.byteLength) {
                if (partSize === PART_SIZE) {
                    upload ??= await bucket.createMultipartUpload(
                        key,
                        destination?.options,
                    );
                    uploadedParts.push(
                        await upload.uploadPart(uploadedParts.length + 1, part),
                    );
                    // The part is uploaded: refill the same full-size buffer.
                    partSize = 0;
                }
                const length = Math.min(
                    PART_SIZE - partSize,
                    bytes.byteLength - offset,
                );
                if (part.length < partSize + length) {
                    const next = new Uint8Array(
                        Math.min(
                            PART_SIZE,
                            Math.max(part.length * 2, partSize + length),
                        ),
                    );
                    next.set(part.subarray(0, partSize));
                    part = next;
                }
                part.set(bytes.subarray(offset, offset + length), partSize);
                partSize += length;
                offset += length;
            }
        }

        if (size === 0)
            throw multipartUploadError(
                400,
                destination
                    ? "Refusing to store empty generated media"
                    : "Empty file",
            );
        if (!upload) return { size, bytes: part.subarray(0, partSize) };

        // A multipart upload starts only when more bytes follow a full part.
        uploadedParts.push(
            await upload.uploadPart(
                uploadedParts.length + 1,
                part.subarray(0, partSize),
            ),
        );
        await upload.complete(uploadedParts);
        return { size, temporaryKey: key };
    } catch (error) {
        if (upload) await upload.abort().catch(() => {});
        if (!destination) await bucket.delete(key).catch(() => {});
        throw error;
    }
}
