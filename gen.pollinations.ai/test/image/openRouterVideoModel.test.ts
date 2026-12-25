import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import { calculateUsageBilling } from "@shared/registry/registry.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { syncImageEnv } from "../../src/image/env.ts";
import {
    callHappyHorseAPI,
    callHeyGenVideoAPI,
    callOpenRouterFlux31VideoAPI,
    callOpenRouterGrokVideoAPI,
    callOpenRouterSeedanceAPI,
} from "../../src/image/models/openRouterVideoModel.ts";
import type { ImageParams } from "../../src/image/params.ts";

const SUBMIT_URL = "https://openrouter.ai/api/v1/videos";
const POLL_URL = "https://openrouter.ai/api/v1/videos/job-happyhorse-test";
const VIDEO_URL = "https://video.example.com/happyhorse-output.mp4";
const GROK_POLL_URL = "https://openrouter.ai/api/v1/videos/job-grok-test";
const GROK_VIDEO_URL = "https://video.example.com/grok-output.mp4";

const baseParams: ImageParams = {
    model: "alibaba/happyhorse-1.1",
    width: 1280,
    height: 720,
    dimensionsExplicit: true,
    seed: 42,
    safe: false,
    quality: "medium",
    image: [],
    transparent: false,
    reasoning: "balanced",
    audio: false,
    duration: 5,
};

function setOpenRouterEnv() {
    syncImageEnv(
        { OPENROUTER_API_KEY: "openrouter-test-key" } as CloudflareBindings,
        ["OPENROUTER_API_KEY"],
    );
}

function mockHappyHorseSuccess(
    requests: Record<string, unknown>[],
    providerCost?: number,
) {
    return vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (url, init) => {
            const href = typeof url === "string" ? url : url.toString();
            if (href === SUBMIT_URL) {
                requests.push(
                    JSON.parse(init?.body as string) as Record<string, unknown>,
                );
                return Response.json({
                    id: "job-happyhorse-test",
                    polling_url: POLL_URL,
                    status: "pending",
                });
            }
            if (href === POLL_URL) {
                return Response.json({
                    id: "job-happyhorse-test",
                    polling_url: POLL_URL,
                    status: "completed",
                    unsigned_urls: [VIDEO_URL],
                    ...(providerCost !== undefined && {
                        usage: { cost: providerCost },
                    }),
                });
            }
            if (href === VIDEO_URL) {
                return new Response(new Uint8Array([0, 0, 0, 24]), {
                    headers: { "Content-Type": "video/mp4" },
                });
            }
            return new Response("unexpected URL", { status: 404 });
        });
}

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("OpenRouter Seedance 2.5 Flash", () => {
    it("routes multimodal references and audio and settles on provider cost", async () => {
        setOpenRouterEnv();
        const requests: Record<string, unknown>[] = [];
        mockHappyHorseSuccess(requests, 0.5);
        const result = await callOpenRouterSeedanceAPI("animate the scene", {
            ...baseParams,
            model: "bytedance/seedance-2.5-flash:openrouter",
            duration: 8,
            resolution: "720p",
            aspectRatio: "9:16",
            audio: true,
            reference_images: ["https://example.com/reference.png"],
            reference_videos: ["https://example.com/reference.mp4"],
            reference_audios: ["https://example.com/reference.mp3"],
        });
        expect(requests[0]).toEqual({
            model: "bytedance/seedance-2.5-flash",
            prompt: "animate the scene",
            resolution: "720p",
            duration: 8,
            generate_audio: true,
            seed: 42,
            aspect_ratio: "9:16",
            provider: { only: ["seed"], allow_fallbacks: false },
            input_references: [
                {
                    type: "image_url",
                    image_url: { url: "https://example.com/reference.png" },
                },
                {
                    type: "video_url",
                    video_url: { url: "https://example.com/reference.mp4" },
                },
                {
                    type: "audio_url",
                    audio_url: { url: "https://example.com/reference.mp3" },
                },
            ],
        });
        expect(result.durationSeconds).toBe(8);
        expect(result.trackingData).toEqual({
            actualModel: "bytedance/seedance-2.5-flash:openrouter",
            usage: { completionVideoSeconds: 8 },
            providerBilling: { units: 0.5, unitCost: 1.055 },
        });
    });
});

