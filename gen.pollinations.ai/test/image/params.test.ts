import { getVideoModelIds, IMAGE_SERVICES } from "@shared/registry/image.ts";
import type { ModelDefinition } from "@shared/registry/registry.ts";
import { CreateImageRequestSchema } from "@shared/schemas/openai.ts";
import { describe, expect, it } from "vitest";
import { ImageParamsSchema } from "../../src/image/params.ts";
import { SENTINEL_SEED } from "../../src/util.ts";

describe("ImageParamsSchema", () => {
    it("uses Hotshot-XL's fixed GIF dimensions when size is omitted", () => {
        const model = "hotshotco/hotshot-xl";
        expect(ImageParamsSchema.parse({ model })).toMatchObject({
            width: 512,
            height: 512,
        });
        expect(
            ImageParamsSchema.safeParse({ model, width: 1024 }).success,
        ).toBe(false);
        expect(
            ImageParamsSchema.safeParse({ model, output_format: "png" })
                .success,
        ).toBe(false);
    });

    it("keeps a string data URI whole and still splits remote URL lists", () => {
        const dataUri = "data:image/png;base64,iVBORw0KGgo=";
        expect(
            ImageParamsSchema.parse({
                model: "black-forest-labs/flux.1-kontext-pro",
                image: dataUri,
            }).image,
        ).toEqual([dataUri]);

        expect(
            ImageParamsSchema.parse({
                model: "microsoft/mai-image-2.7",
                image: "https://example.com/a.png,https://example.com/b.png",
            }).image,
        ).toEqual(["https://example.com/a.png", "https://example.com/b.png"]);
    });

    it("normalizes seed -1 to the sentinel seed", () => {
        const result = ImageParamsSchema.parse({
            model: "black-forest-labs/flux.1-schnell",
            seed: -1,
        });

        expect(result.seed).toBe(SENTINEL_SEED);
    });

    it("accepts resolutions declared by the model", () => {
        expect(
            ImageParamsSchema.safeParse({
                model: "google/veo-3.1-fast",
                resolution: "1080p",
            }).success,
        ).toBe(true);
        expect(
            ImageParamsSchema.safeParse({
                model: "bytedance/seedance-1-pro-fast",
                resolution: "480p",
            }).success,
        ).toBe(true);
        expect(
            ImageParamsSchema.safeParse({
                model: "x-ai/grok-imagine-image-2.0",
                resolution: "2k",
                quality: "low",
            }).success,
        ).toBe(true);
        for (const resolution of ["480p", "768p", "2k"] as const) {
            expect(
                ImageParamsSchema.safeParse({
                    model: "minimax/minimax-h3",
                    resolution,
                }).success,
            ).toBe(true);
        }
        for (const resolution of ["480p", "768p", "1080p"] as const) {
            expect(
                ImageParamsSchema.safeParse({
                    model: "minimax/minimax-h3-max",
                    resolution,
                }).success,
            ).toBe(true);
            expect(
                ImageParamsSchema.safeParse({
                    model: "minimax/minimax-h3-max-turbo",
                    resolution,
                }).success,
            ).toBe(true);
        }
    });

    it("accepts the one resolution a fixed-resolution video model produces", () => {
        for (const [model, resolution] of [
            ["alibaba/happyhorse-1.1", "720p"],
            ["bytedance/seedance-2.0", "720p"],
            ["alibaba/wan-2.2-fast", "480p"],
            ["x-ai/grok-imagine-video", "720p"],
            ["alibaba/wan-2.6", "720p"],
        ] as const) {
            expect(
                ImageParamsSchema.safeParse({ model, resolution }).success,
            ).toBe(true);
        }
    });

    it("leaves audio unset when the caller omits it", () => {
        const parse = (audio?: string) =>
            ImageParamsSchema.parse({ model: "google/veo-3.1-fast", audio })
                .audio;
        expect(parse()).toBeUndefined();
        expect(parse("false")).toBe(false);
        expect(parse("true")).toBe(true);
    });

    it("accepts the same boolean tokens as the text route", () => {
        const parse = (value: string) =>
            ImageParamsSchema.parse({
                model: "google/veo-3.1-fast",
                audio: value,
                transparent: value,
            });
        for (const value of ["1", "yes", "on", "TRUE"]) {
            expect(parse(value)).toMatchObject({
                audio: true,
                transparent: true,
            });
        }
        for (const value of ["0", "no", "off"]) {
            expect(parse(value)).toMatchObject({
                audio: false,
                transparent: false,
            });
        }
    });

    it("treats background=transparent as a transparent request", () => {
        expect(
            ImageParamsSchema.parse({
                model: "openai/gpt-image-1.5",
                background: "transparent",
            }).transparent,
        ).toBe(true);
    });

    it("accepts 768p on the OpenAI-compatible image route", () => {
        expect(
            CreateImageRequestSchema.safeParse({
                model: "minimax/minimax-h3",
                prompt: "a red wind-up robot",
                resolution: "768p",
            }).success,
        ).toBe(true);
    });

    it("rejects native-only reference media on OpenAI POST requests", () => {
        for (const field of [
            "reference_images",
            "reference_videos",
            "reference_audios",
        ] as const) {
            const result = CreateImageRequestSchema.safeParse({
                model: "seedance-2.0",
                prompt: "a paper boat",
                [field]: ["https://media.example/reference.bin"],
            });

            expect(result.success, field).toBe(false);
        }
    });

    it("enforces the public minimax-h3 contract", () => {
        expect(
            ImageParamsSchema.safeParse({
                model: "minimax/minimax-h3",
                duration: 6,
            }).success,
        ).toBe(false);
        expect(
            ImageParamsSchema.safeParse({
                model: "minimax/minimax-h3",
                aspectRatio: "9:16",
            }).success,
        ).toBe(false);
        expect(
            ImageParamsSchema.safeParse({
                model: "minimax/minimax-h3",
                fps: 30,
            }).success,
        ).toBe(false);
    });

    it.each([
        "minimax/minimax-h3-max",
        "minimax/minimax-h3-max-turbo",
    ] as const)("enforces the public %s contract", (model) => {
        for (const duration of [5, 10, 15]) {
            expect(
                ImageParamsSchema.safeParse({
                    model,
                    duration,
                }).success,
            ).toBe(true);
        }
        for (const params of [
            { duration: 6 },
            { resolution: "2k" },
            { aspectRatio: "9:21" },
            { fps: 30 },
        ]) {
            expect(
                ImageParamsSchema.safeParse({
                    model,
                    ...params,
                }).success,
            ).toBe(false);
        }
    });

    it("bounds video duration for every public route", () => {
        for (const duration of [1, 120]) {
            expect(
                ImageParamsSchema.safeParse({
                    model: "black-forest-labs/flux.1-schnell",
                    duration,
                }).success,
            ).toBe(true);
        }
        for (const duration of [0, 1.5, 121, 1e308]) {
            expect(
                ImageParamsSchema.safeParse({
                    model: "black-forest-labs/flux.1-schnell",
                    duration,
                }).success,
                String(duration),
            ).toBe(false);
        }
    });

    it.each(getVideoModelIds())(
        "accepts only the registry durations for %s",
        (model) => {
            // Avatar 6 Turbo derives length from supplied speech audio.
            if (
                model === "heygen/heygen-avatar-6" ||
                model === "heygen/heygen-avatar-6:openrouter" ||
                model === "heygen/heygen-avatar-6-turbo" ||
                model === "heygen/heygen-avatar-6-turbo:openrouter"
            )
                return;
            const {
                minDuration,
                maxDuration,
                defaultDuration,
                allowedDurations,
            } = IMAGE_SERVICES[
                model as keyof typeof IMAGE_SERVICES
            ] as ModelDefinition;
            const parses = (duration: number) =>
                ImageParamsSchema.safeParse({ model, duration }).success;
            expect(parses(defaultDuration as number)).toBe(true);
            expect(parses((minDuration as number) - 1)).toBe(false);
            expect(parses((maxDuration as number) + 1)).toBe(false);
            for (
                let d = minDuration as number;
                d <= (maxDuration as number);
                d++
            ) {
                expect(parses(d), String(d)).toBe(
                    allowedDurations?.includes(d) ?? true,
                );
            }
        },
    );

    it("rejects retired Gemini Omni 1.1 Flash", () => {
        expect(
            ImageParamsSchema.safeParse({
                model: "google/gemini-omni-1.1-flash",
            }).success,
        ).toBe(false);
    });

    it("enforces the public Gemini Omni 1.2 Flash contract", () => {
        for (const resolution of ["360p", "720p", "1080p", "4k"] as const) {
            expect(
                ImageParamsSchema.safeParse({
                    model: "google/gemini-omni-1.2-flash",
                    resolution,
                }).success,
            ).toBe(true);
        }
        for (const params of [{ aspectRatio: "1:1" }, { fps: 30 }]) {
            expect(
                ImageParamsSchema.safeParse({
                    model: "google/gemini-omni-1.2-flash",
                    ...params,
                }).success,
            ).toBe(false);
        }
        // Start and end frames limit the output to 3-10 seconds.
        const frames = [
            "https://example.com/first.png",
            "https://example.com/last.png",
        ];
        for (const [image, duration, ok] of [
            [frames, 10, true],
            [frames, 11, false],
            [frames.slice(0, 1), 15, true],
        ] as const) {
            expect(
                ImageParamsSchema.safeParse({
                    model: "google/gemini-omni-1.2-flash",
                    image,
                    duration,
                }).success,
                `${image.length} frames, ${duration}s`,
            ).toBe(ok);
        }
    });

    it("rejects unsupported Grok Imagine Image 2.0 quality", () => {
        const result = ImageParamsSchema.safeParse({
            model: "x-ai/grok-imagine-image-2.0",
            quality: "high",
        });

        expect(result.success).toBe(false);
        if (!result.success) {
            expect(result.error.issues[0]).toMatchObject({
                path: ["quality"],
                message:
                    "grok-imagine-image-2.0 supports low or medium quality.",
            });
        }
    });

    it("does not silently upgrade invalid Grok Imagine Image 2.0 quality", () => {
        expect(
            ImageParamsSchema.safeParse({
                model: "x-ai/grok-imagine-image-2.0",
                quality: "LOW",
            }).success,
        ).toBe(false);
        expect(
            ImageParamsSchema.parse({
                model: "black-forest-labs/flux.1-schnell",
                quality: "LOW",
            }).quality,
        ).toBe("medium");
    });

    it("rejects an unsupported resolution", () => {
        const result = ImageParamsSchema.safeParse({
            model: "google/veo-3.1-fast",
            resolution: "480p",
        });

        expect(result.success).toBe(false);
        if (!result.success) {
            expect(result.error.issues[0]).toMatchObject({
                path: ["resolution"],
                message:
                    'Resolution "480p" is not supported by google/veo-3.1-fast. Supported: 720p, 1080p.',
            });
        }
    });

    it("rejects resolution on models without resolution tiers", () => {
        const result = ImageParamsSchema.safeParse({
            model: "black-forest-labs/flux.1-schnell",
            resolution: "720p",
        });

        expect(result.success).toBe(false);
        if (!result.success) {
            expect(result.error.issues[0]).toMatchObject({
                path: ["resolution"],
                message:
                    "black-forest-labs/flux.1-schnell does not accept a resolution parameter.",
            });
        }
    });

    it("parses and validates reference media independently from frame images", () => {
        const result = ImageParamsSchema.safeParse({
            model: "bytedance/seedance-2.0",
            reference_images:
                "https://media.example/image,a.png| |https://media.example/image-b.png|",
            reference_videos: "https://media.example/video.mp4",
            reference_audios: "https://media.example/audio.mp3",
        });

        expect(result.success).toBe(true);
        if (result.success) {
            expect(result.data.reference_images).toEqual([
                "https://media.example/image,a.png",
                "https://media.example/image-b.png",
            ]);
            expect(result.data.reference_videos).toEqual([
                "https://media.example/video.mp4",
            ]);
        }
    });

    it("checks task_type against the model and its source video", () => {
        const video = "https://media.example/source.mp4";
        const ok = (params: Record<string, unknown>) =>
            ImageParamsSchema.safeParse({
                model: "alibaba/happywan-prime",
                ...params,
            }).success;

        expect(ok({ task_type: "edit", reference_videos: video })).toBe(true);
        expect(ok({ task_type: "extend", reference_videos: video })).toBe(true);
        expect(ok({ task_type: "edit" })).toBe(false);
        expect(ok({ task_type: "reference" })).toBe(false);
        expect(
            ok({
                task_type: "reference",
                reference_images: "https://media.example/style.png",
            }),
        ).toBe(true);
        expect(
            ok({
                task_type: "extend",
                reference_videos: video,
                reference_images: "https://media.example/style.png",
            }),
        ).toBe(false);
        expect(
            ok({
                model: "bytedance/seedance-2.0",
                task_type: "edit",
                reference_videos: video,
            }),
        ).toBe(false);
        expect(
            CreateImageRequestSchema.safeParse({
                model: "alibaba/happywan",
                prompt: "a paper boat",
                task_type: "edit",
            }).success,
        ).toBe(false);
    });

    it("rejects reference media on unsupported models", () => {
        expect(
            ImageParamsSchema.safeParse({
                model: "bytedance/seedance-2.0-mini",
                reference_images: "https://media.example/image.png",
            }).success,
        ).toBe(false);
    });

    it("accepts reference media on minimax-h3-max and rejects on turbo", () => {
        expect(
            ImageParamsSchema.safeParse({
                model: "minimax/minimax-h3-max",
                reference_videos: "https://media.example/video.mp4",
            }).success,
        ).toBe(true);
        expect(
            ImageParamsSchema.safeParse({
                model: "minimax/minimax-h3-max-turbo",
                reference_videos: "https://media.example/video.mp4",
            }).success,
        ).toBe(false);
    });

    it("rejects Seedance 2.0 frame plus reference image without restricting unrelated provider rules", () => {
        const conflict = ImageParamsSchema.safeParse({
            model: "bytedance/seedance-2.0",
            image: "https://media.example/frame.png",
            reference_images: "https://media.example/image.png",
        });
        expect(conflict.error?.issues[0]).toMatchObject({
            path: ["image"],
            message: expect.stringContaining("reference_images"),
        });
        expect(
            ImageParamsSchema.safeParse({
                model: "bytedance/seedance-2.0",
                reference_audios: "https://media.example/audio.mp3",
            }).success,
        ).toBe(true);
    });

    it("rejects unsafe reference media URLs", () => {
        const invalidUrl = ImageParamsSchema.safeParse({
            model: "bytedance/seedance-2.5",
            reference_images: "http://127.0.0.1/image.png",
        });
        expect(invalidUrl.success).toBe(false);
    });

    it("accepts inferenceport-ai/lightning-image-turbo", () => {
        expect(
            ImageParamsSchema.safeParse({
                model: "inferenceport-ai/lightning-image-turbo",
            }).success,
        ).toBe(true);
    });

    it("rejects an unregistered short model name", () => {
        const result = ImageParamsSchema.safeParse({
            model: "lightning-image-turbo",
        });
        expect(result.success).toBe(false);
    });

    it("parses two image references for lightning-image-turbo", () => {
        expect(
            ImageParamsSchema.safeParse({
                model: "inferenceport-ai/lightning-image-turbo",
                image: [
                    "https://example.com/a.png",
                    "https://example.com/b.png",
                ],
            }).success,
        ).toBe(true);
    });

    it("rejects resolution on lightning-image-turbo", () => {
        const result = ImageParamsSchema.safeParse({
            model: "inferenceport-ai/lightning-image-turbo",
            resolution: "720p",
        });
        expect(result.success).toBe(false);
    });

    it("accepts default dimensions and explicit 1024x1024 for lightning-image-turbo", () => {
        const defaultResult = ImageParamsSchema.safeParse({
            model: "inferenceport-ai/lightning-image-turbo",
        });
        expect(defaultResult.success).toBe(true);
        if (defaultResult.success) {
            expect(defaultResult.data.width).toBe(1024);
            expect(defaultResult.data.height).toBe(1024);
            expect(defaultResult.data.dimensionsExplicit).toBe(false);
        }

        const explicit1024 = ImageParamsSchema.safeParse({
            model: "inferenceport-ai/lightning-image-turbo",
            width: 1024,
            height: 1024,
        });
        expect(explicit1024.success).toBe(true);
        if (explicit1024.success) {
            expect(explicit1024.data.dimensionsExplicit).toBe(true);
        }
    });

    it.each([
        [{ width: 768, height: 1024 }],
        [{ width: 1024, height: 768 }],
        [{ width: 1536, height: 1536 }],
        [{ width: 512 }],
        [{ height: 512 }],
    ])("rejects non-1024 dimensions on lightning-image-turbo (%j)", (dims) => {
        const result = ImageParamsSchema.safeParse({
            model: "inferenceport-ai/lightning-image-turbo",
            ...dims,
        });
        expect(result.success).toBe(false);
    });

    it.each([
        "microsoft/mai-image-2.6",
        "bytedance/seedream-5.0-flash",
    ] as const)("rejects more reference images than %s declares", (model) => {
        const max =
            (IMAGE_SERVICES[model] as ModelDefinition).maxReferenceImages ?? 0;
        const images = Array.from(
            { length: max + 1 },
            (_, i) => `https://example.com/${i}.png`,
        );
        expect(
            ImageParamsSchema.safeParse({ model, image: images.slice(0, max) })
                .success,
        ).toBe(true);

        const result = ImageParamsSchema.safeParse({ model, image: images });
        expect(result.success).toBe(false);
        expect(result.error?.issues[0]).toMatchObject({
            path: ["image"],
            message: expect.stringContaining(`at most ${max} reference`),
        });
    });
});

