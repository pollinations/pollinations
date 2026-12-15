import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { imageTools } from "../src/services/imageService.js";

const shape = imageTools.find(([name]) => name === "generateImage")[2];
const imageSchema = z.object(shape);
const videoShape = imageTools.find(([name]) => name === "generateVideo")[2];
const videoSchema = z.object(videoShape);

test("generateImage accepts the API's auto quality value", () => {
    const parsed = imageSchema.parse({
        prompt: "a bee",
        quality: "auto",
    });
    assert.equal(parsed.quality, "auto");
});

test("generateImage still accepts standard and hd", () => {
    for (const quality of ["standard", "hd"]) {
        const parsed = imageSchema.parse({ prompt: "a bee", quality });
        assert.equal(parsed.quality, quality);
    }
});

test("generateImage accepts omitted seed and Gen's INT32 inclusive bounds", () => {
    const omitted = imageSchema.safeParse({ prompt: "a bee" });
    assert.equal(omitted.success, true);
    assert.equal(omitted.data.seed, undefined);

    for (const seed of [-1, 0, 42, 2_147_483_647]) {
        const parsed = imageSchema.safeParse({ prompt: "a bee", seed });
        assert.equal(parsed.success, true, `expected seed ${seed}`);
        assert.equal(parsed.data.seed, seed);
    }
});

test("generateImage rejects seeds outside Gen's INT32 range", () => {
    for (const seed of [
        -2,
        2_147_483_648,
        0.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        null,
        "42",
        true,
    ]) {
        const parsed = imageSchema.safeParse({ prompt: "a bee", seed });
        assert.equal(
            parsed.success,
            false,
            `expected reject for ${String(seed)}`,
        );
    }
});

test("generateVideo accepts Gen seed bounds and rejects out-of-range seeds", () => {
    for (const seed of [-1, 0, 2_147_483_647]) {
        const parsed = videoSchema.safeParse({ prompt: "a bee", seed });
        assert.equal(parsed.success, true, `expected seed ${seed}`);
        assert.equal(parsed.data.seed, seed);
    }
    for (const seed of [-2, 2_147_483_648, 1.5, null, "7"]) {
        const parsed = videoSchema.safeParse({ prompt: "a bee", seed });
        assert.equal(
            parsed.success,
            false,
            `expected reject for ${String(seed)}`,
        );
    }
});

test("generateVideo accepts omitted duration and Gen's integer 1–120 bounds", () => {
    const omitted = videoSchema.safeParse({ prompt: "a bee" });
    assert.equal(omitted.success, true);
    assert.equal(omitted.data.duration, undefined);

    for (const duration of [1, 60, 120]) {
        const parsed = videoSchema.safeParse({ prompt: "a bee", duration });
        assert.equal(parsed.success, true, `expected duration ${duration}`);
        assert.equal(parsed.data.duration, duration);
    }
});

test("generateVideo rejects durations outside Gen's integer 1–120 range", () => {
    for (const duration of [
        -1,
        0,
        0.5,
        121,
        120.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        null,
        "5",
        true,
    ]) {
        const parsed = videoSchema.safeParse({ prompt: "a bee", duration });
        assert.equal(
            parsed.success,
            false,
            `expected reject for ${String(duration)}`,
        );
    }
});
