import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { getUserBalance } from "@shared/billing/balance.ts";
import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import {
    test as baseTest,
    createTestApiKey,
} from "@shared/test/fixtures/index.ts";
import {
    createFetchMock,
    teardownFetchMock,
} from "@shared/test/mocks/fetch.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, expect, vi } from "vitest";
import { syncImageEnv } from "../../src/image/env.ts";
import worker from "../../src/index.ts";
import { withInlineGenerationCoordinator } from "../helpers/inline-generation-coordinator.ts";
import { prunaOverLimit, prunaSource } from "./fixtures/pruna-source-videos.ts";

const INPUT_IMAGE_URL = "https://media.example.test/input.png";
const OUTPUT_IMAGE_URL = "https://media.example.test/output.png";
const OUTPUT_VIDEO_URL = "https://media.example.test/output.mp4";
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const LIPSYNC_MODEL = "prunaai/p-video-2-pro-lipsync";
const LIPSYNC_VIDEO = "https://media.example.test/source.mp4";
const LIPSYNC_AUDIO = "https://media.example.test/speech.wav";
const LIPSYNC_PATH = `/video/lip-sync?model=${LIPSYNC_MODEL}&seed=196&reference_videos=${encodeURIComponent(LIPSYNC_VIDEO)}&reference_audios=${encodeURIComponent(LIPSYNC_AUDIO)}`;

const ELEVEN_LIPSYNC_MODEL = "elevenlabs/eleven-lipsync-v1";
const ELEVEN_LIPSYNC_PATH = `/video/lip-sync?model=${ELEVEN_LIPSYNC_MODEL}&seed=198&reference_videos=${encodeURIComponent(LIPSYNC_VIDEO)}&reference_audios=${encodeURIComponent(LIPSYNC_AUDIO)}`;

const UPSCALE_MODEL = "prunaai/p-video-upscale";
const UPSCALE_PATH = `/video/upscale?model=${UPSCALE_MODEL}&resolution=720p&fps=60&seed=197&reference_videos=${encodeURIComponent(LIPSYNC_VIDEO)}`;
const VIDEO_BYTES = new Uint8Array([0, 0, 0, 24]);

type ReplicateCall = {
    model: string;
    cancelAfter: string | null;
    input: Record<string, unknown>;
};

