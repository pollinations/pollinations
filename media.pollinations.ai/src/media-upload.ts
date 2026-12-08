import { WorkerEntrypoint } from "cloudflare:workers";
import {
    DELETABLE_CACHE_CONTROL,
    IMMUTABLE_CACHE_CONTROL,
} from "@shared/http/cache-control.ts";
import { detectImageMimeType } from "@shared/image-mime.ts";
import {
    DEFAULT_R2_TTL_REFRESH_AGE_MS,
    matchR2UploadTime,
    putGenerationResult,
    refreshR2ObjectTtl,
} from "@shared/r2-storage.ts";
import { readResponseBytes } from "@shared/response-bytes.ts";
import {
    deferUploadRecord,
    dropUploadMarker,
    recordUpload,
} from "./catalog-maintenance.ts";

const DEFAULT_MAX_SIZE = 100 * 1024 * 1024;

/**
 * Cap for a single cached generation artifact written through `put`.
 * The sonilo audio and 3D mesh download legs already use the same 64 MiB
 * ceiling; without it a runaway provider or community endpoint body is
 * buffered whole inside the shared media isolate before R2 ever sees it.
 * Kept unexported: workerd requires every export of an entrypoint module
 * to be a handler, and gen's test harness binds this module as a service.
 */
const MAX_GENERATION_MEDIA_BYTES = 64 * 1024 * 1024;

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

type MediaStorageEnv = {
    MEDIA_ORIGIN?: string;
    MEDIA_BUCKET: R2Bucket;
    MAX_FILE_SIZE: string;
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

export type UnlistedMediaUploadResult = {
    id: string;
    url: string;
    contentType: string;
    size: number;
};

const FILENAME_EXT_PARAM = /(?:^|;)\s*filename\*\s*=\s*UTF-8''([^;\s]+)/i;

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
    if (input.id && (await env.MEDIA_BUCKET.head(id))) {
        return {
            id,
            url: mediaUrl(id, env.MEDIA_ORIGIN),
            contentType,
            size: input.size,
        };
    }
    const upload = new FixedLengthStream(input.size);
    const pipe = body.pipeTo(upload.writable);
    try {
        await Promise.all([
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
    };
}

// media.pollinations.ai is same-site with the rest of pollinations.ai, so a
// file must never run script there. Only images, audio and video open in the
// browser; SVG and other XML, HTML and everything else download. Browsers
// read "image/png,text/html" as its last type, so lists never open inline.
function opensInline(contentType: string): boolean {
    const essence = contentType.split(";")[0].trim().toLowerCase();
    return (
        !contentType.includes(",") &&
        /^(image|audio|video)\//.test(essence) &&
        !essence.endsWith("xml")
    );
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

    // Range requests need the full size before fetching bytes, so read the
    // metadata first and ask R2 for only the wanted slice. Plain GETs keep
    // their single-operation path.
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
                !download &&
                range.offset === 0 &&
                Date.now() - meta.uploaded.getTime() >=
                    DEFAULT_R2_TTL_REFRESH_AGE_MS
            ) {
                ctx.waitUntil(refreshAgedMedia(env, id));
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
    if (download) return new Response(stored.body, { headers });
    const body = refreshR2ObjectTtl(
        env.MEDIA_BUCKET,
        id,
        stored,
        (promise) => ctx.waitUntil(promise),
        (error) => console.error("Media TTL refresh failed", error),
    );
    return new Response(body, { headers });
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
    const disposition = opensInline(contentType) ? "inline" : "attachment";
    const originalName = object.customMetadata?.originalName;
    const headers = new Headers({
        "Content-Type": contentType,
        "Cache-Control": servedCacheControl(object),
        "Accept-Ranges": "bytes",
        "X-Content-Id": id,
        "X-Content-Size": object.size.toString(),
        Link: `<${mediaUrl(id, env.MEDIA_ORIGIN)}>; rel="enclosure"`,
        "Content-Disposition": originalName
            ? `${disposition}; filename*=UTF-8''${encodeURIComponent(originalName)}`
            : disposition,
    });
    // Generated files replay the headers gen chose for them. Only the trusted
    // put() below writes header_* metadata; uploads never do.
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
    headers.set(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'; sandbox",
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

export class MediaUpload extends WorkerEntrypoint<
    MediaStorageEnv & { DB: D1Database }
> {
    /**
     * An upload with a `userId` joins that account's library like its own
     * upload. A repair marker written first lets the cron record or delete
     * the file if this call stops between storing and recording it.
     */
    async upload(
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

    get(
        id: string,
        rangeHeader?: string,
        method = "GET",
    ): Promise<Response | null> {
        return readMedia(this.env, id, this.ctx, method, rangeHeader);
    }

    async has(id: string): Promise<boolean> {
        return (
            !id.includes("/") && (await this.env.MEDIA_BUCKET.head(id)) !== null
        );
    }

    /** Trusted generation write; the caller selects headers safe for public replay. */
    async put(
        id: string,
        response: Response,
        requestId?: string,
    ): Promise<void> {
        const options = generationMediaOptions(id, response.headers);
        // Union with the branch: bound the buffered read at 64 MiB (the
        // sonilo audio and 3D mesh legs already use the same ceiling)
        // instead of the unbounded arrayBuffer() while keeping main's
        // options + putGenerationResult + requestId plumbing.
        const body = await readResponseBytes(
            response,
            MAX_GENERATION_MEDIA_BYTES,
            (total) =>
                new Error(
                    `Refusing to cache generated media over 64 MiB (got ${total} bytes)`,
                ),
        );
        if (!body.byteLength)
            throw new Error("Refusing to store empty generated media");
        await putGenerationResult(
            this.env.MEDIA_BUCKET,
            id,
            body,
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
    ): Promise<void> {
        const options = generationMediaOptions(id, headers);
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