it.each([
    ["edit", -1],
    ["extend", 4],
] as const)(
    "passes Seedance 2.6 and 2.6 Flash task_type=%s to the Seed provider",
    async (task, duration) => {
        for (const name of ["seedance-2.6", "seedance-2.6-flash"] as const) {
            setOpenRouterEnv();
            const requests: Record<string, unknown>[] = [];
            mockHappyHorseSuccess(requests, 1.7);
            await callOpenRouterSeedanceAPI("Change the reference clip", {
                ...baseParams,
                model: `bytedance/${name}:openrouter`,
                resolution: "720p",
                duration: 4,
                task_type: task,
                reference_videos: ["https://example.com/source.mp4"],
            });
            expect(requests[0]).toMatchObject({
                model: `bytedance/${name}`,
                duration,
                provider: {
                    only: ["seed"],
                    allow_fallbacks: false,
                    options: {
                        seed: {
                            parameters: { omni_reference_task_type: task },
                        },
                    },
                },
                input_references: [
                    {
                        type: "video_url",
                        video_url: { url: "https://example.com/source.mp4" },
                    },
                ],
            });
            expect(requests[0]).not.toHaveProperty("aspect_ratio");
            vi.restoreAllMocks();
        }
    },
);

describe("OpenRouter Seedance 2.5 Flash edits", () => {
    const params: ImageParams = {
        ...baseParams,
        model: "bytedance/seedance-2.5-flash:openrouter",
        dimensionsExplicit: false,
        duration: undefined,
        reference_videos: ["https://example.com/source.mp4"],
    };

    it("lets ByteDance keep the source shape when the caller sets none", async () => {
        setOpenRouterEnv();
        const requests: Record<string, unknown>[] = [];
        mockHappyHorseSuccess(requests, 0.4);
        const result = await callOpenRouterSeedanceAPI(
            "Edit @Video1: make the sky red",
            params,
        );
        expect(requests[0]).toMatchObject({ duration: -1 });
        expect(requests[0]).not.toHaveProperty("aspect_ratio");
        expect(result.trackingData).toEqual({
            actualModel: "bytedance/seedance-2.5-flash:openrouter",
            usage: {},
            providerBilling: { units: 0.4, unitCost: 1.055 },
        });
    });

    it.each(["reference", "edit", "extend"] as const)(
        "rejects task_type=%s, which OpenRouter cannot select",
        async (task_type) => {
            setOpenRouterEnv();
            const fetch = vi.spyOn(globalThis, "fetch");
            await expect(
                callOpenRouterSeedanceAPI("Edit @Video1", {
                    ...params,
                    task_type,
                }),
            ).rejects.toMatchObject({ status: 400 });
            expect(fetch).not.toHaveBeenCalled();
        },
    );
});

describe("OpenRouter FLUX 3.1 Video", () => {
    it("pins the high tier on Black Forest Labs and bills OpenRouter's cost", async () => {
        setOpenRouterEnv();
        const requests: Record<string, unknown>[] = [];
        mockHappyHorseSuccess(requests, 0.3);
        const result = await callOpenRouterFlux31VideoAPI("the dog runs", {
            ...baseParams,
            model: "black-forest-labs/flux-3.1-video:openrouter",
            image: ["https://example.com/start.png"],
        });
        expect(requests[0]).toEqual({
            model: "black-forest-labs/flux-3-1-video",
            prompt: "the dog runs",
            resolution: "720p",
            quality: "high",
            duration: 5,
            provider: { only: ["black-forest-labs"], allow_fallbacks: false },
            frame_images: [
                {
                    type: "image_url",
                    image_url: { url: "https://example.com/start.png" },
                    frame_type: "first_frame",
                },
            ],
        });
        expect(result.trackingData).toEqual({
            actualModel: "black-forest-labs/flux-3.1-video:openrouter",
            usage: { completionVideoSeconds: 5 },
            providerBilling: { units: 0.3, unitCost: 1.055 },
        });
    });

    it("rejects a completed job without a reported cost", async () => {
        setOpenRouterEnv();
        mockHappyHorseSuccess([]);
        await expect(
            callOpenRouterFlux31VideoAPI("scene", {
                ...baseParams,
                model: "black-forest-labs/flux-3.1-video:openrouter",
            }),
        ).rejects.toMatchObject({ status: 502 });
    });
});

