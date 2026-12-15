import { afterEach, describe, expect, it, vi } from "vitest";
import { Pollinations } from "./client.js";

afterEach(() => vi.unstubAllGlobals());

describe("video dimensions", () => {
    it("forwards width and height as query parameters", async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            new Response(new Uint8Array([0, 1]), {
                headers: { "Content-Type": "video/mp4" },
            }),
        );
        vi.stubGlobal("fetch", fetchMock);
        const client = new Pollinations({
            apiKey: "sk_test",
            baseUrl: "https://example.test",
        });

        await client.video("a wide scene", { width: 1280, height: 720 });

        const url = new URL(fetchMock.mock.calls[0][0] as string);
        expect(url.pathname).toBe("/video/a%20wide%20scene");
        expect(url.searchParams.get("width")).toBe("1280");
        expect(url.searchParams.get("height")).toBe("720");
    });
});
