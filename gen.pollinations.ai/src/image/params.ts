import {
    HOTSHOT_XL_MODEL,
    IMAGE_SERVICES,
    type ImageModelName,
} from "@shared/registry/image.ts";
import { mediaInputs } from "@shared/registry/media-inputs.ts";
import {
    ASPECT_RATIOS,
    durationError,
    type ModelDefinition,
    type PricingInput,
    VIDEO_TASK_TYPES,
} from "@shared/registry/registry.ts";
import { validateUserMediaUrl } from "@shared/user-media-url.ts";
import { z } from "zod";
import { normalizeSeed, parseBooleanLike, SENTINEL_SEED } from "@/util.ts";
import { DATA_URI_PATTERN } from "../userImage.ts";
import { getDefaultSideLength } from "./models.js";

const allowedModels = Object.keys(IMAGE_SERVICES) as [
    ImageModelName,
    ...ImageModelName[],
];
const validQualities = ["low", "medium", "high", "hd", "auto"] as const;
// Maximum seed value - use INT32_MAX for compatibility with strict providers like Vertex AI
const MAX_SEED = 2147483647; // INT32_MAX (2^31 - 1)

// Same tokens as the text route (1/yes/on); unrecognized values stay false.
const sanitizedBoolean = z
    .union([z.string(), z.boolean()])
    .transform((value) => parseBooleanLike(value) ?? false);

const sanitizedSeed = z.preprocess((v) => {
    const seed = String(v);
    const parsedSeed = Number.parseInt(seed, 10);
    const parsed = Number.isInteger(parsedSeed) ? parsedSeed : SENTINEL_SEED;
    return normalizeSeed(parsed);
}, z.int().min(0).max(MAX_SEED).catch(SENTINEL_SEED));

// Images need at least 16 px per side (gpt-image clamps up from 16); smaller
// values used to reach providers and leak their validation errors. Video
// models read width and height only as an aspect ratio, so 16x9 stays valid.
const MIN_IMAGE_SIDE = 16;

const sanitizedSideLength = z.preprocess((v) => {
    const parsed = Number.parseInt(v as string, 10);
    return Number.isInteger(parsed) ? parsed : undefined;
}, z.int().positive().optional());

const parseReferenceUrls = (value: unknown): string[] => {
    const values = Array.isArray(value)
        ? value
        : typeof value === "string"
          ? value.split("|")
          : [];
    return values
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter(Boolean);
};

const referenceUrl = z.string().superRefine((value, ctx) => {
    if (!validateUserMediaUrl(value).ok) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
                "Reference media must use public HTTP(S) URLs without credentials or literal IP hosts.",
        });
    }
});

const referenceUrls = z.preprocess(parseReferenceUrls, z.array(referenceUrl));

function isValidImageInput(value: string): boolean {
    if (DATA_URI_PATTERN.test(value)) return true;
    return validateUserMediaUrl(value).ok;
}

export const CommunityReferenceParamsSchema = z.object({
    reference_images: referenceUrls.optional(),
    reference_videos: referenceUrls.optional(),
    reference_audios: referenceUrls.optional(),
});

function adjustImageSizeForModel(
    model: ImageModelName,
    width?: number,
    height?: number,
): { width: number; height: number } {
    const defaultSideLength = getDefaultSideLength(model);

    // Use provided dimensions or default - no scaling/limiting
    const sanitizedWidth =
        width !== undefined && Number.isInteger(width)
            ? width
            : defaultSideLength;
    const sanitizedHeight =
        height !== undefined && Number.isInteger(height)
            ? height
            : defaultSideLength;

    return { width: sanitizedWidth, height: sanitizedHeight };
}

