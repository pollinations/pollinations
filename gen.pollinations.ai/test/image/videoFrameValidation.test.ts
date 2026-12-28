import {
    getVideoModelIds,
    IMAGE_SERVICES,
    type ImageModelName,
} from "@shared/registry/image.ts";
import {
    ASPECT_RATIOS,
    type ModelDefinition,
} from "@shared/registry/registry.ts";
import { describe, expect, it } from "vitest";
import { ImageParamsSchema } from "../../src/image/params.ts";

const VIDEO_FRAME_LIMITS = [
    ["google/gemini-omni-1.2-flash", 2],
    ["google/gemini-omni-1.2-flash:openrouter", 2],
    ["google/veo-3.1-fast", 2],
    ["google/veo-3.1-fast:replicate", 2],
    ["bytedance/seedance-1-pro-fast", 1],
    ["bytedance/seedance-1-pro-fast:replicate", 1],
    ["bytedance/seedance-2.0", 2],
    ["bytedance/seedance-2.0-mini", 2],
    ["bytedance/seedance-2.0-fast", 2],
    ["alibaba/wan-2.6", 1],
    ["alibaba/wan-2.6:replicate", 1],
    ["alibaba/wan-2.6:fal", 1],
    ["alibaba/wan-3.0", 2],
    ["alibaba/wan-3.0:fal", 2],
    ["alibaba/wan-2.2-fast", 2],
    ["alibaba/wan-2.2-fast:replicate", 2],
    ["alibaba/wan-2.7", 2],
    ["alibaba/happywan", 2],
    ["alibaba/happywan-prime", 2],
    ["alibaba/happywan-prime:replicate", 2],
    ["alibaba/happywan:replicate", 2],
    ["x-ai/grok-imagine-video", 1],
    ["x-ai/grok-imagine-video:fal", 1],
    ["x-ai/grok-imagine-video-1.5", 1],
    ["x-ai/grok-imagine-video-1.5:fal", 1],
    ["x-ai/grok-imagine-video-1.5-lite", 1],
    ["x-ai/grok-imagine-video-1.5-lite:openrouter", 1],
    ["bytedance/seedance-2.5", 2],
    ["bytedance/seedance-2.5-flash", 2],
    ["bytedance/seedance-2.5-flash:openrouter", 2],
    ["bytedance/seedance-2.6", 2],
    ["bytedance/seedance-2.6:openrouter", 2],
    ["bytedance/seedance-2.6-flash", 2],
    ["bytedance/seedance-2.6-flash:openrouter", 2],
    ["alibaba/happyhorse-1.1", 1],
    ["kwaivgi/kling-v3.0-std", 2],
    ["kwaivgi/kling-v3.0-pro", 2],
    ["kwaivgi/kling-v3.0-pro:fal", 2],
    ["kwaivgi/kling-v4.0-flash", 1],
    ["lightricks/ltx-2.5-fast", 2],
    ["lightricks/ltx-2.5-fast:fal", 2],
    ["lightricks/ltx-2.5-pro", 2],
    ["lightricks/ltx-2.5-pro:azure", 2],
    ["black-forest-labs/flux-3-max", 2],
    ["black-forest-labs/flux-3.1-video", 1],
    ["black-forest-labs/flux-3.1-video:openrouter", 1],
    ["heygen/heygen-avatar-6", 1],
    ["heygen/heygen-avatar-6:openrouter", 1],
    ["heygen/heygen-avatar-6-turbo", 1],
    ["heygen/heygen-avatar-6-turbo:openrouter", 1],
    ["heygen/heygen-video-1", 1],
    ["heygen/heygen-video-1:openrouter", 1],
    ["meta/muse-video-2", 1],
    ["meta/muse-video-2:vercel", 1],
    ["minimax/minimax-h3", 0],
    ["minimax/minimax-h3-max", 2],
    ["minimax/minimax-h3-max-turbo", 2],
    ["prunaai/p-video", 1],
    ["prunaai/p-video:replicate", 1],
    ["prunaai/p-video-2-pro-replace", 0],
    ["prunaai/p-video-edit", 0],
    ["prunaai/p-video-2-pro-lipsync", 0],
    ["elevenlabs/eleven-lipsync-v1", 0],
    ["prunaai/p-video-upscale", 0],
    ["mirelo/sfx-2.0", 0],
] as const satisfies readonly (readonly [ImageModelName, number])[];

