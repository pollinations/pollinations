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
        return Response.json(
            { id: "job_1", status: "pending", status_url: "u" },
            { status: 202 },
        );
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
        return Response.json(
            { id: "job_1", status: "pending", status_url: "u" },
            { status: 202 },
        );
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

test("generateVideo forwards task_type", async (t) => {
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
        return Response.json(
            { id: "job_1", status: "pending", status_url: "u" },
            { status: 202 },
        );
    };
    const [, , , run] = imageTools.find(([name]) => name === "generateVideo");
    await run(
        videoSchema.parse({
            prompt: "keep going",
            async: true,
            reference_videos: ["https://example.com/clip.mp4"],
            task_type: "extend",
        }),
        { http: { authInfo: { token: "sk_test" } } },
    );
    assert.equal(requestUrl.searchParams.get("task_type"), "extend");
    assert.equal(
        videoSchema.safeParse({ prompt: "x", task_type: "remix" }).success,
        false,
    );
});

test("generateVideo accepts Gen width and height and forwards them", async (t) => {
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
        return Response.json(
            { id: "job_1", status: "pending", status_url: "u" },
            { status: 202 },
        );
    };

    const omitted = videoSchema.safeParse({ prompt: "a bee" });
    assert.equal(omitted.success, true);
    assert.equal(omitted.data.width, undefined);
    assert.equal(omitted.data.height, undefined);

    const parsed = videoSchema.parse({
        prompt: "a bee",
        width: 1280,
        height: 720,
        async: true,
    });
    assert.equal(parsed.width, 1280);
    assert.equal(parsed.height, 720);

    for (const bad of [0, -1, 1.5, "1280", null, true]) {
        assert.equal(
            videoSchema.safeParse({ prompt: "a bee", width: bad }).success,
            false,
            `expected reject width ${String(bad)}`,
        );
        assert.equal(
            videoSchema.safeParse({ prompt: "a bee", height: bad }).success,
            false,
            `expected reject height ${String(bad)}`,
        );
    }

    const [, , , run] = imageTools.find(([name]) => name === "generateVideo");
    await run(parsed, { http: { authInfo: { token: "sk_test" } } });
    assert.equal(requestUrl.searchParams.get("width"), "1280");
    assert.equal(requestUrl.searchParams.get("height"), "720");
});