export const ImageParamsSchema = z
    .object({
        width: sanitizedSideLength,
        height: sanitizedSideLength,
        seed: sanitizedSeed,
        model: z.enum(allowedModels),
        safe: sanitizedBoolean.catch(false),
        quality: z.string().catch("medium"),
        // GPT Image 2.6 output controls.
        output_format: z.enum(["png", "webp", "gif"]).optional(),
        frame_count: z.coerce.number().int().min(2).max(16).optional(),
        frame_duration_ms: z.coerce.number().int().min(20).max(2000).optional(),
        background: z.enum(["auto", "opaque", "transparent"]).optional(),
        image: z
            .union([z.array(z.string()), z.string(), z.null(), z.undefined()])
            .transform((value?: string[] | string | null) => {
                if (!value) return [];
                // Already an array (from POST JSON body)
                if (Array.isArray(value)) return value;
                // Keep commas inside URLs, matching the public query schema.
                const urls = value.includes("|")
                    ? value.split("|")
                    : value.split(/,(?=\s*https?:\/\/)/);
                return urls.map((url) => url.trim()).filter(Boolean);
            })
            .catch([]),
        reference_images: referenceUrls.optional(),
        reference_videos: referenceUrls.optional(),
        reference_audios: referenceUrls.optional(),
        transparent: sanitizedBoolean.catch(false),
        reasoning: z
            .union([z.string(), z.boolean()])
            .transform((v) => {
                if (v === true || v === "true") return "pro";
                if (v === false || v === "false") return "balanced";
                const mode = String(v).toLowerCase();
                if (["fast", "balanced", "pro"].includes(mode)) return mode;
                return "balanced";
            })
            .catch("balanced"),
        guidance_scale: z.coerce.number().optional().catch(undefined),
        // Shared public bound; individual providers can narrow it further below.
        duration: z.coerce.number().int().min(1).max(120).optional(),
        fps: z.coerce.number().optional(),
        resolution: z
            .enum(["1k", "2k", "360p", "480p", "720p", "768p", "1080p", "4k"])
            .optional(),
        aspectRatio: z.enum(ASPECT_RATIOS).optional(),
        task_type: z.enum(VIDEO_TASK_TYPES).optional(),
        // Unset when omitted, so each model applies its own audio default.
        audio: sanitizedBoolean.optional().catch(undefined),
    })
    .superRefine((data, ctx) => {
        for (const entry of data.image) {
            if (!isValidImageInput(entry)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["image"],
                    message:
                        "Image inputs must use public HTTP(S) URLs without credentials or literal IP hosts (or base64 data URIs).",
                });
                break;
            }
        }
        if (data.model === HOTSHOT_XL_MODEL) {
            if (data.output_format !== undefined) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["output_format"],
                    message:
                        "Hotshot-XL always returns a GIF. Omit output_format.",
                });
            }
        }
        const isFlare =
            data.model === "openai/gpt-image-2.6-flare" ||
            data.model === "openai/gpt-image-2.6-flare:fal";
        const isSunburst =
            data.model === "openai/gpt-image-2.6-sunburst" ||
            data.model === "openai/gpt-image-2.6-sunburst:fal";
        if (data.output_format === "webp" && !isFlare) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["output_format"],
                message:
                    "WebP output is supported only by GPT Image 2.6 Flare.",
            });
        }
        if (data.output_format === "gif") {
            if (!isFlare && !isSunburst) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["output_format"],
                    message:
                        "GIF output is supported only by GPT Image 2.6 Flare and Sunburst.",
                });
            }
            if (
                data.frame_count === undefined ||
                data.frame_duration_ms === undefined
            ) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["frame_count"],
                    message:
                        "GIF output requires frame_count and frame_duration_ms.",
                });
            } else if (data.frame_count * data.frame_duration_ms > 10000) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["frame_duration_ms"],
                    message: "GIF total duration must not exceed 10000 ms.",
                });
            }
            if (data.image.length > 0) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["image"],
                    message:
                        "GIF output is currently supported for image generation only.",
                });
            }
            if (data.transparent || data.background === "transparent") {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["background"],
                    message:
                        "GIF output does not support transparent backgrounds.",
                });
            }
        } else if (
            data.frame_count !== undefined ||
            data.frame_duration_ms !== undefined
        ) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["output_format"],
                message:
                    "frame_count and frame_duration_ms require output_format=gif.",
            });
        }
        if (data.resolution) {
            const supported = (IMAGE_SERVICES[data.model] as ModelDefinition)
                .resolutions;
            if (!supported?.includes(data.resolution)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["resolution"],
                    message: supported
                        ? `Resolution "${data.resolution}" is not supported by ${data.model}. Supported: ${supported.join(", ")}.`
                        : `${data.model} does not accept a resolution parameter.`,
                });
            }
        }
        const definition = IMAGE_SERVICES[data.model] as ModelDefinition;
        // A side the caller omits takes that size's value.
        if (
            definition.sizes &&
            !definition.sizes.some((size) => {
                const [width, height] = size.split("x").map(Number);
                return (
                    (data.width ?? width) === width &&
                    (data.height ?? height) === height
                );
            })
        ) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `${definition.title} only supports ${definition.sizes.join(" or ")} output.`,
            });
        }
        // Models without a list accept every ratio except 2:1.
        // Kling ignores aspectRatio when the start frame determines the shape.
        const followsStartFrame =
            data.image.length > 0 && data.model.startsWith("kwaivgi/kling-");
        const ratios = followsStartFrame ? undefined : definition.aspectRatios;
        if (
            data.aspectRatio !== undefined &&
            (ratios
                ? !ratios.includes(data.aspectRatio)
                : data.aspectRatio === "2:1")
        ) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["aspectRatio"],
                message: ratios?.length
                    ? `${data.model} supports aspectRatio ${ratios.join(", ")}.`
                    : `${data.model} does not support aspectRatio ${data.aspectRatio}.`,
            });
        }
        if (definition.category !== "video") {
            for (const side of ["width", "height"] as const) {
                const value = data[side];
                if (value !== undefined && value < MIN_IMAGE_SIDE) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        path: [side],
                        message: `Images need at least ${MIN_IMAGE_SIDE} px per side.`,
                    });
                }
            }
        }
        const capabilities = definition.videoCapabilities;
        if (capabilities?.includes("start_frame")) {
            if (
                data.image.length > 2 ||
                (data.image.length > 1 && !capabilities.includes("end_frame"))
            ) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["image"],
                    message: capabilities.includes("end_frame")
                        ? `${data.model} accepts one start frame and one end frame.`
                        : `${data.model} accepts only a start frame.`,
                });
            }
        } else if (
            definition.maxReferenceImages !== undefined &&
            data.image.length > definition.maxReferenceImages
        ) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["image"],
                message: `${data.model} supports at most ${definition.maxReferenceImages} reference image${definition.maxReferenceImages === 1 ? "" : "s"}.`,
            });
        }
        const references = [
            ["reference_images", definition.maxReferenceImages, "image"],
            ["reference_videos", definition.maxReferenceVideos, "video"],
            ["reference_audios", definition.maxReferenceAudios, "audio clip"],
        ] as const;
        let referenceCount = 0;
        for (const [field, limit, label] of references) {
            const count = data[field]?.length ?? 0;
            if (!count) continue;
            referenceCount += count;
            if (!capabilities?.includes(field)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: [field],
                    message: `${data.model} does not support ${field}.`,
                });
            } else if (limit !== undefined && count > limit) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: [field],
                    message: `${data.model} supports at most ${limit} reference ${label}${limit === 1 ? "" : "s"}.`,
                });
            }
            if (
                data.image.length &&
                (definition.frameConflicts === "all" ||
                    (definition.frameConflicts === "images" &&
                        field === "reference_images"))
            ) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["image"],
                    message: `${data.model} cannot combine image frames with ${field}.`,
                });
            }
        }
        if (
            data.model === "black-forest-labs/flux-3.1-video" &&
            referenceCount > 8
        ) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["reference_images"],
                message:
                    "FLUX 3.1 Video accepts at most 8 reference images, videos and audio clips in total.",
            });
        }
        const framePairLimit = mediaInputs(data.model)?.maxFramePairSeconds;
        if (
            framePairLimit !== undefined &&
            data.image.length > 1 &&
            (data.duration ?? 0) > framePairLimit
        ) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["duration"],
                message: `${data.model} accepts at most ${framePairLimit} seconds with a start and end frame.`,
            });
        }
        if (
            data.model === "heygen/heygen-avatar-6" ||
            data.model === "heygen/heygen-avatar-6:openrouter" ||
            data.model === "heygen/heygen-avatar-6-turbo" ||
            data.model === "heygen/heygen-avatar-6-turbo:openrouter"
        ) {
            const photos =
                data.image.length + (data.reference_images?.length ?? 0);
            const videos = data.reference_videos?.length ?? 0;
            if (
                photos > 1 ||
                videos > 1 ||
                photos + videos === 0 ||
                (data.reference_audios?.length ?? 0) !== 1
            ) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message:
                        "Avatar 6 requires exactly one speech audio reference and a photo or reference video (at most one of each).",
                });
            }
            if (data.duration !== undefined) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["duration"],
                    message:
                        "Avatar 6 duration is determined by the supplied audio.",
                });
            }
        }
        if (data.task_type) {
            const task = data.task_type;
            let issue: string | undefined;
            if (!definition.videoTasks?.includes(task)) {
                issue = `${data.model} does not support task_type=${task}.`;
            } else if (task === "reference" && !referenceCount) {
                issue =
                    "task_type=reference needs reference_images, reference_videos or reference_audios.";
            } else if (
                (task === "edit" || task === "extend") &&
                !data.reference_videos?.length
            ) {
                issue = `task_type=${task} needs the source video as the first reference_videos URL.`;
            } else if (
                task === "extend" &&
                (data.reference_images?.length || data.reference_audios?.length)
            ) {
                issue = "task_type=extend accepts only reference_videos.";
            }
            if (issue) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["task_type"],
                    message: issue,
                });
            }
        }
        const durationIssue =
            data.duration === undefined
                ? undefined
                : durationError(data.model, definition, data.duration);
        if (durationIssue) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["duration"],
                message: durationIssue,
            });
        }
        if (data.model === "minimax/minimax-h3") {
            if (data.fps !== undefined && data.fps !== 24) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["fps"],
                    message: "minimax-h3 outputs 24 FPS.",
                });
            }
        }
        if (
            data.model === "minimax/minimax-h3-max" ||
            data.model === "minimax/minimax-h3-max-turbo"
        ) {
            if (data.fps !== undefined && data.fps !== 24) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["fps"],
                    message: `${data.model} outputs video at 24 FPS.`,
                });
            }
        }
        if (data.model.startsWith("google/gemini-omni-")) {
            if (data.fps !== undefined && data.fps !== 24) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["fps"],
                    message: `${data.model} outputs video at 24 FPS.`,
                });
            }
        }
        if (
            data.model === "x-ai/grok-imagine-image-2.0" &&
            !["low", "medium"].includes(data.quality)
        ) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["quality"],
                message:
                    "grok-imagine-image-2.0 supports low or medium quality.",
            });
        }
    })
    .transform((data) => {
        // Capture whether the caller actually specified dimensions BEFORE we
        // fill in model defaults. Models like seedream-4 can route to a
        // pixel-precise "custom" upstream path when this is true, instead of
        // approximating to a preset aspect ratio.
        const dimensionsExplicit =
            data.width !== undefined || data.height !== undefined;
        const { width, height } = adjustImageSizeForModel(
            data.model,
            data.width,
            data.height,
        );
        const quality = validQualities.includes(
            data.quality as (typeof validQualities)[number],
        )
            ? (data.quality as (typeof validQualities)[number])
            : "medium";

        // OpenAI clients ask for transparency with `background`; the
        // support check and PNG preservation read `transparent`.
        const transparent =
            data.transparent || data.background === "transparent";

        return {
            ...data,
            quality,
            width,
            height,
            dimensionsExplicit,
            transparent,
        };
    });

export type ImageParams = z.infer<typeof ImageParamsSchema>;

export type MediaQuoteParams = Omit<
    Partial<Omit<ImageParams, "model">>,
    "resolution"
> & {
    resolution?: string;
};

/** Request facts that select a model's rate sheet. Billing and price quotes share them. */
export function pricingInputFromParams(params: MediaQuoteParams): PricingInput {
    const width = params.width ?? 0;
    const height = params.height ?? 0;
    return {
        resolution: params.resolution,
        quality: params.quality,
        hasImage: (params.image?.length ?? 0) > 0,
        hasReferenceVideo: (params.reference_videos?.length ?? 0) > 0,
        hasReferences: [
            params.reference_images,
            params.reference_videos,
            params.reference_audios,
        ].some((list) => (list?.length ?? 0) > 0),
        maxImageDimension: Math.max(width, height),
        megapixels: (width * height) / 1_000_000,
    };
}