function createBillingVariantMocks() {
    const replicateState: {
        calls: ReplicateCall[];
        omitLipsyncUsage: boolean;
    } = { calls: [], omitLipsyncUsage: false };
    const mediaState: {
        truncateVideo: boolean;
        video?: (signal: AbortSignal) => Response;
        videoDownloads: number;
    } = { truncateVideo: false, videoDownloads: 0 };
    const openRouterState: {
        calls: Record<string, unknown>[];
    } = { calls: [] };
    const vercelState: { calls: Record<string, unknown>[]; fail: boolean } = {
        calls: [],
        fail: false,
    };
    const xaiState: { calls: Record<string, unknown>[] } = { calls: [] };
    const falState = { submissions: 0 };
    const elevenlabsState = { submissions: 0 };
    return createFetchMock({
        fal: {
            state: falState,
            handlerMap: {
                "api.fal.ai": async (request: Request) => {
                    const endpoint = new URL(request.url).searchParams.get(
                        "endpoint_id",
                    );
                    return Response.json({
                        prices: [
                            {
                                endpoint_id: endpoint,
                                unit: "seconds",
                                currency: "USD",
                                unit_price: endpoint?.includes("flux-3.1/fast/")
                                    ? 0.015
                                    : 0.05,
                            },
                        ],
                    });
                },
                "queue.fal.run": async (request: Request) => {
                    if (request.method === "POST") {
                        falState.submissions++;
                        if (request.url.includes("flux-3.1/fast/")) {
                            expect(await request.json()).toMatchObject({
                                resolution: "1k",
                            });
                            return Response.json({
                                status_url:
                                    "https://queue.fal.run/flux-test/status",
                                response_url:
                                    "https://queue.fal.run/flux-test/result",
                            });
                        }
                        return Response.json({
                            status_url: "https://queue.fal.run/test/status",
                            response_url: "https://queue.fal.run/test/result",
                        });
                    }
                    if (request.url.endsWith("/status"))
                        return Response.json({ status: "COMPLETED" });
                    if (request.url.endsWith("/flux-test/result")) {
                        return Response.json(
                            { images: [{ url: OUTPUT_IMAGE_URL }] },
                            { headers: { "x-fal-billable-units": "1" } },
                        );
                    }
                    return Response.json(
                        { video: { url: OUTPUT_VIDEO_URL } },
                        { headers: { "x-fal-billable-units": "21.28" } },
                    );
                },
            },
            reset: () => {
                falState.submissions = 0;
            },
        },
        elevenlabs: {
            state: elevenlabsState,
            handlerMap: {
                "api.elevenlabs.io": async (request: Request) => {
                    if (request.method === "POST") {
                        elevenlabsState.submissions++;
                        return Response.json({ lipsync_id: "lipsync-test" });
                    }
                    return Response.json({
                        status: "completed",
                        duration_s: 6.5,
                        outputs: { synced_video: OUTPUT_VIDEO_URL },
                    });
                },
            },
            reset: () => {
                elevenlabsState.submissions = 0;
            },
        },
        tinybird: createMockTinybird(),
        openrouter: {
            state: openRouterState,
            handlerMap: {
                "openrouter.ai": async (request: Request) => {
                    openRouterState.calls.push(
                        (await request.json()) as Record<string, unknown>,
                    );
                    return Response.json({
                        data: [
                            {
                                b64_json:
                                    Buffer.from(PNG_BYTES).toString("base64"),
                                media_type: "image/png",
                            },
                        ],
                        usage: {
                            cost: 0.06,
                        },
                    });
                },
            },
            reset: () => {
                openRouterState.calls = [];
            },
        },
        vercel: {
            state: vercelState,
            handlerMap: {
                "ai-gateway.vercel.sh": async (request: Request) => {
                    vercelState.calls.push(
                        (await request.json()) as Record<string, unknown>,
                    );
                    if (vercelState.fail) {
                        return Response.json(
                            { error: { message: "Unavailable" } },
                            { status: 503 },
                        );
                    }
                    return Response.json({
                        images: [Buffer.from(PNG_BYTES).toString("base64")],
                        providerMetadata: { gateway: { cost: "0.01125" } },
                    });
                },
            },
            reset: () => {
                vercelState.calls = [];
                vercelState.fail = false;
            },
        },
        xai: {
            state: xaiState,
            handlerMap: {
                "api.x.ai": async (request: Request) => {
                    xaiState.calls.push(
                        (await request.json()) as Record<string, unknown>,
                    );
                    return Response.json({ data: [{ url: OUTPUT_IMAGE_URL }] });
                },
            },
            reset: () => {
                xaiState.calls = [];
            },
        },
        replicate: {
            state: replicateState,
            handlerMap: {
                "api.replicate.com": async (request: Request) => {
                    const match = new URL(request.url).pathname.match(
                        /^\/v1\/models\/(.+)\/predictions$/,
                    );
                    if (!match) {
                        return new Response("unexpected Replicate URL", {
                            status: 404,
                        });
                    }
                    const body = (await request.json()) as {
                        input: Record<string, unknown>;
                    };
                    replicateState.calls.push({
                        model: match[1],
                        cancelAfter: request.headers.get("cancel-after"),
                        input: body.input,
                    });
                    if (match[1] === UPSCALE_MODEL) {
                        return Response.json({
                            id: "upscale-prediction",
                            status: "succeeded",
                            output: OUTPUT_VIDEO_URL,
                            metrics: {
                                resolution_target: "720p",
                                billing: {
                                    resolution_target: "4k",
                                    video_output_duration_seconds: 15,
                                },
                            },
                        });
                    }
                    const isLipsync = match[1] === LIPSYNC_MODEL;
                    const isVideo =
                        isLipsync ||
                        match[1] === "prunaai/p-video" ||
                        match[1] === "prunaai/p-video-2-pro-replace";
                    const billableSeconds = isLipsync
                        ? replicateState.omitLipsyncUsage
                            ? undefined
                            : 6
                        : match[1] === "prunaai/p-video-2-pro-replace"
                          ? 10
                          : 5;
                    return Response.json({
                        id: `prediction-${replicateState.calls.length}`,
                        status: "succeeded",
                        output: isVideo ? OUTPUT_VIDEO_URL : [OUTPUT_IMAGE_URL],
                        metrics: isVideo
                            ? {
                                  predict_time: 1,
                                  video_output_duration_seconds:
                                      billableSeconds,
                              }
                            : { predict_time: 1 },
                    });
                },
            },
            reset: () => {
                replicateState.calls = [];
                replicateState.omitLipsyncUsage = false;
            },
        },
        media: {
            state: mediaState,
            handlerMap: {
                "media.example.test": async (request: Request) => {
                    const pathname = new URL(request.url).pathname;
                    if (pathname.endsWith(".png")) {
                        return new Response(PNG_BYTES, {
                            headers: { "content-type": "image/png" },
                        });
                    }
                    if (
                        pathname === "/source.mp4" ||
                        pathname === "/over-limit.mp4"
                    ) {
                        const fixture =
                            pathname === "/source.mp4"
                                ? prunaSource
                                : prunaOverLimit;
                        const data = Uint8Array.from(atob(fixture), (byte) =>
                            byte.charCodeAt(0),
                        );
                        return new Response(data, {
                            status: 206,
                            headers: {
                                "content-type": "video/mp4",
                                "content-range": `bytes 0-${data.byteLength - 1}/${data.byteLength}`,
                            },
                        });
                    }
                    if (pathname.endsWith(".mp4")) {
                        mediaState.videoDownloads++;
                        if (mediaState.video)
                            return mediaState.video(request.signal);
                        return new Response(VIDEO_BYTES, {
                            headers: {
                                "content-type": "video/mp4",
                                "content-length": String(
                                    VIDEO_BYTES.length +
                                        Number(mediaState.truncateVideo),
                                ),
                            },
                        });
                    }
                    return new Response("unexpected media URL", {
                        status: 404,
                    });
                },
            },
            reset: () => {
                mediaState.truncateVideo = false;
                mediaState.video = undefined;
                mediaState.videoDownloads = 0;
            },
        },
    });
}