describe("openRouterVideoModel", () => {
    it("sends HeyGen Video 1 at 480p by default and falls back to requested seconds when cost is absent", async () => {
        setOpenRouterEnv();
        const requests: Record<string, unknown>[] = [];
        mockHappyHorseSuccess(requests);

        const result = await callHeyGenVideoAPI("a paper boat", {
            ...baseParams,
            model: "heygen/heygen-video-1",
            duration: 7,
        });

        expect(requests[0]).toEqual({
            model: "heygen/heygen-video-1",
            prompt: "a paper boat",
            resolution: "480p",
            aspect_ratio: "16:9",
            duration: 7,
            seed: 42,
        });
        expect(result.trackingData).toEqual({
            actualModel: "heygen/heygen-video-1:openrouter",
            usage: { completionVideoSeconds: 7 },
        });
    });

    it("bills HeyGen from OpenRouter's reported cost", async () => {
        setOpenRouterEnv();
        mockHappyHorseSuccess([], 0.06);

        const result = await callHeyGenVideoAPI("a paper boat", {
            ...baseParams,
            model: "heygen/heygen-video-1",
            duration: 7,
        });

        expect(result.trackingData).toEqual({
            actualModel: "heygen/heygen-video-1:openrouter",
            usage: { completionVideoSeconds: 7 },
            providerBilling: { units: 0.06, unitCost: 1.055 },
        });
        const billing = calculateUsageBilling({
            model: "heygen/heygen-video-1",
            usage: result.trackingData.usage,
            servedBy: IMAGE_SERVICES["heygen/heygen-video-1:openrouter"],
            input: {
                resolution: "480p",
                providerBilling: result.trackingData.providerBilling,
            },
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.0633, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.0633, 12);
    });

    it("maps HeyGen Video 1 resolution, portrait ratio and first frame", async () => {
        setOpenRouterEnv();
        const requests: Record<string, unknown>[] = [];
        mockHappyHorseSuccess(requests);

        await callHeyGenVideoAPI("animate this", {
            ...baseParams,
            model: "heygen/heygen-video-1",
            width: 720,
            height: 1280,
            resolution: "768p",
            image: ["https://example.com/start.png"],
        });

        expect(requests[0]).toMatchObject({
            resolution: "768p",
            aspect_ratio: "9:16",
            frame_images: [
                {
                    type: "image_url",
                    image_url: { url: "https://example.com/start.png" },
                    frame_type: "first_frame",
                },
            ],
        });
    });

    it("bills a short HappyHorse clip from OpenRouter's reported cost", async () => {
        setOpenRouterEnv();
        // OpenRouter bills 5 seconds for a 3-second clip.
        mockHappyHorseSuccess([], 0.494);

        const result = await callHappyHorseAPI("a paper boat", {
            ...baseParams,
            duration: 3,
        });

        expect(result.trackingData).toEqual({
            actualModel: "alibaba/happyhorse-1.1",
            usage: { completionVideoSeconds: 3 },
            providerBilling: { units: 0.494, unitCost: 1.055 },
        });
        const billing = calculateUsageBilling({
            model: "alibaba/happyhorse-1.1",
            usage: result.trackingData.usage,
            servedBy: IMAGE_SERVICES["alibaba/happyhorse-1.1"],
            input: { providerBilling: result.trackingData.providerBilling },
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.52117, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.52117, 8);
    });

    it("maps the HappyHorse image to a first-frame request", async () => {
        setOpenRouterEnv();
        const requests: Record<string, unknown>[] = [];
        mockHappyHorseSuccess(requests);

        await callHappyHorseAPI("animate this opening frame", {
            ...baseParams,
            image: ["https://example.com/start.png"],
        });

        expect(requests[0].frame_images).toEqual([
            {
                type: "image_url",
                image_url: { url: "https://example.com/start.png" },
                frame_type: "first_frame",
            },
        ]);
    });

    it("retries 429 and 5xx polls without forwarding auth to the download host", async () => {
        vi.useFakeTimers();
        setOpenRouterEnv();

        let pollAttempts = 0;
        let downloadAuthorization: string | null = null;
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
            const href = typeof url === "string" ? url : url.toString();

            if (href === SUBMIT_URL) {
                return new Response(
                    JSON.stringify({
                        id: "job-happyhorse-test",
                        polling_url: POLL_URL,
                        status: "pending",
                    }),
                    { status: 200 },
                );
            }

            if (href === POLL_URL) {
                pollAttempts++;
                if (pollAttempts === 1) {
                    return new Response("rate limited", {
                        status: 429,
                        headers: {
                            "Retry-After": "Thu, 01 Jan 1970 00:00:00 GMT",
                        },
                    });
                }
                if (pollAttempts === 2) {
                    return new Response("temporarily unavailable", {
                        status: 503,
                    });
                }
                return new Response(
                    JSON.stringify({
                        id: "job-happyhorse-test",
                        polling_url: POLL_URL,
                        status: "completed",
                        unsigned_urls: [VIDEO_URL],
                    }),
                    { status: 200 },
                );
            }

            if (href === VIDEO_URL) {
                downloadAuthorization = new Headers(init?.headers).get(
                    "Authorization",
                );
                return new Response(new Uint8Array([0, 0, 0, 24]), {
                    status: 200,
                    headers: { "Content-Type": "video/mp4" },
                });
            }

            return new Response("unexpected URL", { status: 404 });
        });

        const resultPromise = callHappyHorseAPI(
            "a calm ocean at sunrise",
            baseParams,
        );
        await vi.advanceTimersByTimeAsync(6000);
        const result = await resultPromise;

        expect(pollAttempts).toBe(3);
        expect(downloadAuthorization).toBeNull();
        expect(result.trackingData).toEqual({
            actualModel: "alibaba/happyhorse-1.1",
            usage: { completionVideoSeconds: 5 },
        });
    });

    it("times out after five minutes of rate-limited polls", async () => {
        vi.useFakeTimers();
        setOpenRouterEnv();

        let pollAttempts = 0;
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
            const href = typeof url === "string" ? url : url.toString();

            if (href === SUBMIT_URL) {
                return new Response(
                    JSON.stringify({
                        id: "job-happyhorse-test",
                        polling_url: POLL_URL,
                        status: "pending",
                    }),
                    { status: 200 },
                );
            }

            if (href === POLL_URL) {
                pollAttempts++;
                return new Response("rate limited", {
                    status: 429,
                    headers: { "Retry-After": "30" },
                });
            }

            return new Response("unexpected URL", { status: 404 });
        });

        const resultPromise = callHappyHorseAPI(
            "a calm ocean at sunrise",
            baseParams,
        );
        const rejection = expect(resultPromise).rejects.toMatchObject({
            status: 504,
        });

        await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
        await rejection;
        expect(pollAttempts).toBe(10);
    });

    it("rejects non-integer durations before submitting a job", async () => {
        setOpenRouterEnv();
        const fetchSpy = vi.spyOn(globalThis, "fetch");

        await expect(
            callHappyHorseAPI("a calm ocean at sunrise", {
                ...baseParams,
                duration: 4.5,
            }),
        ).rejects.toMatchObject({ status: 400 });
        expect(fetchSpy).not.toHaveBeenCalled();
    });
});

