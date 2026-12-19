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
import { quoteMediaRequest } from "../../src/image/quote.ts";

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

describe("quoteMediaRequest", () => {
    it("quotes FLUX 3.1 Video references at fal's reference rate", () => {
        const model = "black-forest-labs/flux-3.1-video";
        expect(quote(model)).toBeCloseTo(0.3);
        expect(
            quote(model, { reference_audios: [referenceVideo] }),
        ).toBeCloseTo(0.325);
        expect(
            quote(model, {
                resolution: "1080p",
                reference_images: [referenceImage],
            }),
        ).toBeCloseTo(0.596);
    });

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

    it("gives no price when the reference media sets the charge", () => {
        const withVideo = { reference_videos: referenceVideo };

        expect(quote("mirelo/sfx-2.0", withVideo)).toBeUndefined();
        expect(quote("bytedance/seedance-2.5", withVideo)).toBeUndefined();
        expect(quote("alibaba/wan-3.0", withVideo)).toBeUndefined();
        expect(
            quote("black-forest-labs/flux.2-pro", { image: referenceImage }),
        ).toBeUndefined();
        // The same models are quotable when the options alone set the length.
        expect(quote("bytedance/seedance-2.5")).toBeGreaterThan(0);
        expect(quote("alibaba/wan-3.0")).toBeGreaterThan(0);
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
