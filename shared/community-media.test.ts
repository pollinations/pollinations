import { describe, expect, it } from "vitest";
import {
    firstCommunityImageBytes,
    MAX_COMMUNITY_IMAGE_BYTES,
} from "./community-media.ts";

describe("firstCommunityImageBytes", () => {
    it("rejects an oversized inline image before decoding it", async () => {
        const oversized = "A".repeat(
            Math.ceil((MAX_COMMUNITY_IMAGE_BYTES * 4) / 3) + 129,
        );
        await expect(
            firstCommunityImageBytes(
                { data: [{ b64_json: oversized }] },
                "https://provider.test",
            ),
        ).rejects.toMatchObject({
            status: 502,
            message: "Endpoint image is larger than 20 MB",
        });
    });

    it("skips invalid inline data and tries the next image", async () => {
        const bytes = await firstCommunityImageBytes(
            { data: [{ b64_json: "!" }, { b64_json: "aGVsbG8=" }] },
            "https://provider.test",
        );
        expect(new TextDecoder().decode(bytes)).toBe("hello");
    });
});
