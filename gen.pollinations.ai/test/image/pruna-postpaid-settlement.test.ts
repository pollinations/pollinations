import { UpstreamError } from "@shared/error.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { syncImageEnv } from "../../src/image/env.ts";
import {
    callPrunaLipsyncAPI,
    callPrunaUpscaleTurboAPI,
} from "../../src/image/models/prunaModel.ts";
import type { ImageParams } from "../../src/image/params.ts";

// Issue 154: the post-sweep Pruna media legs (p-video-2-pro-lipsync /
// p-video-2-pro-replace via generatePrunaVideoFromMedia, and
// p-video-upscale) all throw AFTER the Replicate prediction SUCCEEDED —
// the paid event (issue 96's class on models that post-date that sweep) —
// with no billedUsage, so the caller settles $0 while the platform pays
// Replicate for the output seconds.
// Controls: prediction-phase failures and missing outputs stay unbilled
// (Replicate does not charge failed runs; issue 96's RC1/RC3 convention).

const VIDEO_URL = "https://video.example.com/out.mp4";
const AUDIO_URL = "https://audio.example.com/voice.mp3";

const baseParams = (model: ImageParams["model"]): ImageParams => ({
    model,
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
    duration: undefined,
    aspectRatio: undefined,
});

async function expectBilled(
    fn: () => Promise<unknown>,
    check: (billedUsage: unknown, status: number) => void,
) {
    try {
        await fn();
        expect.unreachable("expected the call to throw");
    } catch (error) {
        expect(error).toBeInstanceOf(UpstreamError);
        const upstream = error as UpstreamError & {
            billedUsage?: Record<string, number>;
        };
        check(upstream.billedUsage, upstream.status);
    }
}

function stubFetch(route: (url: URL) => Response | Promise<Response>) {
    vi.spyOn(globalThis, "fetch").mockImplementation(
        ((input: RequestInfo | URL) =>
            route(
                new URL(input instanceof Request ? input.url : String(input)),
            )) as unknown as typeof fetch,
    );
}

/** A succeeded prediction body with the given output and metrics. */
function predictionOk(output: unknown, metrics: Record<string, unknown> = {}) {
    return Response.json({
        id: "pred-test",
        status: "succeeded",
        output,
        metrics,
    });
}

