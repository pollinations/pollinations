import { AGENT_RUN_TOKEN_PREFIX } from "@shared/auth/agent-run-token.ts";
import { extractApiKey } from "@shared/auth/api-key.ts";
import { PREPAID_KEY_REFUSAL } from "@shared/auth/api-key-metadata.ts";
import { bytesToHex } from "@shared/client-ip.ts";
import { nameD1Caller, withD1Calls } from "@shared/d1-calls.ts";
import { DELETABLE_CACHE_CONTROL } from "@shared/http/cache-control.ts";
import {
    MEDIA_LIBRARY_PAGE_SIZE,
    MEDIA_TYPES,
    mediaLibraryRateLimited,
} from "@shared/media-library.ts";
import {
    limit as limitRequests,
    rateLimit,
    recordRateLimitRefusal,
} from "@shared/rate-limit.ts";
import {
    invalidSafeTokens,
    parseSafeFeatures,
    SAFETY_HEADER_NAME,
} from "@shared/schemas/safety.ts";
import { mediaResponseHeaders } from "@shared/utils/api-docs.ts";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import {
    describeRoute,
    openAPIRouteHandler,
    resolver,
    validator,
} from "hono-openapi";
import { detectFormat, removeMetadata } from "picscrub";
import { z } from "zod";
import type { CatalogItem, CatalogPage } from "./catalog.ts";
import {
    DEFAULT_LIMIT,
    decodeCursor,
    getDb,
    InvalidCursorError,
    listMedia,
    MAX_LIMIT,
    normalizeTags,
    TagError,
    tagsForItems,
} from "./catalog.ts";
import {
    backfillUploadNames,
    deferUploadRecord,
    dropUploadMarker,
    pruneExpiredUploads,
    purgeDeletedUploads,
    recordUpload,
    retryUploadRecords,
} from "./catalog-maintenance.ts";
import {
    deleteUpload,
    extendLibrary,
    type LibraryEnv,
    listLibrary,
    removeFromLibrary,
} from "./library.ts";
import {
    mediaExpiresAt,
    mediaUrl,
    rawUploadFileName,
    readMedia,
    servedCacheControl,
    storedFileName,
    storedMediaContentType,
    uploadUnlistedMedia,
} from "./media-upload.ts";
import {
    putStagedMultipartUpload,
    type StagedMultipartUpload,
    stageMultipartUpload,
} from "./multipart-upload.ts";

export { MediaLibrary } from "./library.ts";
export { MediaUpload } from "./media-upload.ts";

const DOMAIN = "media.pollinations.ai";
// Enter's key check, reached over the ENTER service binding (the host is not
// used for routing). A public fetch through Gen would leave from the Workers
// egress IP that every Worker shares, so it would count against Gen's per-IP
// limit and a bad-key flood could turn valid uploads into 503s.
const KEY_VERIFY_URL = "https://enter.pollinations.ai/api/account/key";
// Tagged uploads leave galleries on delete, and custom IDs can be reused after
// expiry; neither should remain in downstream caches. Other user uploads can be
// deleted and get a short browser cache.
const UNCACHED_CACHE_CONTROL = "no-store";
const DEFAULT_MAX_SIZE = 104857600; // 100 MB
// JSON base64 uploads are decoded in Worker memory, several copies at once;
// larger files stream as multipart or raw uploads.
const MAX_BUFFERED_SIZE = 25 * 1024 * 1024;
const MAX_PRIVACY_IMAGE_SIZE = 32 * 1024 * 1024;

const IMAGE_SNIFF_BYTES = 32;
const PRIVACY_IMAGE_FORMATS = new Set(["jpeg", "png", "webp", "gif", "heic"]);

function isImage(contentType: string): boolean {
    return contentType.toLowerCase().startsWith("image/");
}

function isUntypedContentType(contentType: string): boolean {
    const essence = contentType.split(";", 1)[0].trim().toLowerCase();
    return (
        essence === "" ||
        essence === "text/plain" ||
        essence === "application/octet-stream"
    );
}

function isPrivacyImageBytes(bytes: Uint8Array | undefined): boolean {
    return (
        bytes !== undefined && PRIVACY_IMAGE_FORMATS.has(detectFormat(bytes))
    );
}

async function peekStreamHead(
    source: ReadableStream<Uint8Array>,
    maxBytes = IMAGE_SNIFF_BYTES,
): Promise<{ head: Uint8Array; stream: ReadableStream<Uint8Array> }> {
    const reader = source.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let done = false;
    try {
        while (total < maxBytes) {
            const result = await reader.read();
            if (result.done) {
                done = true;
                break;
            }
            chunks.push(result.value);
            total += result.value.byteLength;
        }
    } catch (error) {
        await reader.cancel(error).catch(() => {});
        reader.releaseLock();
        throw error;
    }
    const head = new Uint8Array(Math.min(total, maxBytes));
    let offset = 0;
    for (const chunk of chunks) {
        const remaining = head.byteLength - offset;
        if (remaining <= 0) break;
        head.set(chunk.subarray(0, remaining), offset);
        offset += Math.min(chunk.byteLength, remaining);
    }
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) {
                controller.enqueue(chunk);
            }
            if (done) controller.close();
        },
        async pull(controller) {
            const result = await reader.read();
            if (result.done) {
                controller.close();
                return;
            }
            controller.enqueue(result.value);
        },
        cancel(reason) {
            return reader.cancel(reason);
        },
    });
    return { head, stream };
}

async function stripImageMetadata(bytes: Uint8Array): Promise<Uint8Array> {
    // picscrub can report nothing removed while still dropping GPS from a
    // kept EXIF block, so always use its output.
    const { data } = await removeMetadata(bytes, {
        preserveOrientation: true,
        preserveColorProfile: true,
    });
    return data;
}

interface Env extends LibraryEnv {
    MAX_FILE_SIZE: string;
    ENTER: Fetcher;
    REFUSAL_METRICS?: AnalyticsEngineDataset;
    REFUSAL_SERVICE?: string;
    UPLOAD_RATE_LIMITER?: RateLimit;
    LIST_RATE_LIMITER?: RateLimit;
    INVALID_KEY_RATE_LIMITER?: RateLimit;
    ENVIRONMENT?: string;
    D1_CALL_TELEMETRY?: string;
    TINYBIRD_INGEST_URL: string;
    TINYBIRD_INGEST_TOKEN: string;
}

/**
 * Wire shape of `GET /api/account/key`. `signInApp` is the app the key acts
 * for, null for the owner's own keys.
 */
interface KeyVerifyResponse {
    id: string;
    valid: boolean;
    type: string;
    name: string | null;
    userId: string | null;
    signInApp: string | null;
}

interface AuthResult {
    type: string;
    name: string | null;
    keyId: string | null;
    userId: string;
    /** Media scope: an app sees and changes only what it uploaded. */
    appId: string | null;
}