const test = baseTest.extend<{
    mocks: ReturnType<typeof createBillingVariantMocks>;
}>({
    // biome-ignore lint/correctness/noEmptyPattern: vitest fixture pattern requires object destructuring
    mocks: async ({}, use) => {
        syncImageEnv(
            {
                REPLICATE_API_TOKEN: "replicate-test-key",
                FAL_KEY: "fal-test-key",
            } as CloudflareBindings,
            ["REPLICATE_API_TOKEN", "FAL_KEY"],
        );
        await use(createBillingVariantMocks());
    },
});

afterEach(async () => {
    await teardownFetchMock();
});

async function generate(path: string, apiKey: string, init?: RequestInit) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(`https://gen.pollinations.ai${path}`, {
            ...init,
            headers: {
                ...init?.headers,
                authorization: `Bearer ${apiKey}`,
            },
        }),
        withInlineGenerationCoordinator({
            ...env,
            FAL_KEY: "fal-test-key",
            ELEVENLABS_API_KEY: "elevenlabs-test-key",
            OPENROUTER_API_KEY: "openrouter-test-key",
        }),
        ctx,
    );
    const failureBody =
        response.status === 200 ? "" : await response.clone().text();
    expect(response.status, failureBody).toBe(200);
    await response.arrayBuffer();
    await waitOnExecutionContext(ctx);
    return response;
}

test("qwen-image selects text-to-image and edit billing from the real handler input", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "replicate", "media");

    await generate(
        "/image/billing-qwen-t2i?model=qwen/qwen-image&seed=101",
        paidApiKey,
    );
    await generate(
        `/image/billing-qwen-edit?model=qwen/qwen-image&seed=102&image=${encodeURIComponent(INPUT_IMAGE_URL)}`,
        paidApiKey,
    );

    expect(mocks.replicate.state.calls.map(({ model }) => model)).toEqual([
        "qwen/qwen-image",
        "qwen/qwen-image-edit-plus",
    ]);
    expect(mocks.tinybird.state.events).toHaveLength(2);
    const [textToImage, edit] = mocks.tinybird.state.events;
    expect(textToImage).toMatchObject({
        modelRequested: "qwen/qwen-image",
        modelUsed: "qwen/qwen-image",
        tokenCountCompletionImage: 1,
        tokenPriceCompletionImage: 0.025,
        totalCost: 0.025,
        totalPrice: 0.025,
    });
    expect(textToImage.costVariant).toBeUndefined();
    expect(edit).toMatchObject({
        modelRequested: "qwen/qwen-image",
        modelUsed: "qwen/qwen-image",
        costVariant: "edit",
        tokenCountCompletionImage: 1,
        tokenPriceCompletionImage: 0.03,
        totalCost: 0.03,
        totalPrice: 0.03,
    });
});

