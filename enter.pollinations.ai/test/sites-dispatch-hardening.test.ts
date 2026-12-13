import { afterEach, describe, expect, it, vi } from "vitest";
import {
    cloudflareFetch,
    MAX_CLOUDFLARE_ERROR_BODY_BYTES,
    readBoundedText,
    requireCloudflareSuccess,
} from "../src/services/dispatch-script.ts";
import {
    deleteSite,
    publishSite,
    startSiteUpload,
    uploadSiteFiles,
} from "../src/services/sites.ts";

const TEST_ENV = {
    DB: {} as D1Database,
    CLOUDFLARE_ACCOUNT_ID: "acct-secret-123",
    CODE_AGENT_DEPLOY_API_TOKEN: "cf-token-xyz",
    SITES_DISPATCH_NAMESPACE: "sites-ns",
};

describe("sites & dispatch-script fetch hardening", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("passes redirect: manual and an AbortSignal on cloudflareFetch", async () => {
        let capturedInit: RequestInit | undefined;
        vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
            capturedInit = init;
            return new Response(JSON.stringify({ success: true }), {
                status: 200,
            });
        });

        await cloudflareFetch(
            "https://api.cloudflare.com/client/v4/test",
            { method: "POST" },
            "Site upload",
        );

        expect(capturedInit?.redirect).toBe("manual");
        expect(capturedInit?.signal).toBeInstanceOf(AbortSignal);
    });

    it("wraps network/timeout errors in HTTPException(502)", async () => {
        vi.spyOn(globalThis, "fetch").mockRejectedValue(
            new DOMException("The operation timed out", "TimeoutError"),
        );

        await expect(
            cloudflareFetch(
                "https://api.cloudflare.com/client/v4/test",
                { method: "GET" },
                "Site publish",
            ),
        ).rejects.toMatchObject({
            status: 502,
            message: "Site publish failed: upstream request failed",
        });
    });

    it("caps oversized/infinite error streams at 64 KiB and cancels the stream", async () => {
        let cancelled = false;
        let chunksProduced = 0;
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                chunksProduced += 1;
                controller.enqueue(new Uint8Array(16 * 1024).fill(0x61));
            },
            cancel() {
                cancelled = true;
            },
        });
        const response = new Response(stream, { status: 500 });

        const text = await readBoundedText(
            response,
            MAX_CLOUDFLARE_ERROR_BODY_BYTES,
        );
        expect(text.length).toBe(MAX_CLOUDFLARE_ERROR_BODY_BYTES);
        expect(cancelled).toBe(true);
        expect(chunksProduced).toBeLessThanOrEqual(5);
    });

    it("redacts CLOUDFLARE_ACCOUNT_ID and maps 400 vs 502 in requireCloudflareSuccess", async () => {
        const res400 = new Response(
            JSON.stringify({
                errors: [{ message: "Bad script in acct-secret-123" }],
            }),
            { status: 400 },
        );
        await expect(
            requireCloudflareSuccess(TEST_ENV, res400, "Site publish"),
        ).rejects.toMatchObject({
            status: 400,
            message: "Site publish failed: Bad script in <account>",
        });

        const res503 = new Response("<html>gateway error</html>", {
            status: 503,
        });
        await expect(
            requireCloudflareSuccess(TEST_ENV, res503, "Site publish"),
        ).rejects.toMatchObject({
            status: 502,
            message: "Site publish failed (503)",
        });
    });

    it("enforces manual redirects and timeouts across startSiteUpload, uploadSiteFiles, publishSite, and deleteSite (and cancels 404 body)", async () => {
        const calls: RequestInit[] = [];
        let cancelled404 = false;

        vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
            calls.push(init ?? {});
            const u = String(url);
            if (u.endsWith("/assets-upload-session")) {
                return new Response(
                    JSON.stringify({
                        result: { jwt: "jwt-1", buckets: [["abc"]] },
                    }),
                    { status: 200 },
                );
            }
            if (u.includes("/workers/assets/upload")) {
                return new Response(
                    JSON.stringify({ result: { jwt: "jwt-2" } }),
                    { status: 200 },
                );
            }
            if (init?.method === "DELETE") {
                const body = new ReadableStream({
                    start(controller) {
                        controller.enqueue(
                            new TextEncoder().encode("not found"),
                        );
                    },
                    cancel() {
                        cancelled404 = true;
                    },
                });
                return new Response(body, { status: 404 });
            }
            return new Response(JSON.stringify({ success: true }), {
                status: 200,
            });
        });

        const session = await startSiteUpload(TEST_ENV, "demo", {
            "/index.html": { hash: "a".repeat(32), size: 5 },
        });
        await uploadSiteFiles(
            TEST_ENV,
            session,
            new Map([["abc", new Blob(["aGVsbG8="])]]),
        );
        await publishSite(TEST_ENV, "demo", "user-1", "jwt-2");
        await deleteSite(TEST_ENV, "demo");

        expect(calls).toHaveLength(4);
        for (const init of calls) {
            expect(init.redirect).toBe("manual");
            expect(init.signal).toBeInstanceOf(AbortSignal);
        }
        expect(cancelled404).toBe(true);
    });
});
