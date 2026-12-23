import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import { calculateUsageBilling } from "@shared/registry/registry.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    type FallbackAttempt,
    isRetryableFallbackError,
    withModelFallback,
} from "../../src/fallback.ts";
import { createAndReturnVideo } from "../../src/image/createAndReturnVideos.ts";
import { syncImageEnv } from "../../src/image/env.ts";
import { callGeminiOmniAPI } from "../../src/image/models/geminiOmniVideoModel.ts";
import { type ImageParams, ImageParamsSchema } from "../../src/image/params.ts";
import googleCloudAuth from "../../src/text/auth/googleCloudAuth.ts";

const FIRST_FRAME_URL = "https://image.example.com/first.png";
const LAST_FRAME_URL = "https://image.example.com/last.png";
const SOURCE_VIDEO_URL = "https://media.example.com/source.mp4";
const SOURCE_VIDEO_BYTES = new Uint8Array([0, 0, 0, 20, 102, 116, 121, 112]);
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const VIDEO_BYTES = Buffer.from("gemini-omni-video");
const OMNI_ID = "google/gemini-omni-1.2-flash";

const baseParams: ImageParams = {
    model: "google/gemini-omni-1.2-flash",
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
    duration: 5,
};

function setGoogleEnv() {
    syncImageEnv({ GOOGLE_PROJECT_ID: "test-project" } as CloudflareBindings, [
        "GOOGLE_PROJECT_ID",
    ]);
    vi.spyOn(googleCloudAuth, "getAccessToken").mockResolvedValue("test-token");
}

