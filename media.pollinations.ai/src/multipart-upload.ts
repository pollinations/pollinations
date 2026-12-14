import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import Busboy from "busboy";

import {
    multipartUploadError,
    stageFile,
    type UploadBody,
} from "./upload-parts.ts";

export type StagedMultipartUpload = UploadBody & {
    size: number;
    contentType: string;
    fileName: string;
    requestedId?: string;
    rawTags: string[];
};

/** Parse the same one-request FormData API without retaining the file in memory. */
export async function stageMultipartUpload(
    request: Request,
    bucket: R2Bucket,
    maxSize: number,
): Promise<StagedMultipartUpload> {
    if (!request.body)
        throw multipartUploadError(
            400,
            "No file provided. Use 'file' field in form-data.",
        );

    let parser: ReturnType<typeof Busboy>;
    try {
        parser = Busboy({
            headers: {
                "content-type": request.headers.get("content-type") || "",
            },
            // Browsers and curl send filename parameters as raw UTF-8 (RFC
            // 7578). Busboy defaults to latin1 here, which turns every
            // non-ASCII name into mojibake that the download header then
            // re-encodes a second time.
            defParamCharset: "utf8",
            limits: {
                fieldSize: 8192,
                fields: 20,
                files: 2,
                parts: 22,
                fileSize: maxSize + 1,
                headerPairs: 50,
            },
        });
    } catch {
        throw multipartUploadError(400, "Invalid multipart body");
    }
    let requestedId: string | undefined;
    const rawTags: string[] = [];
    let fileSeen = false;
    let fileResult: StagedMultipartUpload | undefined;
    let fileError: unknown;
    let fileTask: Promise<void> | undefined;

    parser.on("field", (name, value, info) => {
        if (info.nameTruncated || info.valueTruncated) {
            parser.destroy(
                multipartUploadError(400, "Multipart field is too large"),
            );
            return;
        }
        if (name === "id" && requestedId === undefined) requestedId = value;
        if (name === "tags") rawTags.push(value);
    });
    parser.on("file", (name, file, info) => {
        if (name !== "file") {
            file.resume();
            return;
        }
        if (fileSeen) {
            file.resume();
            parser.destroy(
                multipartUploadError(400, "Only one file is supported"),
            );
            return;
        }
        fileSeen = true;
        fileTask = stageFile(file, bucket, maxSize)
            .then((staged) => {
                fileResult = {
                    ...staged,
                    contentType: info.mimeType,
                    fileName: info.filename,
                    rawTags,
                };
            })
            .catch((error) => {
                fileError = error;
                parser.destroy(error);
            });
    });
    for (const event of ["fieldsLimit", "filesLimit", "partsLimit"]) {
        parser.on(event, () => {
            parser.destroy(
                multipartUploadError(400, "Too many multipart fields or files"),
            );
        });
    }

    try {
        await pipeline(
            Readable.fromWeb(
                request.body as unknown as Parameters<
                    typeof Readable.fromWeb
                >[0],
            ),
            parser,
        );
        await fileTask;
        if (fileError) throw fileError;
        if (!fileResult) {
            throw multipartUploadError(
                400,
                "No file provided. Use 'file' field in form-data.",
            );
        }
        return { ...fileResult, requestedId };
    } catch (error) {
        await fileTask;
        if (fileResult?.temporaryKey) {
            await bucket.delete(fileResult.temporaryKey).catch(() => {});
        }
        if (
            fileError &&
            !(
                error instanceof Error &&
                error.message === "Unexpected end of form"
            )
        ) {
            throw fileError;
        }
        if (error instanceof Error && "status" in error) throw error;
        throw multipartUploadError(400, "Invalid multipart body");
    }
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