async function verifyApiKey(
    enter: Fetcher,
    apiKey: string,
): Promise<AuthResult | null> {
    const res = await enter
        .fetch(KEY_VERIFY_URL, {
            headers: { Authorization: `Bearer ${apiKey}` },
        })
        .catch(() => undefined);
    // Enter refused to check the key: pass its 429 and wait on, so the client
    // slows down instead of seeing an outage. Thrown before the caller's
    // invalid-key count, which a valid key must never feed.
    if (res?.status === 429) {
        throw new HTTPException(429, {
            res: new Response("Too many requests. Please slow down.", {
                headers: {
                    "Retry-After": res.headers.get("Retry-After") ?? "10",
                },
            }),
        });
    }
    // Only a 4xx means a bad key. A failing or malformed check must not tell
    // the owner of a valid key that it is invalid.
    if (res && res.status >= 400 && res.status < 500) return null;
    const data = res?.ok
        ? await res.json<KeyVerifyResponse>().catch(() => null)
        : null;
    // A valid key without its app scope is a malformed check too: reading it
    // as the owner's would widen an app's access.
    if (
        typeof data?.valid !== "boolean" ||
        (data.valid && data.signInApp === undefined)
    ) {
        throw new HTTPException(503, {
            message: "API key check unavailable. Please retry.",
        });
    }
    if (!data.valid) return null;
    // Media belongs to an account. Enter reports no user for x402 prepaid
    // keys, which share one holding account between all buyers.
    if (!data.userId) {
        throw new HTTPException(403, {
            res: Response.json({ error: PREPAID_KEY_REFUSAL }, { status: 403 }),
        });
    }
    return {
        type: data.type,
        name: data.name ?? null,
        keyId: data.id ?? null,
        userId: data.userId,
        appId: data.signInApp ?? null,
    };
}

const KEY_GUESSING_BLOCK_SECONDS = 60;

/**
 * `verifyApiKey` for a caller's request. Each made-up key costs Enter's D1 a
 * lookup, and Enter never sees who sent it. An address that sent more of them
 * than INVALID_KEY_RATE_LIMITER allows is refused here for a minute, before
 * Enter is asked. A refused key is remembered for that address for a minute
 * too, so repeating it reaches neither Enter nor the count.
 */
async function checkCallerKey(
    c: Context<{ Bindings: Env }>,
    apiKey: string,
): Promise<AuthResult | null> {
    const ip = c.req.header("cf-connecting-ip");
    if (!ip) return verifyApiKey(c.env.ENTER, apiKey);

    const cache = await caches.open("key-guessing");
    const address = `https://${DOMAIN}/__key-guessing/${encodeURIComponent(ip)}`;
    if (await cache.match(address)) {
        recordRateLimitRefusal(c, "INVALID_KEY_RATE_LIMITER");
        c.header("Retry-After", String(KEY_GUESSING_BLOCK_SECONDS));
        throw new HTTPException(429, {
            message:
                "Too many invalid API keys from this address. Retry in a minute.",
        });
    }
    // A key already refused for this address is counted once: a client
    // retrying one stale key must not get its whole address refused.
    const keyHash = bytesToHex(
        new Uint8Array(
            await crypto.subtle.digest(
                "SHA-256",
                new TextEncoder().encode(apiKey),
            ),
        ),
    );
    const refusedKey = `${address}/${keyHash}`;
    if (await cache.match(refusedKey)) return null;

    const auth = await verifyApiKey(c.env.ENTER, apiKey);
    if (auth) return auth;

    const forAMinute = () =>
        new Response(null, {
            headers: {
                "Cache-Control": `max-age=${KEY_GUESSING_BLOCK_SECONDS}`,
            },
        });
    await cache.put(refusedKey, forAMinute());
    const guesses = await c.env.INVALID_KEY_RATE_LIMITER?.limit({ key: ip });
    if (guesses && !guesses.success) await cache.put(address, forAMinute());
    return null;
}

/**
 * Owner-only routes (list mine, delete) need a secret key attached to a user:
 * publishable keys ship inside public clients, so anyone holding one could
 * read or delete the owner's media. Returns the error response on failure.
 */
async function verifyOwnerKey(
    c: Context<{ Bindings: Env }>,
    action: string,
): Promise<AuthResult | Response> {
    const apiKey = extractApiKey(c.req.raw);
    if (!apiKey) {
        return c.json(
            {
                error: "API key required. Pass via Authorization: Bearer <key> or ?key=<key>",
            },
            401,
        );
    }
    const auth = await checkCallerKey(c, apiKey);
    if (!auth) {
        return c.json({ error: "Invalid or expired API key" }, 401);
    }
    if (auth.type !== "secret" || apiKey.startsWith(AGENT_RUN_TOKEN_PREFIX)) {
        return c.json(
            { error: `${action} requires a secret (sk_) API key` },
            403,
        );
    }
    return auth;
}

function fileTooLargeError(maxSize: number): { error: string } {
    return { error: `File too large. Max size: ${maxSize / 1024 / 1024}MB` };
}

// Splits comma-separated `tags` values from validated multipart or JSON input.
function splitTags(values: unknown[]): string[] {
    const tags: string[] = [];
    for (const value of values) {
        if (typeof value !== "string") continue;
        tags.push(...value.split(","));
    }
    return tags;
}

// Item shape returned by GET /media — never exposes ownerUserId/appKeyId.
interface MediaItemResponse {
    id: string;
    url: string;
    contentType: string;
    size: number | null;
    tags: string[];
    createdAt: string;
}

function toItemResponse(
    item: CatalogItem,
    tagsByItem: Map<string, string[]>,
    origin: string | undefined,
): MediaItemResponse {
    return {
        id: item.id,
        url: mediaUrl(item.id, origin),
        contentType: item.contentType,
        size: item.size,
        tags: tagsByItem.get(item.id) ?? [],
        createdAt: item.createdAt.toISOString(),
    };
}

async function toPageResponse(
    db: ReturnType<typeof getDb>,
    page: CatalogPage,
    origin: string | undefined,
): Promise<{
    items: MediaItemResponse[];
    nextCursor: string | null;
    hasMore: boolean;
}> {
    const itemIds = page.items.map((item) => item.id);
    const tagsByItem = await tagsForItems(db, itemIds);
    return {
        items: page.items.map((item) =>
            toItemResponse(item, tagsByItem, origin),
        ),
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
    };
}

const UploadResponseSchema = z.object({
    id: z.string().describe("Unique media id (also the retrieval id)"),
    url: z.string().describe("Public retrieval URL"),
    contentType: z.string(),
    size: z.number().int().describe("File size in bytes"),
    expiresAt: z
        .string()
        .describe(
            "ISO-8601 time the file expires unless renewed. A GET (without `download=1`) of a file at least 15 days old restarts its 30 days. An upload made with a user-owned key can also be renewed in its last 15 days: POST /media/{id}/extend, or the dashboard's Media page.",
        ),
    tags: z
        .array(z.string())
        .optional()
        .describe(
            "Requested gallery tags. A 202 response means publication is pending.",
        ),
});

const UploadIdSchema = z
    .string()
    .regex(
        /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
        "id must start with a letter or digit and contain only letters, digits, dots, underscores, or hyphens (max 128 characters)",
    )
    .optional()
    .describe(
        "Optional case-sensitive ID, scoped to your account. The returned id includes an opaque account prefix. Existing IDs return 409; omit for a random ID.",
    );

