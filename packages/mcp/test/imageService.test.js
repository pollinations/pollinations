import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { imageTools } from "../src/services/imageService.js";

const shape = imageTools.find(([name]) => name === "generateImage")[2];
const videoShape = imageTools.find(([name]) => name === "generateVideo")[2];
const videoSchema = z.object(videoShape);

test("generateImage accepts the API's auto quality value", () => {
    const parsed = z.object(shape).parse({
        prompt: "a bee",
        quality: "auto",
    });
    assert.equal(parsed.quality, "auto");
});

test("generateImage still accepts standard and hd", () => {
    for (const quality of ["standard", "hd"]) {
        const parsed = z.object(shape).parse({ prompt: "a bee", quality });
        assert.equal(parsed.quality, quality);
    }
});

test("generateVideo accepts omitted duration and integer bounds", () => {
    assert.equal(videoSchema.parse({ prompt: "a bee" }).duration, undefined);
    assert.equal(
        videoSchema.parse({ prompt: "a bee", duration: 1 }).duration,
        1,
    );
    assert.equal(
        videoSchema.parse({ prompt: "a bee", duration: 120 }).duration,
        120,
    );
});

test("generateVideo rejects durations outside Gen's integer 1–120 range", () => {
    for (const duration of [-1, 0, 0.5, 121, 120.5, Number.NaN]) {
        assert.throws(
            () => videoSchema.parse({ prompt: "a bee", duration }),
            (error) => error instanceof z.ZodError,
        );
    }
});
