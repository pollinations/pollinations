import { expect, test } from "vitest";
import { fetchUserMedia, validateUserMediaUrl } from "./user-media-url.ts";

test("a redirect response is returned even if cancelling its body rejects", async () => {
    const originalFetch = globalThis.fetch;
    try {
        const body = new ReadableStream({
            cancel() {
                throw new Error("cancel failed");
            },
        });
        let calls = 0;
        globalThis.fetch = async () => {
            calls += 1;
            if (calls === 1) {
                return new Response(body, {
                    status: 302,
                    headers: { location: "https://example.com/next" },
                });
            }
            return new Response("ok", { status: 200 });
        };

        const result = await fetchUserMedia(
            new URL("https://example.com/start"),
        );

        expect(result.status).toBe(200);
        expect(calls).toBe(2);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("validateUserMediaUrl rejects private hosts", () => {
    const result = validateUserMediaUrl("http://127.0.0.1/x");
    expect(result.ok).toBe(false);
});