const JsonUploadRequestSchema = z.object({
    id: UploadIdSchema,
    data: z
        .string()
        .min(1)
        .describe(
            "Base64-encoded file bytes (with or without a data: prefix).",
        ),
    contentType: z
        .string()
        .optional()
        .describe("MIME type; defaults to application/octet-stream."),
    name: z
        .string()
        .optional()
        .describe("Filename; used for the download Content-Disposition."),
    tags: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .describe(
            "Tags (publish the upload to those tags' public galleries): a comma-separated string or an array of strings.",
        ),
});
const { $schema: _jsonSchemaDialect, ...JsonUploadOpenApiSchema } =
    z.toJSONSchema(JsonUploadRequestSchema);

const ErrorSchema = z.object({
    error: z.string(),
});

const MetadataResponseSchema = z.object({
    id: z.string().describe("Unique media id"),
    contentType: z.string(),
    size: z.number().int().describe("File size in bytes"),
    uploadedAt: z
        .string()
        .optional()
        .describe("ISO-8601 upload timestamp, when recorded"),
});

const MediaItemResponseSchema = z.object({
    id: z.string().describe("Catalog item id"),
    url: z.string().describe("Public retrieval URL"),
    contentType: z.string(),
    size: z.number().int().nullable().describe("File size in bytes"),
    tags: z.array(z.string()),
    createdAt: z.string().describe("ISO-8601 timestamp"),
});

const MediaPageResponseSchema = z.object({
    items: z.array(MediaItemResponseSchema),
    nextCursor: z
        .string()
        .nullable()
        .describe(
            "Opaque cursor for the next page, null when exhausted. Treat it as a token: pass it back verbatim as `?cursor=` to fetch the next page — do not parse or construct it.",
        ),
    hasMore: z
        .boolean()
        .describe(
            "true when more pages exist (nextCursor is non-null). Loop while hasMore is true.",
        ),
});

const DeleteResponseSchema = z.object({
    deleted: z.literal(true),
    id: z.string().describe("Id of the deleted media item"),
});

// Query-param schema for GET /media, used with validator("query", …): one
// schema that both validates and documents. `limit` is a coerced integer
// (query values arrive as strings) bounded to [1, MAX_LIMIT]; non-numeric,
// out-of-range, or repeated values are rejected with a 400 — the standard
// behavior for a scalar param. `cursor` is a plain optional string.
function pageLimit(maximum: number) {
    return z.coerce
        .number()
        .int()
        .min(1)
        .max(maximum)
        .optional()
        .describe(`Page size, 1–${maximum}. Omitted → ${DEFAULT_LIMIT}.`);
}
const MediaListQuerySchema = z.object({
    tag: z
        .string()
        .describe(
            "Required. The public gallery to list: items carrying this tag, any owner.",
        ),
    limit: pageLimit(MAX_LIMIT),
    cursor: z
        .string()
        .optional()
        .describe(
            "Opaque pagination cursor from a previous response's nextCursor.",
        ),
});

const OwnerMediaQuerySchema = MediaListQuerySchema.omit({ tag: true }).extend({
    limit: pageLimit(MEDIA_LIBRARY_PAGE_SIZE),
    q: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .optional()
        .describe(
            "Search by part of an upload's file name or tag, or of the model that generated a file.",
        ),
    source: z
        .enum(["uploaded", "generated"])
        .optional()
        .describe("List only uploads or only generated files."),
    type: z
        .enum(MEDIA_TYPES)
        .optional()
        .describe(
            "List only images, videos or audio, or `other` for every other upload type.",
        ),
});

// Emit query and body validation failures in the same {error} shape as every
// other error response instead of the validator's default body.
function validateInput<T extends z.ZodType>(
    target: "query" | "json",
    schema: T,
) {
    const label = target === "query" ? "Invalid query" : "Invalid JSON body";
    return validator(target, schema, (result, c) => {
        if (!result.success) {
            const issue = result.error[0];
            const path = issue?.path
                ?.map((p) =>
                    typeof p === "object" ? String(p.key) : String(p),
                )
                .join(".");
            return c.json(
                {
                    error: `${label}${path ? ` (${path})` : ""}: ${issue?.message ?? "validation failed"}`,
                },
                400,
            );
        }
    });
}

const api = new Hono<{ Bindings: Env }>();

// Every key check and gallery read is a D1 lookup in Enter, so cap each key
// and client IP before it; wrangler.toml sets the limits.
const keyCheckRateLimit = rateLimit({ byIp: true });
const RateLimitedResponse = {
    description:
        "Too many requests from this API key, IP address or account; retry after `Retry-After` seconds",
};
const KeyCheckUnavailableResponse = {
    description: "The API key check is temporarily unavailable; retry",
};