function mockGeminiOmniFetch(requests: Array<Record<string, unknown>>) {
    return vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (url, init) => {
            const href = typeof url === "string" ? url : url.toString();
            if (href === FIRST_FRAME_URL || href === LAST_FRAME_URL) {
                return new Response(PNG_BYTES, {
                    headers: { "Content-Type": "image/png" },
                });
            }
            if (href === SOURCE_VIDEO_URL) {
                return new Response(SOURCE_VIDEO_BYTES, {
                    headers: { "Content-Type": "video/mp4" },
                });
            }
            if (href.endsWith("/locations/global/interactions")) {
                requests.push(
                    JSON.parse(init?.body as string) as Record<string, unknown>,
                );
                return Response.json({
                    status: "completed",
                    usage: {
                        total_tokens: 10_100,
                        input_tokens_by_modality: [
                            { modality: "text", tokens: 20 },
                            { modality: "image", tokens: 2_240 },
                        ],
                        output_tokens_by_modality: [
                            { modality: "video", tokens: 9_655 },
                        ],
                        total_thought_tokens: 425,
                    },
                    steps: [
                        {
                            type: "model_output",
                            content: [
                                {
                                    type: "video",
                                    mime_type: "video/mp4",
                                    data: VIDEO_BYTES.toString("base64"),
                                },
                            ],
                        },
                    ],
                });
            }
            return new Response("unexpected URL", { status: 404 });
        });
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("geminiOmniVideoModel", () => {
    it.each([
        [undefined, "720p"],
        ["360p", "360p"],
        ["720p", "720p"],
        ["1080p", "1080p"],
        ["4k", "4k"],
    ] as const)("forwards resolution %s as %s", async (requested, expected) => {
        setGoogleEnv();
        const requests: Array<Record<string, unknown>> = [];
        mockGeminiOmniFetch(requests);

        const result = await callGeminiOmniAPI("a calm ocean", {
            ...baseParams,
            resolution: requested,
        });

        expect(requests[0]).toMatchObject({
            model: "gemini-omni-1.2-flash",
            store: false,
            generation_config: {
                seed: 42,
                video_config: { task: "text_to_video" },
            },
            response_format: [
                {
                    type: "video",
                    aspect_ratio: "16:9",
                    resolution: expected,
                    duration: "5s",
                },
            ],
        });
        expect(result.buffer).toEqual(VIDEO_BYTES);
        expect(result.trackingData).toEqual({
            actualModel: "google/gemini-omni-1.2-flash",
            usage: {
                promptTextTokens: 20,
                promptImageTokens: 2240,
                completionVideoTokens: 9655,
                completionReasoningTokens: 425,
                totalTokenCount: 10100,
            },
        });
    });

    it("sends two frame images in order and honors portrait output", async () => {
        setGoogleEnv();
        const requests: Array<Record<string, unknown>> = [];
        mockGeminiOmniFetch(requests);

        await callGeminiOmniAPI("transition between these frames", {
            ...baseParams,
            image: [FIRST_FRAME_URL, LAST_FRAME_URL],
            aspectRatio: "9:16",
        });

        expect(requests[0]).toMatchObject({
            input: [
                { type: "text", text: "transition between these frames" },
                {
                    type: "image",
                    data: Buffer.from(PNG_BYTES).toString("base64"),
                    mime_type: "image/png",
                },
                {
                    type: "image",
                    data: Buffer.from(PNG_BYTES).toString("base64"),
                    mime_type: "image/png",
                },
            ],
            generation_config: {
                video_config: { task: "image_to_video" },
            },
            response_format: [{ aspect_ratio: "9:16" }],
        });
    });

    it.each([
        [1024, 1024, "16:9"],
        [1280, 720, "16:9"],
        [720, 1280, "9:16"],
    ] as const)(
        "maps explicit %sx%s dimensions to %s",
        async (width, height, aspectRatio) => {
            setGoogleEnv();
            const requests: Array<Record<string, unknown>> = [];
            mockGeminiOmniFetch(requests);

            await callGeminiOmniAPI("test", {
                ...baseParams,
                width,
                height,
                dimensionsExplicit: true,
            });

            expect(requests[0]).toMatchObject({
                response_format: [{ aspect_ratio: aspectRatio }],
            });
        },
    );

    it("sends Gemini Omni 1.2 Flash to Vertex under its own model ID", async () => {
        setGoogleEnv();
        const requests: Array<Record<string, unknown>> = [];
        mockGeminiOmniFetch(requests);

        const result = await callGeminiOmniAPI("a calm ocean", {
            ...baseParams,
            model: "google/gemini-omni-1.2-flash",
        });

        expect(requests[0]).toMatchObject({ model: "gemini-omni-1.2-flash" });
        expect(result.trackingData.actualModel).toBe(
            "google/gemini-omni-1.2-flash",
        );
    });

    // Request shapes verified against Vertex on 2026-12-18 (a 3 s edit kept
    // its length and reported 5793 input video tokens).
    it.each([
        ["edit", [{ type: "video", resolution: "360p" }]],
        ["extend", [{ type: "video", resolution: "360p", duration: "5s" }]],
    ] as const)(
        "sends the source video inline for task_type=%s",
        async (taskType, responseFormat) => {
            setGoogleEnv();
            const requests: Array<Record<string, unknown>> = [];
            mockGeminiOmniFetch(requests);

            await callGeminiOmniAPI("make the square red", {
                ...baseParams,
                resolution: "360p",
                task_type: taskType,
                reference_videos: [SOURCE_VIDEO_URL],
                reference_images: [FIRST_FRAME_URL],
            });

            expect(requests[0]).toMatchObject({
                input: [
                    { type: "text", text: "make the square red" },
                    {
                        type: "video",
                        data: Buffer.from(SOURCE_VIDEO_BYTES).toString(
                            "base64",
                        ),
                        mime_type: "video/mp4",
                    },
                    { type: "image", mime_type: "image/png" },
                ],
                generation_config: { video_config: { task: taskType } },
            });
            // Vertex rejects an aspect ratio for edits; the source sets it.
            expect(requests[0].response_format).toEqual(responseFormat);
        },
    );

    it("uses reference_to_video when reference media guide a new clip", async () => {
        setGoogleEnv();
        const requests: Array<Record<string, unknown>> = [];
        mockGeminiOmniFetch(requests);

        await callGeminiOmniAPI("the cat plays", {
            ...baseParams,
            reference_images: [FIRST_FRAME_URL],
            reference_videos: [SOURCE_VIDEO_URL],
        });

        expect(requests[0]).toMatchObject({
            generation_config: {
                video_config: { task: "reference_to_video" },
            },
            response_format: [{ aspect_ratio: "16:9", duration: "5s" }],
        });
    });

    it("bills input video and audio tokens from the reported usage", async () => {
        setGoogleEnv();
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
            String(url) === SOURCE_VIDEO_URL
                ? new Response(SOURCE_VIDEO_BYTES, {
                      headers: { "Content-Type": "video/mp4" },
                  })
                : Response.json({
                      status: "completed",
                      usage: {
                          input_tokens_by_modality: [
                              { modality: "video", tokens: 5793 },
                              { modality: "audio", tokens: 96 },
                              { modality: "text", tokens: 28 },
                          ],
                          output_tokens_by_modality: [
                              { modality: "video", tokens: 5793 },
                          ],
                      },
                      steps: [
                          {
                              content: [
                                  {
                                      type: "video",
                                      data: VIDEO_BYTES.toString("base64"),
                                  },
                              ],
                          },
                      ],
                  }),
        );

        const result = await callGeminiOmniAPI("make the square red", {
            ...baseParams,
            task_type: "edit",
            reference_videos: [SOURCE_VIDEO_URL],
        });

        expect(result.trackingData.usage).toEqual({
            promptTextTokens: 28,
            promptVideoTokens: 5793,
            promptAudioTokens: 96,
            completionVideoTokens: 5793,
        });
    });

    it("rejects more than one video for edit before calling Vertex", async () => {
        setGoogleEnv();
        const fetchSpy = vi.spyOn(globalThis, "fetch");

        await expect(
            callGeminiOmniAPI("test", {
                ...baseParams,
                task_type: "edit",
                reference_videos: [SOURCE_VIDEO_URL, SOURCE_VIDEO_URL],
            }),
        ).rejects.toMatchObject({ status: 400 });
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("rejects an unsupported FPS before calling Vertex", async () => {
        setGoogleEnv();
        const fetchSpy = vi.spyOn(globalThis, "fetch");

        await expect(
            callGeminiOmniAPI("test", { ...baseParams, fps: 30 }),
        ).rejects.toMatchObject({ status: 400 });
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("returns 502 when Vertex completes without video data", async () => {
        setGoogleEnv();
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            Response.json({ status: "completed", steps: [] }),
        );

        await expect(
            callGeminiOmniAPI("test", baseParams),
        ).rejects.toMatchObject({ status: 502 });
    });

    it("preserves a provider failure message for moderation classification", async () => {
        setGoogleEnv();
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            Response.json({
                status: "failed",
                error: {
                    message: "Content policy violation detected in response.",
                },
            }),
        );

        await expect(
            callGeminiOmniAPI("test", baseParams),
        ).rejects.toMatchObject({
            status: 502,
            message: expect.stringContaining("Content policy violation"),
        });
    });

    it("fails without a fallback when Vertex omits billable video usage", async () => {
        setGoogleEnv();
        const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
            Response.json({
                status: "completed",
                steps: [
                    {
                        content: [
                            {
                                type: "video",
                                mime_type: "video/mp4",
                                data: VIDEO_BYTES.toString("base64"),
                            },
                        ],
                    },
                ],
            }),
        );

        const error = await withModelFallback(
            [OMNI_ID, ...IMAGE_SERVICES[OMNI_ID].fallbacks].map((id) => ({
                id,
                definition: IMAGE_SERVICES[id as keyof typeof IMAGE_SERVICES],
            })),
            () => callGeminiOmniAPI("test", baseParams),
        ).catch((error: unknown) => error);
        expect(error).toBeInstanceOf(Error);
        expect(isRetryableFallbackError(error)).toBe(false);
        // Only the Vertex call: no second generation on the backup route.
        expect(fetch).toHaveBeenCalledTimes(1);
    });
});

