import { DEFAULT_IMAGE_MODEL } from "@shared/registry/image.ts";
import { VIDEO_TASK_TYPES } from "@shared/registry/registry.ts";
import { SafeSchema } from "@shared/schemas/safety.ts";
import { z } from "zod";
import { BooleanQueryParamSchema } from "./text.ts";

const QUALITIES = ["low", "medium", "high", "hd", "auto"] as const;
// Maximum seed value - use INT32_MAX for compatibility with strict providers like Vertex AI
const MAX_SEED_VALUE = 2147483647; // INT32_MAX (2^31 - 1)

export const IMAGE_DIMENSIONS_HEADER = "X-Image-Dimensions";
export const FLUX_SIZE_DESCRIPTION =
    "`black-forest-labs/flux.1-schnell` (`flux`) accepts 64–8192 px per side on its primary backend. It scales oversized requests down proportionally to the backend cap (810,000 or 1,048,576 pixels), then snaps to a size within the cap with sides divisible by 8 and a pixel count divisible by 65,536. Aspect ratios within 5% of the target are treated as equally close. Among equally close ratios it chooses the smallest size at or above the target pixel count, or the largest below it if none fits. The `X-Image-Dimensions` response header reports the produced size when available.";

const imageSizeConstraints = `For images, model-specific constraints apply. ${FLUX_SIZE_DESCRIPTION} \`flux-2-pro\`, \`flux-2-flex\`, and the \`microsoft/mai-image-*\` models require multiples of 16 (MAI also needs at least 768 px per side and at most 2,359,296 total pixels). \`tongyi-mai/z-image-turbo\` and \`black-forest-labs/flux.2-klein-4b\` need at least 256 px per side and at most 2,359,296 total pixels. \`openmoss/moss-image\` needs at least 256 px per side (rounded to multiples of 16) and at most 2,097,152 total pixels. \`black-forest-labs/flux.1.1-pro\` requires 256–1440 px per side in multiples of 32 and at most 1.6 megapixels. For video models, used for aspect ratio; use \`resolution\` to select a resolution tier.`;

const modelSchema = (defaultModel: string) =>
    z
        .preprocess(
            (val) => (val === "" ? undefined : val),
            z.string().trim().min(1).optional().default(defaultModel),
        )
        .meta({
            description:
                "Model to use. See /image/models for the current canonical IDs and aliases. A comma-separated list of up to four models of the same category is tried in order; each is charged at its own price, and only the model that answers is charged.",
        });