api.post(
    "/upload",
    describeRoute({
        tags: ["media.pollinations.ai"],
        summary: "Upload media",
        description:
            "Upload a file of any type via multipart/form-data (field `file`), application/json (base64 `data`), or a raw file body with its MIME type and Content-Length headers. Files are served with `X-Content-Type-Options: nosniff` and a sandboxing Content-Security-Policy, so HTML, SVG and scripts never run on the media origin. A raw body with `Content-Type: application/json` is read as the base64 upload request, not as a file: upload a `.json` file as multipart field `file`. Multipart and raw uploads stream to storage up to 400 MiB; JSON uploads are limited to 25 MiB of decoded file data because base64 decoding buffers in Worker memory; send larger files as multipart or raw. Raw uploads receive a random, unlisted ID. Each account can upload up to 100 files a minute. Returns an id, its retrieval URL and `expiresAt`. Image metadata is stripped only when requested with `safe=privacy` or the `Pollinations-Safe: privacy` header; `safe=true` also enables privacy. Without it, uploaded bytes are preserved. Privacy processing supports image uploads up to 32 MiB and returns an error for larger or unparseable images. Omit `id` for a new random ID, or supply a case-sensitive ID scoped to your account. Custom IDs require a user-owned API key; the returned id includes an opaque account prefix. Existing files or gallery entries return 409 without being replaced, including on retries. Uploads made with a user-owned API key can be deleted with DELETE /media/{id}. Files expire after 30 days; GET refreshes retention once a file is at least 15 days old.\n\n**Tags publish.** An optional `tags` field publishes the upload into each tag's public gallery (GET /media?tag=…), where anyone can see it. Untagged uploads stay unlisted, but all retrieval URLs are public. Knowing one custom URL makes other predictable names in that account guessable.\n\n**Private list.** With a user-owned API key, every upload (tagged or not) is added to your private list (GET /media/mine). Anonymous or app-only keys are not tracked. **Alpha:** the publish tagging and private list are new and may still change.",
        parameters: [
            {
                in: "query",
                name: "safe",
                required: false,
                schema: { type: "string" },
                description:
                    "Comma-separated safety features. `privacy` strips supported image metadata; `true` includes privacy.",
            },
            {
                in: "header",
                name: SAFETY_HEADER_NAME,
                required: false,
                schema: { type: "string" },
                description:
                    "Same safety features as the `safe` query parameter.",
            },
        ],
        requestBody: {
            content: {
                "multipart/form-data": {
                    schema: {
                        type: "object",
                        required: ["file"],
                        properties: {
                            id: {
                                type: "string",
                                description: UploadIdSchema.description,
                                pattern: z.toJSONSchema(UploadIdSchema).pattern,
                            },
                            file: {
                                type: "string",
                                format: "binary",
                                description: "The media file to upload.",
                            },
                            tags: {
                                type: "string",
                                description:
                                    "Comma-separated tags. Tagging publishes the upload to those tags' public galleries.",
                            },
                        },
                    },
                },
                "application/json": {
                    // hono-openapi's request-body type does not accept Zod's
                    // JSON Schema 2020-12 payload, although OpenAPI 3.1 does.
                    // @ts-expect-error Valid OpenAPI 3.1 schema generated above.
                    schema: JsonUploadOpenApiSchema,
                },
                "application/octet-stream": {
                    schema: { type: "string", format: "binary" },
                },
            },
        },
        responses: {
            202: {
                description:
                    "File stored. Publication to its requested galleries is pending and retries automatically.",
                content: {
                    "application/json": {
                        schema: resolver(UploadResponseSchema),
                    },
                },
            },
            200: {
                description: "Upload successful",
                headers: {
                    "X-Safety-Applied": {
                        description:
                            "Comma-separated safety features applied to the upload, when any.",
                        schema: { type: "string" },
                    },
                },
                content: {
                    "application/json": {
                        schema: resolver(UploadResponseSchema),
                    },
                },
            },
            400: {
                description:
                    "No/empty file, invalid JSON/base64, invalid safety feature, unparseable image when privacy is requested, or invalid ID/tags",
                content: {
                    "application/json": { schema: resolver(ErrorSchema) },
                },
            },
            401: {
                description: "Missing or invalid API key",
                content: {
                    "application/json": { schema: resolver(ErrorSchema) },
                },
            },
            403: {
                description:
                    "Publishable (pk_) keys and x402 prepaid keys can't upload",
                content: {
                    "application/json": { schema: resolver(ErrorSchema) },
                },
            },
            409: {
                description:
                    "The custom ID already has a file or gallery entry; nothing was replaced",
                content: {
                    "application/json": { schema: resolver(ErrorSchema) },
                },
            },
            413: {
                description:
                    "File too large for the selected upload format or privacy image processing limit",
                content: {
                    "application/json": { schema: resolver(ErrorSchema) },
                },
            },
            429: RateLimitedResponse,
            500: {
                description:
                    "Upload failed. The file may already have been stored, so retrying a custom ID can return 409.",
                content: {
                    "application/json": { schema: resolver(ErrorSchema) },
                },
            },
            503: KeyCheckUnavailableResponse,
        },
    }),
    keyCheckRateLimit,
    async (c) => {
        const apiKey = extractApiKey(c.req.raw);
        if (!apiKey) {
            return c.json(
                {
                    error: "API key required. Pass via Authorization: Bearer <key> or ?key=<key>",
                },
                401,
            );
        }
        const authResult = await checkCallerKey(c, apiKey);
        if (!authResult) {
            return c.json({ error: "Invalid or expired API key" }, 401);
        }
        // Publishable keys ship inside public clients, so anyone holding one
        // could host files on the owner's account; uploads are secret-key only.
        if (authResult.type !== "secret") {
            return c.json(
                { error: "Uploading media requires a secret (sk_) API key" },
                403,
            );
        }
        // One account can hold many keys, so uploads are also capped per
        // account; wrangler.toml sets the limit.
        await limitRequests(c, "UPLOAD_RATE_LIMITER", authResult.userId, 60);
        // Stored on the file and logged, so finding who uploaded it needs
        // neither the key name nor Enter's D1.
        const uploader = {
            uploadedBy: authResult.name || "unknown",
            keyType: authResult.type,
            keyId: authResult.keyId ?? "",
            userId: authResult.userId,
        };
        const logUpload = (id: string, size: number, contentType: string) =>
            console.log(
                JSON.stringify({
                    event: "upload",
                    id,
                    size,
                    contentType,
                    ...uploader,
                }),
            );

        const uploadMaxSize =
            parseInt(c.env.MAX_FILE_SIZE, 10) || DEFAULT_MAX_SIZE;
        const jsonMaxSize = Math.min(uploadMaxSize, MAX_BUFFERED_SIZE);

        const safeValue =
            c.req.query("safe") ?? c.req.header(SAFETY_HEADER_NAME);
        const invalidTokens = invalidSafeTokens(safeValue);
        if (invalidTokens.length > 0) {
            return c.json(
                {
                    error: `Unknown safe feature: ${invalidTokens.join(", ")}`,
                },
                400,
            );
        }
        const privacyRequested = parseSafeFeatures(safeValue).has("privacy");
        let privacyApplied = false;

        let fileBuffer: ArrayBuffer | Uint8Array | undefined;
        let stagedUpload: StagedMultipartUpload | undefined;
        let fileSize: number;
        let contentType: string;
        let fileName: string | undefined;
        let requestedId: string | undefined;

        const requestContentType = c.req.header("content-type") || "";
        // Media types are case-insensitive and may carry parameters. Compare
        // the essence so `Application/JSON` is parsed as JSON while
        // `application/json-patch+json` stays a raw file upload.
        const mediaType = requestContentType.split(";")[0].trim().toLowerCase();
        const isMultipart = mediaType === "multipart/form-data";
        const isJson = mediaType === "application/json";
        const rawTags: string[] = [];

        // Reject clearly oversized requests early. The multipart parser also
        // counts file bytes as it streams, including when this header is absent.
        const requestSize = Number(c.req.header("content-length"));
        const bufferedWireLimit = isJson
            ? Math.ceil((jsonMaxSize * 4) / 3) + 1024 * 1024
            : uploadMaxSize + 1024 * 1024;
        if (
            (isMultipart || isJson) &&
            Number.isSafeInteger(requestSize) &&
            requestSize > bufferedWireLimit
        ) {
            return c.json(
                fileTooLargeError(isJson ? jsonMaxSize : uploadMaxSize),
                413,
            );
        }

        if (requestContentType && !isMultipart && !isJson) {
            const size = Number(c.req.header("content-length"));
            if (!Number.isSafeInteger(size) || size <= 0 || !c.req.raw.body) {
                return c.json(
                    {
                        error: "Raw uploads require a positive Content-Length and a body",
                    },
                    400,
                );
            }
            if (size > uploadMaxSize) {
                return c.json(fileTooLargeError(uploadMaxSize), 413);
            }

            try {
                let body: ReadableStream<Uint8Array> = c.req.raw.body;
                let bodySize = size;
                let shouldStripPrivacy =
                    privacyRequested && isImage(requestContentType);
                if (
                    privacyRequested &&
                    !shouldStripPrivacy &&
                    isUntypedContentType(requestContentType)
                ) {
                    const peeked = await peekStreamHead(c.req.raw.body);
                    body = peeked.stream;
                    shouldStripPrivacy = isPrivacyImageBytes(peeked.head);
                }
                if (shouldStripPrivacy) {
                    if (size > MAX_PRIVACY_IMAGE_SIZE) {
                        await body.cancel().catch(() => {});
                        return c.json(
                            fileTooLargeError(MAX_PRIVACY_IMAGE_SIZE),
                            413,
                        );
                    }
                    let cleaned: Uint8Array;
                    try {
                        cleaned = await stripImageMetadata(
                            new Uint8Array(
                                await new Response(body).arrayBuffer(),
                            ),
                        );
                    } catch {
                        return c.json(
                            { error: "Unable to process image metadata" },
                            400,
                        );
                    }
                    body = new Blob([cleaned]).stream();
                    bodySize = cleaned.byteLength;
                    privacyApplied = true;
                }

                const storedAt = new Date().toISOString();
                const fileName = rawUploadFileName(c.req.raw.headers);
                const id = crypto.randomUUID();
                const record = {
                    id,
                    ownerUserId: authResult.userId,
                    appKeyId: authResult.appId,
                    contentType: requestContentType,
                    name: storedFileName(fileName),
                    size: bodySize,
                    storedAt,
                    tags: [],
                };
                // Written before the bytes, so the cron finds the file if
                // this Worker stops before its library row.
                const marker = await deferUploadRecord(c.env, {
                    ...record,
                    beforeStore: true,
                });
                const upload = await uploadUnlistedMedia(
                    c.env,
                    body,
                    {
                        contentType: requestContentType,
                        fileName,
                        size: bodySize,
                        ...uploader,
                        cacheControl: DELETABLE_CACHE_CONTROL,
                    },
                    storedAt,
                    id,
                );
                logUpload(upload.id, upload.size, upload.contentType);
                if (privacyApplied) c.header("X-Safety-Applied", "privacy");
                await recordUpload(c.env, record);
                await dropUploadMarker(c.env, marker);
                return c.json(upload);
            } catch (error) {
                console.error("Upload error:", error);
                return c.json({ error: "Upload failed" }, 500);
            }
        }

        try {
            if (isMultipart) {
                stagedUpload = await stageMultipartUpload(
                    c.req.raw,
                    c.env.MEDIA_BUCKET,
                    uploadMaxSize,
                );
                const parsedId = UploadIdSchema.safeParse(
                    stagedUpload.requestedId,
                );
                if (!parsedId.success) {
                    return c.json(
                        { error: parsedId.error.issues[0].message },
                        400,
                    );
                }
                requestedId = parsedId.data;
                fileSize = stagedUpload.size;
                // A part sent without a Content-Type (Python requests does
                // this) reaches us as busboy's RFC 7578 default, text/plain,
                // so a known media extension decides, as before streaming.
                contentType =
                    !stagedUpload.contentType ||
                    stagedUpload.contentType === "text/plain"
                        ? detectContentType(
                              stagedUpload.fileName,
                              stagedUpload.contentType,
                          )
                        : stagedUpload.contentType;
                fileName = stagedUpload.fileName;
                rawTags.push(...splitTags(stagedUpload.rawTags));
            } else if (isJson) {
                // Counted while reading, as Content-Length can be absent.
                // Each chunk is decoded as it arrives and then dropped.
                const decoder = new TextDecoder();
                const parts: string[] = [];
                let received = 0;
                try {
                    const reader = c.req.raw.body?.getReader();
                    while (reader) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        received += value.byteLength;
                        if (received > bufferedWireLimit) {
                            await reader.cancel();
                            return c.json(fileTooLargeError(jsonMaxSize), 413);
                        }
                        parts.push(decoder.decode(value, { stream: true }));
                    }
                    parts.push(decoder.decode());
                } catch {
                    return c.json({ error: "Invalid JSON body" }, 400);
                }
                let rawBody: unknown;
                try {
                    rawBody = JSON.parse(parts.join(""));
                } catch {
                    return c.json({ error: "Invalid JSON body" }, 400);
                }

                const parsedBody = JsonUploadRequestSchema.safeParse(rawBody);
                if (!parsedBody.success) {
                    return c.json(
                        {
                            error: `Invalid JSON body: ${parsedBody.error.issues[0]?.message ?? "validation failed"}`,
                        },
                        400,
                    );
                }
                const body = parsedBody.data;
                requestedId = body.id;

                const commaIndex = body.data.indexOf(",");
                const base64Data =
                    commaIndex >= 0
                        ? body.data.slice(commaIndex + 1)
                        : body.data;
                contentType =
                    body.contentType ||
                    body.data.match(/^data:(image\/[^;,]+)/i)?.[1] ||
                    "application/octet-stream";
                if (
                    privacyRequested &&
                    isImage(contentType) &&
                    base64Data.length >
                        Math.ceil((MAX_PRIVACY_IMAGE_SIZE * 4) / 3)
                ) {
                    return c.json(
                        fileTooLargeError(MAX_PRIVACY_IMAGE_SIZE),
                        413,
                    );
                }
                let binaryString: string;
                try {
                    binaryString = atob(base64Data);
                } catch {
                    return c.json({ error: "Invalid base64 data" }, 400);
                }
                const bytes = new Uint8Array(binaryString.length);
                for (let i = 0; i < binaryString.length; i++) {
                    bytes[i] = binaryString.charCodeAt(i);
                }
                fileBuffer = bytes.buffer;

                if (fileBuffer.byteLength > jsonMaxSize) {
                    return c.json(fileTooLargeError(jsonMaxSize), 413);
                }
                if (fileBuffer.byteLength === 0) {
                    return c.json({ error: "Empty file" }, 400);
                }
                fileSize = fileBuffer.byteLength;

                fileName = body.name;

                if (body.tags) {
                    const tagValues = Array.isArray(body.tags)
                        ? body.tags
                        : [body.tags];
                    rawTags.push(...splitTags(tagValues));
                }
            } else {
                return c.json(
                    {
                        error: "Unsupported content type. Use multipart/form-data (field `file`) or application/json (base64 `data`).",
                    },
                    400,
                );
            }

            let tags: string[];
            try {
                tags = normalizeTags(rawTags);
            } catch (error) {
                if (error instanceof TagError) {
                    return c.json({ error: error.message }, 400);
                }
                throw error;
            }

            // One id for everything: the R2 storage key, the retrieval id,
            // and (for user uploads) the catalog row id.
            let id: string = crypto.randomUUID();
            if (requestedId !== undefined) {
                const namespace = bytesToHex(
                    await crypto.subtle.digest(
                        "SHA-256",
                        new TextEncoder().encode(authResult.userId),
                    ),
                );
                id = `u_${namespace}_${requestedId}`;
                // An expired published file still has a gallery entry. Do not
                // attach a new upload to it. An expired unpublished upload's
                // catalog row is replaced by the insert below.
                if ((await tagsForItems(getDb(c.env.DB), [id])).has(id)) {
                    return c.json({ error: "Media ID already exists" }, 409);
                }
            }
            const cacheControl =
                tags.length > 0 || requestedId !== undefined
                    ? UNCACHED_CACHE_CONTROL
                    : DELETABLE_CACHE_CONTROL;

            const uploadHead = fileBuffer
                ? new Uint8Array(
                      fileBuffer,
                      0,
                      Math.min(IMAGE_SNIFF_BYTES, fileBuffer.byteLength),
                  )
                : stagedUpload?.bytes
                  ? stagedUpload.bytes.subarray(0, IMAGE_SNIFF_BYTES)
                  : stagedUpload?.head;
            if (
                privacyRequested &&
                (isImage(contentType) ||
                    (isUntypedContentType(contentType) &&
                        isPrivacyImageBytes(uploadHead)))
            ) {
                if (fileSize > MAX_PRIVACY_IMAGE_SIZE) {
                    return c.json(
                        fileTooLargeError(MAX_PRIVACY_IMAGE_SIZE),
                        413,
                    );
                }
                let original: Uint8Array;
                if (fileBuffer) {
                    original = new Uint8Array(fileBuffer);
                } else if (stagedUpload?.bytes) {
                    original = stagedUpload.bytes;
                } else if (stagedUpload?.temporaryKey) {
                    const temporaryKey = stagedUpload.temporaryKey;
                    const object = await c.env.MEDIA_BUCKET.get(temporaryKey);
                    if (!object) throw new Error("Staged upload disappeared");
                    original = new Uint8Array(await object.arrayBuffer());
                    await c.env.MEDIA_BUCKET.delete(temporaryKey);
                    stagedUpload = undefined;
                } else {
                    throw new Error("Missing upload bytes");
                }
                let cleaned: Uint8Array;
                try {
                    cleaned = await stripImageMetadata(original);
                } catch {
                    return c.json(
                        { error: "Unable to process image metadata" },
                        400,
                    );
                }
                fileBuffer = cleaned;
                fileSize = cleaned.byteLength;
                stagedUpload = undefined;
                privacyApplied = true;
            }

            const storedAt = new Date().toISOString();
            const putOptions: R2PutOptions = {
                ...(requestedId !== undefined && {
                    onlyIf: new Headers({ "If-None-Match": "*" }),
                }),
                httpMetadata: {
                    contentType,
                    cacheControl,
                },
                customMetadata: {
                    uploadedAt: storedAt,
                    originalName: storedFileName(fileName),
                    ...uploader,
                },
            };
            const record = {
                id,
                ownerUserId: authResult.userId,
                appKeyId: authResult.appId,
                contentType,
                name: storedFileName(fileName),
                size: fileSize,
                storedAt,
                tags,
            };
            // Written before the bytes, so the cron finds the file if this
            // Worker stops before its library row.
            const marker = await deferUploadRecord(c.env, {
                ...record,
                beforeStore: true,
            });
            let stored: R2Object | null;
            if (stagedUpload) {
                stored = await putStagedMultipartUpload(
                    c.env.MEDIA_BUCKET,
                    id,
                    stagedUpload,
                    putOptions,
                );
            } else if (fileBuffer) {
                stored = await c.env.MEDIA_BUCKET.put(
                    id,
                    fileBuffer,
                    putOptions,
                );
            } else {
                throw new Error("Missing decoded upload body");
            }
            // Only the custom-ID precondition makes R2 refuse a put.
            if (!stored) {
                await dropUploadMarker(c.env, marker);
                return c.json({ error: "Media ID already exists" }, 409);
            }

            const indexed = await recordUpload(c.env, record);
            await dropUploadMarker(c.env, marker);

            logUpload(id, fileSize, contentType);

            if (privacyApplied) c.header("X-Safety-Applied", "privacy");
            return c.json(
                {
                    id,
                    url: mediaUrl(id, c.env.MEDIA_ORIGIN),
                    contentType,
                    size: fileSize,
                    expiresAt: mediaExpiresAt(stored),
                    ...(tags.length > 0 ? { tags } : {}),
                },
                !indexed && tags.length ? 202 : 200,
            );
        } catch (error) {
            if (
                error instanceof Error &&
                "status" in error &&
                (error.status === 400 || error.status === 413)
            ) {
                return c.json({ error: error.message }, error.status);
            }
            console.error("Upload error:", error);
            return c.json({ error: "Upload failed" }, 500);
        } finally {
            if (stagedUpload?.temporaryKey) {
                await c.env.MEDIA_BUCKET.delete(
                    stagedUpload.temporaryKey,
                ).catch((error) =>
                    console.error("Staged upload cleanup failed:", error),
                );
            }
        }
    },
);