describe("Gemini Omni OpenRouter fallback", () => {
    const OMNI = "google/gemini-omni-1.2-flash";
    const BACKUP = "google/gemini-omni-1.2-flash:openrouter";
    const POLL_URL = "https://openrouter.ai/api/v1/videos/job-omni";
    const OUTPUT_URL = "https://video.example.com/omni.mp4";

    function forceVertexOutage(openRouter: Record<string, unknown>[]) {
        syncImageEnv(
            {
                GOOGLE_PROJECT_ID: "test-project",
                OPENROUTER_API_KEY: "openrouter-test-key",
            } as CloudflareBindings,
            ["GOOGLE_PROJECT_ID", "OPENROUTER_API_KEY"],
        );
        vi.spyOn(googleCloudAuth, "getAccessToken").mockResolvedValue(
            "test-token",
        );
        return vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (url, init) => {
                const href = String(url);
                if (href.endsWith("/locations/global/interactions")) {
                    return Response.json(
                        { error: { message: "Forced primary outage" } },
                        { status: 503 },
                    );
                }
                if (href === "https://openrouter.ai/api/v1/videos") {
                    openRouter.push(JSON.parse(init?.body as string));
                    return Response.json({
                        id: "job-omni",
                        polling_url: POLL_URL,
                        status: "pending",
                    });
                }
                if (href === POLL_URL) {
                    return Response.json({
                        id: "job-omni",
                        polling_url: POLL_URL,
                        status: "completed",
                        unsigned_urls: [OUTPUT_URL],
                        usage: { cost: 0.069516 },
                    });
                }
                return new Response(VIDEO_BYTES, {
                    headers: { "Content-Type": "video/mp4" },
                });
            });
    }

    function runWithFallback(params: ImageParams, attempts: FallbackAttempt[]) {
        return withModelFallback(
            [OMNI, ...IMAGE_SERVICES[OMNI].fallbacks].map((id) => ({
                id,
                definition: IMAGE_SERVICES[id as keyof typeof IMAGE_SERVICES],
            })),
            ({ id }) =>
                createAndReturnVideo("a paper boat", {
                    ...params,
                    model: id as typeof OMNI | typeof BACKUP,
                }),
            attempts,
        );
    }

    it("is a hidden backup with Omni's public contract", () => {
        expect(IMAGE_SERVICES[OMNI].fallbacks).toEqual([BACKUP]);
        expect(IMAGE_SERVICES[BACKUP]).toMatchObject({
            provider: "openrouter",
            hidden: true,
            fallbackOnly: true,
            paidOnly: true,
            videoCapabilities: IMAGE_SERVICES[OMNI].videoCapabilities,
        });
    });

    const FRAMES = [
        {
            type: "image_url",
            image_url: { url: FIRST_FRAME_URL },
            frame_type: "first_frame",
        },
        {
            type: "image_url",
            image_url: { url: LAST_FRAME_URL },
            frame_type: "last_frame",
        },
    ];
    const REFERENCE_URL = "https://image.example.com/ref.png";

    it.each<[string, Partial<ImageParams>, Record<string, unknown>]>([
        [
            "frames",
            { image: [FIRST_FRAME_URL, LAST_FRAME_URL] },
            { frame_images: FRAMES },
        ],
        [
            "reference images",
            { reference_images: [REFERENCE_URL] },
            {
                input_references: [
                    { type: "image_url", image_url: { url: REFERENCE_URL } },
                ],
            },
        ],
    ])(
        "serves a Vertex outage with %s from AI Studio, billed at OpenRouter's charge",
        async (_mode, input, sent) => {
            // Gen rejects frames combined with reference images, so each mode
            // runs alone, as it would in production.
            expect(
                ImageParamsSchema.safeParse({
                    model: OMNI,
                    image: input.image?.join("|"),
                    reference_images: input.reference_images?.join("|"),
                }).success,
            ).toBe(true);
            const openRouter: Record<string, unknown>[] = [];
            forceVertexOutage(openRouter);
            const attempts: FallbackAttempt[] = [];
            const { result, index } = await runWithFallback(
                { ...baseParams, resolution: "360p", duration: 3, ...input },
                attempts,
            );

            expect(index).toBe(1);
            expect(attempts.map(({ candidate }) => candidate.id)).toEqual([
                OMNI,
                BACKUP,
            ]);
            expect(openRouter).toEqual([
                {
                    model: OMNI,
                    prompt: "a paper boat",
                    resolution: "360p",
                    aspect_ratio: "16:9",
                    duration: 3,
                    seed: 42,
                    provider: {
                        only: ["google-ai-studio"],
                        allow_fallbacks: false,
                    },
                    ...sent,
                },
            ]);
            expect(result.trackingData).toEqual({
                actualModel: BACKUP,
                usage: { completionVideoTokens: 3 * 1931 },
                providerBilling: { units: 0.069516, unitCost: 1.055 },
            });
            const billing = calculateUsageBilling({
                model: OMNI,
                usage: result.trackingData.usage,
                servedBy: IMAGE_SERVICES[BACKUP],
                quotedBy: IMAGE_SERVICES[OMNI],
                input: result.trackingData,
            });
            expect(billing.cost.totalCost).toBeCloseTo(0.069516 * 1.055, 6);
            // The caller pays Vertex's output price for the same clip.
            expect(billing.price.totalPrice).toBeCloseTo(0.069516, 6);
        },
    );

    it.each<Partial<ImageParams>>([
        { task_type: "edit", reference_videos: [SOURCE_VIDEO_URL] },
        { task_type: "extend", reference_videos: [SOURCE_VIDEO_URL] },
        { reference_videos: [SOURCE_VIDEO_URL] },
    ])("leaves uploaded video to Vertex: %o", async (input) => {
        const openRouter: Record<string, unknown>[] = [];
        forceVertexOutage(openRouter);
        await expect(
            runWithFallback({ ...baseParams, ...input }, []),
        ).rejects.toMatchObject({ status: 502 });
        expect(openRouter).toEqual([]);
    });
});
