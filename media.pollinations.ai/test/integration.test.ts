import {
    createExecutionContext,
    env,
    SELF,
    waitOnExecutionContext,
} from "cloudflare:test";
import { createHash } from "node:crypto";
import { PREPAID_KEY_REFUSAL } from "@shared/auth/api-key-metadata.ts";
import { user as userTable } from "@shared/db/better-auth.ts";
import { mediaItem, mediaTag } from "@shared/db/media-catalog.ts";
import { DELETABLE_CACHE_CONTROL } from "@shared/http/cache-control.ts";
import { R2_LIFECYCLE_TTL_MS } from "@shared/r2-storage.ts";
import { storedInputId } from "@shared/stored-input.ts";
import { createTestR2Bucket } from "@shared/test/mocks/r2.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { removeMetadata } from "picscrub";
import {
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import {
    backfillUploadNames,
    deferUploadRecord,
    PENDING_CATALOG_PREFIX,
    pruneExpiredUploads,
    purgeDeletedUploads,
    retryUploadRecords,
} from "../src/catalog-maintenance.ts";
import app from "../src/index";
import {
    extendLibrary,
    type ListOptions,
    listLibrary,
    MediaLibrary,
    removeFromLibrary,
} from "../src/library.ts";
import {
    MediaUpload,
    rawUploadFileName,
    uploadUnlistedMedia,
} from "../src/media-upload.ts";
import { readMultipart } from "../src/multipart-upload.ts";

// 1x1 red PNG (67 bytes)
const TINY_PNG = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
    0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
    0x00, 0x00, 0x02, 0x00, 0x01, 0xe2, 0x21, 0xbc, 0x33, 0x00, 0x00, 0x00,
    0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

const GPS_ORIENTATION_JPEG = new Uint8Array(
    Buffer.from(
        "/9j/4QBARXhpZgAASUkqAAgAAAACABIBAwABAAAABgAAACWIBAABAAAAJgAAAAAAAAABAAAAAQAEAAAAAgMAAAAAAAD/4AAQSkZJ" +
            "RgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYU" +
            "GBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/" +
            "wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQID" +
            "AAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZn" +
            "aGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx" +
            "8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJB" +
            "UQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3" +
            "eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6" +
            "/9oADAMBAAIRAxEAPwDwKiiivzI/0IP/2Q==",
        "base64",
    ),
);

interface UploadResponse {
    id: string;
    url: string;
    contentType: string;
    size: number;
    expiresAt: string;
    tags?: string[];
}

interface MediaItemResponse {
    id: string;
    url: string;
    contentType: string;
    size: number | null;
    tags: string[];
    createdAt: string;
}

interface MediaPageResponse {
    items: MediaItemResponse[];
    nextCursor: string | null;
    hasMore: boolean;
}

// Kept for the pre-existing tests that don't care about identity.
const VALID_KEY = "sk_app_alice";

const KEY_IDENTITIES: Record<
    string,
    {
        id?: string;
        valid: boolean;
        type?: string;
        name?: string | null;
        userId?: string | null;
        signInApp?: string | null;
    }
> = {
    // Uploading is secret-key only; publishable keys ship inside public
    // clients. pk_alice stays for the tests that check that refusal.
    pk_alice: {
        valid: true,
        type: "publishable",
        name: "alice-public-key",
        userId: "user_alice",
        signInApp: null,
    },
    sk_app_alice: {
        id: "key_alice",
        valid: true,
        type: "secret",
        name: "alice-key",
        userId: "user_alice",
        signInApp: "pk_app_1",
    },
    sk_app_bob: {
        valid: true,
        type: "secret",
        name: "bob-key",
        userId: "user_bob",
        signInApp: null,
    },
    // Enter reports no user for x402 prepaid keys, which share one account.
    sk_prepaid: {
        valid: true,
        type: "secret",
        name: "prepaid-key",
        userId: null,
        signInApp: null,
    },
    // A check without the key's app scope, as from an older Enter.
    sk_unscoped: {
        valid: true,
        type: "secret",
        name: "unscoped",
        userId: "user_alice",
    },
    // Deleting media is secret-key only, so delete tests use these.
    sk_alice: {
        valid: true,
        type: "secret",
        name: "alice-secret",
        userId: "user_alice",
        signInApp: null,
    },
    sk_bob: {
        valid: true,
        type: "secret",
        name: "bob-secret",
        userId: "user_bob",
        signInApp: null,
    },
    // A secret key another app received through Alice's sign-in (BYOP).
    sk_alice_app2: {
        valid: true,
        type: "secret",
        name: "alice-app2",
        userId: "user_alice",
        signInApp: "pk_app_2",
    },
    // An agent run token reports its parent key's identity, type included.
    ag_alice: {
        valid: true,
        type: "secret",
        name: "alice-secret",
        userId: "user_alice",
        signInApp: null,
    },
};

function createMediaEnv(bucket = createTestR2Bucket()) {
    return {
        MEDIA_BUCKET: bucket,
        MAX_FILE_SIZE: "104857600",
        DB: env.DB,
        PRIVATE_LIBRARY_RATE_LIMITER: env.PRIVATE_LIBRARY_RATE_LIMITER,
        ENTER: env.ENTER,
        LIBRARY_RECEIPTS: env.LIBRARY_RECEIPTS,
    };
}

// Answers Enter's key check on the ENTER binding and refuses every public
// outbound request.
function mockAuth() {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        throw new Error(`Unexpected fetch: ${new Request(input, init).url}`);
    });
    vi.spyOn(env.ENTER, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        if (new URL(request.url).pathname !== "/api/account/key") {
            throw new Error(`Unexpected Enter call: ${request.url}`);
        }
        const key = (request.headers.get("authorization") ?? "").replace(
            /^Bearer /,
            "",
        );
        return Response.json(KEY_IDENTITIES[key] ?? { valid: false });
    });
}

async function seedUsers() {
    const db = drizzle(env.DB);
    const now = new Date();
    for (const id of ["user_alice", "user_bob"]) {
        await db
            .insert(userTable)
            .values({
                id,
                name: id,
                email: `${id}@test.com`,
                createdAt: now,
                updatedAt: now,
            })
            .onConflictDoNothing({ target: userTable.id });
    }
}

// Uploads a chat input as Gen does. R2 stores the first attempt's bytes, then
// fails before its library row.
function chatInputUploader() {
    let failStoredHead = true;
    const bucket = {
        head: async (key: string) => {
            const object = await env.MEDIA_BUCKET.head(key);
            if (object && failStoredHead) {
                failStoredHead = false;
                throw new Error("simulated R2 failure");
            }
            return object;
        },
        put: env.MEDIA_BUCKET.put.bind(env.MEDIA_BUCKET),
        delete: env.MEDIA_BUCKET.delete.bind(env.MEDIA_BUCKET),
    } as unknown as R2Bucket;
    return (id: string, contentType = "image/png") =>
        new MediaUpload(createExecutionContext(), {
            ...env,
            MEDIA_BUCKET: bucket,
        }).upload(new Blob([TINY_PNG]).stream(), {
            id,
            contentType,
            size: TINY_PNG.byteLength,
            uploadedBy: "user_alice",
            keyType: "chat-input",
            userId: "user_alice",
            appKeyId: "app-1",
        });
}

function sha256Hex(bytes: Uint8Array): string {
    return createHash("sha256").update(bytes).digest("hex");
}

function pngFile(name: string, bytes: Uint8Array = TINY_PNG): File {
    return new File([bytes], name, { type: "image/png" });
}

// Distinct byte content per upload, varying the same base PNG per seed.
function variant(seed: number): Uint8Array {
    const bytes = new Uint8Array(TINY_PNG);
    bytes[bytes.length - 1] = seed & 0xff;
    return bytes;
}

async function uploadViaForm(
    key: string,
    options: {
        fileName?: string;
        bytes?: Uint8Array;
        tags?: string[];
        extraFields?: Record<string, string>;
    } = {},
): Promise<{ status: number; body: UploadResponse | { error: string } }> {
    const form = new FormData();
    form.append(
        "file",
        pngFile(options.fileName ?? "test.png", options.bytes ?? TINY_PNG),
    );
    if (options.tags && options.tags.length > 0) {
        form.append("tags", options.tags.join(","));
    }
    for (const [field, value] of Object.entries(options.extraFields ?? {})) {
        form.append(field, value);
    }

    const res = await SELF.fetch("https://media.pollinations.ai/upload", {
        method: "POST",
        body: form,
        headers: { Authorization: `Bearer ${key}` },
    });
    const body = (await res.json()) as UploadResponse | { error: string };
    return { status: res.status, body };
}

