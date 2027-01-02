import { IMAGE_SERVICES, type ImageModelName } from "@shared/registry/image.ts";
import {
    calculatePrice,
    calculateUsageBilling,
    getVisibleImageModels,
    isFreeModel,
    type ModelDefinition,
    type PricingInput,
    type Usage,
} from "@shared/registry/registry.ts";
import { describe, expect, it, vi } from "vitest";
import { ImageParamsSchema } from "../../src/image/params.ts";
import {
    type MediaMeasurements,
    quoteMediaRequest,
} from "../../src/image/quote.ts";

/** The quote for a request as the media routes would parse it. */
function quote(
    model: ImageModelName,
    options: Record<string, unknown> = {},
    measured?: MediaMeasurements,
) {
    const price = quoteMediaRequest(
        model,
        IMAGE_SERVICES[model],
        ImageParamsSchema.parse({ model, ...options }),
        measured,
    );
    return typeof price === "object" ? price.target : price;
}

/** What billing charges for this usage on the same model. */
const billed = (model: ImageModelName, usage: Usage, input?: PricingInput) =>
    calculatePrice(model, usage, undefined, input).totalPrice;

const referenceVideo = "https://example.com/clip.mp4";
const referenceImage = "https://example.com/frame.png";

describe("holds against production charges", () => {
    const reference_videos = referenceVideo;
    const speech = {
        image: referenceImage,
        reference_audios: ["https://example.com/speech.mp3"],
    };
    // Production charges at current rates, before any app markup.
    it.each<
        [
            ImageModelName,
            Record<string, unknown>,
            MediaMeasurements,
            number,
            number,
        ]
    >([
        // 488,025 tokens on a $2 wallet: the request behind this audit.
        [
            "bytedance/seedance-2.6",
            { resolution: "1080p", duration: 10 },
            {},
            6.24672,
            6.5,
        ],
        // 39.5 s edited in place billed 63.2: the output plus 0.6 of the source.
        [
            "alibaba/happywan-prime",
            { task_type: "edit", reference_videos, resolution: "1080p" },
            { video: 39.5 },
            8.848,
            8.85,
        ],
        [
            "minimax/minimax-h3-max",
            { resolution: "1080p", duration: 10 },
            {},
            1.6,
            1.61,
        ],
        [
            "minimax/minimax-h3-max",
            { resolution: "768p", duration: 15, reference_videos },
            { video: 15 },
            3.36672,
            3.5,
        ],
        ["heygen/heygen-avatar-6-turbo", speech, { speech: 108 }, 5.4, 5.41],
        ["heygen/heygen-avatar-6", speech, { speech: 42 }, 4.2, 4.21],
        ["ideogram-ai/ideogram-vector-1", {}, {}, 0.16, 0.21],
        ["sourceful/riverflow-v2.7-pro", {}, {}, 0.3344, 0.35],
        [
            "black-forest-labs/flux.2-flex",
            { image: referenceImage },
            {},
            0.075,
            0.12,
        ],
        ["microsoft/mai-image-2.7", {}, {}, 0.0262, 0.035],
        ["openai/gpt-image-2", {}, {}, 0.0395, 0.05],
        ["openai/gpt-image-2", { quality: "high" }, {}, 0.158, 0.17],
        [
            "google/gemini-3-pro-image",
            { width: 4096, height: 4096 },
            {},
            0.2456,
            0.26,
        ],
        ["quiverai/arrow-2", {}, {}, 0.615, 0.7],
    ])("covers %s %o", (model, options, measured, charged, ceiling) => {
        const held = quote(model, options, measured);
        expect(held).toBeGreaterThanOrEqual(charged);
        expect(held).toBeLessThan(ceiling);
    });

    it("prices Seedance tokens exactly as settlement does", () => {
        const model = "bytedance/seedance-2.6";
        const options = { resolution: "1080p", duration: 10 };
        expect(
            billed(model, { completionVideoTokens: 488025 }, options),
        ).toBeCloseTo(6.24672, 7);
        expect(quote(model, options)).toBe(
            billed(model, { completionVideoTokens: 500000 }, options),
        );
    });

    it("counts source and output seconds once each", () => {
        const input = { hasReferenceVideo: true, resolution: "720p" };
        const options = { reference_videos, resolution: "720p" };
        const seedance = "bytedance/seedance-2.6-flash";
        // 10 s in and 10 s out billed 432,900 tokens in production.
        expect(
            quote(seedance, { ...options, duration: 10 }, { video: 10 }),
        ).toBe(billed(seedance, { completionVideoTokens: 450000 }, input));
        // No length or shape: the output follows the source.
        expect(quote(seedance, options, { video: 8 })).toBe(
            billed(seedance, { completionVideoTokens: 360000 }, input),
        );
        const kling = "kwaivgi/kling-v4.0-flash";
        // Output plus the longer of input and output.
        expect(
            quote(kling, { reference_videos, duration: 5 }, { video: 12 }),
        ).toBe(billed(kling, { completionVideoSeconds: 17 }, input));
        const muse = "meta/muse-video-2";
        expect(
            quote(muse, { reference_videos, task_type: "edit" }, { video: 12 }),
        ).toBe(
            billed(
                muse,
                { completionVideoSeconds: 5, promptVideoSeconds: 12 },
                input,
            ),
        );
        const wan = "alibaba/wan-2.7";
        // 3 s in and 3 s out billed 6.
        expect(
            quote(wan, { reference_videos, task_type: "edit" }, { video: 3 }),
        ).toBe(billed(wan, { completionVideoSeconds: 6 }, input));
    });

    it("holds the clip's real length, or the longest accepted when unreadable", () => {
        const options = { reference_videos };
        for (const [model, longest] of [
            ["mirelo/sfx-2.0", 120],
            ["prunaai/p-video-2-pro-lipsync", 60],
            ["prunaai/p-video-2-pro-replace", 10],
        ] as const) {
            const seconds = (completionVideoSeconds: number) =>
                billed(
                    model,
                    { completionVideoSeconds },
                    { hasReferenceVideo: true },
                );
            const request = {
                ...options,
                ...(model.endsWith("lipsync") && {
                    reference_audios: "https://example.com/speech.mp3",
                }),
                ...(model.endsWith("replace") && {
                    reference_images: referenceImage,
                }),
            };
            expect(quote(model, request, { video: 6 }), model).toBe(seconds(6));
            expect(quote(model, request, { video: 500 }), model).toBe(
                seconds(longest),
            );
            expect(quote(model, request), model).toBe(seconds(longest));
        }
        // Wan 3.0 obeys a requested length, whatever the source's.
        expect(
            quote(
                "alibaba/wan-3.0",
                { ...options, duration: 10 },
                { video: 3 },
            ),
        ).toBe(
            billed(
                "alibaba/wan-3.0",
                { completionVideoSeconds: 10, promptVideoSeconds: 3 },
                { hasReferenceVideo: true },
            ),
        );
    });

    it("sizes every selectable paid model for every option it accepts", () => {
        const media = {
            image: { image: referenceImage },
            video: { reference_videos },
            images: { reference_images: referenceImage },
            dub: {
                reference_videos,
                reference_audios: ["https://example.com/speech.mp3"],
            },
        };
        const sized = new Set<string>();
        for (const [id, listing] of Object.entries(IMAGE_SERVICES)) {
            const definition: ModelDefinition = listing;
            if (definition.fallbackOnly || isFreeModel(definition)) continue;
            const model = id as ImageModelName;
            for (const resolution of [
                undefined,
                ...(definition.resolutions ?? []),
            ])
                for (const task_type of [
                    undefined,
                    ...(definition.videoTasks ?? []),
                ])
                    for (const inputs of [
                        {},
                        ...Object.values(media),
                        speech,
                    ]) {
                        const options = { resolution, task_type, ...inputs };
                        const parsed = ImageParamsSchema.safeParse({
                            model,
                            ...options,
                        });
                        // Options the model refuses never reach a provider.
                        if (!parsed.success) continue;
                        sized.add(model);
                        expect(
                            quote(model, options),
                            `${model} ${JSON.stringify(options)}`,
                        ).toBeGreaterThan(0);
                    }
            expect(sized, model).toContain(model);
        }
    });
});