api.get(
    "/media",
    describeRoute({
        tags: ["media.pollinations.ai"],
        summary: "List a public tag gallery",
        description:
            "List the public gallery for a tag: every published item carrying that tag, any owner, newest first. Tagging an upload is what publishes it, so galleries are fully public — no API key needed. `tag` is required.\n\nItems reference storage with a 30-day lifecycle. A GET refreshes the lifecycle once an object is at least 15 days old. An expired item keeps its catalog entry, but its url 404s. **Alpha:** this endpoint is new and its API may still change.",
        security: [],
        responses: {
            200: {
                description: "Page of media items",
                content: {
                    "application/json": {
                        schema: resolver(MediaPageResponseSchema),
                    },
                },
            },
            400: {
                description: "Missing/empty tag, or invalid cursor or limit",
                content: {
                    "application/json": { schema: resolver(ErrorSchema) },
                },
            },
            429: RateLimitedResponse,
        },
    }),
    keyCheckRateLimit,
    validateInput("query", MediaListQuerySchema),
    async (c) => {
        const query = c.req.valid("query");
        const limit = query.limit ?? DEFAULT_LIMIT;
        let cursor: { createdAt: Date; id: string } | undefined;
        if (query.cursor) {
            try {
                cursor = decodeCursor(query.cursor);
            } catch {
                return c.json({ error: "Invalid cursor" }, 400);
            }
        }

        // Stored tags are trimmed + lowercased (normalizeTags), so the
        // lookup must match or exact-case queries silently return nothing.
        const tag = query.tag.trim().toLowerCase();
        if (tag === "") {
            return c.json(
                { error: "Invalid query (tag): must not be empty" },
                400,
            );
        }

        // Anyone may list a gallery, so addresses cannot bound a flood:
        // cap all listings together before D1.
        await limitRequests(c, "LIST_RATE_LIMITER", "list", 60);
        const db = getDb(c.env.DB);
        const page = await listMedia(db, { tag, limit, cursor });
        return c.json(await toPageResponse(db, page, c.env.MEDIA_ORIGIN));
    },
);