describe("video frame capabilities", () => {
    it.each([
        ["bytedance/seedance-2.0", 3],
        ["bytedance/seedance-2.5", 10],
        ["alibaba/wan-3.0", 5],
        ["minimax/minimax-h3-max", 3],
    ] as const)("limits %s to %i reference audio clips", (model, limit) => {
        const clips = Array.from(
            { length: limit },
            (_, i) => `https://example.com/${i}.mp3`,
        );
        const params = {
            model,
            reference_images: ["https://example.com/photo.jpg"],
        };
        expect(
            ImageParamsSchema.parse({ ...params, reference_audios: clips })
                .reference_audios,
        ).toEqual(clips);
        const result = ImageParamsSchema.safeParse({
            ...params,
            reference_audios: [...clips, "https://example.com/extra.mp3"],
        });
        expect(result.error?.issues[0]?.path).toEqual(["reference_audios"]);
    });

    it.each([
        ["bytedance/seedance-2.0", "reference_images", 9],
        ["bytedance/seedance-2.0", "reference_videos", 3],
        ["bytedance/seedance-2.5", "reference_images", 30],
        ["bytedance/seedance-2.5", "reference_videos", 10],
    ] as const)(
        "limits %s %s to %i independently of frames",
        (model, field, limit) => {
            const urls = Array.from(
                { length: limit },
                (_, i) => `https://example.com/${i}`,
            );
            const params = { model, aspectRatio: "adaptive" };
            expect(
                ImageParamsSchema.parse({ ...params, [field]: urls })[field],
            ).toEqual(urls);
            const result = ImageParamsSchema.safeParse({
                ...params,
                [field]: [...urls, "https://example.com/extra"],
            });
            expect(result.error?.issues[0]?.path).toEqual([field]);
        },
    );

    it.each([
        "bytedance/seedance-2.0",
        "bytedance/seedance-2.5",
        "bytedance/seedance-2.5-flash",
        "bytedance/seedance-2.6",
        "black-forest-labs/flux-3.1-video",
        "alibaba/wan-2.7",
        "alibaba/wan-3.0",
        "alibaba/happywan",
        "alibaba/happywan-prime",
        "minimax/minimax-h3-max",
    ])("checks %s frames against each supported reference type", (model) => {
        for (const field of [
            "reference_images",
            "reference_videos",
            "reference_audios",
        ]) {
            if (model === "alibaba/wan-2.7" && field === "reference_audios")
                continue;
            const params = {
                model,
                [field]: ["https://example.com/reference"],
            };
            expect(ImageParamsSchema.safeParse(params).success, field).toBe(
                true,
            );
            const result = ImageParamsSchema.safeParse({
                ...params,
                image: ["https://example.com/frame.png"],
            });
            if (
                model === "bytedance/seedance-2.0" &&
                field !== "reference_images"
            ) {
                expect(result.success, field).toBe(true);
            } else {
                expect(result.error?.issues, field).toContainEqual(
                    expect.objectContaining({
                        path: ["image"],
                        message: expect.stringContaining(field),
                    }),
                );
            }
        }
    });

    it("keeps permissive routes open to ratios beyond the advertised fixed shapes", () => {
        for (const model of getVideoModelIds()) {
            const service: ModelDefinition =
                IMAGE_SERVICES[model as ImageModelName];
            if (!service.selectableAspectRatios) continue;
            expect(service.aspectRatios, model).toBeUndefined();
            for (const aspectRatio of ASPECT_RATIOS) {
                const result = ImageParamsSchema.safeParse({
                    model,
                    aspectRatio,
                    ...(model.startsWith("heygen/heygen-avatar-6") && {
                        image: ["https://example.com/face.png"],
                        reference_audios: ["https://example.com/voice.mp3"],
                    }),
                });
                expect(result.success, `${model} ${aspectRatio}`).toBe(
                    aspectRatio !== "2:1",
                );
            }
        }
    });

    it("accepts 2:1 only for FLUX 3.1 Video", () => {
        const parse = (model: string) =>
            ImageParamsSchema.safeParse({ model, aspectRatio: "2:1" });
        expect(parse("black-forest-labs/flux-3.1-video").success).toBe(true);
        expect(parse("black-forest-labs/flux-3-max").success).toBe(false);
    });

    it.each([
        "kwaivgi/kling-v3.0-std",
        "kwaivgi/kling-v3.0-pro",
        "kwaivgi/kling-v3.0-pro:fal",
        "kwaivgi/kling-v4.0-flash",
    ])("%s keeps accepting ignored ratios with a start frame", (model) => {
        for (const aspectRatio of ASPECT_RATIOS) {
            const result = ImageParamsSchema.safeParse({
                model,
                image: ["https://example.com/start.png"],
                aspectRatio,
            });
            expect(result.success, aspectRatio).toBe(aspectRatio !== "2:1");
        }
    });

    // The ratios accepted without a start frame before the registry held these lists.
    const WIDESCREEN = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"];
    const RECRAFT = ["1:1", "4:3", "3:4", "16:9", "9:16", "adaptive"];
    it.each([
        ["kwaivgi/kling-v3.0-std", ["16:9", "9:16", "1:1"]],
        ["kwaivgi/kling-v3.0-pro", ["16:9", "9:16", "1:1"]],
        ["kwaivgi/kling-v4.0-flash", WIDESCREEN],
        ["prunaai/p-video-2-pro-replace", []],
        ["prunaai/p-video-edit", []],
        ["prunaai/p-video-2-pro-lipsync", []],
        ["elevenlabs/eleven-lipsync-v1", []],
        ["prunaai/p-video-upscale", []],
        ["minimax/minimax-h3", ["16:9"]],
        ["minimax/minimax-h3-max", WIDESCREEN],
        ["minimax/minimax-h3-max-turbo", WIDESCREEN],
        ["google/gemini-omni-1.2-flash", ["16:9", "9:16"]],
        ["black-forest-labs/flux-3-max", WIDESCREEN],
        [
            "black-forest-labs/flux-3.1-video",
            ["21:9", "2:1", "16:9", "4:3", "1:1", "3:4", "9:16", "9:21"],
        ],
        ["lightricks/ltx-2.5-pro", ["16:9", "9:16"]],
        ["lightricks/ltx-2.5-fast", ["16:9", "9:16"]],
        [
            "bytedance/seedream-4.5",
            ["1:1", "4:3", "3:4", "16:9", "9:16", "21:9", "adaptive"],
        ],
        ["recraft/recraft-v4.1-flash", RECRAFT],
        ["recraft/recraft-v4.1-pro-vector", RECRAFT],
        ["bytedance/seedance-2.0", ASPECT_RATIOS.filter((r) => r !== "2:1")],
    ])("%s accepts only %j", (model, accepted) => {
        for (const aspectRatio of ASPECT_RATIOS) {
            expect(
                ImageParamsSchema.safeParse({ model, aspectRatio }).success,
                aspectRatio,
            ).toBe(accepted.includes(aspectRatio));
        }
    });

    it.each([
        ["hotshotco/hotshot-xl", 512],
        ["inferenceport-ai/lightning-image-turbo", 1024],
    ] as const)("%s accepts only %ipx squares", (model, side) => {
        const accepts = (width?: number, height?: number) =>
            ImageParamsSchema.safeParse({ model, width, height }).success;
        expect(accepts()).toBe(true);
        expect(accepts(side)).toBe(true);
        expect(accepts(undefined, side)).toBe(true);
        expect(accepts(side, side)).toBe(true);
        expect(accepts(side + 1)).toBe(false);
        expect(accepts(undefined, side * 2)).toBe(false);
        expect(accepts(side, 16)).toBe(false);
    });

    it("caps FLUX 3.1 Video at eight references in total", () => {
        const urls = (n: number) =>
            Array.from({ length: n }, (_, i) => `https://example.com/${i}`);
        const parse = (audios: number) =>
            ImageParamsSchema.safeParse({
                model: "black-forest-labs/flux-3.1-video",
                reference_images: urls(5),
                reference_audios: urls(audios),
            });
        expect(parse(3).success).toBe(true);
        expect(parse(4).error?.issues.map((issue) => issue.message)).toContain(
            "FLUX 3.1 Video accepts at most 8 reference images, videos and audio clips in total.",
        );
    });

    it.each([
        ["bytedance/seedance-1-pro-fast", 1],
        ["google/veo-3.1-fast", 2],
        ["bytedance/seedance-2.0", 2],
        ["bytedance/seedance-2.5", 2],
        ["bytedance/seedance-2.6", 2],
    ] as const)(
        "accepts one image per supported frame on %s",
        (model, count) => {
            const image = Array.from(
                { length: count },
                (_, i) => `https://example.com/${i}.png`,
            );
            expect(ImageParamsSchema.parse({ model, image }).image).toEqual(
                image,
            );
            const extra = ImageParamsSchema.safeParse({
                model,
                image: [...image, "https://example.com/extra.png"],
            });
            expect(extra.error?.issues[0]?.path).toEqual(["image"]);
        },
    );

    it("keeps Pruna replacement photos distinct from video frames", () => {
        const model = "prunaai/p-video-2-pro-replace";
        const photos = [
            "https://example.com/a.png",
            "https://example.com/b.png",
        ];
        for (const field of ["image", "reference_images"]) {
            expect(
                ImageParamsSchema.safeParse({ model, [field]: photos }).success,
            ).toBe(true);
            expect(
                ImageParamsSchema.safeParse({
                    model,
                    [field]: [...photos, ...photos],
                }).error?.issues[0]?.path,
            ).toEqual([field]);
        }
    });

    it("keeps the explicit test matrix in sync with every deployed video model", () => {
        expect(getVideoModelIds().sort()).toEqual(
            VIDEO_FRAME_LIMITS.map(([model]) => model).sort(),
        );

        for (const [model, maxFrames] of VIDEO_FRAME_LIMITS) {
            const definition = IMAGE_SERVICES[model] as ModelDefinition;
            const capabilities = definition.videoCapabilities ?? [];

            if (!capabilities.includes("reference_images")) {
                expect(definition.maxReferenceImages, model).toBeUndefined();
            }
            expect(capabilities.includes("start_frame"), model).toBe(
                maxFrames >= 1,
            );
            expect(capabilities.includes("end_frame"), model).toBe(
                maxFrames >= 2,
            );
        }
    });
});
