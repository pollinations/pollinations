import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import Busboy from "busboy";

const PART_SIZE = 8 * 1024 * 1024;
const INITIAL_BUFFER_SIZE = 64 * 1024;

type UploadBody =
    | { bytes: Uint8Array<ArrayBuffer>; temporaryKey?: never }
    | { temporaryKey: string; bytes?: never };

export type StagedFile = UploadBody & {
    size: number;
    sha256: string;
    /** The first bytes, to recognise an untyped file. */
    head: Uint8Array;
};

export type StagedMultipartUpload = StagedFile & {
    contentType: string;
    fileName: string;
    requestedId?: string;
    rawTags: string[];
};

export function multipartUploadError(status: 400 | 413, message: string) {
    return Object.assign(new Error(message), { status });
}

/** A response body's chunks; stopping early or failing cancels the stream. */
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

/**
 * Streams one file into R2 in 8 MiB parts, hashing it on the way. A
 * `destination` writes generated media straight to its own key.
 */
export async function stageFile(
    file: AsyncIterable<Uint8Array>,
    bucket: R2Bucket,
    maxSize: number,
    destination?: { key: string; options: R2PutOptions },
): Promise<StagedFile> {
    let part = new Uint8Array(INITIAL_BUFFER_SIZE);
    let partSize = 0;
    let size = 0;
    let upload: R2MultipartUpload | undefined;
    const uploadedParts: R2UploadedPart[] = [];
    const key = destination?.key ?? `pending/${crypto.randomUUID()}`;
    const hash = createHash("sha256");
    let head = new Uint8Array();

    try {
        for await (const bytes of file) {
            size += bytes.byteLength;
            if (size > maxSize) {
                throw multipartUploadError(
                    413,
                    `File too large. Max size: ${maxSize / 1024 / 1024}MB`,
                );
            }
            hash.update(bytes);

            let offset = 0;
            while (offset < bytes.byteLength) {
                if (partSize === PART_SIZE) {
                    if (!upload) {
                        head = part.slice(0, 32);
                        upload = await bucket.createMultipartUpload(
                            key,
                            destination?.options,
                        );
                    }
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
        const sha256 = hash.digest("hex");
        if (!upload) {
            const bytes = part.slice(0, partSize);
            return { size, sha256, head: bytes.subarray(0, 32), bytes };
        }

        if (partSize > 0) {
            uploadedParts.push(
                await upload.uploadPart(
                    uploadedParts.length + 1,
                    part.subarray(0, partSize),
                ),
            );
        }
        await upload.complete(uploadedParts);
        return { size, sha256, head, temporaryKey: key };
    } catch (error) {
        if (upload) await upload.abort().catch(() => {});
        if (!destination) await bucket.delete(key).catch(() => {});
        throw error;
    }
}

export type MultipartPart<File> =
    | { kind: "field"; name: string; value: string }
    | { kind: "file"; file: File };

/**
 * Streams a multipart body through busboy and returns its parts in order.
 * `onFile` must consume or resume the file stream, and runs for one file at
 * a time; its result stands in for the file, and `undefined` leaves the
 * part out. If the form fails, `discard` receives each result produced.
 */
export async function readMultipart<File>(
    body: ReadableStream<Uint8Array> | null,
    contentType: string,
    limits: {
        fieldSize: number;
        fields: number;
        files: number;
        /** Text of all fields together, e.g. to fit an RPC result. */
        fieldsSize?: number;
    },
    onFile: (
        field: string,
        file: Readable,
        info: { filename: string; mimeType: string },
    ) => Promise<File | undefined>,
    discard: (file: File) => Promise<unknown> = async () => {},
): Promise<MultipartPart<File>[]> {
    if (!body) throw multipartUploadError(400, "Missing multipart body");

    let parser: ReturnType<typeof Busboy>;
    try {
        parser = Busboy({
            headers: { "content-type": contentType },
            // Browsers and curl send filename parameters as raw UTF-8 (RFC
            // 7578). Busboy defaults to latin1 here, which turns every
            // non-ASCII name into mojibake that the download header then
            // re-encodes a second time.
            defParamCharset: "utf8",
            limits: {
                ...limits,
                parts: limits.fields + limits.files,
                headerPairs: 50,
            },
        });
    } catch {
        await body.cancel().catch(() => {});
        throw multipartUploadError(400, "Invalid multipart body");
    }
    const invalidBody = () =>
        multipartUploadError(400, "Invalid multipart body");
    const parts: (MultipartPart<File> | undefined)[] = [];
    // One file at a time: busboy waits while a file is stored, so at most
    // one staging buffer is in memory.
    let files = Promise.resolve();
    let failure: unknown;
    // A failure answers at once: a paused sender would otherwise hold the
    // response until its next bytes reach the destroyed parser.
    let stop: (error: unknown) => void = () => {};
    const stopped = new Promise<never>((_, reject) => {
        stop = reject;
    });
    stopped.catch(() => {});
    const fail = (error: unknown) => {
        failure ??= error;
        parser.destroy(error as Error);
        stop(error);
    };

    // Busboy drops a part without a form-data disposition silently; counting
    // the delimiters ourselves notices it, so no input goes missing.
    let partsSeen = 0;
    let fieldsSize = 0;
    // RFC 7578 requires a name on every part; without one, an input is lost.
    const unnamed = () =>
        multipartUploadError(400, "Multipart part has no field name");
    parser.on("field", (name, value, info) => {
        partsSeen++;
        if (!name) {
            fail(unnamed());
            return;
        }
        if (info.nameTruncated || info.valueTruncated) {
            fail(multipartUploadError(400, "Multipart field is too large"));
            return;
        }
        // An unsupported charset leaves busboy no text to return.
        if (typeof value !== "string") {
            fail(
                multipartUploadError(
                    400,
                    "Unsupported multipart field charset",
                ),
            );
            return;
        }
        // As RPC serializes text: a byte a character, two for every
        // character once one is outside Latin-1.
        fieldsSize += /[\u0100-\uffff]/.test(value)
            ? value.length * 2
            : value.length;
        if (fieldsSize > (limits.fieldsSize ?? Number.POSITIVE_INFINITY)) {
            fail(multipartUploadError(413, "Multipart fields are too large"));
            return;
        }
        parts.push({ kind: "field", name, value });
    });
    parser.on("file", (field, file, info) => {
        partsSeen++;
        if (!field) {
            file.resume();
            fail(unnamed());
            return;
        }
        const index = parts.push(undefined) - 1;
        let started = false;
        let streamError: unknown;
        file.on("error", (error) => {
            streamError = error;
            // A queued file can break before its turn, e.g. a cut-off form.
            if (!started) fail(invalidBody());
        });
        files = files.then(async () => {
            // Files after a failure are drained, never stored.
            if (failure) {
                file.resume();
                return;
            }
            started = true;
            try {
                const result = await onFile(field, file, info);
                if (result !== undefined)
                    parts[index] = { kind: "file", file: result };
            } catch (error) {
                file.resume();
                // The file's own stream error is a broken body; anything
                // else, such as a storage failure, stays as it is.
                fail(error === streamError ? invalidBody() : error);
            }
        });
    });
    for (const event of ["fieldsLimit", "filesLimit", "partsLimit"]) {
        parser.on(event, () => {
            fail(
                multipartUploadError(400, "Too many multipart fields or files"),
            );
        });
    }

    const delimiter = Buffer.from(`\r\n--${boundaryOf(contentType)}`);
    let delimiters = 0;
    // Busboy reads the first delimiter as if a line break preceded it.
    let carry = Buffer.from("\r\n");
    async function* counted() {
        for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
            const data = Buffer.concat([carry, chunk]);
            for (
                let at = data.indexOf(delimiter);
                at >= 0;
                at = data.indexOf(delimiter, at + delimiter.length)
            )
                delimiters++;
            // Too short to hold a whole delimiter, so none is counted twice.
            carry = Buffer.from(data.subarray(-(delimiter.length - 1)));
            yield chunk;
        }
    }

    try {
        // Readable.fromWeb leaves a rejected read behind when the parser is
        // destroyed mid-write; Readable.from does not. (Gen type-checks this
        // file with DOM streams, which are not typed as async iterables.)
        const piped = pipeline(
            Readable.from(counted(), { objectMode: false }),
            parser,
        );
        piped.catch(() => {});
        await Promise.race([piped, stopped]);
        await files;
        if (failure) throw failure;
        // Every delimiter but the closing one starts a part.
        if (delimiters - 1 !== partsSeen) throw invalidBody();
        return parts.filter((part) => part !== undefined);
    } catch (error) {
        await files;
        await Promise.all(
            parts.map(
                (part) =>
                    part?.kind === "file" && discard(part.file).catch(() => {}),
            ),
        );
        // A refused part or a failed store explains the failure better than
        // the parser's error.
        const thrown =
            failure ??
            (error instanceof Error && "status" in error
                ? error
                : invalidBody());
        // The model read before the failure, to which Gen attributes it.
        const model = parts.find(
            (part) => part?.kind === "field" && part.name === "model",
        );
        if (model?.kind === "field" && thrown instanceof Error)
            Object.assign(thrown, { model: model.value });
        throw thrown;
    }
}

function boundaryOf(contentType: string): string {
    const match = /;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
    return match?.[1] ?? match?.[2] ?? "";
}

/** Parse the same one-request FormData API without retaining the file in memory. */
export async function stageMultipartUpload(
    request: Request,
    bucket: R2Bucket,
    maxSize: number,
): Promise<StagedMultipartUpload> {
    const noFile = () =>
        multipartUploadError(
            400,
            "No file provided. Use 'file' field in form-data.",
        );
    if (!request.body) throw noFile();
    let fileSeen = false;
    const parts = await readMultipart(
        request.body,
        request.headers.get("content-type") || "",
        { fieldSize: 8192, fields: 20, files: 2 },
        async (field, file, info) => {
            if (field !== "file") {
                file.resume();
                return;
            }
            if (fileSeen)
                throw multipartUploadError(400, "Only one file is supported");
            fileSeen = true;
            return {
                ...(await stageFile(file, bucket, maxSize)),
                contentType: info.mimeType,
                fileName: info.filename,
            };
        },
        (staged) =>
            staged.temporaryKey
                ? bucket.delete(staged.temporaryKey)
                : Promise.resolve(),
    );
    const fields = parts.filter((part) => part.kind === "field");
    const file = parts.find((part) => part.kind === "file")?.file;
    if (!file) throw noFile();
    return {
        ...file,
        requestedId: fields.find(({ name }) => name === "id")?.value,
        rawTags: fields
            .filter(({ name }) => name === "tags")
            .map(({ value }) => value),
    };
}

export async function putStagedMultipartUpload(
    bucket: R2Bucket,
    id: string,
    upload: StagedFile,
    options: R2PutOptions,
): Promise<R2Object | null> {
    if (!upload.temporaryKey) {
        if (!upload.bytes) throw new Error("Missing staged upload bytes");
        return bucket.put(id, upload.bytes, options);
    }
    const stagedObject = await bucket.get(upload.temporaryKey);
    if (!stagedObject) throw new Error("Staged media upload disappeared");
    const stream = new FixedLengthStream(upload.size);
    const pipe = stagedObject.body.pipeTo(stream.writable);
    const [stored] = await Promise.all([
        bucket.put(id, stream.readable, options),
        pipe,
    ]);
    return stored;
}
