import { describe, expect, it } from "vitest";
import { resolveStemResponseBilling } from "../../src/audio/stem-separation.ts";

describe("resolveStemResponseBilling chunked output floor", () => {
    it("counts streamed ZIP bytes when Content-Length is absent so output floor cannot be bypassed", async () => {
        // ~60s of two_stems_v1 at 128 kbps = 2 * 16_000 * 60 + 2000 = 1_922_000 bytes
        const payload = new Uint8Array(1_922_000);
        const stream = new ReadableStream({
            start(controller) {
                controller.enqueue(payload);
                controller.close();
            },
        });
        const response = new Response(stream, {
            status: 200,
            headers: { "Content-Type": "application/zip" },
        });

        const { billedSeconds, body } = await resolveStemResponseBilling(
            response,
            1,
            "two_stems_v1",
        );

        expect(billedSeconds).toBe(60);
        expect(body).toBeInstanceOf(Uint8Array);
        expect((body as Uint8Array).byteLength).toBe(1_922_000);
    });

    it("preserves streaming when Content-Length is present and positive", async () => {
        const stream = new ReadableStream({
            start(controller) {
                controller.close();
            },
        });
        const response = new Response(stream, {
            status: 200,
            headers: {
                "Content-Type": "application/zip",
                "Content-Length": "1922000",
            },
        });

        const { billedSeconds } = await resolveStemResponseBilling(
            response,
            1,
            "two_stems_v1",
        );

        expect(billedSeconds).toBe(60);
    });
});