export const GenerateImageRequestQueryParamsSchema = z.object({
    // Image model params
    model: modelSchema(DEFAULT_IMAGE_MODEL),
    width: z.coerce
        .number()
        .int()
        .positive()
        .optional()
        .default(1024)
        .meta({
            description: `Width in pixels. ${imageSizeConstraints}`,
        }),
    height: z.coerce
        .number()
        .int()
        .positive()
        .optional()
        .default(1024)
        .meta({
            description: `Height in pixels. ${imageSizeConstraints}`,
        }),
    seed: z.coerce
        .number()
        .int()
        .min(-1)
        .max(MAX_SEED_VALUE)
        .optional()
        .default(0)
        .meta({
            description:
                "Seed for reproducible results. Identical requests return the cached result; -1 maps to a fixed seed, not a random one, so pass a new seed for a new result. Supported by: black-forest-labs/flux.1-schnell, black-forest-labs/flux.1.1-pro, tongyi-mai/z-image-turbo, openmoss/moss-image, black-forest-labs/flux.2-klein-4b, bytedance/seedance-2.0, google/veo-3.1-fast, google/gemini-omni-1.2-flash. Other models ignore this parameter.",
        }),
    safe: SafeSchema,
    quality: z
        .enum(QUALITIES as unknown as [string, ...string[]])
        .optional()
        .default("medium")
        .meta({
            description:
                "Image quality level. Supported by GPT Image models and `grok-imagine-image-2.0`. For `prunaai/p-video-edit`, `high` or `hd` selects full quality; other values use the cheaper draft quality.",
        }),
    image: z
        .string()
        .transform((value: string) => {
            if (!value) return undefined;
            // Support both pipe (|) and comma (,) separators. Prefer pipe if
            // present; otherwise split only on commas that start a new URL, so
            // commas inside a URL (e.g. Cloudinary transforms) are kept. Trim
            // each entry: a space after the separator is the natural way to
            // write a list.
            const urls = value.includes("|")
                ? value.split("|")
                : value.split(/,(?=\s*https?:\/\/)/);
            return urls.map((url) => url.trim()).filter(Boolean);
        })
        .optional()
        .refine(
            (urls) =>
                !urls || urls.every((url) => !url || /^https?:\/\//i.test(url)),
            {
                message:
                    "Invalid image URL. Put image= param last in your URL, or URL-encode it.",
            },
        )
        .meta({
            description:
                "Reference image URL(s) for image editing or video generation. Separate multiple URLs with `|` or `,`. **Image models:** Used for editing or style reference. **Video models:** `image[0]` is the starting frame; `image[1]` is the optional ending frame. Check `start_frame` and `end_frame` in `video_capabilities` on `/video/models`. Each accepts one image.",
        }),
    reference_images: z
        .string()
        .transform((value) =>
            value
                .split("|")
                .map((url) => url.trim())
                .filter(Boolean),
        )
        .optional()
        .meta({
            description:
                "Video models only: public HTTP(S) image URLs for visual guidance, separate from first/last-frame controls. Separate multiple URLs with `|`; commas inside URLs are preserved. See `video_capabilities`, `max_reference_images` and `frame_conflicts` on `/video/models`.",
        }),
    reference_videos: z
        .string()
        .transform((value) =>
            value
                .split("|")
                .map((url) => url.trim())
                .filter(Boolean),
        )
        .optional()
        .meta({
            description:
                "Video models only: public HTTP(S) video URLs for motion or style guidance. For Seedance motion transfer, send one continuous shot without scene cuts and start the prompt with the motion instruction, naming the clip `@Video1` (2.5) or `[Video1]` (2.0), for example `Transfer the exact movement and timing from @Video1: ...`. For `prunaai/p-video-upscale`, supply one source video. The returned resolution sets the billed rate, including if the source is larger than the requested resolution. For `elevenlabs/eleven-lipsync-v1`, the source video must show a speaking face. A processed video is charged even if no face is found. Separate multiple URLs with `|`; commas inside URLs are preserved. See `video_capabilities`, `max_reference_videos` and `frame_conflicts` on `/video/models`.",
        }),
    reference_audios: z
        .string()
        .transform((value) =>
            value
                .split("|")
                .map((url) => url.trim())
                .filter(Boolean),
        )
        .optional()
        .meta({
            description:
                "Video models only: public HTTP(S) audio URLs for audio-driven generation. For `prunaai/p-video-2-pro-lipsync`, supply one source video and one replacement audio URL on `/video/lip-sync`. The output follows the shorter input up to 60 seconds. Omit duration, resolution, and aspect ratio. For `elevenlabs/eleven-lipsync-v1`, supply one source video of up to 60 seconds and 1080p; the audio URL is optional, must not be longer than the video, and replaces its soundtrack. Separate multiple URLs with `|`; commas inside URLs are preserved. See `video_capabilities`, `max_reference_audios` and `frame_conflicts` on `/video/models`.",
        }),
    transparent: BooleanQueryParamSchema.optional().default(false).meta({
        description:
            "Generate an image with a transparent background. Unsupported models return 400.",
    }),

    output_format: z.enum(["png", "webp", "gif"]).optional().meta({
        description:
            "Animated GIF generation is supported by GPT Image 2.6 Flare and Sunburst. WebP is supported by Flare.",
    }),
    frame_count: z.coerce.number().int().min(2).max(16).optional().meta({
        description: "Required for GIF output; 2 to 16 frames.",
    }),
    frame_duration_ms: z.coerce
        .number()
        .int()
        .min(20)
        .max(2000)
        .optional()
        .meta({
            description:
                "Required for GIF output; 20 to 2000 ms per frame, with a 10-second total duration limit.",
        }),
    background: z.enum(["auto", "opaque", "transparent"]).optional().meta({
        description:
            "`transparent` is the same as `transparent=true`; GIF cannot have a transparent background. `auto` and `opaque` apply to GPT Image.",
    }),

    // Video-specific params
    resolution: z
        .enum(["1k", "2k", "360p", "480p", "720p", "768p", "1080p", "4k"])
        .optional()
        .meta({
            description:
                "Output resolution for image and video models that advertise `resolutions` in `/models`. The first advertised resolution is the default; requested tiers bill at their listed rate.",
        }),
    duration: z.coerce.number().int().min(1).max(120).optional().meta({
        description:
            "Video duration in seconds. Only applies to video models. Community models may omit this if the provider reports generated seconds; billing prefers reported duration and otherwise uses this value. `google/gemini-omni-1.2-flash`: 3-15s, or 3-10s with a start and end frame. `veo`: 4, 6, or 8s. `seedance-pro`: 2-10s. `seedance-2.0`: 4-15s. With `reference_videos` and an adaptive aspect ratio, omit `duration` to let Replicate choose the length. Each reported output second is billed at the video-input rate. Mini: 4-10s; Fast: 4-5s. `seedance-2.5`: exactly 4s; with `reference_videos` (edit, extension or motion transfer) and `aspectRatio` unset or `adaptive`, omit `duration` or pass 4; the model picks the output length (up to 30s), and each output second is billed at the video-input rate. `minimax-h3`: exactly 5s. `minimax/minimax-h3-max` and `minimax/minimax-h3-max-turbo`: 5, 10, or 15s. `wan`: 5, 10, or 15s. `wan-3.0`: 2-15s. `black-forest-labs/flux-3-max` and `black-forest-labs/flux-3.1-video`: 5-20s. `meta/muse-video-2`: 4-30s. `seedance-2.6` and `bytedance/seedance-2.6-flash`: 4-30s; with `reference_videos` and no `duration`, the model chooses the length. `mirelo/sfx-2.0`: 1-120s of the source video, 120 by default.",
    }),
    aspectRatio: z.string().optional().meta({
        description:
            "Aspect ratio. For `bytedance/seedream-5.0-flash`, overrides width/height; `adaptive` lets the provider choose. For video models, if not set, determined by explicit width/height; `veo`, `google/gemini-omni-1.2-flash`, `seedance-2.5`, `minimax/minimax-h3-max`, and `minimax/minimax-h3-max-turbo` otherwise default to `16:9`. With `reference_videos`, `seedance-2.0` defaults to `adaptive` when `aspectRatio`, `width`, `height`, and `duration` are all omitted. With `reference_videos`, `seedance-2.5` defaults to `adaptive` to edit or extend the video, and the model picks the length (see `duration`). Most video models support `16:9` or `9:16`; `minimax-h3` supports only `16:9`, while `minimax/minimax-h3-max` and `minimax/minimax-h3-max-turbo` also support `21:9`, `4:3`, `1:1`, and `3:4`. `black-forest-labs/flux-3-max` supports `21:9`, `16:9`, `4:3`, `1:1`, `3:4`, and `9:16`; `meta/muse-video-2`, `seedance-2.6`, and `bytedance/seedance-2.6-flash` support the same ratios (`adaptive` lets the Seedance models follow their reference video); `black-forest-labs/flux-3.1-video` also supports `2:1` and `9:21`. `kwaivgi/kling-v4.0-flash` supports the same ratios for text-to-video. Image-to-video follows the aspect ratio of the start frame.",
    }),
    task_type: z.enum(VIDEO_TASK_TYPES).optional().meta({
        description:
            "How to use the reference media. Each model lists the values it accepts in `video_tasks` on `/video/models`; other values and models are rejected. `auto` (default) lets the model decide. `reference` makes a new clip guided by the media and needs at least one `reference_images`, `reference_videos` or `reference_audios` URL. `edit` changes the first reference video and follows its motion; the model description says how long the output is. `extend` continues the first reference video. Some models read `duration` as the length of the new part, others as the total length; the model description says which, and whether extend returns the whole clip or only the new part. Input video seconds are billed where the provider bills them.",
    }),
    audio: BooleanQueryParamSchema.optional().meta({
        description:
            "Generate audio for the video. Only applies to video models. `veo` generates and bills audio only when set to `true`. `seedance-2.0`, `seedance-2.0-mini`, `seedance-2.0-fast`, `seedance-2.5`, `seedance-2.6`, `bytedance/seedance-2.6-flash`, and `wan-3.0` generate audio unless set to `false`. `black-forest-labs/flux-3-max` generates audio unless set to `false`. `wan2.6`, `wan-2.7`, `grok-imagine-video-1.5`, `google/gemini-omni-1.2-flash`, `minimax-h3`, `minimax/minimax-h3-max`, `minimax/minimax-h3-max-turbo`, `kwaivgi/kling-v4.0-flash`, `black-forest-labs/flux-3.1-video`, and `meta/muse-video-2` always generate audio regardless of this flag.",
    }),
});

export const GenerateVideoRequestQueryParamsSchema =
    GenerateImageRequestQueryParamsSchema.extend({
        model: modelSchema("google/veo-3.1-fast"),
    });