describe("image dimensions", () => {
    it("rejects zero and negative sides before any provider is contacted", () => {
        for (const params of [
            { width: 0 },
            { height: 0 },
            { width: 0, height: 0 },
            { width: -100 },
            { height: -50 },
            { width: -100, height: -50 },
        ]) {
            const result = ImageParamsSchema.safeParse({
                model: "black-forest-labs/flux.1-schnell",
                ...params,
            });
            expect(result.success, JSON.stringify(params)).toBe(false);
            expect(result.error?.issues[0]?.path).toEqual([
                Object.hasOwn(params, "width") ? "width" : "height",
            ]);
        }
    });

    it("refuses image sides under 16 px", () => {
        for (const side of ["width", "height"] as const) {
            const result = ImageParamsSchema.safeParse({
                model: "black-forest-labs/flux.1-schnell",
                [side]: 8,
            });
            expect(result.success, side).toBe(false);
            expect(result.error?.issues[0]?.path).toEqual([side]);
        }
    });

    it("keeps small positive aspect-ratio sides for video models", () => {
        expect(
            ImageParamsSchema.safeParse({
                model: "google/veo-3.1-fast",
                width: 16,
                height: 9,
            }).success,
        ).toBe(true);
        expect(
            ImageParamsSchema.safeParse({
                model: "google/veo-3.1-fast",
                width: 0,
                height: 9,
            }).success,
        ).toBe(false);
    });

    it("still accepts the 16px floor and ordinary sizes", () => {
        expect(
            ImageParamsSchema.safeParse({
                model: "black-forest-labs/flux.1-schnell",
                width: 16,
                height: 16,
            }).success,
        ).toBe(true);
        expect(
            ImageParamsSchema.safeParse({
                model: "black-forest-labs/flux.1-schnell",
                width: 1024,
                height: 768,
            }).success,
        ).toBe(true);
    });
});