test("P-Video fallback preserves the requested resolution and settles once", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "replicate", "media");

    await generate(
        "/image/billing-pvideo?model=prunaai/p-video&resolution=1080p&duration=5&seed=103",
        paidApiKey,
    );

    expect(mocks.replicate.state.calls).toHaveLength(1);
    expect(mocks.replicate.state.calls[0]).toMatchObject({
        model: "prunaai/p-video",
        input: { resolution: "1080p", duration: 5 },
    });
    const events = mocks.tinybird.state.events;
    expect(events).toHaveLength(2);
    expect(events.find((event) => !event.isFinal)).toMatchObject({
        modelProviderUsed: "deepinfra",
        isBilledUsage: false,
        totalPrice: 0,
    });
    expect(events.find((event) => event.isFinal)).toMatchObject({
        modelProviderUsed: "replicate",
        fallbackUsed: true,
        isBilledUsage: true,
        modelRequested: "prunaai/p-video",
        modelUsed: "prunaai/p-video:replicate",
        costVariant: "1080p",
        tokenCountCompletionVideoSeconds: 5,
        tokenPriceCompletionVideoSeconds: 0.04,
        totalCost: 0.2,
        totalPrice: 0.2,
    });
});

test("Pro Replace bills the 4K boundary clip once from the provider receipt", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "replicate", "media");
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 100, packBalance: 100 },
    });
    const model = "prunaai/p-video-2-pro-replace";
    const video = "https://media.example.test/source.mp4";
    const url = `/video/replace-the-rider?model=${model}&resolution=4k&seed=105&reference_videos=${encodeURIComponent(video)}&reference_images=${encodeURIComponent(INPUT_IMAGE_URL)}`;

    const first = await generate(url, key);
    const replay = await generate(url, key);

    expect(first.headers.get("content-type")).toContain("video/mp4");
    expect(replay.headers.get("content-type")).toContain("video/mp4");
    expect(mocks.replicate.state.calls).toHaveLength(1);
    expect(mocks.replicate.state.calls[0]).toMatchObject({
        model,
        cancelAfter: "60m",
        input: {
            video,
            images: [expect.stringMatching(/^data:image\/png;base64,/)],
            resolution: "4k",
            save_audio: true,
            enable_safety_filter: true,
        },
    });
    const billed = mocks.tinybird.state.events.filter(
        (event) => event.isBilledUsage,
    );
    expect(billed).toHaveLength(1);
    expect(billed[0]).toMatchObject({
        modelUsed: model,
        modelProviderUsed: "replicate",
        costVariant: "4k",
        tokenCountCompletionVideoSeconds: 10,
        totalCost: expect.closeTo(1.8, 8),
        totalPrice: 1.8,
    });
    const balance = await getUserBalance(drizzle(env.DB), userId);
    expect(balance.packBalance).toBeCloseTo(98.2, 8);
    expect(balance.tierBalance).toBe(100);
});

const referenceUrls = (count: number) =>
    Array.from(
        { length: count },
        (_, i) => `https://media.example.test/${i}`,
    ).join("|");

test.for([
    [
        "bytedance/seedance-2.0",
        "video",
        {
            reference_images: INPUT_IMAGE_URL,
            reference_audios: referenceUrls(4),
        },
        "at most 3 reference audio clips",
    ],
    [
        "bytedance/seedance-2.0",
        "video",
        { reference_images: referenceUrls(10) },
        "at most 9 reference images",
    ],
    [
        "bytedance/seedance-2.0",
        "image",
        { reference_videos: referenceUrls(4) },
        "at most 3 reference videos",
    ],
    [
        "bytedance/seedance-2.0",
        "image",
        { image: INPUT_IMAGE_URL, reference_images: referenceUrls(1) },
        "cannot combine",
    ],
    [
        "alibaba/happywan",
        "video",
        { image: INPUT_IMAGE_URL, reference_videos: referenceUrls(1) },
        "cannot combine",
    ],
    [
        "alibaba/happywan-prime",
        "image",
        { image: INPUT_IMAGE_URL, reference_audios: referenceUrls(1) },
        "cannot combine",
    ],
] as const)(
    "%s rejects invalid /%s references %j before submitting to Replicate",
    async ([model, route, references, message], { mocks }) => {
        await mocks.enable("tinybird", "replicate", "media");
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        const url = new URL(
            `https://gen.pollinations.ai/${route}/reference-limit`,
        );
        url.searchParams.set("model", model);
        for (const [field, urls] of Object.entries(references))
            url.searchParams.set(field, urls);
        const context = createExecutionContext();
        const response = await worker.fetch(
            new Request(url, {
                headers: { authorization: `Bearer ${key}` },
            }),
            withInlineGenerationCoordinator(env),
            context,
        );
        await waitOnExecutionContext(context);
        expect(response.status).toBe(400);
        expect(await response.text()).toContain(message);
        expect(mocks.replicate.state.calls).toHaveLength(0);
        const balance = await getUserBalance(drizzle(env.DB), userId);
        expect(balance.packBalance).toBe(100);
        expect(
            mocks.tinybird.state.events.some((event) => event.isBilledUsage),
        ).toBe(false);
    },
);