function newResponse500() {
    return new Response("boom", { status: 500 });
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("post-paid failure settlement — post-sweep Pruna media legs (issue 154)", () => {
    it("PL1: lipsync download failure settles the reported output seconds", async () => {
        syncImageEnv(
            { REPLICATE_API_TOKEN: "replicate-test-key" } as CloudflareBindings,
            ["REPLICATE_API_TOKEN"],
        );
        stubFetch((url) => {
            if (url.href.endsWith("/models/prunaai/p-video-2-pro-lipsync/predictions"))
                return predictionOk(VIDEO_URL, {
                    video_output_duration_seconds: 3,
                });
            if (url.href === VIDEO_URL) return newResponse500();
            return new Response("unexpected", { status: 404 });
        });
        await expectBilled(
            () =>
                callPrunaLipsyncAPI({
                    ...baseParams("prunaai/p-video-2-pro-lipsync"),
                    audio: undefined,
                    reference_videos: [VIDEO_URL],
                    reference_audios: [AUDIO_URL],
                }),
            (billedUsage) => {
                expect(billedUsage).toEqual({ completionVideoSeconds: 3 });
            },
        );
    });

    it("PL2: lipsync missing-duration guard settles the registry minDuration floor", async () => {
        syncImageEnv(
            { REPLICATE_API_TOKEN: "replicate-test-key" } as CloudflareBindings,
            ["REPLICATE_API_TOKEN"],
        );
        stubFetch((url) => {
            if (url.href.endsWith("/models/prunaai/p-video-2-pro-lipsync/predictions"))
                return predictionOk(VIDEO_URL); // no duration metric
            return new Response("unexpected", { status: 404 });
        });
        await expectBilled(
            () =>
                callPrunaLipsyncAPI({
                    ...baseParams("prunaai/p-video-2-pro-lipsync"),
                    audio: undefined,
                    reference_videos: [VIDEO_URL],
                    reference_audios: [AUDIO_URL],
                }),
            (billedUsage, status) => {
                expect(status).toBe(502);
                expect(billedUsage).toEqual({ completionVideoSeconds: 1 });
            },
        );
    });

    it("PU1: upscale download failure settles the reported output seconds", async () => {
        syncImageEnv(
            { REPLICATE_API_TOKEN: "replicate-test-key" } as CloudflareBindings,
            ["REPLICATE_API_TOKEN"],
        );
        stubFetch((url) => {
            if (url.href.endsWith("/models/prunaai/p-video-upscale/predictions"))
                return predictionOk(VIDEO_URL, {
                    billing: {
                        resolution_target: "1080p",
                        video_output_duration_seconds: 2,
                    },
                });
            if (url.href === VIDEO_URL) return newResponse500();
            return new Response("unexpected", { status: 404 });
        });
        await expectBilled(
            () =>
                callPrunaUpscaleTurboAPI({
                    ...baseParams("prunaai/p-video-upscale"),
                    audio: undefined,
                    reference_videos: [VIDEO_URL],
                }),
            (billedUsage) => {
                expect(billedUsage).toEqual({ completionVideoSeconds: 2 });
            },
        );
    });

    it("PU2: upscale resolution-guard throw settles the reported seconds", async () => {
        syncImageEnv(
            { REPLICATE_API_TOKEN: "replicate-test-key" } as CloudflareBindings,
            ["REPLICATE_API_TOKEN"],
        );
        stubFetch((url) => {
            if (url.href.endsWith("/models/prunaai/p-video-upscale/predictions"))
                return predictionOk(VIDEO_URL, {
                    billing: {
                        resolution_target: "not-a-tier",
                        video_output_duration_seconds: 2,
                    },
                });
            return new Response("unexpected", { status: 404 });
        });
        await expectBilled(
            () =>
                callPrunaUpscaleTurboAPI({
                    ...baseParams("prunaai/p-video-upscale"),
                    audio: undefined,
                    reference_videos: [VIDEO_URL],
                }),
            (billedUsage, status) => {
                expect(status).toBe(502);
                expect(billedUsage).toEqual({ completionVideoSeconds: 2 });
            },
        );
    });

    it("PU3: upscale missing-duration guard settles the registry minDuration floor", async () => {
        syncImageEnv(
            { REPLICATE_API_TOKEN: "replicate-test-key" } as CloudflareBindings,
            ["REPLICATE_API_TOKEN"],
        );
        stubFetch((url) => {
            if (url.href.endsWith("/models/prunaai/p-video-upscale/predictions"))
                return predictionOk(VIDEO_URL, {
                    billing: { resolution_target: "1080p" },
                });
            return new Response("unexpected", { status: 404 });
        });
        await expectBilled(
            () =>
                callPrunaUpscaleTurboAPI({
                    ...baseParams("prunaai/p-video-upscale"),
                    audio: undefined,
                    reference_videos: [VIDEO_URL],
                }),
            (billedUsage, status) => {
                expect(status).toBe(502);
                expect(billedUsage).toEqual({ completionVideoSeconds: 1 });
            },
        );
    });

    it("PC1: control — a failed prediction stays unbilled", async () => {
        syncImageEnv(
            { REPLICATE_API_TOKEN: "replicate-test-key" } as CloudflareBindings,
            ["REPLICATE_API_TOKEN"],
        );
        stubFetch((url) => {
            if (url.href.endsWith("/models/prunaai/p-video-2-pro-lipsync/predictions"))
                return Response.json({
                    id: "pred-test",
                    status: "failed",
                    error: "boom",
                });
            return new Response("unexpected", { status: 404 });
        });
        await expectBilled(
            () =>
                callPrunaLipsyncAPI({
                    ...baseParams("prunaai/p-video-2-pro-lipsync"),
                    audio: undefined,
                    reference_videos: [VIDEO_URL],
                    reference_audios: [AUDIO_URL],
                }),
            (billedUsage) => {
                expect(billedUsage).toBeUndefined();
            },
        );
    });

    it("PC2: control — a null output prediction stays unbilled", async () => {
        syncImageEnv(
            { REPLICATE_API_TOKEN: "replicate-test-key" } as CloudflareBindings,
            ["REPLICATE_API_TOKEN"],
        );
        stubFetch((url) => {
            if (url.href.endsWith("/models/prunaai/p-video-2-pro-lipsync/predictions"))
                return predictionOk(null);
            return new Response("unexpected", { status: 404 });
        });
        await expectBilled(
            () =>
                callPrunaLipsyncAPI({
                    ...baseParams("prunaai/p-video-2-pro-lipsync"),
                    audio: undefined,
                    reference_videos: [VIDEO_URL],
                    reference_audios: [AUDIO_URL],
                }),
            (billedUsage) => {
                expect(billedUsage).toBeUndefined();
            },
        );
    });
});
