import { describe, expect, it } from "vitest";
import { inputToGeminiParts } from "../../src/embeddings/input.ts";

// RFC 2397 payloads are `urlchar*`, so a non-base64 payload may contain a raw
// comma (`data:image/svg+xml,<svg>a,b</svg>`). Only the first comma separates
// the media type from the payload.
describe("data: URL payload parsing", () => {
    it("keeps a non-base64 payload that contains a comma", async () => {
        const payload =
            "<svg xmlns='http://www.w3.org/2000/svg'><text>a,b</text></svg>";
        const parts = await inputToGeminiParts({
            type: "image_url",
            image_url: { url: `data:image/svg+xml,${payload}` },
        });

        expect(parts).toEqual([
            {
                inlineData: {
                    mimeType: "image/svg+xml",
                    data: Buffer.from(payload, "utf8").toString("base64"),
                },
            },
        ]);
    });

    it("rejects a non-base64 payload with malformed percent-encoding as a 400", async () => {
        await expect(
            inputToGeminiParts({
                type: "image_url",
                image_url: { url: "data:image/svg+xml,%E0%A4%A" },
            }),
        ).rejects.toMatchObject({ status: 400 });
    });

    it("still decodes a base64 payload", async () => {
        const payload = Buffer.from("hello", "utf8").toString("base64");
        const parts = await inputToGeminiParts({
            type: "image_url",
            image_url: { url: `data:image/png;base64,${payload}` },
        });

        expect(parts).toEqual([
            { inlineData: { mimeType: "image/png", data: payload } },
        ]);
    });
});
