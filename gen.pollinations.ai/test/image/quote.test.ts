import { IMAGE_SERVICES, type ImageModelName } from "@shared/registry/image.ts";
import {
    calculatePrice,
    calculateUsageBilling,
    getVisibleImageModels,
    type PricingInput,
    type Usage,
} from "@shared/registry/registry.ts";
import { describe, expect, it, vi } from "vitest";
import { ImageParamsSchema } from "../../src/image/params.ts";
import { mediaRequestHold, quoteMediaRequest } from "../../src/image/quote.ts";

/** The quote for a request as the media routes would parse it. */
function quote(model: ImageModelName, options: Record<string, unknown> = {}) {
    return quoteMediaRequest(
        model,
        IMAGE_SERVICES[model],
        ImageParamsSchema.parse({ model, ...options }),
    );
}

/** What billing charges for this usage on the same model. */
const billed = (model: ImageModelName, usage: Usage, input?: PricingInput) =>
    calculatePrice(model, usage, undefined, input).totalPrice;

const referenceVideo = "https://example.com/clip.mp4";
const referenceImage = "https://example.com/frame.png";

describe("mediaRequestHold", () => {
    function hold(
        model: ImageModelName,
        options: Record<string, unknown> = {},
    ) {
        return mediaRequestHold(
            model,
            IMAGE_SERVICES[model],
            ImageParamsSchema.parse({ model, ...options }),
        );
    }

    it("reserves enough for a ten-second 1080p Seedance generation without changing settlement", () => {
        const model = "bytedance/seedance-2.6";
        const options = { resolution: "1080p", duration: 10 };
        const reserved = hold(model, options);
        const actual = billed(
            model,
            { completionVideoTokens: 488025 },
            options,
        );
        expect(actual).toBeCloseTo(6.24672, 7);
        expect(reserved).toBeGreaterThanOrEqual(actual);
        expect(reserved).toBeLessThan(6.5);
    });

    it("uses the registry's default resolution, duration and token rate", () => {
        for (const [model, tokens] of [
            ["bytedance/seedance-2.5-flash", 50000],
            ["bytedance/seedance-2.6-flash", 112500],
            ["google/gemini-omni-1.2-flash", 28960],
        ] as const) {
            expect(hold(model)).toBe(
                billed(model, { completionVideoTokens: tokens }),
            );
        }
    });

    it("includes the source once and uses the reference rate for adaptive and fixed clips", () => {
        const model = "bytedance/seedance-2.6-flash";
        const options = {
            reference_videos: referenceVideo,
            resolution: "720p",
        };
        const input = { hasReferenceVideo: true, resolution: "720p" };
        expect(hold(model, options)).toBe(
            billed(model, { completionVideoTokens: 60 * 22500 }, input),
        );
        expect(hold(model, { ...options, duration: 4 })).toBe(
            billed(model, { completionVideoTokens: 34 * 22500 }, input),
        );
    });
    it("keeps per-second video and image quotes unchanged", () => {
        for (const model of [
            "alibaba/wan-2.2-fast",
            "openai/gpt-image-2",
        ] as const)
            expect(hold(model)).toBe(quote(model));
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

    it("gives no price when tokens set the charge", () => {
        expect(quote("openai/gpt-image-2")).toBeUndefined();
        expect(quote("google/gemini-3.1-flash-image")).toBeUndefined();
        expect(quote("google/gemini-omni-1.2-flash")).toBeUndefined();
    });

    it("gives no price when the provider meters the output", () => {
        expect(quote("black-forest-labs/flux.2-pro")).toBeUndefined();
        expect(quote("qwen/qwen-image-2.1")).toBeUndefined();
        expect(quote("minimax/minimax-h3-max")).toBeUndefined();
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

    it("gives no price when the reference media sets the charge", () => {
        expect(
            quote("black-forest-labs/flux.2-pro", { image: referenceImage }),
        ).toBeUndefined();
        // These bill the source video's seconds as well as the output's.
        for (const model of [
            "alibaba/happywan",
            "alibaba/happywan-prime",
            "kwaivgi/kling-v4.0-flash",
        ] as const) {
            expect(
                quote(model, { reference_videos: referenceVideo }),
            ).toBeUndefined();
        }
    });

    it("gives no price when an edit or extend follows the source length", () => {
        for (const task_type of ["edit", "extend"]) {
            expect(
                quote("alibaba/happywan", {
                    task_type,
                    reference_videos: referenceVideo,
                }),
                task_type,
            ).toBeUndefined();
        }
    });

    it.each([
        "heygen/heygen-avatar-6",
        "heygen/heygen-avatar-6-turbo",
    ] as const)(
        "defers the %s price until the provider measures the supplied speech",
        (model) => {
            for (const refs of [
                { image: [referenceImage] },
                { reference_videos: [referenceVideo] },
            ]) {
                expect(
                    quote(model, {
                        ...refs,
                        reference_audios: ["https://example.com/speech.mp3"],
                    }),
                ).toBeUndefined();
            }
        },
    );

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
            expect(quote(model, options) ?? 1, model).toBeGreaterThan(0);
        }
    });
});
