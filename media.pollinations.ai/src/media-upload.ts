import { WorkerEntrypoint } from "cloudflare:workers";
import { type D1Env, rpcCaller, withD1Calls } from "@shared/d1-calls.ts";
import {
    DELETABLE_CACHE_CONTROL,
    IMMUTABLE_CACHE_CONTROL,
} from "@shared/http/cache-control.ts";
import { detectImageMimeType } from "@shared/image-mime.ts";
import {
    DEFAULT_R2_TTL_REFRESH_AGE_MS,
    matchR2UploadTime,
    putGenerationResult,
    R2_LIFECYCLE_TTL_MS,
} from "@shared/r2-storage.ts";
import { storedInputId } from "@shared/stored-input.ts";
import {
    deferUploadRecord,
    dropUploadMarker,
    recordUpload,
} from "./catalog-maintenance.ts";
import { rewriteJsonDataUrls } from "./json-inputs.ts";
import {
    multipartUploadError,
    putStagedMultipartUpload,
    readChunks,
    readMultipart,
    stageFile,
} from "./multipart-upload.ts";

const DEFAULT_MAX_SIZE = 100 * 1024 * 1024;

// R2 rejects a put with more than 8,192 bytes of object metadata, so every
// upload path stores at most 253 characters of the filename. Counting code
// points keeps an emoji at the cut whole; 506 UTF-16 units always hold 253
// of them, so a huge name is never split into a huge array.
export function storedFileName(fileName: string | undefined): string {
    return Array.from((fileName ?? "").slice(0, 506))
        .slice(0, 253)
        .join("");
}

export function mediaUrl(
    id: string,
    origin = "https://media.pollinations.ai",
): string {
    return `${origin}/${id}`;
}

/** When this stored version expires, unless a read or Extend renews it. */
export function mediaExpiresAt(object: R2Object): string {
    return new Date(
        object.uploaded.getTime() + R2_LIFECYCLE_TTL_MS,
    ).toISOString();
}

type MediaStorageEnv = {
    MEDIA_ORIGIN?: string;
    MEDIA_BUCKET: R2Bucket;
    MAX_FILE_SIZE: string;
    UPLOAD_RATE_LIMITER?: RateLimit;
};

export type UnlistedMediaUpload = {
    id?: string;
    contentType: string;
    fileName?: string;
    size: number;
    uploadedBy?: string;
    keyType?: string;
    keyId?: string;
    userId?: string;
    /** The connected app whose key made the request, for library access. */
    appKeyId?: string | null;
    /** Defaults to immutable: only an owner's upload can be deleted. */
    cacheControl?: string;
};

export type StoredInput = { url: string; sha256: string; contentType: string };

export type IngestedPart =
    | { kind: "field"; name: string; value: string }
    | ({ kind: "file"; field: string } & StoredInput);

type IngestError = {
    error: { status: 400 | 413 | 429; message: string; model?: string };
};

/**
 * The per-account cap of /upload, so uploads sent through Gen count toward
 * it too. Checked before the body is read.
 */
async function uploadLimited(
    env: MediaStorageEnv,
    userId: string,
    body: ReadableStream | null,
): Promise<IngestError | undefined> {
    if (
        !env.UPLOAD_RATE_LIMITER ||
        (await env.UPLOAD_RATE_LIMITER.limit({ key: userId })).success
    )
        return;
    // A body that already failed cannot turn the 429 into a 500.
    await body?.cancel().catch(() => {});
    return {
        error: { status: 429, message: "Too many requests. Please slow down." },
    };
}

/** A refused request part becomes its status; any other error propagates. */
function ingestError(error: unknown): IngestError {
    if (!(error instanceof Error && "status" in error)) throw error;
    // Gen attributes the refusal to the requested model.
    const { model } = error as { model?: string };
    return {
        error: {
            status: error.status as 400 | 413,
            message: error.message,
            ...(model && { model }),
        },
    };
}

// JSON edit fields other than images: a 32,000-character prompt with room.
const MAX_JSON_TEXT = 1024 * 1024;