describe("quoteMediaRequest", () => {
    it.each([
        ["2027-01-06T07:59:59Z", 0.45, 0.825, 0.4875, 0.8625],
        ["2027-01-06T08:00:00Z", 0.6, 1.1, 0.65, 1.15],
    ] as const)(
        "quotes FLUX 3.1 Video at fal's published rates at %s",
        (date, sd, hd, sdReference, hdReference) => {
            const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(date));
            const model = "black-forest-labs/flux-3.1-video";
            const resolution = "1080p";
            const reference_images = [referenceImage];
            try {
                expect(quote(model)).toBeCloseTo(sd, 8);
                expect(quote(model, { resolution })).toBeCloseTo(hd, 8);
                expect(
                    quote(model, { reference_audios: [referenceVideo] }),
                ).toBeCloseTo(sdReference, 8);
                expect(
                    quote(model, { resolution, reference_images }),
                ).toBeCloseTo(hdReference, 8);
                // Quotes cover 5 s; the fallback adds OpenRouter's 5.5% fee.
                expect(
                    IMAGE_SERVICES[`${model}:openrouter`].cost
                        .completionVideoSeconds,
                ).toBeCloseTo((sd / 5) * 1.055, 8);
            } finally {
                now.mockRestore();
            }
        },
    );

    it.each([
        ["2026-12-31T23:59:59Z", [0.01125, 0.03, 0.0825]],
        ["2027-01-01T00:00:00Z", [0.015, 0.04, 0.11]],
    ] as const)(
        "charges FLUX 3.1 Image the same on Vercel and fal at %s",
        (date, prices) => {
            const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(date));
            const model = "black-forest-labs/flux-3-1-image";
            try {
                for (const [i, resolution] of (
                    ["1k", "2k", "4k"] as const
                ).entries()) {
                    expect(quote(model, { resolution })).toBeCloseTo(
                        prices[i],
                        8,
                    );
                    for (const servedBy of [
                        IMAGE_SERVICES[model],
                        IMAGE_SERVICES[`${model}:fal`],
                    ]) {
                        const billing = calculateUsageBilling({
                            model,
                            usage: { completionImageTokens: 1 },
                            quotedBy: IMAGE_SERVICES[model],
                            servedBy,
                            input: {
                                resolution,
                                providerBilling: {
                                    units: 1,
                                    unitCost: prices[i],
                                },
                            },
                        });
                        expect(billing.cost.totalCost).toBeCloseTo(
                            prices[i],
                            8,
                        );
                        expect(billing.price.totalPrice).toBeCloseTo(
                            prices[i],
                            8,
                        );
                    }
                }
            } finally {
                now.mockRestore();
            }
        },
    );

    it.each([
        ["2026-12-20T12:00:00Z", 0.16],
        ["2027-01-01T00:00:00Z", 0.32],
    ] as const)(
        "keeps the Muse Video quote on Vercel failover at %s",
        (date, price) => {
            const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(date));
            const model = "meta/muse-video-2";
            try {
                expect(quote(model, { duration: 4 })).toBe(price);
                const billing = calculateUsageBilling({
                    model,
                    usage: { completionVideoSeconds: 4 },
                    quotedBy: IMAGE_SERVICES[model],
                    servedBy: IMAGE_SERVICES["meta/muse-video-2:vercel"],
                    input: { providerBilling: { units: 0.32, unitCost: 1 } },
                });
                expect(billing.cost.totalCost).toBe(0.32);
                expect(billing.price.totalPrice).toBe(price);
            } finally {
                now.mockRestore();
            }
        },
    );

    it("quotes a flat-rate image at the billed price of one image", () => {
        expect(quote("tongyi-mai/z-image-turbo")).toBe(
            billed("tongyi-mai/z-image-turbo", { completionImageTokens: 1 }),
        );
        expect(quote("openmoss/moss-image")).toBe(
            billed("openmoss/moss-image", { completionImageTokens: 1 }),
        );
    });

    it("quotes video by its seconds, with sound only when asked for", () => {
        const model = "google/veo-3.1-fast";
        const silent = billed(model, { completionVideoSeconds: 8 });
        const withSound = billed(model, {
            completionVideoSeconds: 8,
            completionAudioSeconds: 8,
        });

        expect(quote(model, { duration: 8 })).toBe(silent);
        expect(quote(model, { duration: 8, audio: false })).toBe(silent);
        expect(quote(model, { duration: 8, audio: true })).toBe(withSound);
        expect(withSound).toBeGreaterThan(silent);
    });

    it("uses the model's default duration when none is given", () => {
        const model = "google/veo-3.1-fast";
        expect(quote(model)).toBe(
            billed(model, {
                completionVideoSeconds: IMAGE_SERVICES[model].defaultDuration,
            }),
        );
    });

    it("quotes the seconds the provider bills when a clip is shorter", () => {
        // OpenRouter bills at least 5 seconds per HappyHorse clip.
        const model = "alibaba/happyhorse-1.1";
        const fiveSeconds = billed(model, { completionVideoSeconds: 5 });

        expect(quote(model, { duration: 3 })).toBe(fiveSeconds);
        expect(quote(model, { duration: 5 })).toBe(fiveSeconds);
        expect(quote(model, { duration: 8 })).toBe(
            billed(model, { completionVideoSeconds: 8 }),
        );
    });

    it("applies the rate sheet billing selects for the resolution", () => {
        const model = "google/veo-3.1-fast";
        const usage = { completionVideoSeconds: 8 };
        const at1080p = billed(model, usage, { resolution: "1080p" });

        expect(quote(model, { duration: 8, resolution: "1080p" })).toBe(
            at1080p,
        );
        expect(at1080p).toBeGreaterThan(billed(model, usage));
    });

    it("applies the rate sheets for a start image and a reference video", () => {
        expect(
            quote("alibaba/wan-2.7", {
                duration: 5,
                resolution: "1080p",
                image: referenceImage,
            }),
        ).toBe(
            billed(
                "alibaba/wan-2.7",
                { completionVideoSeconds: 5 },
                { resolution: "1080p", hasImage: true },
            ),
        );
        expect(
            quote("bytedance/seedance-2.0", {
                duration: 10,
                reference_videos: referenceVideo,
            }),
        ).toBe(
            billed(
                "bytedance/seedance-2.0",
                { completionVideoSeconds: 10 },
                { hasReferenceVideo: true },
            ),
        );
    });

    it("adds the per-image fee for each reference image", () => {
        const model = "x-ai/grok-imagine-image-2.0";
        expect(
            quote(model, {
                quality: "low",
                resolution: "2k",
                image: [referenceImage, referenceImage],
            }),
        ).toBe(
            billed(
                model,
                { completionImageTokens: 1, promptImageTokens: 2 },
                { quality: "low", resolution: "2k", hasImage: true },
            ),
        );
    });

    it("quotes the longest length the provider can pick from a reference video", () => {
        const withVideo = { reference_videos: referenceVideo };
        const inVideo = { hasReferenceVideo: true };

        // Replicate picks up to 30 s of a Seedance 2.5 edit, even when 4 is passed.
        const edit = billed(
            "bytedance/seedance-2.5",
            { completionVideoSeconds: 30 },
            inVideo,
        );
        expect(quote("bytedance/seedance-2.5", withVideo)).toBe(edit);
        expect(
            quote("bytedance/seedance-2.5", { ...withVideo, duration: 4 }),
        ).toBe(edit);
        // Seedance 2.0 picks up to 15 s only when the duration is omitted.
        expect(quote("bytedance/seedance-2.0", withVideo)).toBe(
            billed(
                "bytedance/seedance-2.0",
                { completionVideoSeconds: 15 },
                inVideo,
            ),
        );
        expect(
            quote("bytedance/seedance-2.0", { ...withVideo, duration: 6 }),
        ).toBe(
            billed(
                "bytedance/seedance-2.0",
                { completionVideoSeconds: 6 },
                inVideo,
            ),
        );
        // Mini and Fast share its adapter and Replicate's 15 s maximum.
        for (const model of [
            "bytedance/seedance-2.0-mini",
            "bytedance/seedance-2.0-fast",
        ] as const) {
            expect(quote(model, withVideo)).toBe(
                billed(model, { completionVideoSeconds: 15 }, inVideo),
            );
            expect(quote(model, { ...withVideo, duration: 4 })).toBe(
                billed(model, { completionVideoSeconds: 4 }, inVideo),
            );
        }
        // A fixed aspect ratio turns auto-length off: the default length is billed.
        expect(
            quote("bytedance/seedance-2.5", {
                ...withVideo,
                aspectRatio: "16:9",
            }),
        ).toBe(
            billed(
                "bytedance/seedance-2.5",
                { completionVideoSeconds: 4 },
                inVideo,
            ),
        );
        expect(
            quote("bytedance/seedance-2.5", {
                ...withVideo,
                aspectRatio: "adaptive",
            }),
        ).toBe(edit);
        const seedance2Default = billed(
            "bytedance/seedance-2.0",
            { completionVideoSeconds: 5 },
            inVideo,
        );
        expect(
            quote("bytedance/seedance-2.0", {
                ...withVideo,
                aspectRatio: "9:16",
            }),
        ).toBe(seedance2Default);
        expect(
            quote("bytedance/seedance-2.0", {
                ...withVideo,
                width: 1280,
                height: 720,
            }),
        ).toBe(seedance2Default);
        // Mirelo returns at most the requested seconds of the source, 120 by default.
        expect(quote("mirelo/sfx-2.0", withVideo)).toBe(
            billed("mirelo/sfx-2.0", { completionVideoSeconds: 120 }, inVideo),
        );
        expect(quote("mirelo/sfx-2.0", { ...withVideo, duration: 10 })).toBe(
            billed("mirelo/sfx-2.0", { completionVideoSeconds: 10 }, inVideo),
        );
        // The source sets the length, up to the model's maximum, and can
        // raise the billed resolution above the requested one, up to 4K.
        const upscaleMax = billed(
            "prunaai/p-video-upscale",
            { completionVideoSeconds: 100 },
            { ...inVideo, resolution: "4k" },
        );
        expect(upscaleMax).toBeGreaterThan(
            billed(
                "prunaai/p-video-upscale",
                { completionVideoSeconds: 100 },
                inVideo,
            ),
        );
        expect(quote("prunaai/p-video-upscale", withVideo)).toBe(upscaleMax);
        expect(
            quote("prunaai/p-video-upscale", {
                ...withVideo,
                resolution: "720p",
            }),
        ).toBe(upscaleMax);
        // Wan 3.0 also bills up to 15 s of reference video.
        expect(
            quote("alibaba/wan-3.0", {
                ...withVideo,
                duration: 5,
                resolution: "1080p",
            }),
        ).toBe(
            billed(
                "alibaba/wan-3.0",
                { completionVideoSeconds: 5, promptVideoSeconds: 15 },
                { ...inVideo, resolution: "1080p" },
            ),
        );
        // Without a duration it keeps the source length, up to 15 s.
        expect(quote("alibaba/wan-3.0", withVideo)).toBe(
            billed(
                "alibaba/wan-3.0",
                { completionVideoSeconds: 15, promptVideoSeconds: 15 },
                inVideo,
            ),
        );
        // Without a reference video the options alone set the length.
        expect(quote("bytedance/seedance-2.5")).toBe(
            billed("bytedance/seedance-2.5", { completionVideoSeconds: 4 }),
        );
        expect(quote("alibaba/wan-3.0")).toBe(
            billed("alibaba/wan-3.0", { completionVideoSeconds: 5 }),
        );
    });

    it("never quotes a listed model at zero", () => {
        for (const model of getVisibleImageModels()) {
            const options =
                model === "heygen/heygen-avatar-6" ||
                model === "heygen/heygen-avatar-6-turbo"
                    ? {
                          image: [referenceImage],
                          reference_audios: ["https://example.com/speech.mp3"],
                      }
                    : {};
            expect(quote(model, options), model).toBeGreaterThan(0);
        }
    });
});
