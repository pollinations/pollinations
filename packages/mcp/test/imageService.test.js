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

test("generateImage and generateVideo send the requested resolution", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    const requests = [];
    globalThis.fetch = async (input, init = {}) => {
        const url = new URL(input);
        if (url.pathname.endsWith("/models"))
            return Response.json([{ name: "veo" }]);
        requests.push({ url, init });
        return Response.json({ id: "job_1" }, { status: 202 });
    };
    const context = { http: { authInfo: { token: "sk_test" } } };
    for (const [name, resolution] of [
        ["generateImage", "2k"],
        ["generateVideo", "1080p"],
    ]) {
        const [, , schema, run] = imageTools.find(([tool]) => tool === name);
        const args = { prompt: "a bee", resolution, async: true };
        await run(z.object(schema).parse(args), context);
    }
    assert.equal(JSON.parse(requests[0].init.body).resolution, "2k");
    assert.equal(requests[1].url.searchParams.get("resolution"), "1080p");
});

test("generateVideo forwards separate reference media lists", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    let requestUrl;
    globalThis.fetch = async (input) => {
        const url = new URL(input);
        if (url.pathname === "/video/models")
            return Response.json([{ name: "veo" }]);
        requestUrl = url;
        return Response.json({ id: "job_1" }, { status: 202 });
    };
    const references = {
        reference_images: [
            "https://example.com/one,a.png",
            "https://example.com/two.png",
        ],
        reference_videos: ["https://example.com/motion.mp4"],
        reference_audios: ["https://example.com/sound.mp3"],
    };
    const [, , , run] = imageTools.find(([name]) => name === "generateVideo");
    await run(
        videoSchema.parse({ prompt: "a bee", async: true, ...references }),
        { http: { authInfo: { token: "sk_test" } } },
    );
    for (const [key, value] of Object.entries(references)) {
        assert.equal(requestUrl.searchParams.get(key), value.join("|"));
    }
    await run(videoSchema.parse({ prompt: "a bee", async: true }), {
        http: { authInfo: { token: "sk_test" } },
    });
    for (const key of Object.keys(references)) {
        assert.equal(requestUrl.searchParams.has(key), false);
    }
});

test("generateImage forwards documented GIF and background controls", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    const requests = [];
    globalThis.fetch = async (_input, init) => {
        requests.push(JSON.parse(init.body));
        return Response.json({
            data: [
                { url: "https://media.example/gif", media_type: "image/gif" },
            ],
        });
    };
    const [, , , generateImage] = imageTools.find(
        ([name]) => name === "generateImage",
    );
    const schema = z.object(shape);
    const options = {
        output_format: "gif",
        frame_count: 8,
        frame_duration_ms: 120,
        background: "opaque",
        aspect_ratio: "16:9",
    };
    const context = { http: { authInfo: { token: "sk_test" } } };
    await generateImage(schema.parse({ prompt: "a bee", ...options }), context);
    await generateImage(schema.parse({ prompt: "a bee" }), context);
    for (const [key, value] of Object.entries(options)) {
        assert.equal(requests[0][key], value);
        assert.equal(Object.hasOwn(requests[1], key), false);
    }
    assert.equal(
        schema.safeParse({ prompt: "a bee", frame_count: 17 }).success,
        false,
    );
    assert.equal(
        schema.safeParse({ prompt: "a bee", frame_duration_ms: 19 }).success,
        false,
    );
});