test("Pro Replace rejects an oversized source before submitting to Replicate", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("replicate", "media");
    const video = "https://media.example.test/over-limit.mp4";
    const context = createExecutionContext();
    const response = await worker.fetch(
        new Request(
            `https://gen.pollinations.ai/video/replace-the-rider?model=prunaai/p-video-2-pro-replace&resolution=4k&reference_videos=${encodeURIComponent(video)}&reference_images=${encodeURIComponent(INPUT_IMAGE_URL)}`,
            { headers: { authorization: `Bearer ${paidApiKey}` } },
        ),
        withInlineGenerationCoordinator(env),
        context,
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("seconds or shorter");
    expect(mocks.replicate.state.calls).toHaveLength(0);
    await waitOnExecutionContext(context);
});

test("Lipsync bills reported seconds once and preserves quest credit", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "replicate", "media");
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 100, packBalance: 100 },
    });
    const first = await generate(LIPSYNC_PATH, key);
    const replay = await generate(LIPSYNC_PATH, key);

    expect(first.headers.get("content-type")).toContain("video/mp4");
    expect(first.headers.get("x-usage-completion-video-seconds")).toBe("6");
    expect(replay.headers.get("x-cache")).toBe("HIT");
    expect(mocks.replicate.state.calls).toEqual([
        {
            model: LIPSYNC_MODEL,
            cancelAfter: "60m",
            input: {
                video: LIPSYNC_VIDEO,
                audio: LIPSYNC_AUDIO,
                enable_safety_filter: true,
                seed: 196,
            },
        },
    ]);
    const billed = mocks.tinybird.state.events.filter(
        (event) => event.isBilledUsage,
    );
    expect(billed).toHaveLength(1);
    expect(billed[0]).toMatchObject({
        modelUsed: LIPSYNC_MODEL,
        modelProviderUsed: "replicate",
        tokenCountCompletionVideoSeconds: 6,
        totalCost: expect.closeTo(0.15, 8),
        totalPrice: 0.15,
    });
    const balance = await getUserBalance(drizzle(env.DB), userId);
    expect(balance.packBalance).toBeCloseTo(99.85, 8);
    expect(balance.tierBalance).toBe(100);
});

test("Lipsync rejects missing audio and fails closed on missing billing usage", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "replicate", "media");
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 100 },
    });
    const missingAudio = new URL(`https://gen.pollinations.ai${LIPSYNC_PATH}`);
    missingAudio.searchParams.delete("reference_audios");
    const missingAudioContext = createExecutionContext();
    const response = await worker.fetch(
        new Request(missingAudio, {
            headers: { authorization: `Bearer ${key}` },
        }),
        withInlineGenerationCoordinator(env),
        missingAudioContext,
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("one replacement audio track");
    expect(mocks.replicate.state.calls).toHaveLength(0);
    await waitOnExecutionContext(missingAudioContext);

    mocks.replicate.state.omitLipsyncUsage = true;
    const missingUsageContext = createExecutionContext();
    const noUsage = await worker.fetch(
        new Request(`https://gen.pollinations.ai${LIPSYNC_PATH}`, {
            headers: { authorization: `Bearer ${key}` },
        }),
        withInlineGenerationCoordinator(env),
        missingUsageContext,
    );
    expect(noUsage.status).toBe(502);
    expect(await noUsage.text()).toContain("no valid billable video duration");
    await waitOnExecutionContext(missingUsageContext);
    expect(
        mocks.tinybird.state.events.some((event) => event.isBilledUsage),
    ).toBe(false);
    expect((await getUserBalance(drizzle(env.DB), userId)).packBalance).toBe(
        100,
    );
});