api.get(
    "/media/mine",
    describeRoute({
        tags: ["media.pollinations.ai"],
        summary: "List your media library",
        description:
            "List your uploads and stored image, video and audio generation results, including cached results, newest first. An app key obtained through sign-in lists only that app's results. Requires a user-owned secret API key. File URLs are public. `createdAt` is the upload time for an upload and the latest delivery time for a generation, so receiving a cached result again moves it to the top. Expired or replaced files are skipped, so a page may be short. Even an empty page can have a nextCursor. Follow nextCursor while hasMore is true. Listing, extending and removing files share a limit of 60 requests per minute per account.",
        responses: {
            200: {
                description: "Page of your media items",
                content: {
                    "application/json": {
                        schema: resolver(
                            MediaPageResponseSchema.extend({
                                items: z.array(
                                    MediaItemResponseSchema.extend({
                                        source: z.enum([
                                            "uploaded",
                                            "generated",
                                        ]),
                                        canDelete: z
                                            .boolean()
                                            .describe(
                                                "true when DELETE /media/{id} with this key can delete the file as it exists now.",
                                            ),
                                        name: z
                                            .string()
                                            .nullable()
                                            .describe(
                                                "The uploaded file's name, or null for generated files and uploads sent without one.",
                                            ),
                                        model: z
                                            .string()
                                            .nullable()
                                            .describe(
                                                "The model that generated the file, or null for uploads.",
                                            ),
                                        storedAt: z
                                            .string()
                                            .describe(
                                                "Identifies the stored version of the file. Send it back to extend the file, so a replacement at the same URL is never renewed by mistake.",
                                            ),
                                        expiresAt: z.string(),
                                    }),
                                ),
                            }),
                        ),
                    },
                },
            },
            400: {
                description: "Invalid cursor or limit",
                content: {
                    "application/json": { schema: resolver(ErrorSchema) },
                },
            },
            401: {
                description: "Missing or invalid API key",
                content: {
                    "application/json": { schema: resolver(ErrorSchema) },
                },
            },
            403: {
                description:
                    "Key is not a secret (`sk_`) key or is an x402 prepaid key",
                content: {
                    "application/json": { schema: resolver(ErrorSchema) },
                },
            },
            429: RateLimitedResponse,
            503: KeyCheckUnavailableResponse,
        },
    }),
    keyCheckRateLimit,
    validateInput("query", OwnerMediaQuerySchema),
    async (c) => {
        const auth = await verifyOwnerKey(c, "Listing your media");
        if (auth instanceof Response) return auth;

        const query = c.req.valid("query");
        c.header("Cache-Control", "private, no-store");
        try {
            const page = await listLibrary(c.env, auth.userId, auth.appId, {
                limit: query.limit ?? DEFAULT_LIMIT,
                cursor: query.cursor,
                q: query.q,
                source: query.source,
                type: query.type,
            });
            return page === 429 ? mediaLibraryRateLimited(c) : c.json(page);
        } catch (error) {
            if (error instanceof InvalidCursorError)
                return c.json({ error: "Invalid cursor" }, 400);
            throw error;
        }
    },
);

