import {
    BufferTarget,
    EncodedPacket,
    EncodedVideoPacketSource,
    Mp4OutputFormat,
    Output,
} from "mediabunny";
import { afterEach, describe, expect, it, vi } from "vitest";
import { totalMediaDuration } from "../../src/image/utils/mediaDuration.ts";

/** An MP4 whose index follows its media data, as most encoders write it. */
async function mp4(seconds: number): Promise<Uint8Array<ArrayBuffer>> {
    const target = new BufferTarget();
    const output = new Output({
        format: new Mp4OutputFormat({ fastStart: false }),
        target,
    });
    const source = new EncodedVideoPacketSource("vp9");
    output.addVideoTrack(source);
    await output.start();
    for (let second = 0; second < seconds; second++) {
        await source.add(
            new EncodedPacket(new Uint8Array(1000), "key", second, 1),
            {
                decoderConfig: {
                    codec: "vp09.00.10.08",
                    codedWidth: 64,
                    codedHeight: 64,
                },
            },
        );
    }
    await output.finalize();
    return new Uint8Array(target.buffer as ArrayBuffer);
}

/** Serves files by URL with range support, and redirects by URL. */
function serve(routes: Record<string, Uint8Array<ArrayBuffer> | string>) {
    return vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input, init) => {
            const request = new Request(input, init);
            const route = routes[request.url];
            if (!route) return new Response("missing", { status: 404 });
            if (typeof route === "string")
                return new Response(null, {
                    status: 302,
                    headers: { location: route },
                });
            const range = /bytes=(\d+)-(\d*)/.exec(
                request.headers.get("range") ?? "",
            );
            if (!range) return new Response(route);
            const start = Number(range[1]);
            const end = Math.min(
                range[2] ? Number(range[2]) + 1 : route.length,
                route.length,
            );
            return new Response(route.slice(start, end), {
                status: 206,
                headers: {
                    "content-range": `bytes ${start}-${end - 1}/${route.length}`,
                },
            });
        });
}

describe("totalMediaDuration", () => {
    afterEach(() => vi.restoreAllMocks());

    it("adds up the clips, following public redirects", async () => {
        serve({
            "https://example.com/a.mp4": await mp4(12),
            "https://example.com/b": "https://cdn.example.com/b.mp4",
            "https://cdn.example.com/b.mp4": await mp4(3),
        });
        expect(
            await totalMediaDuration(
                ["https://example.com/a.mp4", "https://example.com/b"],
                "video",
            ),
        ).toBeCloseTo(15, 3);
    });

    it("measures a repeated URL once but counts each use", async () => {
        const url = "https://example.com/repeated.mp4";
        const fetches = serve({ [url]: await mp4(3) });
        expect(await totalMediaDuration([url, url], "video")).toBeCloseTo(6, 3);
        expect(fetches).toHaveBeenCalledTimes(1);
    });

    it("gives no length when any clip is unreadable or private", async () => {
        const fetched = serve({
            "https://example.com/a.mp4": await mp4(12),
            "https://example.com/text.mp4": new TextEncoder().encode("hello"),
            "https://example.com/private": "http://127.0.0.1/a.mp4",
        });
        for (const bad of [
            "https://example.com/text.mp4",
            "https://example.com/missing.mp4",
            "https://example.com/private",
        ]) {
            expect(
                await totalMediaDuration(
                    ["https://example.com/a.mp4", bad],
                    "video",
                ),
                bad,
            ).toBeUndefined();
        }
        expect(await totalMediaDuration(undefined, "video")).toBeUndefined();
        const before = fetched.mock.calls.length;
        const many = Array(11).fill("https://example.com/a.mp4");
        expect(await totalMediaDuration(many, "video")).toBeUndefined();
        expect(fetched).toHaveBeenCalledTimes(before);
        expect(
            fetched.mock.calls.some(([input]) =>
                String(input).includes("127.0.0.1"),
            ),
        ).toBe(false);
    });
});