test("Eleven Lipsync charges the reported seconds once and preserves quest credit", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "elevenlabs", "media");
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 100, packBalance: 100 },
    });
    const first = await generate(ELEVEN_LIPSYNC_PATH, key);
    const replay = await generate(ELEVEN_LIPSYNC_PATH, key);

    expect(first.headers.get("content-type")).toContain("video/mp4");
    expect(replay.headers.get("x-cache")).toBe("HIT");
    expect(mocks.elevenlabs.state.submissions).toBe(1);
    const billed = mocks.tinybird.state.events.filter(
        (event) => event.isBilledUsage,
    );
    expect(billed).toHaveLength(1);
    expect(billed[0]).toMatchObject({
        modelUsed: ELEVEN_LIPSYNC_MODEL,
        modelProviderUsed: "elevenlabs",
        tokenCountCompletionVideoSeconds: 6.5,
        totalCost: expect.closeTo(0.3575, 8),
        totalPrice: expect.closeTo(0.3575, 8),
    });
    const balance = await getUserBalance(drizzle(env.DB), userId);
    expect(balance.packBalance).toBeCloseTo(99.6425, 8);
    expect(balance.tierBalance).toBe(100);
    // The first status check comes five seconds after the job starts.
}, 15_000);

const brokenVideo = () =>
    new Response(
        new ReadableStream<Uint8Array>({
            start: (controller) =>
                controller.enqueue(VIDEO_BYTES.subarray(0, 4)),
            pull: (controller) =>
                controller.error(new Error("Download interrupted")),
        }),
        { headers: { "content-type": "video/mp4" } },
    );

const stalledVideo = (signal: AbortSignal) =>
    new Response(
        new ReadableStream<Uint8Array>({
            start: (controller) => {
                controller.enqueue(VIDEO_BYTES.subarray(0, 4));
                signal.addEventListener("abort", () =>
                    controller.error(signal.reason),
                );
            },
        }),
        { headers: { "content-type": "video/mp4" } },
    );

test.for([
    ["cannot be opened", () => new Response("gone", { status: 503 }), 2],
    ["always breaks after its first chunk", brokenVideo, 3],
    ["always stalls after its first chunk", stalledVideo, 3],
] as const)(
    "Eleven Lipsync charges one job when its download %s and the model is listed twice",
    { timeout: 15_000 },
    async ([, video, downloads], { mocks }) => {
        await mocks.enable("tinybird", "elevenlabs", "media");
        mocks.media.state.video = video;
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
            timeout(ms === 4 * 60_000 ? 200 : ms),
        );
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request(
                `https://gen.pollinations.ai${ELEVEN_LIPSYNC_PATH.replace(ELEVEN_LIPSYNC_MODEL, `${ELEVEN_LIPSYNC_MODEL},${ELEVEN_LIPSYNC_MODEL}`)}`,
                { headers: { authorization: `Bearer ${key}` } },
            ),
            withInlineGenerationCoordinator({
                ...env,
                ELEVENLABS_API_KEY: "elevenlabs-test-key",
            }),
            ctx,
        );
        expect(response.status).toBe(502);
        expect(await response.text()).toContain("this request was charged");
        await waitOnExecutionContext(ctx);

        expect(mocks.elevenlabs.state.submissions).toBe(1);
        expect(mocks.media.state.videoDownloads).toBe(downloads);
        const billed = mocks.tinybird.state.events.filter(
            (event) => event.isBilledUsage,
        );
        expect(billed).toHaveLength(1);
        expect(billed[0]).toMatchObject({
            tokenCountCompletionVideoSeconds: 6.5,
            totalPrice: expect.closeTo(0.3575, 8),
        });
        expect(
            (await getUserBalance(drizzle(env.DB), userId)).packBalance,
        ).toBeCloseTo(99.6425, 8);
    },
);

test("Eleven Lipsync delivers the same job after its download breaks once", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "elevenlabs", "media");
    mocks.media.state.video = () => {
        mocks.media.state.video = undefined;
        return brokenVideo();
    };
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 100 },
    });
    const response = await generate(ELEVEN_LIPSYNC_PATH, key);

    expect(response.headers.get("content-type")).toContain("video/mp4");
    expect(mocks.elevenlabs.state.submissions).toBe(1);
    expect(mocks.media.state.videoDownloads).toBe(2);
    expect(
        mocks.tinybird.state.events.filter((event) => event.isBilledUsage),
    ).toHaveLength(1);
    expect(
        (await getUserBalance(drizzle(env.DB), userId)).packBalance,
    ).toBeCloseTo(99.6425, 8);
}, 15_000);

