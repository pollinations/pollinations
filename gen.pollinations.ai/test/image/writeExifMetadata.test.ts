import { load, TagValues } from "piexif-ts";
import { describe, expect, it } from "vitest";
import { prepareMetadata } from "../../src/image/createAndReturnImages.ts";
import type { ImageParams } from "../../src/image/params.ts";
import { writeExifMetadata } from "../../src/image/writeExifMetadata.ts";

// 1x1 white JPEG (base64 encoded), minimum valid input piexif's segment parser accepts.
const MINIMAL_JPEG = Buffer.from(
    "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wgARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAH8AP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAT8Af//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQIBAT8Af//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQMBAT8Af//Z",
    "base64",
);

describe("writeExifMetadata", () => {
    it("writes Make and UserComment to a JPEG", async () => {
        const params = { model: "flux", prompt: "a cat", width: 512 };
        const maturity = { isMature: false, isChild: false };

        const out = await writeExifMetadata(MINIMAL_JPEG, params, maturity);

        let bin = "";
        for (let i = 0; i < out.length; i++) bin += String.fromCharCode(out[i]);
        const exif = load(bin);

        expect(exif["0th"]?.[TagValues.ImageIFD.Make]).toBe("flux");
        const userComment = exif.Exif?.[
            TagValues.ExifIFD.UserComment
        ] as string;
        expect(userComment).toBeTruthy();
        expect(JSON.parse(userComment)).toMatchObject({
            model: "flux",
            prompt: "a cat",
            isMature: false,
        });
    });

    it("leaves the caller's input media URLs out of generated image EXIF", async () => {
        const params = {
            model: "tongyi-mai/z-image-turbo",
            image: ["https://example.com/source.jpg"],
            reference_images: ["https://example.com/ref.png"],
            reference_videos: ["https://example.com/ref.mp4"],
            reference_audios: ["https://example.com/ref.mp3"],
        } as ImageParams;
        const metadata = prepareMetadata("a cat", "a cat", params);

        const out = await writeExifMetadata(MINIMAL_JPEG, metadata, {});

        let bin = "";
        for (let i = 0; i < out.length; i++) bin += String.fromCharCode(out[i]);
        const userComment = load(bin).Exif?.[
            TagValues.ExifIFD.UserComment
        ] as string;
        expect(userComment).not.toContain("example.com");
        expect(JSON.parse(userComment)).toMatchObject({ prompt: "a cat" });
    });

    it("preserves a large JPEG scan byte for byte when adding metadata", async () => {
        const scan = Buffer.alloc(4 * 1024 * 1024, 0x9f);
        const jpeg = Buffer.concat([
            MINIMAL_JPEG.subarray(0, -2),
            scan,
            MINIMAL_JPEG.subarray(-2),
        ]);
        const out = await writeExifMetadata(jpeg, { model: "test" }, {});
        expect(out.length).toBeGreaterThan(jpeg.length);
        expect(out.subarray(-scan.length - 2, -2).equals(scan)).toBe(true);
    });

    it("returns the original buffer for non-JPEG input", async () => {
        const png = Buffer.from([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        ]);
        const out = await writeExifMetadata(png, { model: "x" }, {});
        expect(out).toEqual(png);
    });
});

describe("writeExifMetadata embedding limits", () => {
    it("caps the embedded payload for a 32k-character prompt", async () => {
        const hugePrompt = "A".repeat(32_000);
        const out = await writeExifMetadata(
            MINIMAL_JPEG,
            {
                model: "flux",
                prompt: hugePrompt,
                originalPrompt: hugePrompt,
            },
            { isMature: false },
        );

        let bin = "";
        for (let i = 0; i < out.length; i++)
            bin += String.fromCharCode(out[i]);
        const exif = load(bin);
        const userComment = exif.Exif?.[
            TagValues.ExifIFD.UserComment
        ] as string;

        // Pre-fix this embedded the full 32k prompt (and hosted it verbatim on
        // the public media cache); now it is a truncated, still-parseable
        // provenance object.
        expect(userComment.length).toBeLessThanOrEqual(4_096);
        const parsed = JSON.parse(userComment) as { prompt: string };
        expect(parsed.prompt.length).toBeLessThanOrEqual(1_001);
        expect(parsed.prompt.startsWith("AAAA")).toBe(true);
    });

    it("keeps ordinary prompts intact", async () => {
        const out = await writeExifMetadata(
            MINIMAL_JPEG,
            { model: "flux", prompt: "a watercolor lighthouse at dawn" },
            {},
        );
        let bin = "";
        for (let i = 0; i < out.length; i++)
            bin += String.fromCharCode(out[i]);
        const userComment = load(bin).Exif?.[
            TagValues.ExifIFD.UserComment
        ] as string;
        expect(JSON.parse(userComment)).toMatchObject({
            model: "flux",
            prompt: "a watercolor lighthouse at dawn",
        });
    });

    it("truncates the prompt preview but keeps the bounded params verbatim", async () => {
        const out = await writeExifMetadata(
            MINIMAL_JPEG,
            {
                model: "flux",
                prompt: "B".repeat(5_000),
                width: 1024,
                height: 768,
            },
            { isMature: true },
        );
        let bin = "";
        for (let i = 0; i < out.length; i++)
            bin += String.fromCharCode(out[i]);
        const parsed = JSON.parse(
            load(bin).Exif?.[TagValues.ExifIFD.UserComment] as string,
        );
        expect(parsed.width).toBe(1024);
        expect(parsed.height).toBe(768);
        expect(parsed.isMature).toBe(true);
        expect((parsed.prompt as string).length).toBeLessThanOrEqual(1_001);
    });
});