api.post(
    "/media/:id/extend",
    describeRoute({
        tags: ["media.pollinations.ai"],
        summary: "Extend a file in your media library",
        description:
            "Renew a file with 15 days or less remaining. Send its original storedAt value from your private library. Repeating a successful renewal returns the current expiry. Listing, extending and removing files share a limit of 60 requests per minute per account.",
        parameters: [
            {
                name: "id",
                in: "path",
                required: true,
                schema: {
                    type: "string",
                    example: "a1b2c3d4-e5f6-47a8-b9c0-d1e2f3a4b5c6",
                },
                description: "The file ID from your library.",
            },
        ],
        responses: {
            200: {
                description: "Confirmed expiry",
                content: {
                    "application/json": {
                        schema: resolver(z.object({ expiresAt: z.string() })),
                    },
                },
            },
            400: {
                description: "Invalid storedAt timestamp",
                content: {
                    "application/json": { schema: resolver(ErrorSchema) },
                },
            },
            401: { description: "Missing or invalid key" },
            403: { description: "A user-owned secret key is required" },
            404: { description: "Entry missing, expired or replaced" },
            429: RateLimitedResponse,
            503: KeyCheckUnavailableResponse,
        },
    }),
    keyCheckRateLimit,
    // The extend body is one datetime; refuse oversized bodies before the
    // JSON validator buffers and parses them, and before any key is checked.
    bodyLimit({ maxSize: 4096 }),
    validateInput("json", z.object({ storedAt: z.iso.datetime() })),
    async (c) => {
        const auth = await verifyOwnerKey(c, "Extending media");
        if (auth instanceof Response) return auth;
        const result = await extendLibrary(
            c.env,
            auth.userId,
            auth.appId,
            c.req.param("id"),
            c.req.valid("json").storedAt,
        );
        c.header("Cache-Control", "private, no-store");
        if (result === 429) return mediaLibraryRateLimited(c);
        return result
            ? c.json(result)
            : c.json({ error: "Media item not found" }, 404);
    },
);

api.delete(
    "/media/mine/:id",
    describeRoute({
        tags: ["media.pollinations.ai"],
        summary: "Remove a generated file from your media library",
        description:
            "Hide a generated file from GET /media/mine. Generated files are shared by everyone who sends the same request, so they can't be deleted: the file stays at its URL until it expires. Receiving it again puts it back in your library. A key an app received through sign-in removes the file only from that app's list. Delete your uploads with DELETE /media/{id} instead. Listing, extending and removing files share a limit of 60 requests per minute per account.",
        parameters: [
            {
                name: "id",
                in: "path",
                required: true,
                schema: {
                    type: "string",
                    example:
                        "3f2a9c4e8b1d7f6a0e5c2b9d4a8f1e3c7b6d0a2f9e4c8b1d5a7f3e6c0b2d9a4f",
                },
                description: "The generated file's ID from your library.",
            },
        ],
        responses: {
            200: {
                description: "File removed from your library",
                content: {
                    "application/json": {
                        schema: resolver(
                            z.object({
                                removed: z.literal(true),
                                id: z.string(),
                            }),
                        ),
                    },
                },
            },
            401: { description: "Missing or invalid key" },
            403: { description: "A user-owned secret key is required" },
            404: {
                description: "No generated file with this ID in your library",
            },
            429: RateLimitedResponse,
            503: KeyCheckUnavailableResponse,
        },
    }),
    keyCheckRateLimit,
    async (c) => {
        const auth = await verifyOwnerKey(c, "Removing media");
        if (auth instanceof Response) return auth;
        const result = await removeFromLibrary(
            c.env,
            auth.userId,
            auth.appId,
            c.req.param("id"),
        );
        c.header("Cache-Control", "private, no-store");
        if (result === 429) return mediaLibraryRateLimited(c);
        return result
            ? c.json(result)
            : c.json({ error: "Media item not found" }, 404);
    },
);

api.delete(
    "/media/:id",
    describeRoute({
        tags: ["media.pollinations.ai"],
        summary: "Delete media",
        description:
            "Delete a file you uploaded with a user-owned API key: the file, its catalog entry, and all its tags are removed, so it disappears from your list and any galleries, and its URL 404s at once. Browsers may keep a copy they already downloaded for up to a day. Requires your **secret (`sk_`)** API key. A key an app received through sign-in deletes only that app's uploads. Uploads made without a user-owned key have no catalog entry and can't be deleted; they use the 30-day lifecycle, refreshed by a GET once they are at least 15 days old. **Alpha:** this endpoint is new and its API may still change.",
        parameters: [
            {
                name: "id",
                in: "path",
                required: true,
                description:
                    "Media id (from the upload response, GET /media/mine, or GET /media).",
                schema: { type: "string" },
            },
        ],
        responses: {
            200: {
                description: "Item deleted",
                content: {
                    "application/json": {
                        schema: resolver(DeleteResponseSchema),
                    },
                },
            },
            401: {
                description: "Missing or invalid API key",
                content: {
                    "application/json": { schema: resolver(ErrorSchema) },
                },
            },
            403: {
                description:
                    "Key is not a secret (`sk_`) key, is an x402 prepaid key, or the item belongs to someone else or another app. Agent run tokens (`ag_`) can't delete media",
                content: {
                    "application/json": { schema: resolver(ErrorSchema) },
                },
            },
            404: {
                description: "No cataloged media item with this id",
                content: {
                    "application/json": { schema: resolver(ErrorSchema) },
                },
            },
            429: RateLimitedResponse,
            503: KeyCheckUnavailableResponse,
        },
    }),
    keyCheckRateLimit,
    async (c) => {
        const auth = await verifyOwnerKey(c, "Deleting media");
        if (auth instanceof Response) return auth;

        const id = c.req.param("id");
        const result = await deleteUpload(c.env, auth.userId, auth.appId, id);
        if ("error" in result)
            return c.json({ error: result.error }, result.status);
        console.log(
            JSON.stringify({
                event: "delete",
                id,
                keyType: auth.type,
                deletedBy: auth.name || "unknown",
            }),
        );

        return c.json({ deleted: true, id });
    },
);