function mockGrokFetch(requests: Record<string, unknown>[]) {
    return vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (url, init) => {
            const href = typeof url === "string" ? url : url.toString();

            if (href === SUBMIT_URL) {
                requests.push(
                    JSON.parse(init?.body as string) as Record<string, unknown>,
                );
                return new Response(
                    JSON.stringify({
                        id: "job-grok-test",
                        polling_url: GROK_POLL_URL,
                        status: "pending",
                    }),
                    { status: 200 },
                );
            }

            if (href === GROK_POLL_URL) {
                return new Response(
                    JSON.stringify({
                        id: "job-grok-test",
                        polling_url: GROK_POLL_URL,
                        status: "completed",
                        unsigned_urls: [GROK_VIDEO_URL],
                        usage: { cost: 0.35 },
                    }),
                    { status: 200 },
                );
            }

            if (href === GROK_VIDEO_URL) {
                return new Response(new Uint8Array([0, 0, 0, 24]), {
                    status: 200,
                    headers: { "Content-Type": "video/mp4" },
                });
            }

            return new Response("unexpected URL", { status: 404 });
        });
}

describe("OpenRouter Grok Video Pro", () => {
    it.each([
        [undefined, "720p"],
        ["480p", "480p"],
        ["1080p", "1080p"],
    ] as const)(
        "routes 1.5 Lite resolution %s as %s",
        async (resolution, expectedResolution) => {
            setOpenRouterEnv();
            const requests: Record<string, unknown>[] = [];
            mockGrokFetch(requests);

            const result = await callOpenRouterGrokVideoAPI(
                "a calm ocean at sunrise",
                {
                    ...baseParams,
                    model: "x-ai/grok-imagine-video-1.5-lite:openrouter",
                    resolution,
                },
            );

            expect(requests[0]).toMatchObject({
                model: "x-ai/grok-imagine-video-1.5-lite",
                resolution: expectedResolution,
            });
            expect(result.trackingData?.actualModel).toBe(
                "x-ai/grok-imagine-video-1.5-lite:openrouter",
            );
        },
    );

    it("routes the 1.5 Lite fallback to the OpenRouter Lite model", async () => {
        setOpenRouterEnv();
        const requests: Record<string, unknown>[] = [];
        mockGrokFetch(requests);

        const result = await callOpenRouterGrokVideoAPI("a calm ocean", {
            ...baseParams,
            model: "x-ai/grok-imagine-video-1.5-lite:openrouter",
            resolution: "1080p",
        });

        expect(requests[0]).toMatchObject({
            model: "x-ai/grok-imagine-video-1.5-lite",
            resolution: "1080p",
        });
        expect(result.trackingData?.actualModel).toBe(
            "x-ai/grok-imagine-video-1.5-lite:openrouter",
        );
    });

    it.each([
        [
            "x-ai/grok-imagine-video-1.5-lite:openrouter",
            "x-ai/grok-imagine-video-1.5-lite",
        ],
    ] as const)("%s forwards one start frame", async (model, upstreamModel) => {
        setOpenRouterEnv();
        const requests: Record<string, unknown>[] = [];
        mockGrokFetch(requests);

        const result = await callOpenRouterGrokVideoAPI(
            "animate this opening frame",
            {
                ...baseParams,
                model,
                width: 1080,
                height: 720,
                dimensionsExplicit: true,
                aspectRatio: "9:16",
                duration: 15,
                image: ["https://example.com/start.png"],
            },
        );

        expect(requests[0]).toEqual({
            model: upstreamModel,
            prompt: "animate this opening frame",
            resolution: "720p",
            duration: 15,
            aspect_ratio: "3:2",
            frame_images: [
                {
                    type: "image_url",
                    image_url: { url: "https://example.com/start.png" },
                    frame_type: "first_frame",
                },
            ],
        });
        expect(result.trackingData?.usage).toEqual({
            promptImageTokens: 1,
            completionVideoSeconds: 15,
        });
    });

    it.each([["x-ai/grok-imagine-video-1.5-lite:openrouter", 3]] as const)(
        "enforces a %s timeout of %i minutes",
        async (model, minutes) => {
            vi.useFakeTimers();
            setOpenRouterEnv();

            let pollAttempts = 0;
            vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
                const href = typeof url === "string" ? url : url.toString();

                if (href === SUBMIT_URL) {
                    return new Response(
                        JSON.stringify({
                            id: "job-grok-test",
                            polling_url: GROK_POLL_URL,
                            status: "pending",
                        }),
                        { status: 200 },
                    );
                }

                if (href === GROK_POLL_URL) {
                    pollAttempts++;
                    return new Response("rate limited", {
                        status: 429,
                        headers: { "Retry-After": "30" },
                    });
                }

                return new Response("unexpected URL", { status: 404 });
            });

            const resultPromise = callOpenRouterGrokVideoAPI(
                "a calm ocean at sunrise",
                { ...baseParams, model },
            );
            const rejection = expect(resultPromise).rejects.toMatchObject({
                status: 504,
            });

            await vi.advanceTimersByTimeAsync(minutes * 60 * 1000);
            await rejection;
            expect(pollAttempts).toBe(minutes * 2);
        },
    );
});

