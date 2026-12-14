import { describe, expect, it } from "vitest";
import { audioRoutes } from "../src/routes/audio.ts";

function createOversizedStream(totalBytes: number): ReadableStream<Uint8Array> {
    const chunkSize = 1024 * 1024;
    let sent = 0;
    return new ReadableStream<Uint8Array>({
        pull(controller) {
            if (sent >= totalBytes) {
                controller.close();
                return;
            }
            const nextSize = Math.min(chunkSize, totalBytes - sent);
            sent += nextSize;
            controller.enqueue(new Uint8Array(nextSize));
        },
    });
}

describe("speech pre-parse bodyLimit", () => {
    it.each(["/speech", "/speech/with-timestamps"])(
        "rejects %s bodies over 51 MiB with 413 before resolveModel or auth",
        async (path) => {
            const response = await audioRoutes.request(path, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: createOversizedStream(51 * 1024 * 1024 + 1024),
                duplex: "half",
            } as RequestInit);

            expect(response.status).toBe(413);
        },
    );
});
