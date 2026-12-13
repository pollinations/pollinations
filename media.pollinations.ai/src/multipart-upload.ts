import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { bytesToHex } from "@shared/client-ip.ts";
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

/** Streams one file into R2 in 8 MiB parts, hashing it on the way. */
export async function stageFile(
    file: Readable,
    bucket: R2Bucket,
    maxSize: number,
): Promise<StagedFile> {
    let part = new Uint8Array(INITIAL_BUFFER_SIZE);
    let partSize = 0;
    let size = 0;
    let upload: R2MultipartUpload | undefined;
    const uploadedParts: R2UploadedPart[] = [];
    const temporaryKey = `pending/${crypto.randomUUID()}`;
    // Gen type-checks this file with Node's Crypto, which lacks DigestStream.
    const digest = new (
        crypto as unknown as { DigestStream: typeof DigestStream }
    ).DigestStream("SHA-256");
    const hasher = digest.getWriter();
    // A failed upload aborts the hash; nothing reads it then.
    digest.digest.catch(() => {});
    let head = new Uint8Array();

    try {
        for await (const chunk of file) {
            const bytes = chunk as Uint8Array;
            size += bytes.byteLength;
            if (size > maxSize) {
                throw multipartUploadError(
                    413,
                    `File too large. Max size: ${maxSize / 1024 / 1024}MB`,
                );
            }
            await hasher.write(bytes);
            if (head.length < 32) {
                const next = new Uint8Array(
                    Math.min(32, head.length + bytes.byteLength),
                );
                next.set(head);
                next.set(
                    bytes.subarray(0, next.length - head.length),
                    head.length,
                );
                head = next;
            }

            let offset = 0;
            while (offset < bytes.byteLength) {
                if (partSize === PART_SIZE) {
                    upload ??= await bucket.createMultipartUpload(temporaryKey);
                    uploadedParts.push(
                        await upload.uploadPart(uploadedParts.length + 1, part),
                    );
                    part = new Uint8Array(INITIAL_BUFFER_SIZE);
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

        if (size === 0) throw multipartUploadError(400, "Empty file");
        await hasher.close();
        const sha256 = bytesToHex(await digest.digest);
        if (!upload)
            return { size, sha256, head, bytes: part.slice(0, partSize) };

        if (partSize > 0) {
            uploadedParts.push(
                await upload.uploadPart(
                    uploadedParts.length + 1,
                    part.subarray(0, partSize),
                ),
            );
        }
        await upload.complete(uploadedParts);
        return { size, sha256, head, temporaryKey };
    } catch (error) {
        await hasher.abort().catch(() => {});
        if (upload) await upload.abort().catch(() => {});
        await bucket.delete(temporaryKey).catch(() => {});
        throw error;
    }
}

export type MultipartLimits = {
    fieldSize: number;
    fields: number;
    files: number;
};

export type MultipartPart<File> =
    | { kind: "field"; name: string; value: string }
    | { kind: "file"; file: File };

/**
 * Streams a multipart body through busboy and returns its parts in order.
 * `onFile` must consume or resume the file stream, and runs for one file at
 * a time; its result stands in for the file, and `undefined` leaves the
 * part out. If the form fails,
 * `discard` receives each file result already produced.
 */
export async function readMultipart<File>(
    body: ReadableStream<Uint8Array> | null,
    contentType: string,
    limits: MultipartLimits,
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
    const fail = (error: unknown) => {
        failure ??= error;
        parser.destroy(error as Error);
    };

    parser.on("field", (name, value, info) => {
        if (info.nameTruncated || info.valueTruncated) {
            fail(multipartUploadError(400, "Multipart field is too large"));
            return;
        }
        parts.push({ kind: "field", name, value });
    });
    parser.on("file", (field, file, info) => {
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

    try {
        await pipeline(
            Readable.fromWeb(
                body as unknown as Parameters<typeof Readable.fromWeb>[0],
            ),
            parser,
        );
        await files;
        if (failure) throw failure;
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
        if (failure) throw failure;
        if (error instanceof Error && "status" in error) throw error;
        throw invalidBody();
    }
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
    upload: StagedMultipartUpload,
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