// OpenRouter bills grok video by its own receipt (usage.cost on the completed
// poll): a documented 5-second minimum per clip and 1080p output for a
// requested 720p. The happyhorse and heygen handlers in this module thread
// that receipt into providerBilling (units x 1.055 credit fee) so settlement
// follows the provider; the grok-lite handler discarded it and settled the
// REQUESTED duration at the registry's fixed per-second sheet instead.
describe("grok video 1.5 lite:openrouter settles on the provider receipt", () => {
    it("threads the poll's reported usage.cost into providerBilling", async () => {
        setOpenRouterEnv();
        const requests: Record<string, unknown>[] = [];
        // mockGrokFetch's completed poll reports usage.cost: 0.35.
        mockGrokFetch(requests);

        const result = await callOpenRouterGrokVideoAPI("a calm ocean", {
            ...baseParams,
            model: "x-ai/grok-imagine-video-1.5-lite:openrouter",
            duration: 1, // the requested-duration sheet would bill 1 x $0.0317
            // while OpenRouter's receipt for the same request is $0.35.
            resolution: "720p",
        });

        expect(result.trackingData?.providerBilling).toEqual({
            units: 0.35,
            unitCost: 1.055,
        });
    });

    it("rejects an invalid reported cost instead of settling a bogus receipt", async () => {
        setOpenRouterEnv();
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
            const href = typeof url === "string" ? url : url.toString();
            if (href === SUBMIT_URL && init?.method === "POST") {
                return new Response(
                    JSON.stringify({
                        id: "job-grok-test",
                        polling_url: GROK_POLL_URL,
                        status: "pending",
                    }),
                    { status: 200 },
                );
            }
            if (href === GROK_POLL_URL) {
                return new Response(
                    JSON.stringify({
                        id: "job-grok-test",
                        polling_url: GROK_POLL_URL,
                        status: "completed",
                        unsigned_urls: [GROK_VIDEO_URL],
                        usage: { cost: -1 },
                    }),
                    { status: 200 },
                );
            }
            if (href === GROK_VIDEO_URL) {
                return new Response(new Uint8Array([0, 0, 0, 24]), {
                    status: 200,
                    headers: { "Content-Type": "video/mp4" },
                });
            }
            return new Response("unexpected URL", { status: 404 });
        });

        await expect(
            callOpenRouterGrokVideoAPI("a calm ocean", {
                ...baseParams,
                model: "x-ai/grok-imagine-video-1.5-lite:openrouter",
                duration: 5,
            }),
        ).rejects.toThrow(/invalid Grok Video billing cost/i);
    });
});
