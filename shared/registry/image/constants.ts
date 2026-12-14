import { defineCostVariants, matchResolution } from "../cost-variants";
import type { BillingRules, ModelDefinition } from "../registry";

export const FLUX31_HALF_PRICE_END = Date.parse("2026-12-17T00:00:00Z");

export function flux31OpenRouterCost(listPrice: number) {
    return {
        get completionImageTokens() {
            return (
                listPrice *
                (Date.now() < FLUX31_HALF_PRICE_END ? 0.5 : 1) *
                1.055
            );
        },
    };
}

export const DEFAULT_IMAGE_MODEL = "tongyi-mai/z-image-turbo" as const;

export const HOTSHOT_XL_MODEL = "hotshotco/hotshot-xl" as const;

export const HOTSHOT_XL_SIDE_LENGTH = 512;

export const HOTSHOT_XL_GPU_SECOND_COST = 0.000975;

export const FLUX3_LAUNCH_DISCOUNT_END = Date.parse("2026-10-08T15:00:00Z");

export const GEMINI_OMNI_ASPECT_RATIOS = ["16:9", "9:16"] as const;

export const LTX_ASPECT_RATIOS = ["16:9", "9:16"] as const;

export const MINIMAX_H3_MAX_ASPECT_RATIOS = [
    "21:9",
    "16:9",
    "4:3",
    "1:1",
    "3:4",
    "9:16",
] as const;

export const FLUX31_VIDEO_ASPECT_RATIOS = [
    "21:9",
    "2:1",
    "16:9",
    "4:3",
    "1:1",
    "3:4",
    "9:16",
    "9:21",
] as const;

export const KLING_ASPECT_RATIOS = ["16:9", "9:16", "1:1"] as const;

export const KLING_FLASH_ASPECT_RATIOS = [
    ...KLING_ASPECT_RATIOS,
    "4:3",
    "3:4",
    "21:9",
] as const;

export const RECRAFT_FAL_ASPECT_RATIOS = [
    "1:1",
    "4:3",
    "3:4",
    "16:9",
    "9:16",
    "adaptive",
] as const;

export const GPT_IMAGE_26_GIF: NonNullable<
    ModelDefinition["outputFormats"]
>[string] = {
    mode: "selectable",
    input_modalities: ["text"],
    frame_defaults: { frame_count: 8, frame_duration_ms: 120 },
};

export const GPT_IMAGE_26_BILLING: BillingRules = {
    adjustments: [
        {
            id: "fal.gpt_image_2_6.provider_units.v1",
            description: "Fallback provider charge instead of token billing",
            kind: "image",
            unit: "provider unit",
            unitCost: 1,
            publicPricing: {
                label: "Fallback provider cost",
                quantity: 1,
                unit: "USD",
            },
            countUnits: (_output, input) => input?.providerBilling?.units ?? 0,
            resolveUnitCost: (_output, _model, input) =>
                input?.providerBilling?.unitCost ?? 1,
        },
    ],
};

export const MINIMAX_H3_IMAGE = {
    provider: "fal",
    publisher: "MiniMax",
    category: "image",
    addedDate: new Date("2026-11-18").getTime(),
    priceMultiplier: 1,
    paidOnly: true,
    // Resolution changes the token count. Each route keeps its own base rates.
    ...defineCostVariants(
        { "2k": {}, "4k": {} },
        matchResolution("2k", "4k"),
        {
            "2k": {
                label: "2K",
                description: "2K output at the base token rates.",
            },
            "4k": {
                label: "4K",
                description: "4K output at the base token rates.",
            },
        },
        "1K",
        [
            {
                key: "resolution",
                label: "Resolution",
                values: { "": "1K", "2k": "2K", "4k": "4K" },
            },
        ],
    ),
    // Both adapters report the base USD charge before gateway fees.
    billing: {
        resolveTotalCost: (_output, input) => input?.providerBilling?.units,
    },
    resolutions: ["1k", "2k", "4k"],
    inputModalities: ["text", "image"],
    outputModalities: ["image"],
    maxReferenceImages: 16,
} as const satisfies Partial<ModelDefinition>;

export function heygenAvatar6(title: string, baseRate: number, rate2k: number) {
    return {
        aliases: [],
        provider: "fal",
        publisher: "HeyGen",
        category: "video",
        addedDate: new Date("2026-11-20").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: { completionVideoSeconds: baseRate },
        ...defineCostVariants(
            { "2k": { completionVideoSeconds: rate2k } },
            matchResolution("2k"),
            { "2k": { label: "2K", description: "Applies at 2K resolution." } },
            "1080p",
            [
                {
                    key: "resolution",
                    label: "Resolution",
                    values: { "": "1080p", "2k": "2K" },
                },
            ],
        ),
        resolutions: ["1080p", "2k"],
        title,
        description:
            "Animate a photo or an illustrated character reference video with a speech audio track.",
        inputModalities: ["text", "image", "video", "audio"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "start_frame",
            "reference_images",
            "reference_videos",
            "reference_audios",
            "audio_output",
        ],
        frameConflicts: "images",
        selectableAspectRatios: [],
        maxReferenceImages: 1,
        maxReferenceVideos: 1,
        // params.ts requires exactly one audio clip plus a photo or video.
        maxReferenceAudios: 1,
        audioInputConstraints: { requires_reference_visual: true },
    } as const satisfies ModelDefinition;
}