test("Upscale Turbo bills the returned 4K tier when 720p is requested", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "replicate", "media");
    const { key, userId } = await createTestApiKey({
        user: { tierBalance: 100, packBalance: 100 },
    });
    const first = await generate(UPSCALE_PATH, key);
    const replay = await generate(UPSCALE_PATH, key);

    expect(first.headers.get("content-type")).toContain("video/mp4");
    expect(first.headers.get("x-usage-completion-video-seconds")).toBe("15");
    expect(replay.headers.get("x-cache")).toBe("HIT");
    expect(mocks.replicate.state.calls).toEqual([
        {
            model: UPSCALE_MODEL,
            cancelAfter: "60m",
            input: {
                video: LIPSYNC_VIDEO,
                target: "720p",
                fps: 60,
                turbo: true,
                enable_safety_filter: true,
            },
        },
    ]);
    const billed = mocks.tinybird.state.events.filter(
        (event) => event.isBilledUsage,
    );
    expect(billed).toHaveLength(1);
    expect(billed[0]).toMatchObject({
        modelUsed: UPSCALE_MODEL,
        modelProviderUsed: "replicate",
        costVariant: "4k",
        tokenCountCompletionVideoSeconds: 15,
        totalCost: expect.closeTo(0.42, 8),
        totalPrice: 0.42,
    });
    const balance = await getUserBalance(drizzle(env.DB), userId);
    expect(balance.packBalance).toBeCloseTo(99.58, 8);
    expect(balance.tierBalance).toBe(100);
});

test("Upscale Turbo rejects a truncated video before billing and permits a retry", async ({
    mocks,
}) => {
    await mocks.enable("tinybird", "replicate", "media");
    const { key, userId } = await createTestApiKey({
        user: { packBalance: 100 },
    });
    mocks.media.state.truncateVideo = true;
    const context = createExecutionContext();
    const response = await worker.fetch(
        new Request(`https://gen.pollinations.ai${UPSCALE_PATH}`, {
            headers: { authorization: `Bearer ${key}` },
        }),
        withInlineGenerationCoordinator(env),
        context,
    );

    expect(response.status).toBeGreaterThanOrEqual(500);
    await response.arrayBuffer();
    await waitOnExecutionContext(context);
    expect(
        mocks.tinybird.state.events.some((event) => event.isBilledUsage),
    ).toBe(false);
    expect((await getUserBalance(drizzle(env.DB), userId)).packBalance).toBe(
        100,
    );

    mocks.media.state.truncateVideo = false;
    await generate(UPSCALE_PATH, key);
    expect(mocks.replicate.state.calls).toHaveLength(2);
    expect(
        (await getUserBalance(drizzle(env.DB), userId)).packBalance,
    ).toBeCloseTo(99.58, 8);
});

test("Grok Imagine Image 2.0 forwards and bills its quality-resolution tier", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "xai", "media");
    syncImageEnv({ XAI_API_KEY: "xai-test-key" } as CloudflareBindings, [
        "XAI_API_KEY",
    ]);

    await generate("/v1/images/edits", paidApiKey, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            model: "grok-imagine-image-2.0",
            prompt: "billing-grok-image-2",
            image: INPUT_IMAGE_URL,
            quality: "low",
            resolution: "2k",
            seed: 104,
        }),
    });

    expect(mocks.xai.state.calls).toEqual([
        expect.objectContaining({
            model: "grok-imagine-image-2.0",
            quality: "low",
            resolution: "2k",
            images: [{ url: INPUT_IMAGE_URL, type: "image_url" }],
        }),
    ]);
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        modelRequested: "grok-imagine-image-2.0",
        modelUsed: "x-ai/grok-imagine-image-2.0",
        costVariant: "low_2k",
        tokenCountPromptImage: 1,
        tokenPricePromptImage: 0.01,
        tokenCountCompletionImage: 1,
        tokenPriceCompletionImage: 0.06,
        totalCost: expect.closeTo(0.07, 8),
        totalPrice: 0.07,
    });
});

