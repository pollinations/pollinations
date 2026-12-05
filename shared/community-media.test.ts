import { afterEach, describe, expect, it } from "vitest";
import { firstCommunityImageBytes } from "./community-media.ts";

const originalFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = originalFetch;
});

describe("community media error bodies", () => {
    it("bounds an oversized upstream error body", async () => {
        globalThis.fetch = async () =>
            new Response("x".repeat(10_000), { status: 502 });
        const error = await firstCommunityImageBytes(
            { data: [{ url: "https://assets.test/output" }] },
            "https://provider.test",
        ).catch((error) => error);
        expect(error).toMatchObject({
            status: 502,
            message: "Endpoint image URL responded 502",
            responseBody: undefined,
        });
    });

    it("keeps a small upstream error body", async () => {
        globalThis.fetch = async () =>
            new Response("upstream detail", { status: 502 });
        const error = await firstCommunityImageBytes(
            { data: [{ url: "https://assets.test/output" }] },
            "https://provider.test",
        ).catch((error) => error);
        expect(error).toMatchObject({
            status: 502,
            message: "Endpoint image URL responded 502",
            responseBody: "upstream detail",
        });
    });
});