describe("GPT Image 2.6 output format validation", () => {
    const model = "openai/gpt-image-2.6-flare";
    const gif = {
        model,
        output_format: "gif",
        frame_count: 9,
        frame_duration_ms: 150,
    };

    it("accepts PNG default, WebP, and a bounded animated GIF", () => {
        expect(
            ImageParamsSchema.parse({ model }).output_format,
        ).toBeUndefined();
        expect(
            ImageParamsSchema.parse({ model, output_format: "webp" })
                .output_format,
        ).toBe("webp");
        expect(ImageParamsSchema.parse(gif)).toMatchObject(gif);
        expect(
            ImageParamsSchema.safeParse({ ...gif, model: `${model}:fal` })
                .success,
        ).toBe(true);
        expect(
            ImageParamsSchema.safeParse({
                ...gif,
                background: "auto",
                quality: "auto",
            }).success,
        ).toBe(true);
    });

    it("requires both animation settings for GIF and rejects them for stills", () => {
        for (const value of [
            { ...gif, frame_count: undefined },
            { ...gif, frame_duration_ms: undefined },
            { ...gif, output_format: "png" },
            { ...gif, output_format: "webp" },
        ]) {
            expect(ImageParamsSchema.safeParse(value).success).toBe(false);
        }
    });

    it.each([
        "openai/gpt-image-2.6-sunburst",
        "openai/gpt-image-2.6-sunburst:fal",
    ])("accepts GIF and rejects WebP for %s", (model) => {
        expect(ImageParamsSchema.parse({ ...gif, model })).toMatchObject({
            ...gif,
            model,
        });
        expect(
            ImageParamsSchema.safeParse({ model, output_format: "webp" })
                .success,
        ).toBe(false);
    });

    it("bounds frame count, frame timing, and total duration", () => {
        for (const value of [
            { ...gif, frame_count: 1 },
            { ...gif, frame_count: 17 },
            { ...gif, frame_count: 2.5 },
            { ...gif, frame_duration_ms: 19 },
            { ...gif, frame_duration_ms: 2001 },
            { ...gif, frame_duration_ms: 1.5 },
            { ...gif, frame_count: 16, frame_duration_ms: 1000 },
        ]) {
            expect(ImageParamsSchema.safeParse(value).success).toBe(false);
        }
        expect(
            ImageParamsSchema.safeParse({
                ...gif,
                frame_count: 10,
                frame_duration_ms: 1000,
            }).success,
        ).toBe(true);
    });

    it("rejects transparent GIFs, GIF editing, and unsupported model formats", () => {
        for (const value of [
            { ...gif, transparent: true },
            { ...gif, background: "transparent" },
            { ...gif, image: ["https://example.com/edit.png"] },
            { ...gif, model: "openai/gpt-image-2" },
            { model: "openai/gpt-image-2", output_format: "webp" },
        ]) {
            expect(ImageParamsSchema.safeParse(value).success).toBe(false);
        }
    });
});