const INPUT_FIELDS = 50;
// Room for a 32,000-character prompt in any script, and for an image sent
// as a data URI string, as before uploads were stored.
const inputFieldSize = (maxFileSize: number) =>
    Math.max(128 * 1024, Math.ceil(maxFileSize / 3) * 4 + 1024);
// The parts return to Gen over RPC, which carries at most 32 MiB.
const INPUT_FIELDS_SIZE = 30 * 1024 * 1024;
const HOUR_MS = 60 * 60 * 1000;

export type UnlistedMediaUploadResult = {
    id: string;
    url: string;
    contentType: string;
    size: number;
    expiresAt: string;
};

const FILENAME_EXT_PARAM = /(?:^|;)\s*filename\*\s*=\s*UTF-8''([^;\s]+)/i;

/** RFC 8187 ext-value: encodeURIComponent leaves its delimiters and attr-char gaps. */
const encodeExtValue = (value: string) =>
    encodeURIComponent(value).replace(
        /['()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
    );

/**
 * Original filename of a raw upload. Header values cannot carry CJK or emoji
 * as-is, so clients send the UTF-8 name as an RFC 8187 `filename*` parameter
 * of `Content-Disposition`. Plain `X-File-Name` stays the fallback.
 */
export function rawUploadFileName(headers: Headers): string | undefined {
    const encoded = headers
        .get("content-disposition")
        ?.match(FILENAME_EXT_PARAM)?.[1];
    if (encoded) {
        try {
            return decodeURIComponent(encoded);
        } catch {
            // Malformed percent-encoding: use X-File-Name instead.
        }
    }
    return headers.get("x-file-name") ?? undefined;
}

export async function uploadUnlistedMedia(
    env: MediaStorageEnv,
    body: ReadableStream<Uint8Array>,
    input: UnlistedMediaUpload,
    storedAt = new Date().toISOString(),
    // A caller that records the upload first needs its ID in advance.
    newId = crypto.randomUUID(),
): Promise<UnlistedMediaUploadResult> {
    const maxSize = parseInt(env.MAX_FILE_SIZE, 10) || DEFAULT_MAX_SIZE;
    if (!Number.isSafeInteger(input.size) || input.size <= 0) {
        throw new Error("Media size must be a positive integer");
    }
    if (input.size > maxSize) {
        throw new Error(`Media exceeds ${maxSize} bytes`);
    }

    if (input.id !== undefined && !/^[a-f0-9]{64}$/.test(input.id)) {
        throw new Error("Invalid media ID");
    }
    const id = input.id ?? newId;
    const contentType = input.contentType || "application/octet-stream";
    const existing = input.id ? await env.MEDIA_BUCKET.head(id) : null;
    if (existing) {
        // Not rewritten, so it keeps the expiry it already had.
        return {
            id,
            url: mediaUrl(id, env.MEDIA_ORIGIN),
            contentType,
            size: input.size,
            expiresAt: mediaExpiresAt(existing),
        };
    }
    let stored: R2Object;
    const upload = new FixedLengthStream(input.size);
    const pipe = body.pipeTo(upload.writable);
    try {
        [stored] = await Promise.all([
            env.MEDIA_BUCKET.put(id, upload.readable, {
                httpMetadata: {
                    contentType,
                    cacheControl: input.cacheControl ?? IMMUTABLE_CACHE_CONTROL,
                },
                customMetadata: {
                    uploadedAt: storedAt,
                    originalName: storedFileName(input.fileName),
                    uploadedBy: input.uploadedBy || "pollinations-service",
                    keyType: input.keyType || "service",
                    keyId: input.keyId ?? "",
                    userId: input.userId ?? "",
                },
            }),
            pipe,
        ]);
    } catch (error) {
        throw new Error(
            `R2 upload failed: ${error instanceof Error ? error.message : "Unknown error"}`,
        );
    }

    return {
        id,
        url: mediaUrl(id, env.MEDIA_ORIGIN),
        contentType,
        size: input.size,
        expiresAt: mediaExpiresAt(stored),
    };
}

// media.pollinations.ai is same-site with the rest of pollinations.ai, so a
// file must never run script there. Only images, audio and video open in the
// browser; SVG and other XML, HTML and everything else download. Browsers
// read "image/png,text/html" as its last type, so lists never open inline.
function inlineMediaType(contentType: string): string | undefined {
    const essence = contentType.split(";")[0].trim().toLowerCase();
    if (contentType.includes(",") || essence.endsWith("xml")) return undefined;
    return /^(image|audio|video)\//.exec(essence)?.[1];
}

/** The same file response is served to browsers and to the generation cache. */
export async function readMedia(
    env: MediaStorageEnv,
    id: string,
    ctx: Pick<ExecutionContext, "waitUntil">,
    method = "GET",
    rangeHeader?: string,
    download = false,
): Promise<Response | null> {
    // Only public file IDs are addressable. Slash-separated keys are internal storage.
    if (id.includes("/")) return null;
    const isHead = method === "HEAD";
    // Inputs live only for their request (r2-lifecycle.json): lifecycle
    // deletion can lag, so a read must never renew one.
    const renew = !download && !id.startsWith("i_");

    // Range requests need the full size before fetching bytes, so read the
    // metadata first and ask R2 for only the wanted slice. Plain GETs keep
    // one foreground read (Sunburst PNGs add a three-byte read; aged hits may
    // refresh in the background).
    if (method === "GET" && rangeHeader) {
        const meta = await env.MEDIA_BUCKET.head(id);
        if (!meta) return null;
        const headers = await mediaHeaders(env, meta, id, download);
        const range = requestedByteRange(rangeHeader, meta.size);
        if (range === "unsatisfiable") {
            headers.set("Content-Range", `bytes */${meta.size}`);
            headers.set("Content-Length", "0");
            return new Response(null, { status: 416, headers });
        }
        if (range) {
            headers.set(
                "Content-Range",
                `bytes ${range.offset}-${range.offset + range.length - 1}/${meta.size}`,
            );
            headers.set("Content-Length", range.length.toString());
            const ranged = await env.MEDIA_BUCKET.get(id, {
                range: { offset: range.offset, length: range.length },
            });
            if (!ranged) return null;
            // Refresh retention when playback starts, not on every seek.
            if (
                renew &&
                range.offset === 0 &&
                Date.now() - meta.uploaded.getTime() >=
                    DEFAULT_R2_TTL_REFRESH_AGE_MS
            ) {
                ctx.waitUntil(
                    refreshAgedMedia(env, id).catch((error) =>
                        console.error("Media TTL refresh failed", error),
                    ),
                );
            }
            return new Response(ranged.body, { status: 206, headers });
        }
    }

    const object = await (isHead
        ? env.MEDIA_BUCKET.head(id)
        : env.MEDIA_BUCKET.get(id));
    if (!object) return null;

    const headers = await mediaHeaders(env, object, id, download);
    if (!("body" in object)) {
        headers.set("Content-Length", object.size.toString());
        return new Response(null, { headers });
    }
    const stored = object as R2ObjectBody;
    if (
        renew &&
        Date.now() - stored.uploaded.getTime() >= DEFAULT_R2_TTL_REFRESH_AGE_MS
    ) {
        ctx.waitUntil(
            refreshAgedMedia(env, id).catch((error) =>
                console.error("Media TTL refresh failed", error),
            ),
        );
    }
    return new Response(stored.body, { headers });
}

/**
 * One byte range from a Range header. "unsatisfiable" is a well-formed range
 * that starts past the end; undefined means the header belongs to a case the
 * RFC allows ignoring (absent, malformed, or several ranges).
 */
function requestedByteRange(
    header: string | undefined,
    size: number,
): { offset: number; length: number } | "unsatisfiable" | undefined {
    const match = header?.trim().match(/^bytes=(\d*)-(\d*)$/i);
    if (!match) return undefined;
    const [, startText, endText] = match;
    if (startText === "" && endText === "") return undefined;

    if (startText === "") {
        const suffix = Number(endText);
        if (!Number.isSafeInteger(suffix)) return undefined;
        if (suffix === 0 || size === 0) return "unsatisfiable";
        const length = Math.min(suffix, size);
        return { offset: size - length, length };
    }

    const start = Number(startText);
    if (!Number.isSafeInteger(start)) return undefined;
    if (start >= size) return "unsatisfiable";
    if (endText === "") return { offset: start, length: size - start };

    const end = Number(endText);
    if (!Number.isSafeInteger(end) || end < start) return undefined;
    return { offset: start, length: Math.min(end, size - 1) - start + 1 };
}

export async function storedMediaContentType(
    bucket: R2Bucket,
    object: R2Object,
): Promise<string> {
    const contentType =
        object.httpMetadata?.contentType || "application/octet-stream";
    if (
        contentType === "image/png" &&
        object.customMetadata?.keyType === "generation" &&
        object.customMetadata["header_x-model-used"] ===
            "openai/gpt-image-2.6-sunburst:fal"
    ) {
        // Older Sunburst fallback entries kept the upstream PNG label after
        // Gen converted the bytes to JPEG. Genuine cached PNGs share that label.
        const prefix = await bucket.get(object.key, {
            range: { offset: 0, length: 3 },
            onlyIf: { etagMatches: object.etag },
        });
        if (
            prefix &&
            "body" in prefix &&
            detectImageMimeType(new Uint8Array(await prefix.arrayBuffer())) ===
                "image/jpeg"
        ) {
            return "image/jpeg";
        }
    }
    return contentType;
}

// Owned uploads stored before owners could delete them kept the one-year
// header, and read renewal copies it forward, so serve them like new ones.
export function servedCacheControl(object: R2Object): string {
    const stored = object.httpMetadata?.cacheControl || IMMUTABLE_CACHE_CONTROL;
    return stored === IMMUTABLE_CACHE_CONTROL && object.customMetadata?.userId
        ? DELETABLE_CACHE_CONTROL
        : stored;
}

async function mediaHeaders(
    env: MediaStorageEnv,
    object: R2Object,
    id: string,
    download: boolean,
): Promise<Headers> {
    const contentType = await storedMediaContentType(env.MEDIA_BUCKET, object);
    const mediaType = inlineMediaType(contentType);
    const disposition = mediaType ? "inline" : "attachment";
    const originalName = object.customMetadata?.originalName;
    const headers = new Headers({
        "Content-Type": contentType,
        "Cache-Control": servedCacheControl(object),
        "Accept-Ranges": "bytes",
        "X-Content-Id": id,
        "X-Content-Size": object.size.toString(),
        Link: `<${mediaUrl(id, env.MEDIA_ORIGIN)}>; rel="enclosure"`,
        "Content-Disposition": originalName
            ? `${disposition}; filename*=UTF-8''${encodeExtValue(originalName)}`
            : disposition,
    });
    // Generated files replay the headers gen chose for them. Only the trusted
    // put() and putStream() below write header_* metadata; uploads never do.
    for (const [key, value] of Object.entries(object.customMetadata ?? {})) {
        if (key.startsWith("header_")) headers.set(key.slice(7), value);
    }
    if (
        object.httpMetadata?.contentType === "image/png" &&
        contentType === "image/jpeg"
    ) {
        const filename = headers.get("Content-Disposition");
        if (filename) {
            headers.set(
                "Content-Disposition",
                filename.replace(/\.png"$/, '.jpeg"'),
            );
        }
    }
    if (
        object.customMetadata?.keyType === "generation" &&
        object.customMetadata.uploadedAt
    ) {
        headers.set("X-Media-Stored-At", object.customMetadata.uploadedAt);
    }
    if (download) {
        const disposition = headers.get("Content-Disposition") || "inline";
        headers.set(
            "Content-Disposition",
            disposition.replace(/^[^;]*/, "attachment"),
        );
    }
    // Set last: no stored header may let a file run script.
    headers.set("X-Content-Type-Options", "nosniff");
    // The browser's built-in player loads the file again as a media source.
    const sandbox = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
    headers.set(
        "Content-Security-Policy",
        !download && (mediaType === "audio" || mediaType === "video")
            ? `${sandbox}; media-src 'self'`
            : sandbox,
    );
    return headers;
}

/** Rewrite an aged object from a full read so its lifecycle age resets. */
async function refreshAgedMedia(
    env: MediaStorageEnv,
    id: string,
): Promise<void> {
    const object = await env.MEDIA_BUCKET.get(id);
    if (!object) return;
    const upload = new FixedLengthStream(object.size);
    await Promise.all([
        env.MEDIA_BUCKET.put(id, upload.readable, {
            httpMetadata: object.httpMetadata,
            customMetadata: object.customMetadata,
            storageClass: object.storageClass,
            // A concurrent delete or replacement must win, or the refresh
            // would resurrect an object no API can delete any more.
            onlyIf: matchR2UploadTime(object),
        }),
        object.body.pipeTo(upload.writable),
    ]);
}

/**
 * Writes a request's input file unless a copy from the last hour exists.
 * Each write restarts the 2-day lifecycle of the `i_` prefix, so a kept copy
 * has at least 47 hours left. Inputs stay out of the library.
 */
async function storeInput(
    env: MediaStorageEnv,
    id: string,
    contentType: string,
    write: (options: R2PutOptions) => Promise<unknown>,
): Promise<string> {
    if (!/^i_[a-f0-9]{64}$/.test(id)) throw new Error("Invalid input ID");
    const recent = new Date(Date.now() - HOUR_MS);
    try {
        await write({
            httpMetadata: { contentType, cacheControl: "no-store" },
            onlyIf: { uploadedBefore: recent },
        });
    } catch (error) {
        // R2 takes one write a second per key: a simultaneous identical
        // upload can fail while the other one stores the file.
        await scheduler.wait(1000);
        const stored = await env.MEDIA_BUCKET.head(id);
        if (!stored || stored.uploaded < recent) throw error;
    }
    return mediaUrl(id, env.MEDIA_ORIGIN);
}

function generationMediaOptions(id: string, headers: Headers) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid generation ID");
    const customMetadata: Record<string, string> = {
        uploadedAt: new Date().toISOString(),
        keyType: "generation",
    };
    for (const [name, value] of headers) {
        if (name !== "content-type") customMetadata[`header_${name}`] = value;
    }
    return {
        httpMetadata: {
            contentType:
                headers.get("content-type") || "application/octet-stream",
            cacheControl: IMMUTABLE_CACHE_CONTROL,
        },
        customMetadata,
    };
}

/** Stages one input file while hashing it, then stores it under its `i_` id. */
async function ingestInput(
    env: MediaStorageEnv,
    idKey: string,
    file: AsyncIterable<Uint8Array>,
    maxFileSize: number,
    declaredType: string,
): Promise<StoredInput> {
    const bucket = env.MEDIA_BUCKET;
    const staged = await stageFile(file, bucket, maxFileSize);
    // Untyped parts reach busboy as text/plain (RFC 7578) or octet-stream;
    // an image says what it is in its first bytes.
    const contentType = /^(text\/plain|application\/octet-stream)?$/.test(
        declaredType,
    )
        ? (detectImageMimeType(staged.head) ?? "application/octet-stream")
        : declaredType;
    const id = storedInputId(idKey, contentType, staged.sha256);
    try {
        const url = await storeInput(env, id, contentType, (options) =>
            putStagedMultipartUpload(bucket, id, staged, options),
        );
        return { url, sha256: staged.sha256, contentType };
    } finally {
        if (staged.temporaryKey)
            await bucket.delete(staged.temporaryKey).catch(() => {});
    }
}

export class MediaUpload extends WorkerEntrypoint<MediaStorageEnv & D1Env> {
    // THROWAWAY, staging only: stands in for ElevenLabs' upload endpoint.
    // Only Gen's service binding reaches it. Never merge.
    async fetch(request: Request): Promise<Response> {
        const digest = new (
            crypto as unknown as {
                DigestStream: new (
                    name: string,
                ) => WritableStream<Uint8Array> & {
                    digest: Promise<ArrayBuffer>;
                };
            }
        ).DigestStream("SHA-256");
        const writer = digest.getWriter();
        let bytes = 0;
        let head = 0;
        let left = Number(request.headers.get("X-File-Size"));
        const reader = (request.body as ReadableStream<Uint8Array>).getReader();
        while (true) {
            const { done, value: chunk } = await reader.read();
            if (done) break;
            bytes += chunk.byteLength;
            // Hash only the file: skip the headers before it and the end.
            let data = chunk;
            if (head < 4) {
                let i = 0;
                for (; i < chunk.length && head < 4; i++)
                    head = chunk[i] === [13, 10, 13, 10][head] ? head + 1 : 0;
                data = chunk.subarray(i);
            }
            data = data.subarray(0, left);
            left -= data.byteLength;
            await writer.write(data);
        }
        await writer.close();
        const sha256 = [...new Uint8Array(await digest.digest)]
            .map((byte) => byte.toString(16).padStart(2, "0"))
            .join("");
        return Response.json({ bytes, sha256 });
    }

    /**
     * An upload with a `userId` joins that account's library like its own
     * upload. A repair marker written first lets the cron record or delete
     * the file if this call stops between storing and recording it.
     */
    upload(
        body: ReadableStream<Uint8Array>,
        input: UnlistedMediaUpload,
    ): Promise<UnlistedMediaUploadResult> {
        return withD1Calls(
            "media",
            this.env,
            this.ctx,
            rpcCaller("MediaUpload.upload"),
            () => this.recordedUpload(body, input),
        );
    }

    private async recordedUpload(
        body: ReadableStream<Uint8Array>,
        input: UnlistedMediaUpload,
    ): Promise<UnlistedMediaUploadResult> {
        if (!input.userId) return uploadUnlistedMedia(this.env, body, input);
        if (!input.id) throw new Error("An owned upload needs an ID");
        const params = {
            id: input.id,
            ownerUserId: input.userId,
            appKeyId: input.appKeyId ?? null,
            contentType: input.contentType || "application/octet-stream",
            name: storedFileName(input.fileName),
            size: input.size,
            storedAt: new Date().toISOString(),
            tags: [],
        };
        const marker = await deferUploadRecord(this.env, {
            ...params,
            beforeStore: true,
        });
        const result = await uploadUnlistedMedia(
            this.env,
            body,
            { ...input, cacheControl: DELETABLE_CACHE_CONTROL },
            params.storedAt,
        );
        // A file stored earlier keeps its own version; recording it again
        // changes nothing.
        const storedAt = (await this.env.MEDIA_BUCKET.head(result.id))
            ?.customMetadata?.uploadedAt;
        if (storedAt) await recordUpload(this.env, { ...params, storedAt });
        await dropUploadMarker(this.env, marker);
        return result;
    }

    /**
     * Stores each file of a multipart generation request as it streams in,
     * and returns the form in order with files replaced by their URLs.
     * Nothing holds a whole file in memory.
     */
    async ingestMultipart(
        body: ReadableStream<Uint8Array> | null,
        contentType: string,
        idKey: string,
        userId: string,
        limits: { fileFields: string[]; maxFiles: number; maxFileSize: number },
    ): Promise<{ parts: IngestedPart[] } | IngestError> {
        const limited = await uploadLimited(this.env, userId, body);
        if (limited) return limited;
        try {
            const parts = await readMultipart(
                body,
                contentType,
                {
                    fieldSize: inputFieldSize(limits.maxFileSize),
                    fields: INPUT_FIELDS,
                    fieldsSize: INPUT_FIELDS_SIZE,
                    files: limits.maxFiles,
                },
                async (field, file, info) => {
                    if (!limits.fileFields.includes(field))
                        throw multipartUploadError(
                            400,
                            `Field ${field} cannot be a file`,
                        );
                    return {
                        field,
                        ...(await ingestInput(
                            this.env,
                            idKey,
                            file,
                            limits.maxFileSize,
                            info.mimeType,
                        )),
                    };
                },
            );
            return {
                parts: parts.map((part) =>
                    part.kind === "field"
                        ? part
                        : { kind: "file" as const, ...part.file },
                ),
            };
        } catch (error) {
            return ingestError(error);
        }
    }

    /**
     * Stores each base64 data URL in a JSON request's image fields as it
     * streams in, and returns the JSON with each one replaced by its URL.
     * Nothing holds a whole image in memory.
     */
    async ingestJson(
        body: ReadableStream<Uint8Array> | null,
        idKey: string,
        userId: string,
        limits: { keys: string[]; maxFiles: number; maxFileSize: number },
    ): Promise<{ json: string; inputs: StoredInput[] } | IngestError> {
        if (!body)
            return { error: { status: 400, message: "Missing JSON body" } };
        const limited = await uploadLimited(this.env, userId, body);
        if (limited) return limited;
        const inputs: StoredInput[] = [];
        try {
            const json = await rewriteJsonDataUrls(
                body as unknown as AsyncIterable<Uint8Array>,
                { ...limits, maxText: MAX_JSON_TEXT },
                async (contentType, bytes) => {
                    const input = await ingestInput(
                        this.env,
                        idKey,
                        bytes,
                        limits.maxFileSize,
                        contentType,
                    );
                    inputs.push(input);
                    return input.url;
                },
            );
            return { json, inputs };
        } catch (error) {
            return ingestError(error);
        }
    }

    /** Stores a request's inline input, such as media in a large chat body. */
    storeInput(
        id: string,
        body: ReadableStream<Uint8Array>,
        size: number,
        contentType: string,
    ): Promise<string> {
        return storeInput(this.env, id, contentType, async (options) => {
            const upload = new FixedLengthStream(size);
            await Promise.all([
                this.env.MEDIA_BUCKET.put(id, upload.readable, options),
                body.pipeTo(upload.writable),
            ]);
        });
    }

    get(
        id: string,
        rangeHeader?: string,
        method = "GET",
    ): Promise<Response | null> {
        return readMedia(this.env, id, this.ctx, method, rangeHeader);
    }

    /** A shared cache entry can only settle the provider job that wrote it. */
    async getGenerationUsage(
        id: string,
        providerJobId: string,
    ): Promise<Headers | null> {
        const object = await this.env.MEDIA_BUCKET.head(id);
        if (!object || object.customMetadata?.providerJobId !== providerJobId)
            return null;
        return mediaHeaders(this.env, object, id, false);
    }

    async has(id: string): Promise<boolean> {
        return (
            !id.includes("/") && (await this.env.MEDIA_BUCKET.head(id)) !== null
        );
    }

    /**
     * Trusted write of an output Gen already holds in memory. The bytes cross
     * RPC as one value: reading a streamed RPC body here sometimes got the
     * call killed as hung.
     */
    async putBytes(
        id: string,
        bytes: Uint8Array,
        headers: Headers,
        requestId?: string,
    ): Promise<void> {
        const options = generationMediaOptions(id, headers);
        if (!bytes.byteLength)
            throw new Error("Refusing to store empty generated media");
        await putGenerationResult(
            this.env.MEDIA_BUCKET,
            id,
            bytes,
            options,
            "MEDIA_BUCKET",
            requestId,
        );
    }

    /** Trusted write of a provider stream of unknown length; the caller selects headers safe for public replay. */
    async put(
        id: string,
        response: Response,
        requestId?: string,
    ): Promise<void> {
        const options = generationMediaOptions(id, response.headers);
        if (!response.body)
            throw new Error("Refusing to store empty generated media");
        const { bytes } = await stageFile(
            readChunks(response.body),
            this.env.MEDIA_BUCKET,
            Infinity,
            { key: id, options },
        );
        if (!bytes) return;
        await putGenerationResult(
            this.env.MEDIA_BUCKET,
            id,
            bytes,
            options,
            "MEDIA_BUCKET",
            requestId,
        );
    }

    /** Consume a known-length generation exactly once without buffering it. */
    async putStream(
        id: string,
        body: ReadableStream<Uint8Array>,
        length: number,
        headers: Headers,
        providerJobId?: string,
    ): Promise<void> {
        const options = generationMediaOptions(id, headers);
        if (providerJobId) options.customMetadata.providerJobId = providerJobId;
        if (!Number.isSafeInteger(length) || length <= 0) {
            throw new Error("Invalid generated media length");
        }
        options.customMetadata["header_content-length"] = String(length);
        const stream = new FixedLengthStream(length);
        const controller = new AbortController();
        const pipe = body.pipeTo(stream.writable, {
            signal: controller.signal,
        });
        try {
            await Promise.all([
                this.env.MEDIA_BUCKET.put(id, stream.readable, options),
                pipe,
            ]);
        } catch (error) {
            controller.abort();
            await pipe.catch(() => undefined);
            throw error;
        }
    }
}