describe("media.pollinations.ai", () => {
    it.each([
        "image/png",
        "audio/mpeg",
        "video/mp4",
        "model/gltf-binary",
        "image/svg+xml",
    ])(
        "stores generated %s once and serves its ID publicly",
        async (contentType) => {
            const id = "a".repeat(64);
            const ctx = createExecutionContext();
            const storage = new MediaUpload(ctx, env);
            expect(await storage.has(id)).toBe(false);
            await storage.put(
                id,
                new Response(TINY_PNG, {
                    headers: {
                        "Content-Type": contentType,
                        "X-Model-Used": "test-model",
                        "X-Usage-Completion-Audio-Tokens": "10",
                        // A stored header must not weaken the served policy.
                        "Content-Security-Policy": "default-src *",
                        "Content-Disposition": 'inline; filename="generated"',
                        "X-Custom-File-Metadata": "caller-selected",
                    },
                }),
            );
            expect(await storage.has(id)).toBe(true);
            const response = await SELF.fetch(
                `https://media.pollinations.ai/${id}`,
            );
            expect(response.status).toBe(200);
            expect(response.headers.get("content-type")).toBe(contentType);
            expect(response.headers.get("Link")).toBe(
                `<https://media.pollinations.ai/${id}>; rel="enclosure"`,
            );
            expect(response.headers.has("X-Media-URL")).toBe(false);
            expect(
                response.headers.get("Access-Control-Expose-Headers"),
            ).toContain("Link");
            expect(response.headers.get("cache-control")).toBe(
                "public, max-age=31536000, immutable",
            );
            expect(response.headers.get("content-security-policy")).toBe(
                contentType === "audio/mpeg" || contentType === "video/mp4"
                    ? "default-src 'none'; style-src 'unsafe-inline'; sandbox; media-src 'self'"
                    : "default-src 'none'; style-src 'unsafe-inline'; sandbox",
            );
            expect(response.headers.get("content-disposition")).toBe(
                'inline; filename="generated"',
            );
            expect(response.headers.get("x-custom-file-metadata")).toBe(
                "caller-selected",
            );
            expect(new Uint8Array(await response.arrayBuffer())).toEqual(
                TINY_PNG,
            );
            const cached = await storage.get(id);
            expect(cached?.headers.get("x-model-used")).toBe("test-model");
            expect(cached?.headers.get("x-usage-completion-audio-tokens")).toBe(
                "10",
            );
            await cached?.arrayBuffer();
            const head = await SELF.fetch(
                `https://media.pollinations.ai/${id}`,
                {
                    method: "HEAD",
                },
            );
            expect(head.headers.get("content-length")).toBe(
                String(TINY_PNG.byteLength),
            );
            const metadata = await SELF.fetch(
                `https://media.pollinations.ai/${id}/metadata`,
            );
            expect(await metadata.json()).toMatchObject({
                id,
                size: TINY_PNG.byteLength,
                contentType,
            });
            expect((await env.MEDIA_BUCKET.list()).objects).toHaveLength(1);
            await waitOnExecutionContext(ctx);
        },
    );

    it("reports the original Sunburst fal JPEG bytes as JPEG on existing media URLs", async () => {
        const id = "a".repeat(64);
        const ctx = createExecutionContext();
        await new MediaUpload(ctx, env).put(
            id,
            new Response(GPS_ORIENTATION_JPEG, {
                headers: {
                    "Content-Type": "image/png",
                    "Content-Disposition": 'inline; filename="sunburst.png"',
                    "X-Model-Used": "openai/gpt-image-2.6-sunburst:fal",
                },
            }),
        );
        const url = `https://media.pollinations.ai/${id}`;
        const full = await SELF.fetch(url);
        expect(full.status).toBe(200);
        expect(full.headers.get("content-type")).toBe("image/jpeg");
        expect(full.headers.get("content-disposition")).toBe(
            'inline; filename="sunburst.jpeg"',
        );
        expect(new Uint8Array(await full.arrayBuffer())).toEqual(
            GPS_ORIENTATION_JPEG,
        );

        const ranged = await SELF.fetch(url, {
            headers: { Range: "bytes=4-7" },
        });
        expect(ranged.status).toBe(206);
        expect(ranged.headers.get("content-type")).toBe("image/jpeg");
        expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(
            GPS_ORIENTATION_JPEG.slice(4, 8),
        );

        const head = await SELF.fetch(url, { method: "HEAD" });
        expect(head.headers.get("content-type")).toBe("image/jpeg");
        const metadata = await SELF.fetch(`${url}/metadata`);
        expect(await metadata.json()).toMatchObject({
            contentType: "image/jpeg",
        });
        await waitOnExecutionContext(ctx);
    });

    it("does not regenerate a missing file, but a new generation may reuse its ID", async () => {
        const id = "b".repeat(64);
        const ctx = createExecutionContext();
        const storage = new MediaUpload(ctx, env);
        await storage.put(
            id,
            new Response("first", { headers: { "Content-Type": "image/png" } }),
        );
        await env.MEDIA_BUCKET.delete(id);
        expect(await storage.has(id)).toBe(false);
        expect(await storage.get(id)).toBeNull();
        expect(
            (await SELF.fetch(`https://media.pollinations.ai/${id}`)).status,
        ).toBe(404);
        await storage.put(
            id,
            new Response("second", {
                headers: { "Content-Type": "image/png" },
            }),
        );
        expect(
            await (
                await SELF.fetch(`https://media.pollinations.ai/${id}`)
            ).text(),
        ).toBe("second");
        await waitOnExecutionContext(ctx);
    });

    it("rejects empty generation files and invalid IDs without creating objects", async () => {
        const ctx = createExecutionContext();
        const storage = new MediaUpload(ctx, env);
        await expect(
            storage.put(crypto.randomUUID(), new Response("bytes")),
        ).rejects.toThrow("Invalid generation ID");
        await expect(
            storage.put("c".repeat(64), new Response("")),
        ).rejects.toThrow("empty generated media");
        expect((await env.MEDIA_BUCKET.list()).objects).toHaveLength(0);
        await waitOnExecutionContext(ctx);
    });

    it("does not save an interrupted generation stream", async () => {
        const id = "f".repeat(64);
        const ctx = createExecutionContext();
        const storage = new MediaUpload(ctx, env);
        const response = new Response(
            new ReadableStream({
                start(controller) {
                    controller.error(new Error("Provider disconnected"));
                },
            }),
        );
        await expect(storage.put(id, response)).rejects.toThrow(
            "Provider disconnected",
        );
        expect(await storage.has(id)).toBe(false);
        await waitOnExecutionContext(ctx);
    });

    it("keeps the previous generation when a later multipart write breaks", async () => {
        const id = "a".repeat(64);
        const ctx = createExecutionContext();
        const storage = new MediaUpload(ctx, env);
        await storage.put(id, new Response(TINY_PNG));
        const multipart = vi.spyOn(env.MEDIA_BUCKET, "createMultipartUpload");
        let chunks = 0;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                if (++chunks <= 10)
                    controller.enqueue(new Uint8Array(1024 * 1024));
                else controller.error(new Error("Interrupted upload"));
            },
        });
        try {
            await expect(storage.put(id, new Response(body))).rejects.toThrow(
                "Interrupted upload",
            );
            expect(multipart).toHaveBeenCalledOnce();
            expect(await (await storage.get(id))?.bytes()).toEqual(TINY_PNG);
        } finally {
            multipart.mockRestore();
            await waitOnExecutionContext(ctx);
        }
    });

    it.each([
        ["10043", 3],
        ["10012", 1],
    ] as const)(
        "preserves terminal R2 error %s and logs the job ID and binding",
        async (code, attempts) => {
            const bucket = createTestR2Bucket();
            const error = new Error(`put: failed (${code})`);
            const put = vi.spyOn(bucket, "put").mockRejectedValue(error);
            const log = vi.spyOn(console, "error");
            try {
                const storage = new MediaUpload(
                    createExecutionContext(),
                    createMediaEnv(bucket),
                );
                await expect(
                    storage.put(
                        "e".repeat(64),
                        new Response(TINY_PNG),
                        "job-1",
                    ),
                ).rejects.toBe(error);
                expect(put).toHaveBeenCalledTimes(attempts);
                expect(log).toHaveBeenCalledWith(
                    "Failed to save generation result",
                    {
                        requestId: "job-1",
                        binding: "MEDIA_BUCKET",
                        attempt: attempts,
                        code,
                    },
                );
            } finally {
                log.mockRestore();
            }
        },
    );

    it("HEAD reads metadata without refreshing an aged generated file", async () => {
        const id = "e".repeat(64);
        const bucket = createTestR2Bucket();
        const mediaEnv = createMediaEnv(bucket);
        const ctx = createExecutionContext();
        await new MediaUpload(ctx, mediaEnv).put(id, new Response(TINY_PNG));
        const response = await app.fetch(
            new Request(`https://media.pollinations.ai/${id}`, {
                method: "HEAD",
            }),
            mediaEnv,
            ctx,
        );
        expect(response.headers.get("content-length")).toBe(
            String(TINY_PNG.byteLength),
        );
        expect(response.headers.get("Link")).toBe(
            `<https://media.pollinations.ai/${id}>; rel="enclosure"`,
        );
        expect(await response.text()).toBe("");
        await waitOnExecutionContext(ctx);
        expect(bucket.putCount).toBe(1);
    });
    beforeAll(async () => {
        await seedUsers();
    });

    beforeEach(() => {
        mockAuth();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("GET / returns service info", async () => {
        const res = await SELF.fetch("https://media.pollinations.ai/");
        const body = (await res.json()) as Record<string, unknown>;
        expect(res.status).toBe(200);
        expect(body.service).toBe("media.pollinations.ai");
    });

    it("stores streamed unlisted media for internal services", async () => {
        const bucket = createTestR2Bucket();
        const upload = await uploadUnlistedMedia(
            createMediaEnv(bucket),
            new Blob([TINY_PNG]).stream(),
            {
                contentType: "image/png",
                fileName: "ffmpeg.png",
                size: TINY_PNG.length,
            },
        );

        expect(upload.url).toBe(`https://media.pollinations.ai/${upload.id}`);
        const object = bucket.getObject(upload.id);
        expect(object?.body).toEqual(TINY_PNG);
        expect(object?.httpMetadata?.contentType).toBe("image/png");
        expect(object?.customMetadata?.uploadedBy).toBe("pollinations-service");
    });

    it("rejects invalid internal upload sizes before writing to R2", async () => {
        const bucket = createTestR2Bucket();
        const mediaEnv = {
            ...createMediaEnv(bucket),
            MAX_FILE_SIZE: "10",
        };

        await expect(
            uploadUnlistedMedia(mediaEnv, new Blob([TINY_PNG]).stream(), {
                contentType: "image/png",
                size: 0,
            }),
        ).rejects.toThrow("Media size must be a positive integer");
        await expect(
            uploadUnlistedMedia(mediaEnv, new Blob([TINY_PNG]).stream(), {
                contentType: "image/png",
                size: 11,
            }),
        ).rejects.toThrow("Media exceeds 10 bytes");
        expect(bucket.putCount).toBe(0);
    });

    it("returns expiresAt with every new link", async () => {
        const headers = { Authorization: `Bearer ${VALID_KEY}` };
        const form = new FormData();
        form.append("file", new File([TINY_PNG], "a.png"));
        const requests: RequestInit[] = [
            {
                headers: { ...headers, "Content-Type": "image/png" },
                body: new Blob([TINY_PNG]),
            },
            { headers, body: form },
            {
                headers: { ...headers, "Content-Type": "application/json" },
                body: JSON.stringify({
                    data: Buffer.from(TINY_PNG).toString("base64"),
                }),
            },
        ];
        for (const request of requests) {
            const res = await SELF.fetch(
                "https://media.pollinations.ai/upload",
                { method: "POST", ...request },
            );
            expect(res.status).toBe(200);
            const { id, expiresAt } = (await res.json()) as UploadResponse;
            const stored = await env.MEDIA_BUCKET.head(id);
            expect(Date.parse(expiresAt)).toBe(
                (stored?.uploaded.getTime() ?? 0) + R2_LIFECYCLE_TTL_MS,
            );
        }
    });

    it("reuses a caller-provided internal ID without replacing its bytes or expiry", async () => {
        const id = "d".repeat(64);
        const storage = new MediaUpload(createExecutionContext(), env);
        const input = {
            id,
            contentType: "image/png",
            size: TINY_PNG.length,
            keyType: "chat-input",
        };
        const first = await storage.upload(
            new Blob([TINY_PNG]).stream(),
            input,
        );
        await new Promise((resolve) => setTimeout(resolve, 5));
        const second = await storage.upload(
            new Blob([new Uint8Array(TINY_PNG.length)]).stream(),
            input,
        );
        expect(second.url).toBe(first.url);
        expect(second.expiresAt).toBe(first.expiresAt);
        const stored = await storage.get(id);
        expect(stored).not.toBeNull();
        expect(new Uint8Array(await stored?.arrayBuffer())).toEqual(TINY_PNG);
    });

    it("POST /upload without key returns 401", async () => {
        const res = await SELF.fetch("https://media.pollinations.ai/upload", {
            method: "POST",
            body: TINY_PNG,
            headers: { "Content-Type": "image/png" },
        });
        expect(res.status).toBe(401);
    });

    it.each([
        ["fails", () => new Response(null, { status: 500 })],
        ["redirects", () => new Response(null, { status: 302 })],
        ["sends no JSON", () => new Response("not json")],
        ["omits valid", () => Response.json({})],
    ])("answers 503, not 401, when the key check %s", async (_, response) => {
        vi.mocked(env.ENTER.fetch).mockResolvedValueOnce(response());
        const res = await SELF.fetch("https://media.pollinations.ai/upload", {
            method: "POST",
            body: TINY_PNG,
            headers: {
                Authorization: `Bearer ${VALID_KEY}`,
                "Content-Type": "image/png",
            },
        });
        expect(res.status).toBe(503);
    });

    // A public fetch through Gen would share the Workers egress IP's limit.
    it("checks keys with Enter over the service binding, not through Gen", async () => {
        const res = await SELF.fetch("https://media.pollinations.ai/upload", {
            method: "POST",
            body: TINY_PNG,
            headers: {
                Authorization: `Bearer ${VALID_KEY}`,
                "Content-Type": "image/png",
            },
        });
        expect(res.status).toBe(200);
        const [input, init] = vi.mocked(env.ENTER.fetch).mock.calls[0];
        const request = new Request(input, init);
        expect(request.url).toBe(
            "https://enter.pollinations.ai/api/account/key",
        );
        expect(request.headers.get("authorization")).toBe(
            `Bearer ${VALID_KEY}`,
        );
        expect(request.headers.has("cf-connecting-ip")).toBe(false);
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it("upload and retrieve", async () => {
        const form = new FormData();
        form.append(
            "file",
            new File([TINY_PNG], "test.png", { type: "image/png" }),
        );

        const log = vi.spyOn(console, "log");
        const uploadRes = await SELF.fetch(
            "https://media.pollinations.ai/upload",
            {
                method: "POST",
                body: form,
                headers: { Authorization: `Bearer ${VALID_KEY}` },
            },
        );
        expect(uploadRes.status).toBe(200);
        const upload = (await uploadRes.json()) as UploadResponse;
        expect(upload.id).not.toBe("");
        expect(upload.url).toContain(upload.id);
        expect(upload.contentType).toBe("image/png");
        expect(upload.size).toBe(TINY_PNG.length);

        // The file and the log line name the uploader without Enter's D1.
        const uploader = {
            uploadedBy: "alice-key",
            keyType: "secret",
            keyId: "key_alice",
            userId: "user_alice",
        };
        const stored = await env.MEDIA_BUCKET.head(upload.id);
        expect(stored?.customMetadata).toMatchObject(uploader);
        expect(log).toHaveBeenCalledWith(
            JSON.stringify({
                event: "upload",
                id: upload.id,
                size: TINY_PNG.length,
                contentType: "image/png",
                ...uploader,
            }),
        );

        // Retrieve — check Content-Disposition
        const getRes = await SELF.fetch(
            `https://media.pollinations.ai/${upload.id}`,
        );
        expect(getRes.status).toBe(200);
        expect(getRes.headers.get("content-type")).toBe("image/png");
        expect(getRes.headers.get("cache-control")).toBe(
            "private, max-age=86400",
        );
        expect(getRes.headers.get("content-disposition")).toBe(
            "inline; filename*=UTF-8''test.png",
        );
        expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
        expect(getRes.headers.get("content-security-policy")).toBe(
            "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        );
        const body = new Uint8Array(await getRes.arrayBuffer());
        expect(body.length).toBe(TINY_PNG.length);

        // HEAD
        const headRes = await SELF.fetch(
            `https://media.pollinations.ai/${upload.id}`,
            { method: "HEAD" },
        );
        expect(headRes.status).toBe(200);
        expect(headRes.headers.get("x-content-id")).toBe(upload.id);

        // Re-uploading the same bytes now yields a distinct new id.
        const dupForm = new FormData();
        dupForm.append(
            "file",
            new File([TINY_PNG], "test.png", { type: "image/png" }),
        );
        const dupRes = await SELF.fetch(
            "https://media.pollinations.ai/upload",
            {
                method: "POST",
                body: dupForm,
                headers: { Authorization: `Bearer ${VALID_KEY}` },
            },
        );
        const dup = (await dupRes.json()) as UploadResponse;
        expect(dup.id).not.toBe(upload.id);
    });

    it("serves a single byte range and rejects a range past the end", async () => {
        const uploadRes = await uploadViaForm(VALID_KEY);
        expect(uploadRes.status).toBe(200);
        const upload = uploadRes.body as UploadResponse;
        const url = `https://media.pollinations.ai/${upload.id}`;
        const size = TINY_PNG.byteLength;

        const partial = await SELF.fetch(url, {
            headers: { Range: "bytes=0-3" },
        });
        expect(partial.status).toBe(206);
        expect(partial.headers.get("content-range")).toBe(`bytes 0-3/${size}`);
        expect(partial.headers.get("content-length")).toBe("4");
        expect(partial.headers.get("accept-ranges")).toBe("bytes");
        expect(Array.from(new Uint8Array(await partial.arrayBuffer()))).toEqual(
            Array.from(TINY_PNG.slice(0, 4)),
        );

        const tail = await SELF.fetch(url, {
            headers: { Range: `bytes=${size - 4}-` },
        });
        expect(tail.status).toBe(206);
        expect(tail.headers.get("content-range")).toBe(
            `bytes ${size - 4}-${size - 1}/${size}`,
        );
        expect(Array.from(new Uint8Array(await tail.arrayBuffer()))).toEqual(
            Array.from(TINY_PNG.slice(-4)),
        );

        const suffix = await SELF.fetch(url, {
            headers: { Range: "bytes=-4" },
        });
        expect(suffix.status).toBe(206);
        expect(Array.from(new Uint8Array(await suffix.arrayBuffer()))).toEqual(
            Array.from(TINY_PNG.slice(-4)),
        );

        const pastEnd = await SELF.fetch(url, {
            headers: { Range: `bytes=${size}-` },
        });
        expect(pastEnd.status).toBe(416);
        expect(pastEnd.headers.get("content-range")).toBe(`bytes */${size}`);
        expect(await pastEnd.text()).toBe("");

        // Malformed, reversed and multi-range headers are ignored, not
        // rejected: the whole file is a valid answer to an unusable Range.
        for (const range of ["pages=1-2", "bytes=0-1,3-4", "bytes=5-2"]) {
            const full = await SELF.fetch(url, {
                headers: { Range: range },
            });
            expect(full.status).toBe(200);
            expect(new Uint8Array(await full.arrayBuffer())).toEqual(TINY_PNG);
        }

        const head = await SELF.fetch(url, {
            method: "HEAD",
            headers: { Range: "bytes=0-3" },
        });
        expect(head.status).toBe(200);
        expect(head.headers.get("content-range")).toBeNull();
        expect(head.headers.get("content-length")).toBe(String(size));
        expect(head.headers.get("x-content-size")).toBe(String(size));
        expect(await head.text()).toBe("");

        // Full responses advertise range support too.
        const full = await SELF.fetch(url);
        expect(full.headers.get("accept-ranges")).toBe("bytes");
        await full.arrayBuffer();
    });

    it("streams a raw upload and preserves its file metadata", async () => {
        const log = vi.spyOn(console, "log");
        const uploadRes = await SELF.fetch(
            "https://media.pollinations.ai/upload",
            {
                method: "POST",
                body: TINY_PNG,
                headers: {
                    Authorization: `Bearer ${VALID_KEY}`,
                    "Content-Type": "image/png",
                    "Content-Length": String(TINY_PNG.length),
                    "X-File-Name": "large-image.png",
                },
            },
        );
        expect(uploadRes.status).toBe(200);
        const upload = (await uploadRes.json()) as UploadResponse;
        expect(upload.size).toBe(TINY_PNG.length);
        expect(upload.contentType).toBe("image/png");
        const uploader = {
            uploadedBy: "alice-key",
            keyType: "secret",
            keyId: "key_alice",
            userId: "user_alice",
        };
        const stored = await env.MEDIA_BUCKET.head(upload.id);
        expect(stored?.customMetadata).toMatchObject(uploader);
        expect(log).toHaveBeenCalledWith(
            JSON.stringify({
                event: "upload",
                id: upload.id,
                size: TINY_PNG.length,
                contentType: "image/png",
                ...uploader,
            }),
        );

        const getRes = await SELF.fetch(upload.url);
        expect(getRes.headers.get("content-disposition")).toContain(
            "large-image.png",
        );
        expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(TINY_PNG);
    });

    it("serves uploaded HTML and SVG as sandboxed downloads", async () => {
        const html = new TextEncoder().encode(
            "<script>alert(document.domain)</script>",
        );
        const rawUpload = (contentType: string) =>
            SELF.fetch("https://media.pollinations.ai/upload", {
                method: "POST",
                body: html,
                headers: {
                    Authorization: `Bearer ${VALID_KEY}`,
                    "Content-Type": contentType,
                    "Content-Length": String(html.length),
                },
            });
        const form = new FormData();
        form.append(
            "file",
            new File(
                [
                    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
                ],
                "poc.svg",
                { type: "image/svg+xml" },
            ),
        );
        const formRes = await SELF.fetch(
            "https://media.pollinations.ai/upload",
            {
                method: "POST",
                body: form,
                headers: { Authorization: `Bearer ${VALID_KEY}` },
            },
        );

        for (const [uploadRes, disposition] of [
            [await rawUpload("text/html; charset=utf-8"), "attachment"],
            // Browsers take the last type in a list.
            [await rawUpload("image/png,text/html"), "attachment"],
            [await rawUpload("video/mp4,text/html"), "attachment"],
            [formRes, "attachment; filename*=UTF-8''poc.svg"],
        ] as const) {
            expect(uploadRes.status).toBe(200);
            const upload = (await uploadRes.json()) as UploadResponse;
            const getRes = await SELF.fetch(upload.url);
            expect(getRes.headers.get("content-disposition")).toBe(disposition);
            expect(getRes.headers.get("x-content-type-options")).toBe(
                "nosniff",
            );
            expect(getRes.headers.get("content-security-policy")).toBe(
                "default-src 'none'; style-src 'unsafe-inline'; sandbox",
            );
            await getRes.arrayBuffer();
        }
    });

    it("strips GPS metadata for privacy on multipart, JSON, and raw uploads", async () => {
        const stripped = await removeMetadata(GPS_ORIENTATION_JPEG, {
            preserveOrientation: true,
            preserveColorProfile: true,
        });
        expect(stripped.data).not.toEqual(GPS_ORIENTATION_JPEG);

        const authorization = `Bearer ${VALID_KEY}`;
        const multipart = new FormData();
        multipart.append(
            "file",
            new File([GPS_ORIENTATION_JPEG], "photo.jpg", {
                type: "image/jpeg",
            }),
        );
        const base64 = btoa(String.fromCharCode(...GPS_ORIENTATION_JPEG));
        const requests = [
            () =>
                SELF.fetch("https://media.pollinations.ai/upload?safe=true", {
                    method: "POST",
                    body: multipart,
                    headers: {
                        Authorization: authorization,
                        Origin: "https://client.example",
                    },
                }),
            () =>
                SELF.fetch(
                    "https://media.pollinations.ai/upload?safe=privacy",
                    {
                        method: "POST",
                        headers: {
                            Authorization: authorization,
                            "Content-Type": "application/json",
                            Origin: "https://client.example",
                        },
                        body: JSON.stringify({
                            data: `data:image/jpeg;base64,${base64}`,
                        }),
                    },
                ),
            () =>
                SELF.fetch("https://media.pollinations.ai/upload", {
                    method: "POST",
                    body: GPS_ORIENTATION_JPEG,
                    headers: {
                        Authorization: authorization,
                        "Content-Type": "image/jpeg",
                        "Content-Length": String(GPS_ORIENTATION_JPEG.length),
                        Origin: "https://client.example",
                        "Pollinations-Safe": "privacy",
                    },
                }),
        ];

        for (const request of requests) {
            const uploadRes = await request();
            expect(uploadRes.status).toBe(200);
            expect(uploadRes.headers.get("X-Safety-Applied")).toBe("privacy");
            expect(
                uploadRes.headers.get("Access-Control-Expose-Headers"),
            ).toContain("X-Safety-Applied");
            const upload = (await uploadRes.json()) as UploadResponse;
            const storedRes = await SELF.fetch(upload.url);
            expect(storedRes.status).toBe(200);
            expect(new Uint8Array(await storedRes.arrayBuffer())).toEqual(
                stripped.data,
            );
        }
    });

    it("preserves exact upload bytes without privacy and rejects processing failures", async () => {
        const form = new FormData();
        form.append(
            "file",
            new File([GPS_ORIENTATION_JPEG], "photo.jpg", {
                type: "image/jpeg",
            }),
        );
        const uploadRes = await SELF.fetch(
            "https://media.pollinations.ai/upload",
            {
                method: "POST",
                body: form,
                headers: { Authorization: `Bearer ${VALID_KEY}` },
            },
        );
        expect(uploadRes.status).toBe(200);
        expect(uploadRes.headers.has("X-Safety-Applied")).toBe(false);
        const upload = (await uploadRes.json()) as UploadResponse;
        const storedRes = await SELF.fetch(upload.url);
        expect(new Uint8Array(await storedRes.arrayBuffer())).toEqual(
            GPS_ORIENTATION_JPEG,
        );

        const invalid = await SELF.fetch(
            "https://media.pollinations.ai/upload?safe=privacy",
            {
                method: "POST",
                body: new TextEncoder().encode("not an image"),
                headers: {
                    Authorization: `Bearer ${VALID_KEY}`,
                    "Content-Type": "image/jpeg",
                    "Content-Length": "12",
                },
            },
        );
        expect(invalid.status).toBe(400);

        const unknownFeature = await SELF.fetch(
            "https://media.pollinations.ai/upload?safe=unknown",
            {
                method: "POST",
                body: form,
                headers: { Authorization: `Bearer ${VALID_KEY}` },
            },
        );
        expect(unknownFeature.status).toBe(400);

        const base64 = btoa(String.fromCharCode(...GPS_ORIENTATION_JPEG));
        const stripped = await removeMetadata(GPS_ORIENTATION_JPEG, {
            preserveOrientation: true,
            preserveColorProfile: true,
        });
        const untypedMultipart = new FormData();
        untypedMultipart.append(
            "file",
            new File([GPS_ORIENTATION_JPEG], "photo.bin", {
                type: "application/octet-stream",
            }),
        );
        const disguisedRequests = [
            () =>
                SELF.fetch(
                    "https://media.pollinations.ai/upload?safe=privacy",
                    {
                        method: "POST",
                        body: GPS_ORIENTATION_JPEG,
                        headers: {
                            Authorization: `Bearer ${VALID_KEY}`,
                            "Content-Type": "application/octet-stream",
                            "Content-Length": String(
                                GPS_ORIENTATION_JPEG.length,
                            ),
                        },
                    },
                ),
            () =>
                SELF.fetch(
                    "https://media.pollinations.ai/upload?safe=privacy",
                    {
                        method: "POST",
                        body: untypedMultipart,
                        headers: { Authorization: `Bearer ${VALID_KEY}` },
                    },
                ),
            () =>
                SELF.fetch(
                    "https://media.pollinations.ai/upload?safe=privacy",
                    {
                        method: "POST",
                        headers: {
                            Authorization: `Bearer ${VALID_KEY}`,
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify({ data: base64 }),
                    },
                ),
            () =>
                SELF.fetch(
                    "https://media.pollinations.ai/upload?safe=privacy",
                    {
                        method: "POST",
                        headers: {
                            Authorization: `Bearer ${VALID_KEY}`,
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify({
                            data: `data:image/jpeg;base64,${base64}`,
                            contentType: "application/octet-stream",
                        }),
                    },
                ),
        ];
        for (const send of disguisedRequests) {
            const res = await send();
            expect(res.status).toBe(200);
            expect(res.headers.get("X-Safety-Applied")).toBe("privacy");
            const uploaded = (await res.json()) as UploadResponse;
            const stored = await SELF.fetch(uploaded.url);
            expect(new Uint8Array(await stored.arrayBuffer())).toEqual(
                stripped.data,
            );
        }

        // HEIC container carrying a C2PA uuid box (stripped to `free`).
        const heicWithC2pa = new Uint8Array([
            0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69,
            0x63, 0x00, 0x00, 0x00, 0x00, 0x6d, 0x69, 0x66, 0x31, 0x68, 0x65,
            0x69, 0x63, 0x00, 0x00, 0x00, 0x20, 0x75, 0x75, 0x69, 0x64, 0xd8,
            0xfe, 0xc3, 0xd6, 0x1b, 0x0e, 0x48, 0x3c, 0x92, 0x97, 0x58, 0x28,
            0x87, 0x7e, 0xc4, 0x81, 0x6a, 0x75, 0x6d, 0x62, 0x01, 0x02, 0x03,
            0x04,
        ]);
        const heicStripped = await removeMetadata(heicWithC2pa, {
            preserveOrientation: true,
            preserveColorProfile: true,
        });
        expect(heicStripped.removedMetadata).toContain(
            "Content Credentials (C2PA)",
        );
        const heicRes = await SELF.fetch(
            "https://media.pollinations.ai/upload?safe=privacy",
            {
                method: "POST",
                body: heicWithC2pa,
                headers: {
                    Authorization: `Bearer ${VALID_KEY}`,
                    "Content-Type": "application/octet-stream",
                    "Content-Length": String(heicWithC2pa.length),
                },
            },
        );
        expect(heicRes.status).toBe(200);
        expect(heicRes.headers.get("X-Safety-Applied")).toBe("privacy");
        const heicUploaded = (await heicRes.json()) as UploadResponse;
        const heicStored = await SELF.fetch(heicUploaded.url);
        expect(new Uint8Array(await heicStored.arrayBuffer())).toEqual(
            heicStripped.data,
        );

        // BMP is unsupported by picscrub, so untyped BMP bytes pass through unchanged.
        const tinyBmp = new Uint8Array([
            0x42, 0x4d, 0x3a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x36,
            0x00, 0x00, 0x00, 0x28, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00,
            0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x18, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0xff, 0x00,
        ]);
        const bmpRes = await SELF.fetch(
            "https://media.pollinations.ai/upload?safe=privacy",
            {
                method: "POST",
                body: tinyBmp,
                headers: {
                    Authorization: `Bearer ${VALID_KEY}`,
                    "Content-Type": "application/octet-stream",
                    "Content-Length": String(tinyBmp.length),
                },
            },
        );
        expect(bmpRes.status).toBe(200);
        expect(bmpRes.headers.has("X-Safety-Applied")).toBe(false);
        const bmpUploaded = (await bmpRes.json()) as UploadResponse;
        const bmpStored = await SELF.fetch(bmpUploaded.url);
        expect(new Uint8Array(await bmpStored.arrayBuffer())).toEqual(tinyBmp);

        // Non-image raw uploads (single-chunk and multi-chunk) return byte for byte.
        const rawPayload = new TextEncoder().encode(
            "0123456789abcdef-not-an-image-payload-across-multiple-chunks!",
        );
        const chunkedStream = new ReadableStream<Uint8Array>({
            start(controller) {
                for (let i = 0; i < rawPayload.length; i += 7) {
                    controller.enqueue(rawPayload.subarray(i, i + 7));
                }
                controller.close();
            },
        });
        for (const makeBody of [() => rawPayload, () => chunkedStream]) {
            const rawRes = await SELF.fetch(
                "https://media.pollinations.ai/upload?safe=privacy",
                {
                    method: "POST",
                    body: makeBody(),
                    headers: {
                        Authorization: `Bearer ${VALID_KEY}`,
                        "Content-Type": "application/octet-stream",
                        "Content-Length": String(rawPayload.length),
                    },
                },
            );
            expect(rawRes.status).toBe(200);
            expect(rawRes.headers.has("X-Safety-Applied")).toBe(false);
            const rawUploaded = (await rawRes.json()) as UploadResponse;
            const rawStored = await SELF.fetch(rawUploaded.url);
            expect(new Uint8Array(await rawStored.arrayBuffer())).toEqual(
                rawPayload,
            );
        }

        // Explicitly typed non-image uploads stay untouched even if bytes look like JPEG.
        const typedVideoRes = await SELF.fetch(
            "https://media.pollinations.ai/upload?safe=privacy",
            {
                method: "POST",
                body: GPS_ORIENTATION_JPEG,
                headers: {
                    Authorization: `Bearer ${VALID_KEY}`,
                    "Content-Type": "video/mp4",
                    "Content-Length": String(GPS_ORIENTATION_JPEG.length),
                },
            },
        );
        expect(typedVideoRes.status).toBe(200);
        expect(typedVideoRes.headers.has("X-Safety-Applied")).toBe(false);
        const typedVideoUploaded =
            (await typedVideoRes.json()) as UploadResponse;
        const typedVideoStored = await SELF.fetch(typedVideoUploaded.url);
        expect(new Uint8Array(await typedVideoStored.arrayBuffer())).toEqual(
            GPS_ORIENTATION_JPEG,
        );

        // Failing stream while peeking untyped bytes releases the reader and returns JSON 500.
        const failingStream = new ReadableStream<Uint8Array>({
            pull(controller) {
                controller.error(new Error("client disconnected"));
            },
        });
        const failingRes = await app.fetch(
            new Request("https://media.pollinations.ai/upload?safe=privacy", {
                method: "POST",
                body: failingStream,
                // @ts-expect-error duplex required by Fetch for ReadableStream bodies
                duplex: "half",
                headers: {
                    Authorization: `Bearer ${VALID_KEY}`,
                    "Content-Type": "application/octet-stream",
                    "Content-Length": "128",
                },
            }),
            env,
        );
        expect(failingRes.status).toBe(500);
        expect(await failingRes.json()).toEqual({ error: "Upload failed" });
        expect(failingStream.locked).toBe(false);

        const oversized = await app.fetch(
            new Request("https://media.pollinations.ai/upload", {
                method: "POST",
                body: new Uint8Array([1]),
                headers: {
                    Authorization: `Bearer ${VALID_KEY}`,
                    "Content-Type": "image/jpeg",
                    "Content-Length": String(32 * 1024 * 1024 + 1),
                    "Pollinations-Safe": "privacy",
                },
            }),
            createMediaEnv(),
            createExecutionContext(),
        );
        expect(oversized.status).toBe(413);
    });

    it("keeps a Unicode raw-upload filename sent as RFC 8187 filename*", async () => {
        const name = "截图 📷 50%.png";
        const uploadRes = await SELF.fetch(
            "https://media.pollinations.ai/upload",
            {
                method: "POST",
                body: TINY_PNG,
                headers: {
                    Authorization: `Bearer ${VALID_KEY}`,
                    "Content-Type": "image/png",
                    "Content-Length": String(TINY_PNG.length),
                    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
                },
            },
        );
        expect(uploadRes.status).toBe(200);
        const upload = (await uploadRes.json()) as UploadResponse;

        const getRes = await SELF.fetch(upload.url);
        expect(getRes.headers.get("content-disposition")).toBe(
            `inline; filename*=UTF-8''${encodeURIComponent(name)}`,
        );
        expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(TINY_PNG);
    });

    it("keeps a Unicode multipart filename through the download header", async () => {
        // Browsers and curl send filename parameters as raw UTF-8 (RFC 7578).
        // Busboy's latin1 default used to mangle every non-ASCII name, and the
        // download header then encoded the mojibake a second time.
        for (const name of ["日本語.png", "emoji-🎉.png", "dash-—emdash.png"]) {
            const { status, body } = await uploadViaForm(VALID_KEY, {
                fileName: name,
            });
            expect(status).toBe(200);
            const upload = body as UploadResponse;

            const getRes = await SELF.fetch(upload.url);
            expect(getRes.headers.get("content-disposition")).toBe(
                `inline; filename*=UTF-8''${encodeURIComponent(name)}`,
            );
            expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(
                TINY_PNG,
            );
        }
    });

    it("percent-encodes RFC 8187 delimiters in a filename", async () => {
        const name = "it's (1)*.png";
        const { status, body } = await uploadViaForm(VALID_KEY, {
            fileName: name,
        });
        expect(status).toBe(200);
        const upload = body as UploadResponse;

        const getRes = await SELF.fetch(upload.url);
        expect(getRes.headers.get("content-disposition")).toBe(
            "inline; filename*=UTF-8''it%27s%20%281%29%2A.png",
        );
    });

    it("reads raw-upload filenames from filename* before X-File-Name", () => {
        const name = (headers: Record<string, string>) =>
            rawUploadFileName(new Headers(headers));
        expect(
            name({
                "Content-Disposition":
                    "attachment; filename*=UTF-8''%E6%88%AA%E5%9B%BE.png",
                "X-File-Name": "fallback.png",
            }),
        ).toBe("截图.png");
        expect(
            name({
                "Content-Disposition": "attachment; filename*=utf-8''%ZZ.png",
                "X-File-Name": "fallback.png",
            }),
        ).toBe("fallback.png");
        expect(name({ "X-File-Name": "100%.png" })).toBe("100%.png");
        expect(name({})).toBeUndefined();
    });

    it("rejects raw uploads without a known size or above the configured limit", async () => {
        const bucket = createTestR2Bucket();
        const mediaEnv = { ...createMediaEnv(bucket), MAX_FILE_SIZE: "3" };
        for (const [length, status] of [
            [undefined, 400],
            ["4", 413],
        ] as const) {
            const ctx = createExecutionContext();
            const res = await app.fetch(
                new Request("https://media.pollinations.ai/upload", {
                    method: "POST",
                    body: new Uint8Array([1, 2, 3, 4]),
                    headers: {
                        Authorization: `Bearer ${VALID_KEY}`,
                        "Content-Type": "application/octet-stream",
                        ...(length && { "Content-Length": length }),
                    },
                }),
                mediaEnv,
                ctx,
            );
            await waitOnExecutionContext(ctx);
            expect(res.status).toBe(status);
        }
        expect(bucket.putCount).toBe(0);
    });

    it("uploads via base64 JSON", async () => {
        const base64 = btoa(String.fromCharCode(...TINY_PNG));
        const uploadRes = await SELF.fetch(
            "https://media.pollinations.ai/upload",
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${VALID_KEY}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    data: `data:image/png;base64,${base64}`,
                    contentType: "image/png",
                    name: "test.png",
                    // JSON array form — the natural shape for a JSON API caller.
                    tags: ["gallery"],
                }),
            },
        );
        expect(uploadRes.status).toBe(200);
        const upload = (await uploadRes.json()) as UploadResponse;
        expect(upload.id).not.toBe("");
        expect(upload.contentType).toBe("image/png");
        expect(upload.size).toBe(TINY_PNG.length);
        expect(upload.tags).toEqual(["gallery"]);

        const getRes = await SELF.fetch(
            `https://media.pollinations.ai/${upload.id}`,
        );
        expect(getRes.status).toBe(200);
        const body = new Uint8Array(await getRes.arrayBuffer());
        expect(body.length).toBe(TINY_PNG.length);
    });

    it("scopes custom IDs by account, not API key or upload format", async () => {
        const first = await uploadViaForm("sk_app_alice", {
            extraFields: { id: "cover.png" },
        });
        expect(first.status).toBe(200);
        const alice = first.body as UploadResponse;
        expect(alice.id).toMatch(/^u_[a-f0-9]{64}_cover\.png$/);
        expect(alice.id).not.toContain("user_alice");
        const duplicate = await SELF.fetch(
            "https://media.pollinations.ai/upload",
            {
                method: "POST",
                headers: {
                    Authorization: "Bearer sk_alice",
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    id: "cover.png",
                    data: "AQID",
                    contentType: "audio/mpeg",
                }),
            },
        );
        expect(duplicate.status).toBe(409);
        const bob = await uploadViaForm("sk_app_bob", {
            extraFields: { id: "cover.png" },
        });
        expect(bob.status).toBe(200);
        expect((bob.body as UploadResponse).id).not.toBe(alice.id);
        const retrieved = await SELF.fetch(alice.url);
        expect(retrieved.headers.get("cache-control")).toBe("no-store");
        expect(retrieved.headers.get("content-type")).toBe("image/png");
        expect(new Uint8Array(await retrieved.arrayBuffer())).toEqual(TINY_PNG);
    });

    it("accepts JSON custom IDs without letting them select another namespace", async () => {
        const chosenId = "a".repeat(64);
        const res = await SELF.fetch("https://media.pollinations.ai/upload", {
            method: "POST",
            headers: {
                Authorization: "Bearer sk_alice",
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ id: chosenId, data: "AQID" }),
        });
        expect(res.status).toBe(200);
        const uploaded = (await res.json()) as UploadResponse;
        expect(uploaded.id).toMatch(new RegExp(`^u_[a-f0-9]{64}_${chosenId}$`));
        expect(await env.MEDIA_BUCKET.head(chosenId)).toBeNull();
        expect(
            new Uint8Array(
                await (await SELF.fetch(uploaded.url)).arrayBuffer(),
            ),
        ).toEqual(new Uint8Array([1, 2, 3]));
    });

    it("atomically rejects concurrent writes to the same custom ID", async () => {
        const attempts = await Promise.all(
            [1, 2, 3, 4].map((seed) =>
                uploadViaForm("sk_app_alice", {
                    bytes: variant(seed),
                    extraFields: { id: "race" },
                }),
            ),
        );
        expect(attempts.map(({ status }) => status).sort()).toEqual([
            200, 409, 409, 409,
        ]);
        const winner = attempts.findIndex(({ status }) => status === 200);
        const uploaded = attempts[winner].body as UploadResponse;
        expect(
            new Uint8Array(
                await (await SELF.fetch(uploaded.url)).arrayBuffer(),
            ),
        ).toEqual(variant(winner + 1));
    });

    it("rejects invalid custom IDs in both upload formats", async () => {
        for (const id of [
            "",
            "../escape",
            "a/b",
            "a%2Fb",
            "a?key=x",
            "a b",
            "a".repeat(129),
        ]) {
            expect(
                (await uploadViaForm("sk_app_alice", { extraFields: { id } }))
                    .status,
            ).toBe(400);
            const json = await SELF.fetch(
                "https://media.pollinations.ai/upload",
                {
                    method: "POST",
                    headers: {
                        Authorization: "Bearer sk_app_alice",
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({ id, data: "AQID" }),
                },
            );
            expect(json.status).toBe(400);
        }
    });

    // Publishable keys ship inside public clients, so they can't host files.
    it("refuses uploads with publishable keys", async () => {
        const { status, body } = await uploadViaForm("pk_alice");
        expect(status).toBe(403);
        expect(body).toMatchObject({
            error: "Uploading media requires a secret (sk_) API key",
        });
    });

    it("refuses uploads with prepaid keys, which have no account", async () => {
        const { status, body } = await uploadViaForm("sk_prepaid");
        expect(status).toBe(403);
        expect(body).toMatchObject({ error: PREPAID_KEY_REFUSAL });
    });

    it("refuses a key whose app scope Enter did not report", async () => {
        const response = await SELF.fetch(
            "https://media.pollinations.ai/media/mine",
            {
                headers: { Authorization: "Bearer sk_unscoped" },
            },
        );
        expect(response.status).toBe(503);
    });

    it("allows an expired unlisted custom ID to be reused", async () => {
        const first = await uploadViaForm("sk_app_alice", {
            extraFields: { id: "expiring" },
        });
        const uploaded = first.body as UploadResponse;
        await env.MEDIA_BUCKET.delete(uploaded.id);
        const replacement = new Uint8Array([...TINY_PNG, 9]);
        const second = await uploadViaForm("sk_app_alice", {
            bytes: replacement,
            extraFields: { id: "expiring" },
        });
        expect(second.status).toBe(200);
        expect((second.body as UploadResponse).id).toBe(uploaded.id);
        const retrieved = await SELF.fetch(uploaded.url);
        expect(retrieved.headers.get("cache-control")).toBe("no-store");
        expect(new Uint8Array(await retrieved.arrayBuffer())).toEqual(
            replacement,
        );
        // The stale catalog row was replaced, not kept beside or under it.
        const rows = await drizzle(env.DB)
            .select({ size: mediaItem.size })
            .from(mediaItem)
            .where(eq(mediaItem.id, uploaded.id));
        expect(rows).toEqual([{ size: replacement.byteLength }]);
    });

    it("keeps a replaced custom upload out of the old app's library if cataloging fails", async () => {
        const first = await uploadViaForm("sk_app_alice", {
            extraFields: { id: "cover" },
        });
        const { id } = first.body as UploadResponse;
        await env.MEDIA_BUCKET.delete(id);
        await env.DB.exec(
            "CREATE TRIGGER reject_catalog BEFORE UPDATE ON media_item BEGIN SELECT RAISE(FAIL, 'catalog unavailable'); END;",
        );
        try {
            const replacement = await uploadViaForm("sk_alice_app2", {
                extraFields: { id: "cover" },
            });
            expect(replacement.status).toBe(200);
        } finally {
            await env.DB.exec("DROP TRIGGER reject_catalog");
        }
        const headers = {
            Authorization: "Bearer sk_app_alice",
            "Content-Type": "application/json",
        };
        const root = "https://media.pollinations.ai/media";
        const page = await SELF.fetch(`${root}/mine`, { headers });
        expect(((await page.json()) as MediaPageResponse).items).toEqual([]);
        const object = await env.MEDIA_BUCKET.head(id);
        expect(object).toBeTruthy();
        expect(
            (
                await SELF.fetch(`${root}/${id}/extend`, {
                    method: "POST",
                    headers,
                    body: JSON.stringify({
                        storedAt: object.customMetadata.uploadedAt,
                    }),
                })
            ).status,
        ).toBe(404);
        expect(
            (await SELF.fetch(`${root}/${id}`, { method: "DELETE", headers }))
                .status,
        ).toBe(404);
        expect((await env.MEDIA_BUCKET.head(id)).version).toBe(object.version);
        await retryUploadRecords(env);
        expect(
            (
                await (
                    await SELF.fetch(`${root}/mine`, {
                        headers: { Authorization: "Bearer sk_alice_app2" },
                    })
                ).json<MediaPageResponse>()
            ).items.map((row) => row.id),
        ).toEqual([id]);
    });

    it("returns stored uploads during a catalog write failure and retries private and gallery indexing", async () => {
        await env.DB.exec(
            "CREATE TRIGGER reject_catalog BEFORE INSERT ON media_item BEGIN SELECT RAISE(FAIL, 'catalog unavailable'); END;",
        );
        const headers = { Authorization: "Bearer sk_app_alice" };
        let raw: UploadResponse;
        let tagged: UploadResponse;
        try {
            const response = await SELF.fetch(
                "https://media.pollinations.ai/upload",
                {
                    method: "POST",
                    headers: {
                        ...headers,
                        "Content-Type": "image/png",
                        "Content-Length": String(TINY_PNG.length),
                    },
                    body: TINY_PNG,
                },
            );
            expect(response.status).toBe(200);
            raw = await response.json<UploadResponse>();
            const publication = await uploadViaForm("sk_app_alice", {
                tags: ["retry"],
            });
            expect(publication.status).toBe(202);
            tagged = publication.body as UploadResponse;
            expect((await SELF.fetch(raw.url)).status).toBe(200);
        } finally {
            await env.DB.exec("DROP TRIGGER reject_catalog");
        }
        const { objects } = await env.MEDIA_BUCKET.list({
            prefix: PENDING_CATALOG_PREFIX,
        });
        expect(objects).toHaveLength(2);
        // No recovery metadata is accessible through a URL with an encoded slash.
        const markerPath = encodeURIComponent(objects[0].key);
        expect(
            (await SELF.fetch(`https://media.pollinations.ai/${markerPath}`))
                .status,
        ).toBe(404);
        expect(
            (
                await SELF.fetch(
                    `https://media.pollinations.ai/${markerPath}/metadata`,
                )
            ).status,
        ).toBe(404);
        await retryUploadRecords(env);
        expect(
            (await env.MEDIA_BUCKET.list({ prefix: PENDING_CATALOG_PREFIX }))
                .objects,
        ).toHaveLength(0);
        const page = await SELF.fetch(
            "https://media.pollinations.ai/media/mine",
            { headers },
        );
        expect(
            (await page.json<MediaPageResponse>()).items
                .map((r) => r.id)
                .sort(),
        ).toEqual([raw.id, tagged.id].sort());
        const gallery = await SELF.fetch(
            "https://media.pollinations.ai/media?tag=retry",
        );
        expect(
            (await gallery.json<MediaPageResponse>()).items.map((r) => r.id),
        ).toEqual([tagged.id]);
    });

    it("skips obsolete catalog repairs and isolates one failing record", async () => {
        await env.DB.exec(
            "CREATE TRIGGER reject_catalog BEFORE INSERT ON media_item BEGIN SELECT RAISE(FAIL, 'catalog unavailable'); END;",
        );
        const tagged = {
            tags: ["old-gallery"],
            extraFields: { id: "deferred" },
        };
        const original = await uploadViaForm("sk_app_alice", tagged);
        const aborted = await uploadViaForm("sk_app_alice");
        const recover = await uploadViaForm("sk_app_alice");
        const bob = await uploadViaForm("sk_bob");
        expect(bob.status).toBe(200);
        await env.DB.exec("DROP TRIGGER reject_catalog");
        const old = (original.body as UploadResponse).id;
        await env.MEDIA_BUCKET.delete([
            old,
            (aborted.body as UploadResponse).id,
        ]);
        await env.DB.prepare("DELETE FROM user WHERE id = 'user_bob'").run();
        const replacement = await uploadViaForm("sk_alice_app2", {
            extraFields: { id: "deferred" },
        });
        expect(replacement.status).toBe(200);
        const bad = `${PENDING_CATALOG_PREFIX}000-bad`;
        await env.MEDIA_BUCKET.put(bad, "invalid");
        await expect(retryUploadRecords(env)).rejects.toThrow(
            "1 media catalog",
        );
        expect(
            (
                await env.MEDIA_BUCKET.list({ prefix: PENDING_CATALOG_PREFIX })
            ).objects.map((o) => o.key),
        ).toEqual([bad]);
        const rows = await drizzle(env.DB).select().from(mediaItem);
        expect(rows.map((r) => r.id).sort()).toEqual(
            [old, (recover.body as UploadResponse).id].sort(),
        );
        expect(rows.find((r) => r.id === old)?.appKeyId).toBe("pk_app_2");
        expect(await drizzle(env.DB).select().from(mediaTag)).toEqual([]);
        // Bob's account went before his upload was cataloged: its file goes too.
        expect(
            await env.MEDIA_BUCKET.head((bob.body as UploadResponse).id),
        ).toBeNull();
    });

    it("deletes the files of a deleted account's uploads, and nothing else", async () => {
        const db = drizzle(env.DB);
        const ids = Array.from({ length: 101 }, (_, i) => `purge-${i}`);
        for (const id of [...ids, "bob-file", "generated-file"]) {
            await env.MEDIA_BUCKET.put(id, TINY_PNG);
        }
        for (const [i, id] of ids.entries()) {
            await db.insert(mediaItem).values({
                id,
                ownerUserId: "user_alice",
                contentType: "image/png",
                createdAt: new Date(i * 1000),
            });
        }
        await db.insert(mediaItem).values({
            id: "bob-file",
            ownerUserId: "user_bob",
            contentType: "image/png",
            createdAt: new Date(),
        });
        await db.insert(mediaTag).values({ itemId: "purge-0", tag: "gallery" });

        // Any path that deletes the account, admin removal included.
        await db.delete(userTable).where(eq(userTable.id, "user_alice"));
        expect(
            (await db.select().from(mediaItem)).map((row) => row.id),
        ).toEqual(["bob-file"]);
        // A custom ID reused by another account before the sweep keeps its file.
        await db.insert(mediaItem).values({
            id: "purge-0",
            ownerUserId: "user_bob",
            contentType: "image/png",
            createdAt: new Date(),
        });
        await purgeDeletedUploads(env);
        await purgeDeletedUploads(env);
        const left = await env.MEDIA_BUCKET.list({ prefix: "purge-" });
        expect(left.objects.map((object) => object.key)).toEqual(["purge-0"]);
        expect(
            await env.DB.prepare(
                "SELECT COUNT(*) AS n FROM media_deleted_upload",
            ).first("n"),
        ).toBe(0);
        // Generated files can be shared with other accounts.
        expect(await env.MEDIA_BUCKET.head("bob-file")).not.toBeNull();
        expect(await env.MEDIA_BUCKET.head("generated-file")).not.toBeNull();
    });

    it("answers a recorded upload even if its repair marker cannot be removed, and drops the marker of a taken ID", async () => {
        const remove = env.MEDIA_BUCKET.delete.bind(env.MEDIA_BUCKET);
        const spy = vi
            .spyOn(env.MEDIA_BUCKET, "delete")
            .mockImplementation(async (keys) => {
                if (
                    [keys]
                        .flat()
                        .some((key) => key.startsWith(PENDING_CATALOG_PREFIX))
                )
                    throw new Error("R2 unavailable");
                return remove(keys);
            });
        const custom = { extraFields: { id: "taken" } };
        try {
            expect((await uploadViaForm("sk_alice", custom)).status).toBe(200);
        } finally {
            spy.mockRestore();
        }
        const markers = async () =>
            (await env.MEDIA_BUCKET.list({ prefix: PENDING_CATALOG_PREFIX }))
                .objects;
        expect(await markers()).toHaveLength(1);
        await retryUploadRecords(env);
        expect(await markers()).toEqual([]);
        expect((await uploadViaForm("sk_alice", custom)).status).toBe(409);
        expect(await markers()).toEqual([]);
    });

    it("repairs a ready upload queued behind a full page of uploads still storing their bytes", async () => {
        const record = (id: string, storedAt: string) => ({
            id,
            ownerUserId: "user_alice",
            appKeyId: null,
            contentType: "image/png",
            name: "",
            size: TINY_PNG.byteLength,
            storedAt,
            tags: [],
        });
        const start = Date.now() - 60_000;
        for (let i = 0; i < 50; i++) {
            await deferUploadRecord(env, {
                ...record(`waiting-${i}`, new Date(start + i).toISOString()),
                beforeStore: true,
            });
        }
        const storedAt = new Date().toISOString();
        await env.MEDIA_BUCKET.put("ready", TINY_PNG, {
            customMetadata: { uploadedAt: storedAt },
        });
        await deferUploadRecord(env, record("ready", storedAt));

        await retryUploadRecords(env);
        const rows = await drizzle(env.DB).select().from(mediaItem);
        expect(rows.map((row) => row.id)).toEqual(["ready"]);
        expect(
            (await env.MEDIA_BUCKET.list({ prefix: PENDING_CATALOG_PREFIX }))
                .objects,
        ).toHaveLength(50);
    });

    it("deletes an upload stopped before its library row with its account, without a retry", async () => {
        // The Worker stops between storing the bytes and any library record:
        // the catalog insert fails, and so does the fallback repair marker.
        await env.DB.exec(
            "CREATE TRIGGER reject_catalog BEFORE INSERT ON media_item BEGIN SELECT RAISE(FAIL, 'catalog unavailable'); END;",
        );
        const put = env.MEDIA_BUCKET.put.bind(env.MEDIA_BUCKET);
        let markers = 0;
        const spy = vi
            .spyOn(env.MEDIA_BUCKET, "put")
            .mockImplementation((key, ...rest) => {
                if (key.startsWith(PENDING_CATALOG_PREFIX) && markers++ % 2)
                    throw new Error("Worker stopped");
                return put(key, ...rest);
            });
        try {
            const raw = await SELF.fetch(
                "https://media.pollinations.ai/upload",
                {
                    method: "POST",
                    headers: {
                        Authorization: "Bearer sk_app_alice",
                        "Content-Type": "image/png",
                        "Content-Length": String(TINY_PNG.length),
                    },
                    body: TINY_PNG,
                },
            );
            expect(raw.status).toBe(500);
            await raw.arrayBuffer();
            expect((await uploadViaForm("sk_app_alice")).status).toBe(500);
        } finally {
            spy.mockRestore();
            await env.DB.exec("DROP TRIGGER reject_catalog");
        }
        const stored = async () =>
            (await env.MEDIA_BUCKET.list()).objects.filter(
                (object) => !object.key.startsWith(PENDING_CATALOG_PREFIX),
            );
        expect(await stored()).toHaveLength(2);

        await env.DB.prepare("DELETE FROM user WHERE id = 'user_alice'").run();
        await retryUploadRecords(env);
        expect(await stored()).toEqual([]);
        expect(
            (await env.MEDIA_BUCKET.list({ prefix: PENDING_CATALOG_PREFIX }))
                .objects,
        ).toEqual([]);
    });

    it("deletes a chat input stopped before its library row with its account, without a retry", async () => {
        const id = "e".repeat(64);
        await expect(chatInputUploader()(id)).rejects.toThrow();
        expect(await drizzle(env.DB).select().from(mediaItem)).toEqual([]);
        // The marker of an upload still storing its bytes waits for them.
        await deferUploadRecord(env, {
            id: "f".repeat(64),
            ownerUserId: "user_alice",
            appKeyId: null,
            contentType: "image/png",
            name: "",
            size: TINY_PNG.byteLength,
            storedAt: new Date().toISOString(),
            tags: [],
            beforeStore: true,
        });
        await env.DB.prepare("DELETE FROM user WHERE id = 'user_alice'").run();
        await retryUploadRecords(env);
        expect(await env.MEDIA_BUCKET.head(id)).toBeNull();
        const markers = async () =>
            (await env.MEDIA_BUCKET.list({ prefix: PENDING_CATALOG_PREFIX }))
                .objects;
        expect(await markers()).toHaveLength(1);
        const clock = vi
            .spyOn(Date, "now")
            .mockReturnValue(Date.now() + 2 * 3_600_000);
        try {
            await retryUploadRecords(env);
        } finally {
            clock.mockRestore();
        }
        expect(await markers()).toEqual([]);
    });

    it("lists an app's chat inputs in the owner's library, even after a failed attempt", async () => {
        const id = "c".repeat(64);
        const pdf = "d".repeat(64);
        const upload = chatInputUploader();
        await expect(upload(id)).rejects.toThrow();
        const db = drizzle(env.DB);
        expect(await db.select().from(mediaItem)).toEqual([]);
        // Gen's retry records the stored file once.
        await upload(id);
        await upload(id);
        await upload(pdf, "application/pdf");
        const object = await env.MEDIA_BUCKET.head(id);
        expect(object?.httpMetadata?.cacheControl).toBe(
            DELETABLE_CACHE_CONTROL,
        );
        const library = createMediaEnv(env.MEDIA_BUCKET);
        const page = await listLibrary(library, "user_alice", "app-1", {
            limit: 5,
            source: "uploaded",
        });
        expect(page).toMatchObject({
            items: expect.arrayContaining([
                expect.objectContaining({ id, canDelete: true }),
                expect.objectContaining({ id: pdf }),
            ]),
        });
        expect(
            await extendLibrary(
                library,
                "user_alice",
                "app-1",
                id,
                object?.customMetadata?.uploadedAt ?? "",
            ),
        ).toHaveProperty("expiresAt");

        await db.delete(userTable).where(eq(userTable.id, "user_alice"));
        await purgeDeletedUploads(env);
        expect(await env.MEDIA_BUCKET.head(id)).toBeNull();
        expect(await env.MEDIA_BUCKET.head(pdf)).toBeNull();
    });

    it("prunes missing untagged rows and reschedules live uploads using their latest R2 write", async () => {
        const [live, gone, tagged] = await Promise.all([
            uploadViaForm("sk_app_alice"),
            uploadViaForm("sk_app_alice"),
            uploadViaForm("sk_app_alice", { tags: ["gallery"] }),
        ]);
        const id = (response: typeof live) =>
            (response.body as UploadResponse).id;
        await env.MEDIA_BUCKET.delete([id(gone), id(tagged)]);
        await env.DB.prepare(
            "UPDATE media_item SET check_after = 1 WHERE check_after IS NOT NULL",
        ).run();
        await pruneExpiredUploads(env);
        const db = drizzle(env.DB);
        const rows = await db.select().from(mediaItem);
        expect(rows.map((r) => r.id).sort()).toEqual(
            [id(live), id(tagged)].sort(),
        );
        expect(
            rows.find((r) => r.id === id(live))?.checkAfter?.getTime(),
        ).toBeGreaterThan(Date.now() + 29 * 86400000);
        expect(rows.find((r) => r.id === id(tagged))?.checkAfter).toBeNull();
    });

    it("reserves published custom IDs until their gallery entries are deleted", async () => {
        const first = await uploadViaForm("sk_app_alice", {
            tags: ["gallery"],
            extraFields: { id: "published" },
        });
        expect(first.status).toBe(200);
        const uploaded = first.body as UploadResponse;
        await env.MEDIA_BUCKET.delete(uploaded.id);
        const duplicate = await uploadViaForm("sk_app_alice", {
            extraFields: { id: "published" },
        });
        expect(duplicate.status).toBe(409);
        expect(await env.MEDIA_BUCKET.head(uploaded.id)).toBeNull();
        const removed = await SELF.fetch(
            `https://media.pollinations.ai/media/${uploaded.id}`,
            {
                method: "DELETE",
                headers: { Authorization: "Bearer sk_alice" },
            },
        );
        expect(removed.status).toBe(200);
        expect(
            (
                await uploadViaForm("sk_app_alice", {
                    tags: ["new-gallery"],
                    extraFields: { id: "published" },
                })
            ).status,
        ).toBe(200);
    });

    it("documents custom IDs in both Scalar upload schemas", async () => {
        const response = await SELF.fetch(
            "https://media.pollinations.ai/openapi.json",
        );
        const schema = await response.json();
        for (const format of ["multipart/form-data", "application/json"]) {
            const path = [
                "paths",
                "/upload",
                "post",
                "requestBody",
                "content",
                format,
                "schema",
            ];
            expect(schema).toHaveProperty(
                [...path, "properties", "id", "type"],
                "string",
            );
            expect(schema).toHaveProperty(
                [...path, "required"],
                format === "multipart/form-data" ? ["file"] : ["data"],
            );
        }
        expect(schema).toHaveProperty([
            "paths",
            "/upload",
            "post",
            "responses",
            "409",
        ]);
    });

    it("documents the stored-file Link header for GET and HEAD", async () => {
        const response = await SELF.fetch(
            "https://media.pollinations.ai/openapi.json",
        );
        const schema = await response.json();
        for (const method of ["get", "head"]) {
            expect(schema).toHaveProperty(
                [
                    "paths",
                    "/{id}",
                    method,
                    "responses",
                    "200",
                    "headers",
                    "Link",
                ],
                expect.objectContaining({
                    schema: { type: "string" },
                    example: expect.stringMatching(
                        /^<https:\/\/media\.pollinations\.ai\/[^>]+>; rel="enclosure"$/,
                    ),
                }),
            );
        }
    });

    it("validates the documented JSON upload shape", async () => {
        for (const body of [null, { data: "AAAA", tags: [42] }]) {
            const res = await SELF.fetch(
                "https://media.pollinations.ai/upload",
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${VALID_KEY}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify(body),
                },
            );
            expect(res.status).toBe(400);
            expect(((await res.json()) as { error: string }).error).toContain(
                "Invalid JSON body",
            );
        }
    });

    it("rejects an unsupported upload content type with 400", async () => {
        const res = await SELF.fetch("https://media.pollinations.ai/upload", {
            method: "POST",
            body: TINY_PNG,
            headers: { Authorization: `Bearer ${VALID_KEY}` },
        });
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain("Unsupported content type");
    });

    it("matches multipart and JSON upload types by case-insensitive media type essence", async () => {
        const jsonBody = JSON.stringify({
            data: Buffer.from([1, 2, 3]).toString("base64"),
            contentType: "image/png",
        });
        const jsonRes = await SELF.fetch(
            "https://media.pollinations.ai/upload",
            {
                method: "POST",
                body: jsonBody,
                headers: {
                    Authorization: `Bearer ${VALID_KEY}`,
                    "Content-Type": "Application/JSON; Charset=UTF-8",
                    "Content-Length": String(
                        new TextEncoder().encode(jsonBody).byteLength,
                    ),
                },
            },
        );
        expect(jsonRes.status).toBe(200);
        const jsonUpload = (await jsonRes.json()) as UploadResponse;
        expect(jsonUpload).toMatchObject({
            contentType: "image/png",
            size: 3,
        });
        expect(
            new Uint8Array(
                await (await SELF.fetch(jsonUpload.url)).arrayBuffer(),
            ),
        ).toEqual(new Uint8Array([1, 2, 3]));

        const boundary = "upper-multipart";
        const prefix = new TextEncoder().encode(
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="upper.png"\r\nContent-Type: image/png\r\n\r\n`,
        );
        const suffix = new TextEncoder().encode(`\r\n--${boundary}--\r\n`);
        const multipartRes = await SELF.fetch(
            "https://media.pollinations.ai/upload",
            {
                method: "POST",
                body: new Blob([prefix, TINY_PNG, suffix]),
                headers: {
                    Authorization: `Bearer ${VALID_KEY}`,
                    "Content-Type": `Multipart/Form-Data; boundary=${boundary}`,
                    "Content-Length": String(
                        prefix.byteLength + TINY_PNG.length + suffix.byteLength,
                    ),
                },
            },
        );
        expect(multipartRes.status).toBe(200);
        const multipartUpload = (await multipartRes.json()) as UploadResponse;
        expect(multipartUpload).toMatchObject({
            contentType: "image/png",
            size: TINY_PNG.length,
        });
        const multipartGet = await SELF.fetch(multipartUpload.url);
        expect(new Uint8Array(await multipartGet.arrayBuffer())).toEqual(
            TINY_PNG,
        );
    });

    it("stores JSON-derived raw media types as raw uploads, not base64 JSON", async () => {
        const raw = new TextEncoder().encode(
            '[{"op":"add","path":"/a","value":1}]',
        );
        const res = await SELF.fetch("https://media.pollinations.ai/upload", {
            method: "POST",
            body: raw,
            headers: {
                Authorization: `Bearer ${VALID_KEY}`,
                "Content-Type": "application/json-patch+json",
                "Content-Length": String(raw.byteLength),
            },
        });
        expect(res.status).toBe(200);
        const upload = (await res.json()) as UploadResponse;
        expect(upload).toMatchObject({
            contentType: "application/json-patch+json",
            size: raw.byteLength,
        });
        const stored = await SELF.fetch(upload.url);
        expect(new Uint8Array(await stored.arrayBuffer())).toEqual(raw);
    });

    it("applies the size limit to file bytes, not total request bytes", async () => {
        const bucket = createTestR2Bucket();
        const form = new FormData();
        form.append(
            "file",
            new File([new Uint8Array([1, 2])], "tiny.bin", {
                type: "application/octet-stream",
            }),
        );

        const ctx = createExecutionContext();
        const res = await app.fetch(
            new Request("https://media.pollinations.ai/upload", {
                method: "POST",
                body: form,
                headers: {
                    Authorization: `Bearer ${VALID_KEY}`,
                    "Content-Length": "1000",
                },
            }),
            {
                ...createMediaEnv(bucket),
                MAX_FILE_SIZE: "3",
            },
            ctx,
        );
        await waitOnExecutionContext(ctx);

        expect(res.status).toBe(200);
        expect(((await res.json()) as UploadResponse).size).toBe(2);
    });

    it.each([
        ["exactly 25 MiB", 25 * 1024 * 1024, true, 200],
        ["25 MiB and one byte", 25 * 1024 * 1024 + 1, true, 413],
        [
            "25 MiB and one byte, no Content-Length",
            25 * 1024 * 1024 + 1,
            false,
            413,
        ],
    ])("answers a JSON upload of %s", async (_, size, withLength, status) => {
        // Base64 of `size` zero bytes, without building the bytes.
        const tail = ["", "AA==", "AAA="][size % 3];
        const json = JSON.stringify({
            data: "A".repeat(Math.floor(size / 3) * 4) + tail,
        });
        const ctx = createExecutionContext();
        const res = await app.fetch(
            new Request("https://media.pollinations.ai/upload", {
                method: "POST",
                body: new Blob([json]).stream(),
                headers: {
                    Authorization: `Bearer ${VALID_KEY}`,
                    "Content-Type": "application/json",
                    // Passed straight to the handler, a body sets no length.
                    ...(withLength && {
                        "Content-Length": String(
                            new TextEncoder().encode(json).byteLength,
                        ),
                    }),
                },
            }),
            createMediaEnv(),
            ctx,
        );
        await waitOnExecutionContext(ctx);
        expect(res.status).toBe(status);
        if (status === 200) {
            expect(((await res.json()) as UploadResponse).size).toBe(size);
        }
    });

    it("stops a JSON upload without Content-Length at the buffered limit", async () => {
        const chunk = new Uint8Array(1024 * 1024).fill(65);
        let sent = 0;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                // Past the 25 MiB file limit as base64, plus framing slack.
                if (sent++ < 36) controller.enqueue(chunk);
                else controller.close();
            },
        });
        const ctx = createExecutionContext();
        const res = await app.fetch(
            new Request("https://media.pollinations.ai/upload", {
                method: "POST",
                body,
                headers: {
                    Authorization: `Bearer ${VALID_KEY}`,
                    "Content-Type": "application/json",
                },
            }),
            createMediaEnv(),
            ctx,
        );
        await waitOnExecutionContext(ctx);
        expect(res.status).toBe(413);
    });

    it("rejects oversized requests before reading their bodies", async () => {
        for (const contentType of [
            "multipart/form-data; boundary=test",
            "application/json",
        ]) {
            const ctx = createExecutionContext();
            const res = await app.fetch(
                new Request("https://media.pollinations.ai/upload", {
                    method: "POST",
                    body: "invalid body",
                    headers: {
                        Authorization: `Bearer ${VALID_KEY}`,
                        "Content-Type": contentType,
                        "Content-Length": String(
                            contentType.includes("multipart/form-data")
                                ? 500 * 1024 * 1024
                                : 200 * 1024 * 1024,
                        ),
                    },
                }),
                {
                    ...createMediaEnv(),
                    MAX_FILE_SIZE: String(400 * 1024 * 1024),
                },
                ctx,
            );
            await waitOnExecutionContext(ctx);
            expect(res.status).toBe(413);
        }
    });

    it("streams a multipart file while preserving fields sent after it", async () => {
        const size = 8 * 1024 * 1024 + 17;
        const bytes = new Uint8Array(size);
        bytes[0] = 37;
        bytes[size - 1] = 91;
        const id = `large-${crypto.randomUUID()}`;
        const form = new FormData();
        form.append(
            "file",
            new File([bytes], "large.bin", {
                type: "application/octet-stream",
            }),
        );
        form.append("tags", "large-test");
        form.append("id", id);

        const uploadRes = await SELF.fetch(
            "https://media.pollinations.ai/upload",
            {
                method: "POST",
                body: form,
                headers: { Authorization: `Bearer ${VALID_KEY}` },
            },
        );
        expect(uploadRes.status, await uploadRes.clone().text()).toBe(200);
        const upload = (await uploadRes.json()) as UploadResponse;
        expect(upload.size).toBe(size);
        expect(upload.tags).toEqual(["large-test"]);
        expect(upload.id).toContain(id);

        const stored = await env.MEDIA_BUCKET.get(upload.id);
        expect(stored?.size).toBe(size);
        expect(stored?.httpMetadata?.cacheControl).toBe("no-store");
        const received = new Uint8Array(
            (await stored?.arrayBuffer()) || new ArrayBuffer(),
        );
        expect(received[0]).toBe(37);
        expect(received[size - 1]).toBe(91);

        const galleryRes = await SELF.fetch(
            "https://media.pollinations.ai/media?tag=large-test",
        );
        const gallery = (await galleryRes.json()) as MediaPageResponse;
        expect(gallery.items.some((item) => item.id === upload.id)).toBe(true);

        const retry = new FormData();
        retry.append("file", new File([bytes], "large.bin"));
        retry.append("id", id);
        const retryRes = await SELF.fetch(
            "https://media.pollinations.ai/upload",
            {
                method: "POST",
                body: retry,
                headers: { Authorization: `Bearer ${VALID_KEY}` },
            },
        );
        expect(retryRes.status).toBe(409);

        const pending = await env.MEDIA_BUCKET.list({ prefix: "pending/" });
        expect(pending.objects).toHaveLength(0);
    }, 30_000);

    it("preserves the default MIME type when FormData omits the file type", async () => {
        const form = new FormData();
        form.append("file", new File([TINY_PNG], "untyped.png"));
        const response = await SELF.fetch(
            "https://media.pollinations.ai/upload",
            {
                method: "POST",
                body: form,
                headers: { Authorization: `Bearer ${VALID_KEY}` },
            },
        );
        expect(response.status).toBe(200);
        expect(((await response.json()) as UploadResponse).contentType).toBe(
            "application/octet-stream",
        );
    });

    it("types a multipart file part sent without Content-Type by its extension", async () => {
        // Python requests sends `files={"file": open(...)}` parts with no
        // Content-Type; RFC 7578 makes that text/plain.
        const upload = async (fileName: string, bytes: Uint8Array) => {
            const boundary = "untyped-part";
            const body = new Blob([
                `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\n\r\n`,
                bytes,
                `\r\n--${boundary}--\r\n`,
            ]);
            const response = await SELF.fetch(
                "https://media.pollinations.ai/upload",
                {
                    method: "POST",
                    body,
                    headers: {
                        Authorization: `Bearer ${VALID_KEY}`,
                        "Content-Type": `multipart/form-data; boundary=${boundary}`,
                    },
                },
            );
            expect(response.status).toBe(200);
            return (await response.json()) as UploadResponse;
        };

        const image = await upload("cat.png", TINY_PNG);
        expect(image.contentType).toBe("image/png");
        const served = await SELF.fetch(image.url);
        expect(served.headers.get("content-type")).toBe("image/png");
        expect(served.headers.get("content-disposition")).toMatch(/^inline;/);
        await served.arrayBuffer();

        const notes = await upload(
            "notes.txt",
            new TextEncoder().encode("hello"),
        );
        expect(notes.contentType).toBe("text/plain");
    });

    it("stops a multipart upload at the file-byte limit and clears staged parts", async () => {
        const fileSize = 8 * 1024 * 1024 + 17;
        const form = new FormData();
        form.append(
            "file",
            new File([new Uint8Array(fileSize)], "too-large.bin"),
        );
        const ctx = createExecutionContext();
        const response = await app.fetch(
            new Request("https://media.pollinations.ai/upload", {
                method: "POST",
                body: form,
                headers: { Authorization: `Bearer ${VALID_KEY}` },
            }),
            {
                ...createMediaEnv(env.MEDIA_BUCKET),
                MAX_FILE_SIZE: String(fileSize - 1),
            },
            ctx,
        );
        await waitOnExecutionContext(ctx);
        expect(response.status).toBe(413);
        expect(
            (await env.MEDIA_BUCKET.list({ prefix: "pending/" })).objects,
        ).toHaveLength(0);
    }, 30_000);

    it("rejects empty files, invalid base64, and malformed JSON with 400", async () => {
        const emptyForm = new FormData();
        emptyForm.append(
            "file",
            new File([], "empty.png", { type: "image/png" }),
        );
        const emptyRes = await SELF.fetch(
            "https://media.pollinations.ai/upload",
            {
                method: "POST",
                body: emptyForm,
                headers: { Authorization: `Bearer ${VALID_KEY}` },
            },
        );
        expect(emptyRes.status).toBe(400);

        const badBase64 = await SELF.fetch(
            "https://media.pollinations.ai/upload",
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${VALID_KEY}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ data: "!!!not-base64!!!" }),
            },
        );
        expect(badBase64.status).toBe(400);

        const extraComma = await SELF.fetch(
            "https://media.pollinations.ai/upload",
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${VALID_KEY}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    data: `data:image/png;base64,${btoa(String.fromCharCode(...TINY_PNG))},AAAA`,
                }),
            },
        );
        expect(extraComma.status).toBe(400);

        const badJson = await SELF.fetch(
            "https://media.pollinations.ai/upload",
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${VALID_KEY}`,
                    "Content-Type": "application/json",
                },
                body: "{not json",
            },
        );
        expect(badJson.status).toBe(400);
    });

    it("refreshes uploaded media TTL on aged GET", async () => {
        const bucket = createTestR2Bucket();
        const mediaEnv = createMediaEnv(bucket);
        const uploadCtx = createExecutionContext();

        const uploadForm = new FormData();
        uploadForm.append("file", pngFile("ttl.png"));
        const uploadRes = await app.fetch(
            new Request("https://media.pollinations.ai/upload", {
                method: "POST",
                body: uploadForm,
                headers: { Authorization: `Bearer ${VALID_KEY}` },
            }),
            mediaEnv,
            uploadCtx,
        );
        await waitOnExecutionContext(uploadCtx);

        expect(uploadRes.status).toBe(200);
        const upload = (await uploadRes.json()) as UploadResponse;
        // The file and its repair marker.
        expect(bucket.putCount).toBe(2);

        const getCtx = createExecutionContext();
        const getRes = await app.fetch(
            new Request(`https://media.pollinations.ai/${upload.id}`),
            mediaEnv,
            getCtx,
        );
        const body = new Uint8Array(await getRes.arrayBuffer());
        await waitOnExecutionContext(getCtx);

        expect(getRes.status).toBe(200);
        expect(body.length).toBe(TINY_PNG.length);
        expect(bucket.putCount).toBe(3);
    });

    it("real R2 aged seek skips rewrite and byte zero refreshes", async () => {
        const id = "range-real-r2-probe";
        const bytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]);
        await env.MEDIA_BUCKET.put(id, bytes, {
            httpMetadata: { contentType: "video/mp4" },
        });
        const put = vi.spyOn(env.MEDIA_BUCKET, "put");
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 86400000);
        try {
            for (const range of [undefined, "bytes=0-3"]) {
                const ctx = createExecutionContext();
                const response = await app.fetch(
                    new Request(
                        `https://media.pollinations.ai/${id}?download=1`,
                        {
                            headers: range ? { Range: range } : {},
                        },
                    ),
                    env,
                    ctx,
                );
                expect(response.status).toBe(range ? 206 : 200);
                expect(response.headers.get("content-disposition")).toMatch(
                    /^attachment/,
                );
                expect(response.headers.get("content-security-policy")).toBe(
                    "default-src 'none'; style-src 'unsafe-inline'; sandbox",
                );
                expect(new Uint8Array(await response.arrayBuffer())).toEqual(
                    range ? bytes.slice(0, 4) : bytes,
                );
                await waitOnExecutionContext(ctx);
                expect(put).not.toHaveBeenCalled();
            }
            for (const [range, count] of [
                ["bytes=4-7", 0],
                ["bytes=0-3", 1],
            ] as const) {
                const ctx = createExecutionContext();
                const response = await app.fetch(
                    new Request(`https://media.pollinations.ai/${id}`, {
                        headers: { Range: range },
                    }),
                    env,
                    ctx,
                );
                expect(response.status).toBe(206);
                await response.arrayBuffer();
                await waitOnExecutionContext(ctx);
                expect(put).toHaveBeenCalledTimes(count);
            }
            const fullCtx = createExecutionContext();
            const full = await app.fetch(
                new Request(`https://media.pollinations.ai/${id}`),
                env,
                fullCtx,
            );
            expect(full.status).toBe(200);
            expect(new Uint8Array(await full.arrayBuffer())).toEqual(bytes);
            await waitOnExecutionContext(fullCtx);
        } finally {
            vi.restoreAllMocks();
        }
    });

    it("identical uploads get distinct ids", async () => {
        const form1 = new FormData();
        form1.append(
            "file",
            new File([TINY_PNG], "a.png", { type: "image/png" }),
        );
        const form2 = new FormData();
        form2.append(
            "file",
            new File([TINY_PNG], "a.png", { type: "image/png" }),
        );

        const res1 = await SELF.fetch("https://media.pollinations.ai/upload", {
            method: "POST",
            body: form1,
            headers: { Authorization: `Bearer ${VALID_KEY}` },
        });
        const res2 = await SELF.fetch("https://media.pollinations.ai/upload", {
            method: "POST",
            body: form2,
            headers: { Authorization: `Bearer ${VALID_KEY}` },
        });

        const upload1 = (await res1.json()) as UploadResponse;
        const upload2 = (await res2.json()) as UploadResponse;
        expect(upload1.id).not.toBe(upload2.id);
    });

    it("GET /:nonexistent-id returns 404", async () => {
        const res = await SELF.fetch(
            "https://media.pollinations.ai/does-not-exist",
        );
        expect(res.status).toBe(404);
    });

    it("retrieves a legacy content-hash-keyed object by its old URL", async () => {
        // Before this change, blobs were stored under a 16-hex content hash and
        // served at /:hash. Those objects still live in R2 under the hash key.
        // Retrieval is now key-agnostic (R2.get(id)), so the old URL must still
        // resolve. Seed such an object directly, bypassing upload.
        const bucket = createTestR2Bucket();
        const legacyHash = "a3f2b1c4d5e6f7a8";
        await bucket.put(legacyHash, TINY_PNG, {
            httpMetadata: { contentType: "image/png" },
            customMetadata: { originalName: "legacy.png" },
        });

        const ctx = createExecutionContext();
        const res = await app.fetch(
            new Request(`https://media.pollinations.ai/${legacyHash}`),
            createMediaEnv(bucket),
            ctx,
        );
        const body = new Uint8Array(await res.arrayBuffer());
        await waitOnExecutionContext(ctx);

        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toBe("image/png");
        expect(res.headers.get("x-content-id")).toBe(legacyHash);
        expect(res.headers.get("content-disposition")).toContain("legacy.png");
        expect(body.length).toBe(TINY_PNG.length);
    });

    it("tagged upload is published to the tag gallery, without owner fields", async () => {
        const { status, body } = await uploadViaForm("sk_app_alice", {
            fileName: "gallery-a.png",
            bytes: variant(1),
            tags: ["Sunset "],
        });
        expect(status).toBe(200);
        const upload = body as UploadResponse;
        expect(upload.tags).toEqual(["sunset"]);

        // Published uploads are deletable, so retrieval and metadata must not
        // remain in browser or intermediary caches after deletion.
        const getRes = await SELF.fetch(upload.url);
        expect(getRes.headers.get("cache-control")).toBe("no-store");
        await getRes.arrayBuffer();
        const metadataRes = await SELF.fetch(`${upload.url}/metadata`);
        expect(metadataRes.headers.get("cache-control")).toBe("no-store");
        const headRes = await SELF.fetch(upload.url, { method: "HEAD" });
        expect(headRes.headers.get("cache-control")).toBe("no-store");

        const galleryRes = await SELF.fetch(
            "https://media.pollinations.ai/media?tag=sunset",
        );
        expect(galleryRes.status).toBe(200);
        const gallery = (await galleryRes.json()) as MediaPageResponse;
        expect(gallery.items.map((i) => i.url)).toContain(upload.url);
        for (const item of gallery.items) {
            expect(item).not.toHaveProperty("ownerUserId");
            expect(item).not.toHaveProperty("appKeyId");
        }

        // Tag lookups normalize like the write side — case must not matter.
        const upperRes = await SELF.fetch(
            "https://media.pollinations.ai/media?tag=SUNSET",
        );
        expect(upperRes.status).toBe(200);
        const upperGallery = (await upperRes.json()) as MediaPageResponse;
        expect(upperGallery.items.map((i) => i.url)).toContain(upload.url);
    });

    it("untagged upload is cataloged for its owner but in no gallery", async () => {
        const { status, body } = await uploadViaForm("sk_app_alice", {
            fileName: "untagged.png",
            bytes: variant(2),
        });
        expect(status).toBe(200);
        const upload = body as UploadResponse;
        expect(upload.tags).toBeUndefined();

        // A catalog row without tags: listed for its owner, published nowhere.
        const db = drizzle(env.DB);
        const rows = await db
            .select({ ownerUserId: mediaItem.ownerUserId })
            .from(mediaItem)
            .where(eq(mediaItem.id, upload.id));
        expect(rows).toEqual([{ ownerUserId: "user_alice" }]);

        const galleryRes = await SELF.fetch(
            "https://media.pollinations.ai/media?tag=some-other-tag",
        );
        const gallery = (await galleryRes.json()) as MediaPageResponse;
        expect(gallery.items.map((i) => i.url)).not.toContain(upload.url);

        // The blob itself is still retrievable by its unguessable id.
        // (Consume the body: an unread R2 stream keeps storage handles open
        // and trips vitest-pool-workers' isolated-storage stacking.)
        const getRes = await SELF.fetch(
            `https://media.pollinations.ai/${upload.id}`,
        );
        expect(getRes.status).toBe(200);
        await getRes.arrayBuffer();
    });

    it("stamps owner and app from the verified key, ignoring spoofed form fields", async () => {
        const alice = await uploadViaForm("sk_app_alice", {
            fileName: "spoof-alice.png",
            bytes: variant(3),
            tags: ["spoof-test"],
            extraFields: {
                owner: "user_bob",
                app: "pk_app_evil",
                byopClientKeyId: "pk_app_evil",
            },
        });
        expect(alice.status).toBe(200);
        const aliceUpload = alice.body as UploadResponse;

        // The catalog row carries the identity attested by /account/key —
        // sk_app_alice → user_alice via app pk_app_1 — not the form fields.
        const db = drizzle(env.DB);
        const [row] = await db
            .select({
                ownerUserId: mediaItem.ownerUserId,
                appKeyId: mediaItem.appKeyId,
            })
            .from(mediaItem)
            .where(eq(mediaItem.id, aliceUpload.id));
        expect(row).toEqual({
            ownerUserId: "user_alice",
            appKeyId: "pk_app_1",
        });
    });

    it("rejects invalid tags with 400", async () => {
        const upperCase = await uploadViaForm("sk_app_alice", {
            fileName: "bad-tag-1.png",
            bytes: variant(5),
            tags: ["UPPER CASE!"],
        });
        expect(upperCase.status).toBe(400);
        expect((upperCase.body as { error: string }).error).toMatch(
            /UPPER CASE!/,
        );

        const leadingDash = await uploadViaForm("sk_app_alice", {
            fileName: "bad-tag-2.png",
            bytes: variant(6),
            tags: ["-leading"],
        });
        expect(leadingDash.status).toBe(400);
        expect((leadingDash.body as { error: string }).error).toMatch(
            /-leading/,
        );
    });

    it("does not treat singular tag as catalog metadata", async () => {
        const res = await uploadViaForm("sk_app_alice", {
            fileName: "singular-tag-ignored.png",
            bytes: variant(30),
            extraFields: { tag: "legacy" },
        });
        expect(res.status).toBe(200);
        const upload = res.body as UploadResponse;
        expect(upload.tags).toBeUndefined();

        const galleryRes = await SELF.fetch(
            "https://media.pollinations.ai/media?tag=legacy",
        );
        const gallery = (await galleryRes.json()) as MediaPageResponse;
        expect(gallery.items.map((i) => i.url)).not.toContain(upload.url);
    });

    it("does not accept undocumented upload tags from the query string", async () => {
        const form = new FormData();
        form.append("file", pngFile("query-tag.png", variant(31)));
        const res = await SELF.fetch(
            "https://media.pollinations.ai/upload?tags=query-tag",
            {
                method: "POST",
                body: form,
                headers: { Authorization: `Bearer ${VALID_KEY}` },
            },
        );
        expect(res.status).toBe(200);
        const upload = (await res.json()) as UploadResponse;
        expect(upload.tags).toBeUndefined();

        const galleryRes = await SELF.fetch(
            "https://media.pollinations.ai/media?tag=query-tag",
        );
        const gallery = (await galleryRes.json()) as MediaPageResponse;
        expect(gallery.items.map((item) => item.id)).not.toContain(upload.id);
    });

    it("rejects more than 8 tags with 400", async () => {
        const tags = Array.from({ length: 9 }, (_, i) => `tag${i}`);
        const res = await uploadViaForm("sk_app_alice", {
            fileName: "too-many-tags.png",
            bytes: variant(7),
            tags,
        });
        expect(res.status).toBe(400);
    });

    it("re-uploading the same bytes creates a distinct item, not a merge", async () => {
        const first = await uploadViaForm("sk_app_alice", {
            fileName: "merge.png",
            bytes: variant(10),
            tags: ["first-tag"],
        });
        expect(first.status).toBe(200);
        const firstUpload = first.body as UploadResponse;

        const second = await uploadViaForm("sk_app_alice", {
            fileName: "merge.png",
            bytes: variant(10),
            tags: ["second-tag"],
        });
        expect(second.status).toBe(200);
        const secondUpload = second.body as UploadResponse;
        // Each upload is its own item now (no content dedup).
        expect(secondUpload.id).not.toBe(firstUpload.id);

        // Each item lands only in its own tag's gallery.
        const firstGallery = (await (
            await SELF.fetch(
                "https://media.pollinations.ai/media?tag=first-tag",
            )
        ).json()) as MediaPageResponse;
        expect(firstGallery.items.map((i) => i.url)).toContain(firstUpload.url);
        expect(firstGallery.items.map((i) => i.url)).not.toContain(
            secondUpload.url,
        );

        const secondGallery = (await (
            await SELF.fetch(
                "https://media.pollinations.ai/media?tag=second-tag",
            )
        ).json()) as MediaPageResponse;
        expect(secondGallery.items.map((i) => i.url)).toContain(
            secondUpload.url,
        );
        expect(secondGallery.items.map((i) => i.url)).not.toContain(
            firstUpload.url,
        );
    });

    it("galleries order by upload time (createdAt)", async () => {
        const tag = "order-tag";
        const first = await uploadViaForm("sk_app_alice", {
            fileName: "order-a.png",
            bytes: variant(60),
            tags: [tag],
        });
        const second = await uploadViaForm("sk_app_alice", {
            fileName: "order-b.png",
            bytes: variant(61),
            tags: [tag],
        });
        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        const a = first.body as UploadResponse;
        const b = second.body as UploadResponse;

        // Backdate deterministically: a older than b. The upload id is the
        // item id, so update the row directly. Ordering is by createdAt.
        const db = drizzle(env.DB);
        const backdate = async (id: string, epochSeconds: number) => {
            await db
                .update(mediaItem)
                .set({ createdAt: new Date(epochSeconds * 1000) })
                .where(eq(mediaItem.id, id));
        };
        await backdate(a.id, 1000);
        await backdate(b.id, 2000);

        const galleryRes = await SELF.fetch(
            `https://media.pollinations.ai/media?tag=${tag}`,
        );
        const gallery = (await galleryRes.json()) as MediaPageResponse;
        const urls = gallery.items.map((i) => i.url);
        expect(urls).toEqual([b.url, a.url]);
        const aItem = gallery.items.find((i) => i.url === a.url);
        expect(new Date(aItem?.createdAt as string).getTime()).toBe(1000_000);
    });

    it("paginates a tag gallery newest-first with a keyset cursor", async () => {
        const tag = "pagination-tag";
        const uploads: UploadResponse[] = [];
        for (let i = 0; i < 3; i++) {
            const { status, body } = await uploadViaForm("sk_app_alice", {
                fileName: `page-${i}.png`,
                bytes: variant(20 + i),
                tags: [tag],
            });
            expect(status).toBe(200);
            uploads.push(body as UploadResponse);
        }

        // Uploads can land within the same wall-clock second (createdAt is
        // second-resolution), which would make "newest first" ambiguous.
        // Force distinct, strictly increasing timestamps directly in D1 so
        // the ordering assertions below are deterministic. The gallery sorts
        // by upload time (mediaItem.created_at).
        const db = drizzle(env.DB);
        for (let i = 0; i < uploads.length; i++) {
            const when = new Date((1000 + i) * 1000);
            await db
                .update(mediaItem)
                .set({ createdAt: when })
                .where(eq(mediaItem.id, uploads[i].id));
        }

        const page1Res = await SELF.fetch(
            `https://media.pollinations.ai/media?tag=${tag}&limit=2`,
        );
        expect(page1Res.status).toBe(200);
        const page1 = (await page1Res.json()) as MediaPageResponse;
        expect(page1.items).toHaveLength(2);
        expect(page1.nextCursor).not.toBeNull();
        expect(page1.hasMore).toBe(true);
        // Newest first: the most recently uploaded item leads the page.
        expect(page1.items[0].url).toBe(uploads[2].url);
        expect(page1.items[1].url).toBe(uploads[1].url);

        const page2Res = await SELF.fetch(
            `https://media.pollinations.ai/media?tag=${tag}&limit=2&cursor=${encodeURIComponent(
                page1.nextCursor as string,
            )}`,
        );
        expect(page2Res.status).toBe(200);
        const page2 = (await page2Res.json()) as MediaPageResponse;
        expect(page2.items).toHaveLength(1);
        expect(page2.items[0].url).toBe(uploads[0].url);
        expect(page2.nextCursor).toBeNull();
        expect(page2.hasMore).toBe(false);
    });

    it("validates the limit query param: valid passes, malformed 400s", async () => {
        // A well-formed integer limit is accepted.
        const ok = await SELF.fetch(
            "https://media.pollinations.ai/media?tag=sunset&limit=10",
        );
        expect(ok.status).toBe(200);

        // Non-numeric, out-of-range, and repeated (hono flattens repeats to an
        // array) limits are malformed scalar params → 400 in {error} shape.
        for (const q of [
            "limit=abc",
            "limit=0",
            "limit=1000",
            "limit=1&limit=2",
        ]) {
            const res = await SELF.fetch(
                `https://media.pollinations.ai/media?tag=sunset&${q}`,
            );
            expect(res.status, q).toBe(400);
            const body = (await res.json()) as { error: string };
            expect(body.error, q).toContain("limit");
        }

        // A garbage cursor is a 400 in the same {error} shape, not a 500.
        const badCursor = await SELF.fetch(
            "https://media.pollinations.ai/media?tag=sunset&cursor=not-a-cursor",
        );
        expect(badCursor.status).toBe(400);
        expect(((await badCursor.json()) as { error: string }).error).toContain(
            "cursor",
        );
    });

    it("GET /media requires a tag; galleries need no auth at all", async () => {
        // No tag → 400 in the same {error} shape as every other error.
        const noTag = await SELF.fetch("https://media.pollinations.ai/media");
        expect(noTag.status).toBe(400);
        const noTagBody = (await noTag.json()) as { error: string };
        expect(noTagBody.error).toContain("tag");

        // A whitespace-only tag normalizes to empty → also 400.
        const emptyTag = await SELF.fetch(
            "https://media.pollinations.ai/media?tag=%20",
        );
        expect(emptyTag.status).toBe(400);

        // A tag gallery is browsable with no key at all.
        const publicGallery = await SELF.fetch(
            "https://media.pollinations.ai/media?tag=sunset",
        );
        expect(publicGallery.status).toBe(200);
    });

    // R2 rejects more than 8,192 bytes of object metadata, so an uncapped
    // filename past that made the upload 500.
    describe("upload filename cap", () => {
        const longName = `${"n".repeat(9000)}.png`;

        it("multipart upload with a 9 KB filename succeeds with a truncated name", async () => {
            const { status, body } = await uploadViaForm("sk_app_alice", {
                fileName: longName,
                bytes: variant(60),
            });
            expect(status).toBe(200);
            const uploaded = body as UploadResponse;
            expect(uploaded.id).not.toBe("");

            const getRes = await SELF.fetch(
                `https://media.pollinations.ai/${uploaded.id}`,
            );
            expect(getRes.status).toBe(200);
            const disposition = getRes.headers.get("content-disposition") || "";
            expect(disposition.length).toBeLessThan(600);
            expect(disposition).toContain("n".repeat(200));
        });

        it("JSON upload with a 9 KB name succeeds with a truncated name", async () => {
            const res = await SELF.fetch(
                "https://media.pollinations.ai/upload",
                {
                    method: "POST",
                    body: JSON.stringify({
                        data: Buffer.from(variant(61)).toString("base64"),
                        contentType: "image/png",
                        name: longName,
                    }),
                    headers: {
                        Authorization: `Bearer ${VALID_KEY}`,
                        "Content-Type": "application/json",
                    },
                },
            );
            expect(res.status).toBe(200);
            const uploaded = (await res.json()) as UploadResponse;

            const getRes = await SELF.fetch(
                `https://media.pollinations.ai/${uploaded.id}`,
            );
            expect(getRes.status).toBe(200);
            const disposition = getRes.headers.get("content-disposition") || "";
            expect(disposition.length).toBeLessThan(600);
            expect(disposition).toContain("n".repeat(200));
        });

        it("cuts the name between characters, not inside an emoji", async () => {
            const kept = `${"a".repeat(252)}😀`;
            const res = await SELF.fetch(
                "https://media.pollinations.ai/upload",
                {
                    method: "POST",
                    body: JSON.stringify({
                        data: Buffer.from(variant(63)).toString("base64"),
                        contentType: "image/png",
                        name: `${kept}.png`,
                    }),
                    headers: {
                        Authorization: `Bearer ${VALID_KEY}`,
                        "Content-Type": "application/json",
                    },
                },
            );
            expect(res.status).toBe(200);
            const { id } = (await res.json()) as UploadResponse;

            const stored = await env.MEDIA_BUCKET.head(id);
            expect(stored?.customMetadata?.originalName).toBe(kept);
            const getRes = await SELF.fetch(
                `https://media.pollinations.ai/${id}`,
            );
            expect(getRes.headers.get("content-disposition")).toContain(
                encodeURIComponent(kept),
            );
        });
    });

    it("removes a generated file from one app's list or from every list, and a later delivery restores it", async () => {
        const id = "d".repeat(64);
        const object = await env.MEDIA_BUCKET.put(id, TINY_PNG, {
            httpMetadata: { contentType: "image/png" },
            customMetadata: {
                keyType: "generation",
                uploadedAt: new Date(Date.now() - 40 * 86400000).toISOString(),
            },
        });
        const storedAt = object.customMetadata.uploadedAt;
        const delivered = Math.floor(Date.now() / 1000) - 100;
        // Its receipt has expired; one app's Extend row keeps it listed.
        const keep = env.DB.prepare(
            "INSERT OR REPLACE INTO media_extension (owner_user_id, app_id, id, stored_at, received_at, expires_at) VALUES ('user_alice', ?, ?, ?, ?, ?)",
        );
        const later = Date.now() + 86400000;
        await keep.bind("app-1", id, storedAt, delivered, later).run();
        // Stands in for Tinybird: a dashboard removal ('') applies everywhere.
        const removed: { app: string; id: string; at: number }[] = [];
        const receipts: {
            id: string;
            stored_at: string;
            received_at: number;
        }[] = [];
        const library = {
            ...createMediaEnv(env.MEDIA_BUCKET),
            LIBRARY_RECEIPTS: {
                list: async () => receipts,
                removals: async (
                    _user: string,
                    app: string | null,
                    ids: string[],
                ) =>
                    ids.flatMap((file) => {
                        const at = Math.max(
                            0,
                            ...removed
                                .filter(
                                    (row) =>
                                        row.id === file &&
                                        (row.app === "" || row.app === app),
                                )
                                .map((row) => row.at),
                        );
                        return at ? [{ id: file, removed_at: at }] : [];
                    }),
                remove: async (
                    _user: string,
                    app: string | null,
                    file: string,
                ) => {
                    removed.push({
                        app: app ?? "",
                        id: file,
                        at: Math.floor(Date.now() / 1000),
                    });
                },
            },
        };
        const listed = async (app: string | null) => {
            const page = await listLibrary(library, "user_alice", app, {
                limit: 5,
            });
            if (page === 429) throw new Error("rate limited");
            return page.items.map((item) => item.id);
        };

        expect(await listed(null)).toEqual([id]);
        expect(
            await removeFromLibrary(library, "user_alice", "app-1", id),
        ).toEqual({ removed: true, id });
        expect(await listed("app-1")).toEqual([]);
        // The app's own Extend row still keeps the file in the dashboard.
        expect(await listed(null)).toEqual([id]);
        expect(
            await removeFromLibrary(library, "user_bob", null, id),
        ).toBeNull();

        expect(
            await removeFromLibrary(library, "user_alice", null, id),
        ).toEqual({ removed: true, id });
        expect(await listed(null)).toEqual([]);
        // Removing it again, a retry say, stores no second record.
        expect(
            await removeFromLibrary(library, "user_alice", null, id),
        ).toEqual({ removed: true, id });
        expect(removed).toHaveLength(2);
        // An Extend that read the old delivery and writes after the removal
        // doesn't bring it back, and a new Extend is refused.
        await keep.bind("", id, storedAt, delivered, later).run();
        expect(await listed(null)).toEqual([]);
        expect(
            await extendLibrary(library, "user_alice", null, id, storedAt),
        ).toBeNull();
        // A delivery after the removal shows it again and can be extended,
        // though the saved Extend rows still predate the removal.
        receipts.push({
            id,
            stored_at: storedAt,
            received_at: removed[1].at + 1,
        });
        expect(await listed(null)).toEqual([id]);
        expect(
            await extendLibrary(library, "user_alice", null, id, storedAt),
        ).toMatchObject({ expiresAt: expect.any(String) });

        await env.DB.prepare(
            "INSERT INTO media_item (id, owner_user_id, content_type, stored_at, created_at) VALUES ('u_kept', 'user_alice', 'image/png', '2026-01-01T00:00:00.000Z', 1)",
        ).run();
        expect(
            await removeFromLibrary(library, "user_alice", null, "u_kept"),
        ).toBeNull();
        expect(removed).toHaveLength(2);
    });

    it("removing a never-extended generated file twice is an idempotent retry", async () => {
        const id = "e".repeat(64);
        const removed: {
            user: string;
            app: string;
            id: string;
            at: number;
        }[] = [];
        const receipts = [
            {
                id,
                stored_at: "2026-01-01T00:00:00.000Z",
                received_at: Math.floor(Date.now() / 1000) - 100,
            },
        ];
        const removalAt = (user: string, app: string | null) =>
            Math.max(
                0,
                ...removed
                    .filter(
                        (row) =>
                            row.user === user &&
                            row.id === id &&
                            (row.app === "" || row.app === app),
                    )
                    .map((row) => row.at),
            );
        const library = {
            ...createMediaEnv(env.MEDIA_BUCKET),
            LIBRARY_RECEIPTS: {
                // Stands in for Tinybird: a removal hides earlier receipts.
                list: async (user: string, app: string | null) =>
                    user === "user_alice"
                        ? receipts.filter(
                              (row) => row.received_at > removalAt(user, app),
                          )
                        : [],
                removals: async (user: string, app: string | null) => {
                    const at = removalAt(user, app);
                    return at ? [{ id, removed_at: at }] : [];
                },
                remove: async (user: string, app: string | null) => {
                    removed.push({
                        user,
                        app: app ?? "",
                        id,
                        at: Math.floor(Date.now() / 1000),
                    });
                },
            },
        };

        expect(
            await removeFromLibrary(library, "user_alice", null, id),
        ).toEqual({ removed: true, id });
        // No Extend row was ever saved, so the retry sees neither a receipt
        // nor an extension; it must still succeed without a second record.
        expect(
            await removeFromLibrary(library, "user_alice", null, id),
        ).toEqual({ removed: true, id });
        expect(removed).toHaveLength(1);
        expect(
            await removeFromLibrary(library, "user_bob", null, id),
        ).toBeNull();
    });

    it("lists a cached file for both recipients and retains only the account that extends it", async () => {
        const id = "c".repeat(64);
        const initial = await env.MEDIA_BUCKET.put(id, TINY_PNG, {
            httpMetadata: { contentType: "image/png" },
            customMetadata: {
                keyType: "generation",
                uploadedAt: new Date(Date.now() - 16 * 86400000).toISOString(),
            },
        });
        const storedAt = initial.customMetadata.uploadedAt;
        const receipt = {
            id,
            stored_at: storedAt,
            received_at: Math.floor(Date.now() / 1000),
        };
        const receipts = new Map([
            ["user_alice", [receipt]],
            ["user_bob", [receipt]],
        ]);
        const library = {
            ...createMediaEnv(env.MEDIA_BUCKET),
            LIBRARY_RECEIPTS: {
                removals: async () => [],
                remove: async () => {},
                list: async (owner: string, app: string | null) =>
                    app === null || app === "app-1"
                        ? (receipts.get(owner) ?? [])
                        : [],
            },
        };
        for (const owner of receipts.keys()) {
            const page = await listLibrary(library, owner, null, { limit: 5 });
            expect(page).toMatchObject({
                items: [
                    { id, source: "generated", storedAt, canDelete: false },
                ],
            });
        }
        expect((await env.MEDIA_BUCKET.head(id)).version).toBe(initial.version);
        expect(
            await extendLibrary(library, "user_alice", "app-2", id, storedAt),
        ).toBeNull();

        const later = initial.uploaded.getTime() + 16 * 86400000;
        const clock = vi.spyOn(Date, "now").mockReturnValue(later);
        await env.DB.exec(
            "CREATE TRIGGER reject_extension BEFORE INSERT ON media_extension BEGIN SELECT RAISE(FAIL, 'simulate unavailable D1 write'); END;",
        );
        try {
            await expect(
                extendLibrary(library, "user_alice", "app-1", id, storedAt),
            ).rejects.toThrow();
        } finally {
            await env.DB.exec("DROP TRIGGER reject_extension");
            clock.mockRestore();
        }
        const current = await env.MEDIA_BUCKET.head(id);
        expect(current.version).not.toBe(initial.version);
        const extended = await extendLibrary(
            library,
            "user_alice",
            "app-1",
            id,
            storedAt,
        );
        expect((await env.MEDIA_BUCKET.head(id)).version).toBe(current.version);
        expect(extended).toHaveProperty(
            "expiresAt",
            new Date(current.uploaded.getTime() + 30 * 86400000).toISOString(),
        );
        expect(
            await listLibrary(library, "user_alice", null, { limit: 5 }),
        ).toHaveProperty("items.length", 1);
        receipts.clear();
        expect(
            await listLibrary(library, "user_alice", null, { limit: 5 }),
        ).toHaveProperty("items.length", 1);
        expect(
            await listLibrary(library, "user_alice", "app-2", { limit: 5 }),
        ).toHaveProperty("items.length", 0);
        expect(
            await listLibrary(library, "user_bob", null, { limit: 5 }),
        ).toHaveProperty("items.length", 0);
        await env.MEDIA_BUCKET.put(id, TINY_PNG, {
            httpMetadata: { contentType: "image/png" },
            customMetadata: {
                keyType: "generation",
                uploadedAt: new Date(later).toISOString(),
            },
        });
        expect(
            await listLibrary(library, "user_alice", null, { limit: 5 }),
        ).toHaveProperty("items.length", 0);
        expect(
            await extendLibrary(library, "user_alice", null, id, storedAt),
        ).toBeNull();
    });

    it("extends a nearly expired receipt on a recently refreshed object and lists a later cache hit once", async () => {
        const id = "a".repeat(64);
        const day = 86400000;
        const old = Math.floor((Date.now() - 29 * day) / 1000);
        const storedAt = new Date(old * 1000).toISOString();
        const object = await env.MEDIA_BUCKET.put(id, TINY_PNG, {
            httpMetadata: { contentType: "image/png" },
            customMetadata: { keyType: "generation", uploadedAt: storedAt },
        });
        let receiptTime = old;
        const library = {
            ...createMediaEnv(env.MEDIA_BUCKET),
            LIBRARY_RECEIPTS: {
                removals: async () => [],
                remove: async () => {},
                list: async (
                    _user: string,
                    _app: string | null,
                    query: { before_time?: number },
                ) =>
                    query.before_time !== undefined &&
                    receiptTime >= query.before_time
                        ? []
                        : [
                              {
                                  id,
                                  received_at: receiptTime,
                                  stored_at: storedAt,
                              },
                          ],
            },
        };
        const before = await listLibrary(library, "user_alice", null, {
            limit: 1,
        });
        expect(before).toHaveProperty(
            "items.0.expiresAt",
            new Date(old * 1000 + 30 * day).toISOString(),
        );
        const confirmed = await extendLibrary(
            library,
            "user_alice",
            null,
            id,
            storedAt,
        );
        const expectedExpiry = new Date(
            object.uploaded.getTime() + 30 * day,
        ).toISOString();
        expect(confirmed).toEqual({ expiresAt: expectedExpiry });
        expect((await env.MEDIA_BUCKET.head(id)).version).toBe(object.version);

        receiptTime = Math.floor(Date.now() / 1000);
        const first = await listLibrary(library, "user_alice", null, {
            limit: 1,
        });
        if (first === 429 || !first.nextCursor)
            throw new Error("Missing generation cursor");
        expect(first.items.map((row) => row.id)).toEqual([id]);
        expect(first.items[0].expiresAt).toBe(expectedExpiry);
        expect(first.items[0].createdAt).toBe(
            new Date(receiptTime * 1000).toISOString(),
        );
        const next = await listLibrary(library, "user_alice", null, {
            limit: 1,
            cursor: first.nextCursor,
        });
        expect(next).toMatchObject({ items: [], hasMore: false });
    });

    it("does not restore the old object when a generation is replaced during Extend", async () => {
        const bucket = env.MEDIA_BUCKET;
        const id = "e".repeat(64);
        const storedAt = new Date().toISOString();
        const initial = await bucket.put(id, TINY_PNG, {
            httpMetadata: { contentType: "image/png" },
            customMetadata: { keyType: "generation", uploadedAt: storedAt },
        });
        const later = initial.uploaded.getTime() + 16 * 86400000;
        const replacedTime = new Date(later).toISOString();
        const nativePut = bucket.put.bind(bucket);
        vi.spyOn(bucket, "put").mockImplementationOnce(
            async (key, body, options) => {
                await nativePut(key, TINY_PNG, {
                    httpMetadata: { contentType: "image/png" },
                    customMetadata: {
                        keyType: "generation",
                        uploadedAt: replacedTime,
                    },
                });
                return nativePut(key, body, options);
            },
        );
        vi.spyOn(Date, "now").mockReturnValue(later);
        const result = await extendLibrary(
            {
                ...createMediaEnv(bucket),
                LIBRARY_RECEIPTS: {
                    removals: async () => [],
                    remove: async () => {},
                    list: async () => [
                        {
                            id,
                            stored_at: storedAt,
                            received_at: Math.floor(
                                initial.uploaded.getTime() / 1000,
                            ),
                        },
                    ],
                },
            },
            "user_alice",
            null,
            id,
            storedAt,
        );
        expect(result).toBeNull();
        expect((await bucket.head(id)).customMetadata.uploadedAt).toBe(
            replacedTime,
        );
    });

    it("searches upload names and tags, generated models, and filters by source and type", async () => {
        const upload = async (fileName: string, n: number, tags?: string[]) =>
            (
                (
                    await uploadViaForm("sk_alice", {
                        fileName,
                        bytes: variant(n),
                        tags,
                    })
                ).body as UploadResponse
            ).id;
        const named = await upload("Beach_100%.png", 70);
        const lookalike = await upload("beachx100.png", 71);
        const tagged = await upload("other.png", 72, ["holiday-2026"]);

        const generatedId = "d".repeat(64);
        const generated = await env.MEDIA_BUCKET.put(generatedId, TINY_PNG, {
            httpMetadata: { contentType: "image/png" },
            customMetadata: {
                keyType: "generation",
                uploadedAt: new Date().toISOString(),
                "header_x-model-used":
                    "black-forest-labs/flux.1-schnell:deepinfra",
            },
        });
        // Tinybird applies the model and type filters; this stands in for it.
        const lookups: { model?: string; media_type?: string }[] = [];
        const library = {
            ...createMediaEnv(env.MEDIA_BUCKET),
            LIBRARY_RECEIPTS: {
                removals: async () => [],
                remove: async () => {},
                list: async (
                    _owner: string,
                    _app: string | null,
                    options: { model?: string; media_type?: string },
                ) => {
                    lookups.push(options);
                    const matches =
                        (!options.model ||
                            "black-forest-labs/flux.1-schnell:deepinfra".includes(
                                options.model.toLowerCase(),
                            )) &&
                        (!options.media_type || options.media_type === "image");
                    return matches
                        ? [
                              {
                                  id: generatedId,
                                  stored_at:
                                      generated.customMetadata.uploadedAt,
                                  received_at: Math.floor(Date.now() / 1000),
                              },
                          ]
                        : [];
                },
            },
        };
        const list = async (options: Partial<ListOptions>) => {
            const page = await listLibrary(library, "user_alice", null, {
                limit: 25,
                ...options,
            });
            if (page === 429) throw new Error("rate limited");
            return page.items;
        };
        const ids = async (options: Partial<ListOptions>) =>
            (await list(options)).map((item) => item.id);

        // Case-insensitive; % and _ match themselves, not any character.
        expect(await ids({ q: "beach_100%" })).toEqual([named]);
        expect(await ids({ q: "X100" })).toEqual([lookalike]);
        expect(await ids({ q: "holiday" })).toEqual([tagged]);
        expect(await ids({ q: "no-such-file" })).toEqual([]);
        // A search also asks Tinybird for generated files by model.
        expect(lookups.at(-1)).toMatchObject({ model: "no-such-file" });
        expect(await ids({ q: "SCHNELL" })).toEqual([generatedId]);
        // The whole id is searchable: a suffix can name a distinct model.
        expect(await ids({ q: "deepinfra" })).toEqual([generatedId]);
        expect(await ids({ q: "schnell", source: "uploaded" })).toEqual([]);
        expect(await ids({ type: "audio" })).toEqual([]);
        expect(lookups.at(-1)).toMatchObject({ media_type: "audio" });
        expect(await ids({ type: "image", source: "uploaded" })).toEqual(
            expect.arrayContaining([named, lookalike, tagged]),
        );
        const pdf = await SELF.fetch("https://media.pollinations.ai/upload", {
            method: "POST",
            body: new TextEncoder().encode("%PDF-1.4"),
            headers: {
                Authorization: "Bearer sk_alice",
                "Content-Type": "application/pdf",
            },
        });
        const { id: pdfId } = (await pdf.json()) as UploadResponse;
        // Generated files are never "other", so Tinybird isn't asked.
        const asked = lookups.length;
        expect(await ids({ type: "other" })).toEqual([pdfId]);
        expect(lookups).toHaveLength(asked);

        const all = await list({});
        expect(all.find((item) => item.id === named)?.name).toBe(
            "Beach_100%.png",
        );
        expect(all.find((item) => item.id === generatedId)).toMatchObject({
            name: null,
            model: "black-forest-labs/flux.1-schnell:deepinfra",
        });
        expect(all.find((item) => item.id === named)?.model).toBeNull();
        const uploaded = await ids({ source: "uploaded" });
        expect(uploaded).toContain(named);
        expect(uploaded).not.toContain(generatedId);
        const generatedOnly = await ids({ source: "generated" });
        expect(generatedOnly).toContain(generatedId);
        expect(generatedOnly).not.toContain(named);
    });

    it("filters an extended file by its model and type after its receipt expires", async () => {
        const id = "e".repeat(64);
        const object = await env.MEDIA_BUCKET.put(id, TINY_PNG, {
            httpMetadata: { contentType: "image/png" },
            customMetadata: {
                keyType: "generation",
                uploadedAt: new Date(Date.now() - 16 * 86400000).toISOString(),
                "header_x-model-used": "bytedance/seedream-4.0",
            },
        });
        const storedAt = object.customMetadata.uploadedAt;
        let receipts = [
            {
                id,
                stored_at: storedAt,
                received_at: Math.floor(Date.now() / 1000),
            },
        ];
        const library = {
            ...createMediaEnv(env.MEDIA_BUCKET),
            LIBRARY_RECEIPTS: {
                list: async () => receipts,
                removals: async () => [],
                remove: async () => {},
            },
        };
        expect(
            await extendLibrary(
                library,
                "user_bob",
                "app-filter",
                id,
                storedAt,
            ),
        ).not.toBeNull();
        receipts = [];
        const ids = async (options: Partial<ListOptions>) => {
            const page = await listLibrary(library, "user_bob", "app-filter", {
                limit: 5,
                ...options,
            });
            if (page === 429) throw new Error("rate limited");
            return page.items.map((item) => item.id);
        };
        expect(await ids({})).toEqual([id]);
        expect(await ids({ q: "SEEDREAM" })).toEqual([id]);
        expect(await ids({ q: "flux" })).toEqual([]);
        expect(await ids({ type: "image" })).toEqual([id]);
        expect(await ids({ type: "video" })).toEqual([]);
        expect(await ids({ q: "seedream", type: "image" })).toEqual([id]);
        expect(await ids({ q: "flux" })).toEqual([]);
        expect(await ids({ type: "audio" })).toEqual([]);
    });

    it("backfills names of uploads cataloged without one", async () => {
        const storedAt = new Date().toISOString();
        const add = async (id: string, version: string) => {
            await env.MEDIA_BUCKET.put(id, TINY_PNG, {
                customMetadata: {
                    uploadedAt: version,
                    originalName: "old.png",
                },
            });
            await env.DB.prepare(
                "INSERT INTO media_item (id, owner_user_id, content_type, stored_at, created_at) VALUES (?, 'user_alice', 'image/png', ?, ?)",
            )
                .bind(id, storedAt, Math.floor(Date.now() / 1000))
                .run();
        };
        const current = `u_${crypto.randomUUID()}`;
        const replaced = `u_${crypto.randomUUID()}`;
        await add(current, storedAt);
        // R2 now holds a newer file under this reused custom ID.
        await add(replaced, new Date(Date.now() + 1000).toISOString());

        await backfillUploadNames(env);
        const name = async (id: string) =>
            (
                await env.DB.prepare("SELECT name FROM media_item WHERE id = ?")
                    .bind(id)
                    .first<{ name: string | null }>()
            )?.name;
        expect(await name(current)).toBe("old.png");
        expect(await name(replaced)).toBe("");
    });

    it("GET /media/mine lists all of the owner's uploads with a secret key", async () => {
        const untagged = (
            await uploadViaForm("sk_app_alice", { bytes: variant(50) })
        ).body as UploadResponse;
        const tagged = (
            await uploadViaForm("sk_app_alice", {
                bytes: variant(51),
                tags: ["mine-tag"],
            })
        ).body as UploadResponse;
        const rawRes = await SELF.fetch(
            "https://media.pollinations.ai/upload",
            {
                method: "POST",
                body: variant(52),
                headers: {
                    Authorization: "Bearer sk_app_alice",
                    "Content-Type": "image/png",
                    "Content-Length": String(TINY_PNG.length),
                },
            },
        );
        const raw = (await rawRes.json()) as UploadResponse;
        // Owned uploads can be deleted, so browsers cache them for a day.
        const rawGet = await SELF.fetch(raw.url);
        expect(rawGet.headers.get("cache-control")).toBe(
            "private, max-age=86400",
        );
        await rawGet.arrayBuffer();
        await uploadViaForm("sk_app_bob", { bytes: variant(53) });

        const listMine = async (query: string) => {
            const res = await SELF.fetch(
                `https://media.pollinations.ai/media/mine${query}`,
                { headers: { Authorization: "Bearer sk_alice" } },
            );
            expect(res.status).toBe(200);
            expect(res.headers.get("cache-control")).toBe("private, no-store");
            return (await res.json()) as MediaPageResponse;
        };
        const first = await listMine("?limit=2");
        expect(first.items).toHaveLength(2);
        expect(first.hasMore).toBe(true);
        const second = await listMine(`?limit=2&cursor=${first.nextCursor}`);
        expect(second.hasMore).toBe(false);
        const items = [...first.items, ...second.items];
        expect(items.map((item) => item.id).sort()).toEqual(
            [untagged.id, tagged.id, raw.id].sort(),
        );
        expect(items.find((item) => item.id === tagged.id)?.tags).toEqual([
            "mine-tag",
        ]);
        expect(items.find((item) => item.id === raw.id)?.tags).toEqual([]);

        const storedAt = (await env.MEDIA_BUCKET.head(untagged.id))
            .customMetadata.uploadedAt;
        const extend = (key: string, version: string) =>
            SELF.fetch(
                `https://media.pollinations.ai/media/${untagged.id}/extend`,
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({ storedAt: version }),
                },
            );
        expect((await extend("sk_alice", storedAt)).status).toBe(200);
        expect((await extend("sk_bob", storedAt)).status).toBe(404);
        expect(
            (await extend("sk_alice", "2000-01-01T00:00:00.000Z")).status,
        ).toBe(404);
        // A bad storedAt answers in the {error: string} shape of every
        // other media error, not the validator's raw issue list.
        const invalid = await extend("sk_alice", "yesterday");
        expect(invalid.status).toBe(400);
        expect(await invalid.json()).toEqual({
            error: "Invalid JSON body (storedAt): Invalid ISO datetime",
        });

        // A key another app received through Alice's sign-in sees and
        // deletes only that app's uploads (these came from pk_app_1).
        const otherApp = await SELF.fetch(
            "https://media.pollinations.ai/media/mine",
            { headers: { Authorization: "Bearer sk_alice_app2" } },
        );
        expect(((await otherApp.json()) as MediaPageResponse).items).toEqual(
            [],
        );
        const otherAppDelete = await SELF.fetch(
            `https://media.pollinations.ai/media/${untagged.id}`,
            {
                method: "DELETE",
                headers: { Authorization: "Bearer sk_alice_app2" },
            },
        );
        expect(otherAppDelete.status).toBe(403);

        // Publishable keys ship inside public clients: they can't read the
        // list. Prepaid keys have no account to list.
        for (const key of ["pk_alice", "sk_prepaid", "ag_alice"]) {
            const res = await SELF.fetch(
                "https://media.pollinations.ai/media/mine",
                { headers: { Authorization: `Bearer ${key}` } },
            );
            expect(res.status).toBe(403);
        }
        expect(
            (await SELF.fetch("https://media.pollinations.ai/media/mine"))
                .status,
        ).toBe(401);
    });

    describe("DELETE /media/:id", () => {
        it("owner deletes with a secret key: unpublished and gone", async () => {
            const { status, body } = await uploadViaForm("sk_app_alice", {
                fileName: "delete-me.png",
                bytes: variant(40),
                tags: ["delete-flow-tag"],
            });
            expect(status).toBe(200);
            const upload = body as UploadResponse;

            const delRes = await SELF.fetch(
                `https://media.pollinations.ai/media/${upload.id}`,
                {
                    method: "DELETE",
                    headers: { Authorization: "Bearer sk_alice" },
                },
            );
            expect(delRes.status).toBe(200);
            expect(await delRes.json()).toEqual({
                deleted: true,
                id: upload.id,
            });

            // Gone from the gallery…
            const galleryRes = await SELF.fetch(
                "https://media.pollinations.ai/media?tag=delete-flow-tag",
            );
            const gallery = (await galleryRes.json()) as MediaPageResponse;
            expect(gallery.items.map((i) => i.url)).not.toContain(upload.url);

            // …its URL 404s…
            const getRes = await SELF.fetch(
                `https://media.pollinations.ai/${upload.id}`,
            );
            expect(getRes.status).toBe(404);

            // …and the catalog rows (item + tags) are gone.
            const db = drizzle(env.DB);
            const itemRows = await db
                .select({ id: mediaItem.id })
                .from(mediaItem)
                .where(eq(mediaItem.id, upload.id));
            expect(itemRows).toHaveLength(0);
            const tagRows = await db
                .select({ tag: mediaTag.tag })
                .from(mediaTag)
                .where(eq(mediaTag.itemId, upload.id));
            expect(tagRows).toHaveLength(0);

            // Repeat delete: the item no longer exists → 404.
            const again = await SELF.fetch(
                `https://media.pollinations.ai/media/${upload.id}`,
                {
                    method: "DELETE",
                    headers: { Authorization: "Bearer sk_alice" },
                },
            );
            expect(again.status).toBe(404);
        });

        it("rejects non-owners, publishable keys, and missing/invalid keys", async () => {
            const { status, body } = await uploadViaForm("sk_app_alice", {
                fileName: "delete-authz.png",
                bytes: variant(41),
                tags: ["delete-authz-tag"],
            });
            expect(status).toBe(200);
            const upload = body as UploadResponse;
            const url = `https://media.pollinations.ai/media/${upload.id}`;

            const noKey = await SELF.fetch(url, { method: "DELETE" });
            expect(noKey.status).toBe(401);

            const unknownKey = await SELF.fetch(url, {
                method: "DELETE",
                headers: { Authorization: "Bearer pk_unknown" },
            });
            expect(unknownKey.status).toBe(401);

            // Publishable keys ship inside public clients — anyone holding
            // one must not be able to delete the owner's published media.
            const publishable = await SELF.fetch(url, {
                method: "DELETE",
                headers: { Authorization: "Bearer pk_alice" },
            });
            expect(publishable.status).toBe(403);

            // Agent run tokens are handed to generated code, so they can't
            // delete the owner's media even though they report "secret".
            const agentToken = await SELF.fetch(url, {
                method: "DELETE",
                headers: { Authorization: "Bearer ag_alice" },
            });
            expect(agentToken.status).toBe(403);

            const nonOwner = await SELF.fetch(url, {
                method: "DELETE",
                headers: { Authorization: "Bearer sk_bob" },
            });
            expect(nonOwner.status).toBe(403);

            // A prepaid key has no account, so no library to own.
            const prepaid = await SELF.fetch(url, {
                method: "DELETE",
                headers: { Authorization: "Bearer sk_prepaid" },
            });
            expect(prepaid.status).toBe(403);

            // None of the failed attempts deleted anything.
            const getRes = await SELF.fetch(
                `https://media.pollinations.ai/${upload.id}`,
            );
            expect(getRes.status).toBe(200);
            await getRes.arrayBuffer();
        });

        it("canDelete in the list agrees with DELETE", async () => {
            const upload = async (
                options: Parameters<typeof uploadViaForm>[1],
            ) =>
                (
                    (await uploadViaForm("sk_alice", options))
                        .body as UploadResponse
                ).id;
            const cases = [
                [
                    await upload({ bytes: variant(60), tags: ["can-delete"] }),
                    200,
                ],
                [
                    await upload({
                        bytes: variant(61),
                        extraFields: { id: "can-delete.png" },
                    }),
                    200,
                ],
                [await upload({ bytes: variant(62) }), 200],
            ] as const;
            const list = await SELF.fetch(
                "https://media.pollinations.ai/media/mine?limit=25",
                { headers: { Authorization: "Bearer sk_alice" } },
            );
            const { items } = (await list.json()) as {
                items: { id: string; canDelete: boolean }[];
            };
            for (const [id, status] of cases) {
                expect(items.find((item) => item.id === id)?.canDelete).toBe(
                    status === 200,
                );
                const res = await SELF.fetch(
                    `https://media.pollinations.ai/media/${encodeURIComponent(id)}`,
                    {
                        method: "DELETE",
                        headers: { Authorization: "Bearer sk_alice" },
                    },
                );
                expect(res.status).toBe(status);
            }
        });

        it("untagged upload can be deleted and stops being served", async () => {
            const { status, body } = await uploadViaForm("sk_app_alice", {
                fileName: "delete-untagged.png",
                bytes: variant(42),
            });
            expect(status).toBe(200);
            const upload = body as UploadResponse;

            const res = await SELF.fetch(
                `https://media.pollinations.ai/media/${upload.id}`,
                {
                    method: "DELETE",
                    headers: { Authorization: "Bearer sk_alice" },
                },
            );
            expect(res.status).toBe(200);

            const getRes = await SELF.fetch(upload.url);
            expect(getRes.status).toBe(404);
            await getRes.arrayBuffer();
        });

        it("serves older owned uploads with the one-day header", async () => {
            const id = crypto.randomUUID();
            await env.MEDIA_BUCKET.put(id, TINY_PNG, {
                httpMetadata: {
                    contentType: "image/png",
                    cacheControl: "public, max-age=31536000, immutable",
                },
                customMetadata: { userId: "user_alice" },
            });
            const res = await SELF.fetch(`https://media.pollinations.ai/${id}`);
            expect(res.headers.get("cache-control")).toBe(
                "private, max-age=86400",
            );
            await res.arrayBuffer();
        });

        it("unknown and uncataloged (no user) ids answer 404", async () => {
            const unknown = await SELF.fetch(
                `https://media.pollinations.ai/media/${crypto.randomUUID()}`,
                {
                    method: "DELETE",
                    headers: { Authorization: "Bearer sk_alice" },
                },
            );
            expect(unknown.status).toBe(404);

            // An old upload stored without an owner has no record to
            // authorize a delete against → 404, blob stays.
            const id = crypto.randomUUID();
            await env.MEDIA_BUCKET.put(id, variant(43));

            const res = await SELF.fetch(
                `https://media.pollinations.ai/media/${id}`,
                {
                    method: "DELETE",
                    headers: { Authorization: "Bearer sk_alice" },
                },
            );
            expect(res.status).toBe(404);

            const getRes = await SELF.fetch(
                `https://media.pollinations.ai/${id}`,
            );
            expect(getRes.status).toBe(200);
            await getRes.arrayBuffer();
        });
    });

    it("serves a full page at limit=100 (D1 bound-parameter cap regression)", async () => {
        const db = drizzle(env.DB);
        const now = Date.now();
        const rows = Array.from({ length: 101 }, (_, i) => ({
            id: `bulk-${i}-${crypto.randomUUID()}`,
            ownerUserId: "user_bob",
            appKeyId: null,
            contentType: "image/png",
            size: 67,
            createdAt: new Date(now + i),
        }));
        // Insert in slices — a single 101-row VALUES would itself blow the
        // 100-bound-parameter cap this test guards against.
        for (let i = 0; i < rows.length; i += 10) {
            await db.insert(mediaItem).values(rows.slice(i, i + 10));
            await db
                .insert(mediaTag)
                .values(
                    rows
                        .slice(i, i + 10)
                        .map((row) => ({ itemId: row.id, tag: "bulk" })),
                );
        }

        const res = await SELF.fetch(
            "https://media.pollinations.ai/media?tag=bulk&limit=100",
        );
        expect(res.status).toBe(200);
        const page = (await res.json()) as MediaPageResponse;
        expect(page.items).toHaveLength(100);
        expect(page.hasMore).toBe(true);
    });

    describe("edge rate limit", () => {
        /** Counts calls per key within one window, like the Cloudflare binding. */
        function limiter(limit: number): RateLimit {
            const counts = new Map<string, number>();
            return {
                async limit({ key }) {
                    const count = (counts.get(key) ?? 0) + 1;
                    counts.set(key, count);
                    return { success: count <= limit };
                },
            };
        }

        // Small stand-ins for wrangler's 50 per key and 100 per IP.
        function limitedEnv() {
            return {
                ...createMediaEnv(),
                EDGE_RATE_LIMITER: limiter(2),
                EDGE_IP_RATE_LIMITER: limiter(3),
            };
        }

        function send(
            mediaEnv: ReturnType<typeof createMediaEnv>,
            method: string,
            path: string,
            { key, ip }: { key: string; ip: string },
        ) {
            return app.request(
                path,
                {
                    method,
                    body: method === "POST" ? TINY_PNG : undefined,
                    headers: {
                        Authorization: `Bearer ${key}`,
                        "CF-Connecting-IP": ip,
                        "Content-Type": "image/png",
                        ...(method === "POST" && {
                            "Content-Length": String(TINY_PNG.length),
                        }),
                    },
                },
                mediaEnv,
            );
        }

        it("stops rotating bad keys from one IP before the key check", async () => {
            const mediaEnv = limitedEnv();
            const statuses = [];
            for (let i = 0; i < 5; i++) {
                const res = await send(mediaEnv, "POST", "/upload", {
                    key: `sk_fake${i}`,
                    ip: "203.0.113.7",
                });
                statuses.push(res.status);
            }
            expect(statuses).toEqual([401, 401, 401, 429, 429]);
            expect(env.ENTER.fetch).toHaveBeenCalledTimes(3);

            const otherIp = await send(mediaEnv, "POST", "/upload", {
                key: "sk_fake5",
                ip: "198.51.100.1",
            });
            expect(otherIp.status).toBe(401);
        });

        it("passes Enter's 429 on without counting the key as invalid", async () => {
            const invalidKeys = vi.fn(async () => ({ success: false }));
            const mediaEnv = {
                ...createMediaEnv(),
                INVALID_KEY_RATE_LIMITER: { limit: invalidKeys },
            };
            const ip = "203.0.113.42";
            for (const retryAfter of ["7", null]) {
                vi.mocked(env.ENTER.fetch).mockResolvedValueOnce(
                    new Response(null, {
                        status: 429,
                        headers: retryAfter
                            ? { "Retry-After": retryAfter }
                            : {},
                    }),
                );
                const res = await send(mediaEnv, "POST", "/upload", {
                    key: VALID_KEY,
                    ip,
                });
                expect(res.status).toBe(429);
                expect(res.headers.get("Retry-After")).toBe(retryAfter ?? "10");
            }
            expect(invalidKeys).not.toHaveBeenCalled();
            const next = await send(mediaEnv, "POST", "/upload", {
                key: VALID_KEY,
                ip,
            });
            expect(next.status).toBe(200);
        });

        it("refuses an address that keeps sending made-up keys before asking Enter", async () => {
            const writeDataPoint = vi.fn();
            const mediaEnv = {
                REFUSAL_METRICS: { writeDataPoint },
                REFUSAL_SERVICE: "media",
                ...createMediaEnv(),
                INVALID_KEY_RATE_LIMITER: limiter(2),
            };
            const ip = "203.0.113.99";
            try {
                const statuses = [];
                for (let i = 0; i < 4; i++) {
                    const res = await send(mediaEnv, "POST", "/upload", {
                        key: `sk_fake${i}`,
                        ip,
                    });
                    statuses.push(res.status);
                }
                expect(statuses).toEqual([401, 401, 401, 429]);
                expect(env.ENTER.fetch).toHaveBeenCalledTimes(3);
                const refused = await send(mediaEnv, "POST", "/upload", {
                    key: "sk_fake4",
                    ip,
                });
                expect(refused.headers.get("Retry-After")).toBe("60");
                const elsewhere = await send(mediaEnv, "POST", "/upload", {
                    key: "sk_fake9",
                    ip: "198.51.100.9",
                });
                expect(elsewhere.status).toBe(401);
                expect(writeDataPoint).toHaveBeenCalledTimes(2);
                expect(writeDataPoint).toHaveBeenCalledWith({
                    doubles: [1],
                    indexes: ["media:INVALID_KEY_RATE_LIMITER"],
                    blobs: [
                        "media",
                        "/upload",
                        "INVALID_KEY_RATE_LIMITER",
                        expect.any(String),
                    ],
                });
            } finally {
                // The cache outlives a test.
                const cache = await caches.open("key-guessing");
                await cache.delete(
                    `https://media.pollinations.ai/__key-guessing/${ip}`,
                );
            }
        });

        it("counts one stale key once, so its address keeps working", async () => {
            const mediaEnv = {
                ...createMediaEnv(),
                INVALID_KEY_RATE_LIMITER: limiter(2),
            };
            const ip = "203.0.113.98";
            for (let i = 0; i < 6; i++) {
                const res = await send(mediaEnv, "POST", "/upload", {
                    key: "sk_stale",
                    ip,
                });
                expect(res.status).toBe(401);
            }
            expect(env.ENTER.fetch).toHaveBeenCalledTimes(1);
            const neighbour = await send(mediaEnv, "POST", "/upload", {
                key: "sk_alice",
                ip,
            });
            expect(neighbour.status).toBe(200);
        });

        it("caps public tag listings across addresses", async () => {
            const mediaEnv = {
                ...createMediaEnv(),
                LIST_RATE_LIMITER: limiter(2),
            };
            const statuses = [];
            for (let i = 0; i < 3; i++) {
                const res = await app.request(
                    `/media?tag=flood${i}`,
                    { headers: { "CF-Connecting-IP": `203.0.113.${i}` } },
                    mediaEnv,
                );
                statuses.push(res.status);
            }
            expect(statuses).toEqual([200, 200, 429]);
        });

        it("stops one key across IPs before the delete key check", async () => {
            const mediaEnv = limitedEnv();
            const statuses = [];
            for (let i = 0; i < 3; i++) {
                const res = await send(mediaEnv, "DELETE", "/media/any-id", {
                    key: "sk_fake",
                    ip: `198.51.100.${i}`,
                });
                statuses.push(res.status);
            }
            expect(statuses).toEqual([401, 401, 429]);
            expect(env.ENTER.fetch).toHaveBeenCalledTimes(2);
        });

        it("caps uploads per account across its keys", async () => {
            const bucket = createTestR2Bucket();
            const mediaEnv = {
                ...createMediaEnv(bucket),
                UPLOAD_RATE_LIMITER: limiter(2),
            };
            const upload = (key: string) =>
                send(mediaEnv, "POST", "/upload", { key, ip: "203.0.113.7" });
            const statuses = [];
            for (const key of ["sk_app_alice", "sk_alice", "sk_app_alice"]) {
                statuses.push((await upload(key)).status);
            }
            expect(statuses).toEqual([200, 200, 429]);
            expect((await upload("sk_alice")).headers.get("retry-after")).toBe(
                "60",
            );
            expect((await upload("sk_bob")).status).toBe(200);
            // Each accepted upload writes its file and its repair marker.
            expect(bucket.putCount).toBe(6);
        });

        it("shares the private list and Extend budget across keys, apps and dashboard RPC", async () => {
            const mediaEnv = {
                ...createMediaEnv(),
                PRIVATE_LIBRARY_RATE_LIMITER: limiter(2),
            };
            const rpc = new MediaLibrary(createExecutionContext(), mediaEnv);
            const list = (key: string, limit: number) =>
                app.request(
                    `/media/mine?limit=${limit}`,
                    { headers: { Authorization: `Bearer ${key}` } },
                    mediaEnv,
                );
            expect((await list("sk_alice", 26)).status).toBe(400);
            expect((await list("sk_app_alice", 25)).status).toBe(200);
            expect(
                await rpc.listLibrary("user_alice", null, { limit: 25 }),
            ).toMatchObject({ items: [] });
            const storedAt = new Date().toISOString();
            expect(
                await rpc.extendLibrary(
                    "user_alice",
                    null,
                    "missing",
                    storedAt,
                ),
            ).toBe(429);
            const extend = await app.request(
                "/media/missing/extend",
                {
                    method: "POST",
                    headers: {
                        Authorization: "Bearer sk_alice_app2",
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({ storedAt }),
                },
                mediaEnv,
            );
            const limited = await list("sk_alice", 25);
            for (const response of [limited, extend]) {
                expect(response.status).toBe(429);
                expect(response.headers.get("retry-after")).toBe("60");
            }
            expect((await list("sk_bob", 25)).status).toBe(200);
        });

        it("caps public gallery reads per IP before D1", async () => {
            const mediaEnv = limitedEnv();
            const list = (ip: string) =>
                app.request(
                    "/media?tag=flood",
                    { headers: { "CF-Connecting-IP": ip } },
                    mediaEnv,
                );
            const statuses = [];
            for (let i = 0; i < 3; i++) {
                statuses.push((await list("203.0.113.7")).status);
            }
            expect(statuses).toEqual([200, 200, 429]);
            expect((await list("198.51.100.1")).status).toBe(200);
        });
    });

    describe("ingestMultipart", () => {
        const idKey = "alice-input-key";
        const limits = {
            fileFields: ["image", "image[]"],
            maxFiles: 16,
            maxFileSize: 20 * 1024 * 1024,
        };

        async function ingest(form: FormData | Uint8Array, type?: string) {
            const request = new Request("https://example.test", {
                method: "POST",
                body: form,
            });
            return new MediaUpload(
                createExecutionContext(),
                env,
            ).ingestMultipart(
                request.body as ReadableStream<Uint8Array>,
                type ?? request.headers.get("content-type") ?? "",
                idKey,
                "user_alice",
                limits,
            );
        }

        it("stores each file outside the library and keeps the form order", async () => {
            const form = new FormData();
            form.append("prompt", "make it blue");
            form.append("image", pngFile("a.png", variant(1)));
            form.append("image[]", new File([variant(2)], "b"));
            form.append("image", pngFile("again.png", variant(1)));
            form.append("size", "1024x1024");

            const result = await ingest(form);
            if (!("parts" in result)) throw new Error(result.error.message);
            expect(result.parts.map((part) => part.kind)).toEqual([
                "field",
                "file",
                "file",
                "file",
                "field",
            ]);
            const [, a, b, again] = result.parts;
            if (a.kind !== "file" || b.kind !== "file" || again.kind !== "file")
                throw new Error("expected files");
            expect(b).toMatchObject({
                field: "image[]",
                contentType: "image/png",
            });
            // The same content from the same owner is one stored file.
            expect(again.url).toBe(a.url);
            expect(b.url).not.toBe(a.url);
            const id = a.url.split("/").pop() as string;
            // The 2-day lifecycle rule applies to this prefix.
            expect(id).toMatch(/^i_[0-9a-f]{64}$/);
            const stored = await SELF.fetch(a.url);
            expect(new Uint8Array(await stored.arrayBuffer())).toEqual(
                variant(1),
            );
            expect(stored.headers.get("cache-control")).toBe("no-store");
            expect(
                await drizzle(env.DB)
                    .select()
                    .from(mediaItem)
                    .where(eq(mediaItem.id, id)),
            ).toEqual([]);
        });

        it("rewrites an input only once its copy is an hour old", async () => {
            const media = new MediaUpload(createExecutionContext(), env);
            const id = storedInputId(idKey, "image/png", sha256Hex(variant(5)));
            const store = () =>
                media.storeInput(
                    id,
                    new Blob([variant(5)]).stream(),
                    variant(5).length,
                    "image/png",
                );
            const url = await store();
            const first = await env.MEDIA_BUCKET.head(id);
            await new Promise((resolve) => setTimeout(resolve, 5));
            expect(await store()).toBe(url);
            expect((await env.MEDIA_BUCKET.head(id))?.uploaded).toEqual(
                first?.uploaded,
            );
            vi.setSystemTime(Date.now() + 61 * 60 * 1000);
            try {
                await store();
            } finally {
                vi.useRealTimers();
            }
            // The new write restarts the lifecycle age.
            expect(
                (await env.MEDIA_BUCKET.head(id))?.uploaded.getTime(),
            ).toBeGreaterThan(first?.uploaded.getTime() ?? Infinity);
        });

        it("never renews an aged input on read", async () => {
            const id = storedInputId(idKey, "image/png", sha256Hex(variant(4)));
            await env.MEDIA_BUCKET.put(id, variant(4));
            const put = vi.spyOn(env.MEDIA_BUCKET, "put");
            // Lifecycle deletion can lag past the 15-day renewal age.
            vi.setSystemTime(Date.now() + 16 * 86400000);
            try {
                for (const range of [undefined, "bytes=0-3"]) {
                    const ctx = createExecutionContext();
                    const response = await app.fetch(
                        new Request(`https://media.pollinations.ai/${id}`, {
                            headers: range ? { Range: range } : {},
                        }),
                        env,
                        ctx,
                    );
                    expect(response.ok).toBe(true);
                    await response.arrayBuffer();
                    await waitOnExecutionContext(ctx);
                    expect(put, range ?? "full GET").not.toHaveBeenCalled();
                }
            } finally {
                vi.useRealTimers();
                put.mockRestore();
            }
        });

        it("reuses the copy a simultaneous write stored when its own write fails", async () => {
            // R2 refuses a second write to one key within a second.
            const busy = {
                head: (key: string) => env.MEDIA_BUCKET.head(key),
                put: async () => {
                    throw new Error("put: Reduce your rate (10058)");
                },
            } as unknown as R2Bucket;
            const media = new MediaUpload(createExecutionContext(), {
                ...env,
                MEDIA_BUCKET: busy,
            });
            const store = (bytes: Uint8Array) =>
                media.storeInput(
                    storedInputId(idKey, "image/png", sha256Hex(bytes)),
                    new Blob([bytes]).stream(),
                    bytes.length,
                    "image/png",
                );
            const winner = storedInputId(
                idKey,
                "image/png",
                sha256Hex(variant(3)),
            );
            await env.MEDIA_BUCKET.put(winner, variant(3));
            expect(await store(variant(3))).toMatch(new RegExp(`/${winner}$`));
            await expect(store(variant(2))).rejects.toThrow("10058");
        });

        it("stores simultaneous identical uploads once", async () => {
            const forms = [1, 2].map(() => {
                const form = new FormData();
                form.append("image", pngFile("same.png", variant(7)));
                return form;
            });
            const results = await Promise.all(
                forms.map((form) => ingest(form)),
            );
            const urls = results.map((result) =>
                "parts" in result && result.parts[0].kind === "file"
                    ? result.parts[0].url
                    : undefined,
            );
            expect(urls[0]).toBeDefined();
            expect(urls[1]).toBe(urls[0]);
            expect(
                await env.MEDIA_BUCKET.head(urls[0]?.split("/").pop() ?? ""),
            ).not.toBeNull();
        });

        it("refuses a file outside the image fields before storing it", async () => {
            const form = new FormData();
            form.append("prompt", pngFile("prompt.png", variant(9)));
            expect(await ingest(form)).toEqual({
                error: {
                    status: 400,
                    message: "Field prompt cannot be a file",
                },
            });
            expect(
                (await env.MEDIA_BUCKET.list({ prefix: "pending/" })).objects,
            ).toEqual([]);
        });

        // A raw form, for parts a FormData cannot express.
        const rawForm = (...parts: string[]) =>
            new TextEncoder().encode(
                `${parts.map((part) => `--raw\r\n${part}\r\n`).join("")}--raw--\r\n`,
            );
        const rawType = "multipart/form-data; boundary=raw";
        const promptPart =
            'Content-Disposition: form-data; name="prompt"\r\n\r\nmake it blue';

        it("refuses a part busboy would drop for lacking a disposition", async () => {
            const result = await ingest(
                rawForm(
                    promptPart,
                    'Content-Disposition: form-data; name="image"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nfirst',
                    "Content-Type: image/png\r\n\r\nsecond",
                ),
                rawType,
            );
            expect(result).toMatchObject({ error: { status: 400 } });
        });

        it("refuses a part without a field name", async () => {
            const result = await ingest(
                rawForm(
                    promptPart,
                    'Content-Disposition: form-data; name="image"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nfirst',
                    "Content-Disposition: form-data\r\n\r\nsecond",
                ),
                rawType,
            );
            expect(result).toEqual({
                error: {
                    status: 400,
                    message: "Multipart part has no field name",
                },
            });
        });

        it("counts a field as RPC serializes it", async () => {
            // One character outside Latin-1 doubles the whole string's size.
            const form = new FormData();
            form.append("prompt", `${"A".repeat(16 * 1024 * 1024)}€`);
            expect(await ingest(form)).toEqual({
                error: {
                    status: 413,
                    message: "Multipart fields are too large",
                },
            });
        });

        it("returns the requested model with a refusal", async () => {
            const form = new FormData();
            form.append("model", "bytedance/seedream-4.0");
            form.append("prompt", pngFile("prompt.png", variant(9)));
            expect(await ingest(form)).toEqual({
                error: {
                    status: 400,
                    message: "Field prompt cannot be a file",
                    model: "bytedance/seedream-4.0",
                },
            });
        });

        it("refuses fields too large to return over RPC", async () => {
            const image = `data:image/png;base64,${"A".repeat(17 * 1024 * 1024)}`;
            const form = new FormData();
            form.append("prompt", "make it blue");
            form.append("image", image);
            form.append("image", image);
            expect(await ingest(form)).toEqual({
                error: {
                    status: 413,
                    message: "Multipart fields are too large",
                },
            });
        });

        it("refuses a field in a charset it cannot decode", async () => {
            const result = await ingest(
                rawForm(
                    'Content-Disposition: form-data; name="prompt"\r\nContent-Type: text/plain; charset=not-a-charset\r\n\r\nmake it blue',
                ),
                rawType,
            );
            expect(result).toEqual({
                error: {
                    status: 400,
                    message: "Unsupported multipart field charset",
                },
            });
        });

        it("accepts an image sent as a data URI string, as before", async () => {
            const image = `data:image/png;base64,${Buffer.from(new Uint8Array(110 * 1024)).toString("base64")}`;
            const form = new FormData();
            form.append("prompt", "make it blue");
            form.append("image", image);
            const result = await ingest(form);
            expect(result).toMatchObject({
                parts: [{ name: "prompt" }, { name: "image", value: image }],
            });
        });

        it("answers a refusal without waiting for a paused sender", async () => {
            const head = new TextEncoder().encode(
                '--raw\r\nContent-Disposition: form-data; name="prompt"; filename="p.png"\r\nContent-Type: image/png\r\n\r\nbytes',
            );
            // Sends the refused file, then neither sends more nor closes.
            const body = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(head);
                },
            });
            const result = await Promise.race([
                new MediaUpload(createExecutionContext(), env).ingestMultipart(
                    body,
                    rawType,
                    idKey,
                    "user_alice",
                    limits,
                ),
                new Promise((resolve) => setTimeout(resolve, 2000, "hung")),
            ]);
            expect(result).toMatchObject({ error: { status: 400 } });
        });

        it("accepts a 32,000-character prompt in any script", async () => {
            const form = new FormData();
            form.append("prompt", "€".repeat(32_000));
            const result = await ingest(form);
            expect(result).toEqual({
                parts: [
                    {
                        kind: "field",
                        name: "prompt",
                        value: "€".repeat(32_000),
                    },
                ],
            });
        });

        it("refuses more files than any model takes", async () => {
            const form = new FormData();
            for (let i = 0; i <= limits.maxFiles; i++)
                form.append("image", pngFile(`${i}.png`, variant(i)));
            expect(await ingest(form)).toEqual({
                error: {
                    status: 400,
                    message: "Too many multipart fields or files",
                },
            });
        });

        it("detects an untyped image whose first bytes arrive one at a time", async () => {
            const form = new FormData();
            form.append("image", new File([variant(21)], "untyped"));
            const whole = await ingest(form);
            // One serialization, so the body and its boundary match.
            const request = new Request("https://example.test", {
                method: "POST",
                body: form,
            });
            const bytes = new Uint8Array(await request.arrayBuffer());
            let offset = 0;
            const trickle = new ReadableStream<Uint8Array>({
                pull(controller) {
                    if (offset < bytes.length)
                        controller.enqueue(bytes.slice(offset, ++offset));
                    else controller.close();
                },
            });
            const type = request.headers.get("content-type") ?? "";
            const split = await new MediaUpload(
                createExecutionContext(),
                env,
            ).ingestMultipart(trickle, type, idKey, "user_alice", limits);
            expect(whole).toMatchObject({
                parts: [{ contentType: "image/png" }],
            });
            expect(split).toEqual(whole);
        });

        it("stops reading the body while a file is being stored", async () => {
            const form = new FormData();
            for (const name of ["a", "b"])
                form.append(
                    "image",
                    new File([new Uint8Array(2 * 1024 * 1024)], name),
                );
            const request = new Request("https://example.test", {
                method: "POST",
                body: form,
            });
            const bytes = new Uint8Array(await request.arrayBuffer());
            let pulled = 0;
            const body = new ReadableStream<Uint8Array>({
                pull(controller) {
                    if (pulled >= bytes.length) return controller.close();
                    const chunk = bytes.slice(pulled, pulled + 64 * 1024);
                    pulled += chunk.length;
                    controller.enqueue(chunk);
                },
            });
            let release!: () => void;
            const storing = new Promise<void>((resolve) => {
                release = resolve;
            });
            const read = readMultipart(
                body,
                request.headers.get("content-type") ?? "",
                { fieldSize: 1024, fields: 1, files: 2 },
                async (_field, file) => {
                    for await (const _ of file);
                    await storing;
                    return true;
                },
            );
            await new Promise((resolve) => setTimeout(resolve, 100));
            // The second file waits for the first to be stored.
            expect(pulled).toBeLessThan(bytes.length);
            release();
            expect(await read).toHaveLength(2);
            expect(pulled).toBe(bytes.length);
        });

        it("keeps a storage failure a server error", async () => {
            const form = new FormData();
            form.append(
                "image",
                pngFile("a.png", new Uint8Array(2 * 1024 * 1024)),
            );
            const request = new Request("https://example.test", {
                method: "POST",
                body: form,
            });
            const outage = new Error("R2 unavailable");
            await expect(
                readMultipart(
                    request.body,
                    request.headers.get("content-type") ?? "",
                    { fieldSize: 1024, fields: 1, files: 1 },
                    async (_field, file) => {
                        try {
                            // Leaving the loop early destroys the file stream.
                            for await (const _ of file) throw outage;
                        } finally {
                            await new Promise((resolve) =>
                                setTimeout(resolve, 10),
                            );
                        }
                    },
                ),
            ).rejects.toBe(outage);
        });

        it("settles a cut-off file queued behind a slow one", async () => {
            const form = new FormData();
            form.append("image", pngFile("done.png", variant(31)));
            form.append("image", pngFile("cut.png", new Uint8Array(4096)));
            const request = new Request("https://example.test", {
                method: "POST",
                body: form,
            });
            const bytes = new Uint8Array(await request.arrayBuffer());
            const stored: number[] = [];
            const read = readMultipart(
                new Blob([bytes.slice(0, bytes.length - 2048)]).stream(),
                request.headers.get("content-type") ?? "",
                { fieldSize: 1024, fields: 1, files: 2 },
                async (_field, file) => {
                    await new Promise((resolve) => setTimeout(resolve, 50));
                    for await (const _ of file);
                    stored.push(stored.length);
                    return true;
                },
            );
            await expect(read).rejects.toMatchObject({
                status: 400,
                message: "Invalid multipart body",
            });
            // Only the complete file was handled.
            expect(stored).toEqual([0]);
        });

        it("keeps finished files and drops unfinished staging when the form breaks", async () => {
            const form = new FormData();
            form.append("image", pngFile("done.png", variant(11)));
            const large = new Uint8Array(9 * 1024 * 1024);
            large.set(variant(12));
            form.append(
                "image",
                new File([large], "cut.png", { type: "image/png" }),
            );
            const request = new Request("https://example.test", {
                method: "POST",
                body: form,
            });
            const bytes = new Uint8Array(await request.arrayBuffer());
            // The connection drops partway through the second file.
            const result = await ingest(
                bytes.slice(0, bytes.length - 1024 * 1024),
                request.headers.get("content-type") ?? "",
            );
            expect(result).toMatchObject({ error: { status: 400 } });
            expect(
                (await env.MEDIA_BUCKET.list({ prefix: "pending/" })).objects,
            ).toEqual([]);
            const done = storedInputId(
                idKey,
                "image/png",
                sha256Hex(variant(11)),
            );
            expect(await env.MEDIA_BUCKET.head(done)).not.toBeNull();
        });
    });

    describe("ingestJson", () => {
        const idKey = "alice-input-key";
        const limits = {
            keys: ["image", "image_url"],
            maxFiles: 4,
            maxFileSize: 20 * 1024 * 1024,
        };
        const dataUrl = (bytes: Uint8Array) =>
            `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`;

        // Sends the body in pieces of `size` bytes, to split every token.
        function ingest(json: string, size = 64 * 1024) {
            const bytes = new TextEncoder().encode(json);
            let offset = 0;
            const body = new ReadableStream<Uint8Array>({
                pull(controller) {
                    if (offset >= bytes.length) return controller.close();
                    controller.enqueue(bytes.slice(offset, offset + size));
                    offset += size;
                },
            });
            return new MediaUpload(createExecutionContext(), env).ingestJson(
                body,
                idKey,
                "user_alice",
                limits,
            );
        }

        it("refuses an account over the upload limit before reading the body", async () => {
            const keys: string[] = [];
            const upload = new MediaUpload(createExecutionContext(), {
                ...env,
                UPLOAD_RATE_LIMITER: {
                    async limit({ key }: { key: string }) {
                        keys.push(key);
                        return { success: false };
                    },
                },
            });
            let cancelled = 0;
            const body = () =>
                new ReadableStream<Uint8Array>({
                    cancel() {
                        cancelled++;
                    },
                });
            const refused = { error: { status: 429 } };
            expect(
                await upload.ingestJson(body(), idKey, "user_alice", limits),
            ).toMatchObject(refused);
            expect(
                await upload.ingestMultipart(
                    body(),
                    "multipart/form-data; boundary=x",
                    idKey,
                    "user_alice",
                    { fileFields: ["image"], maxFiles: 4, maxFileSize: 1024 },
                ),
            ).toMatchObject(refused);
            // The same bucket as /upload: one per account, whatever the key.
            expect(keys).toEqual(["user_alice", "user_alice"]);
            expect(cancelled).toBe(2);
        });

        it("returns the top-level model with a refusal", async () => {
            const json = JSON.stringify({
                metadata: { model: "nested", note: 'a "model": x' },
                model: "bytedance/seedream-4.0",
                image: "data:image/png;base64,AAA!",
            });
            expect(await ingest(json, 7)).toMatchObject({
                error: { status: 400, model: "bytedance/seedream-4.0" },
            });
        });

        it("stores image data URLs and keeps every other byte", async () => {
            const wrapped = Buffer.from(variant(21))
                .toString("base64")
                .replace(/(.{8})/g, "$1\\n");
            const json = `{"prompt":"data:image/png;base64,AAAA \\"x\\"","image":[{"image_url":${JSON.stringify(dataUrl(variant(20)))}},{"image_url":"data:image\\/png;base64,${wrapped}"},{"image_url":"https://example.com/a.png"},{"image_url":${JSON.stringify(dataUrl(variant(20)))}}],"size":"1024x1024"}`;
            for (const size of [1, 7, 64 * 1024]) {
                const result = await ingest(json, size);
                if ("error" in result) throw new Error(result.error.message);
                const [first, second, again] = result.inputs;
                expect(result.inputs).toHaveLength(3);
                expect(again.url).toBe(first.url);
                expect(second.sha256).toBe(sha256Hex(variant(21)));
                expect(JSON.parse(result.json)).toEqual({
                    prompt: 'data:image/png;base64,AAAA "x"',
                    image: [
                        { image_url: first.url },
                        { image_url: second.url },
                        { image_url: "https://example.com/a.png" },
                        { image_url: first.url },
                    ],
                    size: "1024x1024",
                });
                const stored = await SELF.fetch(second.url);
                expect(new Uint8Array(await stored.arrayBuffer())).toEqual(
                    variant(21),
                );
            }
        });

        it("stores a data URL whose media type has parameters", async () => {
            const result = await ingest(
                JSON.stringify({
                    image: `data:image/png;name=a.png;base64,${Buffer.from(variant(22)).toString("base64")}`,
                }),
            );
            if ("error" in result) throw new Error(result.error.message);
            expect(result.inputs[0]).toMatchObject({
                sha256: sha256Hex(variant(22)),
                contentType: "image/png",
            });
        });

        it("streams an image larger than one staging part", async () => {
            const bytes = new Uint8Array(9 * 1024 * 1024);
            for (let i = 0; i < bytes.length; i += 4096) bytes[i] = i & 0xff;
            const result = await ingest(
                JSON.stringify({ prompt: "blue", image: dataUrl(bytes) }),
            );
            if ("error" in result) throw new Error(result.error.message);
            expect(result.inputs[0]).toMatchObject({
                sha256: sha256Hex(bytes),
                contentType: "image/png",
            });
            const stored = await env.MEDIA_BUCKET.get(
                result.inputs[0].url.split("/").pop() as string,
            );
            expect(stored?.size).toBe(bytes.length);
        });

        it.each([
            [
                "an invalid base64 character",
                `"image":"data:image/png;base64,AA*A"`,
                400,
            ],
            ["misplaced padding", `"image":"data:image/png;base64,AA=A"`, 400],
            ["an empty image", `"image":"data:image/png;base64,"`, 400],
            [
                "a body cut off inside an image",
                `"image":"data:image/png;base64,AAAA`,
                400,
            ],
            [
                "too many images",
                `"image":[${Array(5).fill(`{"image_url":"data:image/png;base64,AAAA"}`).join(",")}]`,
                400,
            ],
            [
                "an image over the size limit",
                `"image":"data:image/png;base64,${"A".repeat(28 * 1024 * 1024)}"`,
                413,
            ],
        ])("refuses %s", async (_name, field, status) => {
            const result = await ingest(`{"prompt":"x",${field}}`);
            expect(result).toMatchObject({ error: { status } });
        });
    });
});