test("H3 Max bills reference provider units without inflating video duration", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "fal", "media");
    const response = await generate(
        `/image/h3-max-reference-billing?model=minimax/minimax-h3-max&seed=15392&duration=5&resolution=768p&reference_videos=${encodeURIComponent(OUTPUT_VIDEO_URL)}`,
        paidApiKey,
    );
    expect(response.headers.get("x-usage-provider-billable-units")).toBe(
        "21.28",
    );
    expect(response.headers.get("x-usage-provider-unit-cost")).toBe("0.05");
    expect(mocks.fal.state.submissions).toBe(1);
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        modelUsed: "minimax/minimax-h3-max",
        costVariant: "768p",
        tokenCountCompletionVideoSeconds: 5,
        totalCost: 1.064,
        totalPrice: 1.064,
        adjustmentCosts: { "fal.minimax_h3_max.provider_units.v1": 1.064 },
        adjustmentUnits: { "fal.minimax_h3_max.provider_units.v1": 21.28 },
        isBilledUsage: true,
    });
});

// fal's FLUX 3 Max units are resolution-weighted (about 2 per second at 720p,
// 3.41 at 1080p), so charges use fal's units at fal's live unit price.
test("FLUX 3 Max bills fal's units at fal's live unit price at 1080p", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "fal", "media");
    const response = await generate(
        `/image/flux-3-max-1080p?model=black-forest-labs/flux-3-max&seed=15392&duration=5&resolution=1080p`,
        paidApiKey,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-usage-provider-billable-units")).toBe(
        "21.28",
    );
    expect(response.headers.get("x-usage-provider-unit-cost")).toBe("0.05");
    expect(mocks.fal.state.submissions).toBe(1);
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        modelUsed: "black-forest-labs/flux-3-max",
        costVariant: "1080p",
        tokenCountCompletionVideoSeconds: 5,
        totalCost: 1.064,
        totalPrice: 1.064,
        isBilledUsage: true,
    });
});

test("FLUX 3 Max bills fal's units at the default resolution", async ({
    paidApiKey,
    mocks,
}) => {
    await mocks.enable("tinybird", "fal", "media");
    const response = await generate(
        `/image/flux-3-max-720p?model=black-forest-labs/flux-3-max&seed=15392&duration=5`,
        paidApiKey,
    );
    expect(response.status).toBe(200);
    expect(mocks.tinybird.state.events).toHaveLength(1);
    expect(mocks.tinybird.state.events[0]).toMatchObject({
        modelUsed: "black-forest-labs/flux-3-max",
        tokenCountCompletionVideoSeconds: 5,
        totalCost: 1.064,
        totalPrice: 1.064,
        isBilledUsage: true,
    });
});

test.for(["primary", "unavailable", "9:21"] as const)(
    "FLUX 3.1 bills the serving receipt or the primary quote (%s)",
    // The real fal queue client waits five seconds before the first status poll.
    { timeout: 12_000 },
    async (scenario, { mocks }) => {
        await mocks.enable("fal", "vercel", "tinybird", "media");
        const fallback = scenario === "unavailable";
        mocks.vercel.state.fail = fallback;
        const { key, userId } = await createTestApiKey({
            user: { packBalance: 100 },
        });
        const model = "black-forest-labs/flux-3-1-image";
        const aspectQuery = scenario === "9:21" ? "&aspectRatio=9%3A21" : "";
        const response = await generate(
            `/image/vercel-flux-billing-${scenario}?model=${model}&seed=616${aspectQuery}`,
            key,
        );
        expect(response.status).toBe(200);
        expect(mocks.fal.state.submissions).toBe(fallback ? 1 : 0);
        expect(mocks.vercel.state.calls).toHaveLength(1);
        expect(mocks.vercel.state.calls[0]).toMatchObject({
            size: scenario === "9:21" ? "656x1552" : "1024x1024",
            providerOptions: {
                gateway: { only: ["bfl"] },
                blackForestLabs: { mode: "fast" },
            },
        });
        const billed = mocks.tinybird.state.events.filter(
            (event) => event.isBilledUsage,
        );
        expect(billed).toHaveLength(1);
        // A fallback charges the listed price, whatever its own route costs.
        const charge = fallback
            ? IMAGE_SERVICES[model].cost.completionImageTokens
            : 0.01125;
        expect(billed[0]).toMatchObject({
            modelRequested: model,
            modelProviderUsed: fallback ? "fal" : "vercel",
            modelUsed: fallback ? `${model}:fal` : model,
            totalCost: fallback ? 0.015 : 0.01125,
            totalPrice: charge,
        });
        const balance = await getUserBalance(drizzle(env.DB), userId);
        expect(balance.packBalance).toBeCloseTo(100 - charge, 9);
    },
);
