import {
    CreateImageEditRequestSchema,
    CreateImageRequestSchema,
} from "@shared/schemas/openai.ts";
import { describe, expect, it } from "vitest";
import { resolveEditDimensionsForImage } from "../../src/image/handler.ts";
import type { ImageParams } from "../../src/image/params.ts";

function pngDataUri(width: number, height: number, size = 33): string {
    const bytes = new Uint8Array(size);
    bytes.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
    bytes.set([0, 0, 0, 13, 73, 72, 68, 82], 8);
    const view = new DataView(bytes.buffer);
    view.setUint32(16, width);
    view.setUint32(20, height);
    return `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`;
}

function makeParams(overrides: Partial<ImageParams> = {}): ImageParams {
    return {
        model: "openai/gpt-image-2",
        width: 1024,
        height: 1024,
        dimensionsExplicit: false,
        seed: 42,
        safe: false,
        quality: "medium",
        image: [],
        transparent: false,
        reasoning: "balanced",
        audio: false,
        ...overrides,
    };
}

describe("image edit dimensions", () => {
    it("does not default an omitted JSON edit size to square", () => {
        const edit = CreateImageEditRequestSchema.parse({
            prompt: "add flowers",
            image: "https://example.com/source.png",
        });
        const generation = CreateImageRequestSchema.parse({
            prompt: "flowers",
        });
        const explicit = CreateImageEditRequestSchema.parse({
            prompt: "add flowers",
            image: "https://example.com/source.png",
            size: "512x1024",
        });

        expect(edit.size).toBeUndefined();
        expect(generation.size).toBe("1024x1024");
        expect(explicit.size).toBe("512x1024");
    });

    it.each([
        [800, 1200, 688, 1024],
        [1536, 1024, 1024, 688],
        [4032, 3024, 1024, 768],
        [100, 10_000, 256, 1024],
    ])(
        "fits a %ix%i source into safe defaults as %ix%i",
        async (sourceWidth, sourceHeight, width, height) => {
            const resolved = await resolveEditDimensionsForImage(
                makeParams({
                    image: [pngDataUri(sourceWidth, sourceHeight)],
                }),
            );

            expect(resolved).toMatchObject({ width, height });
            expect(resolved.dimensionsExplicit).toBe(false);
        },
    );

    it("reads the size of an inline image from its first bytes", async () => {
        // Over the 20 MiB image limit, so decoding it whole would fail.
        const large = pngDataUri(800, 1200, 21 * 1024 * 1024);
        // MIME-style base64 wraps every 76 characters.
        const [header, data] = large.split(",");
        const wrapped = `${header},${data.slice(0, 400_000).replace(/.{76}/g, "$&\n")}`;
        for (const image of [large, wrapped]) {
            const resolved = await resolveEditDimensionsForImage(
                makeParams({ image: [image] }),
            );
            expect(resolved).toMatchObject({ width: 688, height: 1024 });
        }
    });

    it("reads the whole image when metadata hides the size from the probe", async () => {
        // Five 60,000-byte comment segments push the JPEG frame header past
        // the probe's prefix.
        const comment = new Uint8Array(60_004);
        comment.set([0xff, 0xfe, 0xea, 0x62]);
        const frame = [0xff, 0xc0, 0, 17, 8, 0x02, 0x1c, 0x06, 0x00, 3];
        const jpeg = Buffer.concat([
            Buffer.from([0xff, 0xd8]),
            ...Array(5).fill(comment),
            Buffer.from([...frame, ...new Array(12).fill(0)]),
        ]);
        const resolved = await resolveEditDimensionsForImage(
            makeParams({
                image: [`data:image/jpeg;base64,${jpeg.toString("base64")}`],
            }),
        );
        expect(resolved).toMatchObject({ width: 1024, height: 368 });
    });

    it("leaves an explicit size unchanged", async () => {
        const params = makeParams({
            image: [pngDataUri(800, 1200)],
            width: 512,
            height: 1024,
            dimensionsExplicit: true,
        });

        expect(await resolveEditDimensionsForImage(params)).toBe(params);
    });

    it("keeps model defaults when source dimensions are unreadable", async () => {
        const params = makeParams({
            image: ["data:image/png;base64,AQID"],
        });

        expect(await resolveEditDimensionsForImage(params)).toBe(params);
    });
});