api.on(
    ["GET", "HEAD"],
    "/:id",
    describeRoute({
        tags: ["media.pollinations.ai"],
        summary: "Retrieve media",
        description:
            "Get a file by its id. A GET with a single satisfiable `Range: bytes=...` header returns `206` with `Content-Range`, so media players can seek. HEAD ignores Range and returns full-file metadata. Full GETs and ranges starting at byte zero refresh its 30-day retention once the file is at least 15 days old. Nonzero seeks and HEAD requests do not refresh retention. Add `?download=1` to save the file as an attachment without refreshing retention, including on range requests.",
        security: [],
        responses: {
            200: {
                description: "File content with appropriate Content-Type",
                headers: mediaResponseHeaders,
            },
            206: {
                description: "GET only: The requested byte range of the file",
                headers: mediaResponseHeaders,
            },
            416: {
                description:
                    "GET only: The Range header named a byte range past the end of the file",
                headers: mediaResponseHeaders,
            },
            404: {
                description: "File not found",
                content: {
                    "application/json": { schema: resolver(ErrorSchema) },
                },
            },
        },
    }),
    async (c) => {
        const id = c.req.param("id");

        try {
            const response = await readMedia(
                c.env,
                id,
                c.executionCtx,
                c.req.method,
                c.req.header("range"),
                c.req.query("download") === "1",
            );
            if (!response) {
                return c.json({ error: "Not found" }, 404);
            }
            return response;
        } catch (error) {
            console.error("Retrieve error:", error);
            return c.json({ error: "Retrieval failed" }, 500);
        }
    },
);

api.get(
    "/:id/metadata",
    describeRoute({
        tags: ["media.pollinations.ai"],
        summary: "Get file metadata",
        description:
            "Return file metadata (id, content type, size, upload timestamp) as JSON without downloading the file body.",
        security: [],
        responses: {
            200: {
                description: "File metadata",
                content: {
                    "application/json": {
                        schema: resolver(MetadataResponseSchema),
                    },
                },
            },
            404: {
                description: "File not found",
                content: {
                    "application/json": { schema: resolver(ErrorSchema) },
                },
            },
        },
    }),
    async (c) => {
        const id = c.req.param("id");
        if (id.includes("/")) return c.json({ error: "Not found" }, 404);

        try {
            const object = await c.env.MEDIA_BUCKET.head(id);

            if (!object) {
                return c.json({ error: "Not found" }, 404);
            }

            c.header("Cache-Control", servedCacheControl(object));
            return c.json({
                id,
                contentType: await storedMediaContentType(
                    c.env.MEDIA_BUCKET,
                    object,
                ),
                size: object.size,
                ...(object.customMetadata?.uploadedAt && {
                    uploadedAt: object.customMetadata.uploadedAt,
                }),
            });
        } catch (error) {
            console.error("Metadata error:", error);
            return c.json({ error: "Metadata lookup failed" }, 500);
        }
    },
);

const app = new Hono<{ Bindings: Env }>();

app.use(
    "*",
    cors({
        origin: "*",
        allowMethods: ["GET", "POST", "DELETE", "HEAD", "OPTIONS"],
        allowHeaders: [
            "Content-Type",
            "Authorization",
            "X-File-Name",
            "Content-Disposition",
            SAFETY_HEADER_NAME,
        ],
        exposeHeaders: [
            "X-Content-Id",
            "X-Content-Size",
            "X-Safety-Applied",
            "Link",
            "Retry-After",
        ],
    }),
);
app.use("*", nameD1Caller);

app.get("/", (c) => {
    return c.json({
        service: DOMAIN,
        version: "1.0.0",
        endpoints: {
            upload: "POST /upload (requires API key; optional tags — tags publish to public galleries)",
            retrieve: "GET /:id",
            metadata: "GET /:id/metadata",
            listMedia: "GET /media?tag=<tag> (public tag gallery; no auth)",
            listMyMedia:
                "GET /media/mine (your uploads and generations; secret sk_ API key)",
            deleteMedia:
                "DELETE /media/:id (owner's secret sk_ API key required)",
            removeMyMedia:
                "DELETE /media/mine/:id (hide a generated file from your list; secret sk_ API key)",
            docs: "GET /openapi.json",
        },
        limits: {
            maxFileSize: "400 MiB (multipart or raw upload); 25 MiB (JSON)",
        },
    });
});

app.get("/openapi.json", async (c, next) => {
    const handler = openAPIRouteHandler(api, {
        documentation: {
            info: {
                title: "media.pollinations.ai",
                version: "1.0.0",
                description:
                    "Media storage for Pollinations. Upload images, audio, and video and get back a unique id and URL. Uploads require a secret pollinations.ai API key (`sk_`). Retrieval is public. User-owned uploads appear in the private list. Tagging an upload publishes it to that tag's public gallery; the gallery features (tags, listing, delete) are **alpha** — their API may still change.",
            },
            servers: [{ url: c.env.MEDIA_ORIGIN ?? `https://${DOMAIN}` }],
            components: {
                securitySchemes: {
                    bearerAuth: {
                        type: "http",
                        scheme: "bearer",
                        bearerFormat: "API Key",
                        description: "Secret pollinations.ai API key (sk_)",
                    },
                },
            },
            security: [{ bearerAuth: [] }],
        },
    });
    const response = await handler(c, next);
    if (!response) return;
    const schema = await response.json();
    return c.json(schema);
});

app.route("/", api);

const MIME_TYPES: Record<string, string> = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    gif: "image/gif",
    webp: "image/webp",
    svg: "image/svg+xml",
    bmp: "image/bmp",
    ico: "image/x-icon",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    ogg: "audio/ogg",
    m4a: "audio/mp4",
    flac: "audio/flac",
    aac: "audio/aac",
    mp4: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    avi: "video/x-msvideo",
    mkv: "video/x-matroska",
};

function detectContentType(filename: string, fallback?: string): string {
    const ext = filename.split(".").pop()?.toLowerCase() || "";
    return MIME_TYPES[ext] || fallback || "application/octet-stream";
}

// Records D1 calls in Tinybird when D1_CALL_TELEMETRY is "on", so a D1 stall
// can be traced to media queries as well as Gen's and Enter's.
const appFetch = app.fetch;
export default Object.assign(app, {
    fetch: (request: Request, env: Env, ctx: ExecutionContext) =>
        withD1Calls(
            "media",
            env,
            ctx,
            () => ({ route_path: "", method: request.method }),
            () => appFetch(request, env, ctx),
        ),
    scheduled(
        controller: ScheduledController,
        env: Env,
        ctx: ExecutionContext,
    ) {
        withD1Calls(
            "media",
            env,
            ctx,
            () => ({ route_path: controller.cron, method: "CRON" }),
            () => {
                ctx.waitUntil(retryUploadRecords(env));
                ctx.waitUntil(pruneExpiredUploads(env));
                ctx.waitUntil(purgeDeletedUploads(env));
                ctx.waitUntil(backfillUploadNames(env));
            },
        );
    },
});
