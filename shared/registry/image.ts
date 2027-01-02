import { defineCostVariants, matchResolution } from "./cost-variants";
import {
    fluxKleinHold,
    geminiImageHold,
    geminiOmniHold,
    gptImageHold,
    happyWanHold,
    heygenAvatarHold,
    klingFlashHold,
    maiImageHold,
    megapixelHold,
    minimaxH3ImageHold,
    minimaxH3MaxHold,
    qwenImageHold,
    receiptHold,
    seedanceTokenHold,
    unitsHold,
    wan27Hold,
} from "./hold-usage";
import { IMAGE_FALLBACKS } from "./image-fallbacks";
import { mergeFallbacks } from "./merge-fallbacks";
import {
    flux31ImageCost,
    flux31VideoCost,
    GEMINI_OMNI_VIDEO_TOKENS_PER_SECOND,
    perMillion,
} from "./price-helpers";
import type { BillingRules, ModelDefinition } from "./registry";

const MUSE_VIDEO_PROMO_START = Date.parse("2026-12-16T00:00:00Z");
const MUSE_VIDEO_PROMO_END = Date.parse("2027-01-01T00:00:00Z");
const museVideoRate = () => {
    const now = Date.now();
    return now >= MUSE_VIDEO_PROMO_START && now < MUSE_VIDEO_PROMO_END
        ? 0.04
        : 0.08;
};

export const DEFAULT_IMAGE_MODEL = "tongyi-mai/z-image-turbo" as const;
export const HOTSHOT_XL_MODEL = "hotshotco/hotshot-xl" as const;
export const HOTSHOT_XL_SIDE_LENGTH = 512;
// https://replicate.com/pricing (shared Nvidia L40S)
export const HOTSHOT_XL_GPU_SECOND_COST = 0.000975;

// The same shapes can be strict (aspectRatios) or selectable without
// restricting requests (selectableAspectRatios). Keep adapter snapping order intact.
const VIDEO_ORIENTATIONS = ["16:9", "9:16"] as const;
const VIDEO_BASIC = [...VIDEO_ORIENTATIONS, "1:1"] as const;
const VIDEO_STANDARD = [...VIDEO_BASIC, "4:3", "3:4"] as const;
const VIDEO_ULTRAWIDE = [...VIDEO_STANDARD, "21:9"] as const;
export const LTX_ASPECT_RATIOS = VIDEO_ORIENTATIONS;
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
// Text-to-video's aspect_ratio enum; image-to-video has no such field and
// instead follows the supplied start image.
export const KLING_ASPECT_RATIOS = VIDEO_BASIC;
export const KLING_FLASH_ASPECT_RATIOS = VIDEO_ULTRAWIDE;

// The fal adapter maps each ratio to a fal size preset; adaptive snaps width/height.
const RECRAFT_FAL_ASPECT_RATIOS = [
    "1:1",
    "4:3",
    "3:4",
    "16:9",
    "9:16",
    "adaptive",
] as const;

// GPT Image 2.6 returns a short GIF for text-only prompts with output_format=gif.
const GPT_IMAGE_26_GIF: NonNullable<ModelDefinition["outputFormats"]>[string] =
    {
        mode: "selectable",
        input_modalities: ["text"],
        frame_defaults: { frame_count: 8, frame_duration_ms: 120 },
    };

// The fal fallback reports its complete USD charge, without token counts.
const GPT_IMAGE_26_BILLING: BillingRules = {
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

export type ImageModelName = keyof typeof IMAGE_SERVICES;

const MINIMAX_H3_IMAGE = {
    holdUsage: minimaxH3ImageHold,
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

function heygenAvatar6(title: string, baseRate: number, rate2k: number) {
    return {
        aliases: [],
        billedSecondsFollowSpeech: true,
        holdUsage: heygenAvatarHold,
        provider: "fal",
        publisher: "HeyGen",
        category: "video",
        selectableAspectRatios: [],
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
        maxReferenceImages: 1,
        maxReferenceVideos: 1,
        // params.ts requires exactly one audio clip plus a photo or video.
        maxReferenceAudios: 1,
        audioInputConstraints: { requires_reference_visual: true },
    } as const satisfies ModelDefinition;
}

const IMAGE_BASE_SERVICES = {
    [HOTSHOT_XL_MODEL]: {
        // GPU seconds; the 99th percentile is 12.6.
        holdUsage: receiptHold(13, HOTSHOT_XL_GPU_SECOND_COST),
        aliases: [],
        provider: "replicate",
        publisher: "Hotshot",
        category: "image",
        addedDate: new Date("2026-11-19").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        flatRate: false,
        cost: {},
        billing: {
            adjustments: [
                {
                    id: "replicate.hotshot_xl.gpu_seconds.v1",
                    description: "Replicate GPU processing time",
                    kind: "image",
                    unit: "GPU second",
                    unitCost: HOTSHOT_XL_GPU_SECOND_COST,
                    publicPricing: {
                        label: "GPU processing time",
                        quantity: 1,
                        unit: "GPU second",
                    },
                    countUnits: (_output, input) =>
                        input?.providerBilling?.units ?? 0,
                },
            ],
        },
        outputFormats: { gif: { mode: "native", input_modalities: ["text"] } },
        sizes: [`${HOTSHOT_XL_SIDE_LENGTH}x${HOTSHOT_XL_SIDE_LENGTH}`],
        title: "Hotshot-XL",
        description:
            "Generate a short 512×512 animated GIF from a text prompt.",
        inputModalities: ["text"],
        outputModalities: ["image"],
    },
    "stability-ai/stable-diffusion-3.5-large": {
        aliases: ["sd3.5-large"],
        provider: "aws",
        publisher: "Stability AI",
        category: "image",
        addedDate: new Date("2026-11-19").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: { completionImageTokens: 0.08 },
        title: "Stable Diffusion 3.5 Large",
        description:
            "Create an image from a description, or give an existing picture a new style.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 1,
    },
    "stability-ai/stable-image-core": {
        aliases: ["stable-image-core"],
        provider: "aws",
        publisher: "Stability AI",
        category: "image",
        addedDate: new Date("2026-11-19").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: { completionImageTokens: 0.04 },
        title: "Stable Image Core",
        description:
            "Turn a description into an image of about two megapixels.",
        inputModalities: ["text"],
        outputModalities: ["image"],
        maxReferenceImages: 0,
    },
    "krea/krea-2-medium": {
        aliases: ["krea-2", "krea"],
        provider: "fal",
        publisher: "Krea",
        category: "image",
        addedDate: new Date("2026-08-01").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            completionImageTokens: 0.03, // flat per text-to-image output
        },
        title: "Krea 2 Medium",
        description:
            "Create illustrations in a style you describe, with clear lettering for titles and posters.",
        inputModalities: ["text"],
        outputModalities: ["image"],
    },
    "lykon/dreamshaper-8-lcm": {
        // Classic API (image.pollinations.ai) only: it calls this model as
        // "sana". Reserved for its key's account so other callers cannot skip
        // the Classic per-IP free limit and fill the same GPU pool.
        aliases: ["sana", "dreamshaper"],
        hidden: true,
        // polli@pollinations.ai, which owns the Classic API's key
        ownerUserId: "LJVtOPiUl0C4uRku8kL8prpp95m8jLnt",
        provider: "vast",
        publisher: "Lykon",
        category: "image",
        addedDate: new Date("2026-07-30").getTime(),
        priceMultiplier: 1,
        paidOnly: false,
        perUserRpm: 300,
        cost: {
            completionImageTokens: 0.0001, // per image
        },
        title: "DreamShaper 8 LCM",
        description:
            "Sketch out a visual idea quickly before spending time on finer details.",
        inputModalities: ["text"],
        outputModalities: ["image"],
    },
    "black-forest-labs/flux.1-kontext-pro": {
        aliases: ["kontext"],
        provider: "azure",
        publisher: "Black Forest Labs",
        category: "image",
        addedDate: new Date("2025-10-07").getTime(),
        priceMultiplier: 0.75,
        paidOnly: false,
        cost: {
            completionImageTokens: 0.04, // per image
        },
        title: "FLUX.1 Kontext Pro",
        description:
            "Edit a picture in plain language to replace an object, change its style, or refine a detail.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 1, // Azure FLUX.1 Kontext edit route forwards one input image.
    },
    "black-forest-labs/flux.1.1-pro": {
        aliases: [],
        provider: "azure",
        publisher: "Black Forest Labs",
        category: "image",
        addedDate: new Date("2026-09-23").getTime(),
        priceMultiplier: 0.75,
        paidOnly: false,
        cost: {
            completionImageTokens: 0.04, // Azure Global Standard, $40/1K images in East US and Sweden Central.
        },
        title: "FLUX 1.1 Pro",
        description:
            "Generate images at the dimensions you choose. Reuse a seed to repeat a result.",
        inputModalities: ["text"],
        outputModalities: ["image"],
    },
    "black-forest-labs/flux.2-pro": {
        holdUsage: megapixelHold(2),
        aliases: ["flux-2-pro"],
        provider: "azure",
        publisher: "Black Forest Labs",
        category: "image",
        addedDate: new Date("2026-08-31").getTime(),
        priceMultiplier: 0.75,
        paidOnly: true,
        // Azure Global Standard pricing, verified 2026-08-31. Azure rounds
        // input and output megapixels up to whole billable units.
        cost: {
            promptImageTokens: 0.015,
            completionImageTokens: 0.015,
        },
        priceUnits: {
            promptImageTokens: { unit: "megapixel" },
            completionImageTokens: { unit: "megapixel" },
        },
        billing: {
            adjustments: [
                {
                    id: "azure.flux_2_pro.initial_output_megapixel.v1",
                    description: "FLUX.2 Pro initial output megapixel premium",
                    kind: "image",
                    unit: "generation",
                    unitCost: 0.015,
                    publicPricing: {
                        label: "Initial output megapixel premium",
                        quantity: 1,
                        unit: "generation",
                    },
                    countUnits: () => 1,
                },
            ],
        },
        title: "FLUX.2 Pro",
        description:
            "Build a detailed image from a description and up to eight reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 8, // Azure FLUX.2 Pro route limit.
    },
    "black-forest-labs/flux-3-image": {
        aliases: [],
        provider: "vercel",
        publisher: "Black Forest Labs",
        category: "image",
        addedDate: new Date("2026-10-02").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // BFL list rates. Charges follow the gateway receipt.
        cost: { completionImageTokens: 0.048 },
        ...defineCostVariants(
            { "2k": { completionImageTokens: 0.1 } },
            matchResolution("2k"),
            {
                "2k": {
                    label: "2K",
                    description:
                        "Applies when the requested image resolution is 2K.",
                },
            },
            "1K",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "1K",
                        "2k": "2K",
                    },
                },
            ],
        ),
        resolutions: ["1k", "2k"],
        title: "FLUX.3 Image",
        description:
            "Create or edit a 1K or 2K image using up to ten reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 10,
    },
    "black-forest-labs/flux-3-1-image": {
        aliases: [],
        provider: "vercel",
        publisher: "Black Forest Labs",
        category: "image",
        addedDate: new Date("2026-12-03").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // BFL Fast rates. Charges follow the gateway receipt.
        cost: flux31ImageCost(0.015),
        ...defineCostVariants(
            {
                "2k": flux31ImageCost(0.04),
                "4k": flux31ImageCost(0.11),
            },
            matchResolution("2k", "4k"),
            {
                "2k": {
                    label: "2K",
                    description:
                        "Applies when the requested image resolution is 2K.",
                },
                "4k": {
                    label: "4K",
                    description:
                        "Applies when the requested image resolution is 4K.",
                },
            },
            "1K",
            [
                {
                    key: "resolution",
                    label: "Resolution",
                    values: {
                        "": "1K",
                        "2k": "2K",
                        "4k": "4K",
                    },
                },
            ],
        ),
        resolutions: ["1k", "2k", "4k"],
        title: "FLUX.3.1 Image",
        description:
            "Create or edit a 1K, 2K, or 4K image using up to ten reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 10,
    },
    "black-forest-labs/flux-3-image-klein": {
        holdUsage: fluxKleinHold,
        aliases: [],
        provider: "fal",
        publisher: "Black Forest Labs",
        category: "image",
        addedDate: new Date("2026-10-15").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // fal pricing (2026-10-18): $0.009 per billed unit. fal bills BFL's
        // per-image tiers in these units (1K = 1, 4K = 4), so price = fal's
        // charge. Usage counts millionths of a unit.
        cost: {
            completionImageTokens: perMillion(0.009),
        },
        priceUnits: {
            completionImageTokens: { unit: "megapixel", quantity: 1_000_000 },
        },
        title: "FLUX.3 Image Klein",
        description:
            "Create an image up to 4K or guide an edit with up to ten reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 10,
    },
    "black-forest-labs/flux.2-flex": {
        holdUsage: megapixelHold(2),
        aliases: ["flux-2-flex"],
        provider: "azure",
        publisher: "Black Forest Labs",
        category: "image",
        addedDate: new Date("2026-08-31").getTime(),
        priceMultiplier: 0.75,
        // Azure 25 RPM covers more than twice the observed 10 RPM peak.
        paidOnly: false,
        // Azure Global Standard pricing, verified 2026-08-31. Azure rounds
        // input and output megapixels up to whole billable units.
        cost: {
            promptImageTokens: 0.05,
            completionImageTokens: 0.05,
        },
        priceUnits: {
            promptImageTokens: { unit: "megapixel" },
            completionImageTokens: { unit: "megapixel" },
        },
        title: "FLUX.2 Flex",
        description:
            "Create designs with readable lettering, or adjust how closely an edit follows your instructions.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 10,
    },
    "black-forest-labs/flux.2-max": {
        holdUsage: megapixelHold(4),
        aliases: [],
        provider: "replicate",
        publisher: "Black Forest Labs",
        category: "image",
        addedDate: new Date("2026-09-13").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // Replicate pricing, verified 2026-09-13: $0.04/run execution fee
        // plus $0.03 per input and per output megapixel.
        cost: {
            promptImageTokens: 0.03,
            completionImageTokens: 0.03,
        },
        priceUnits: {
            promptImageTokens: { unit: "megapixel" },
            completionImageTokens: { unit: "megapixel" },
        },
        billing: {
            adjustments: [
                {
                    id: "replicate.flux_2_max.run.v1",
                    description: "Replicate FLUX.2 Max execution fee",
                    kind: "image",
                    unit: "generation",
                    unitCost: 0.04,
                    publicPricing: {
                        label: "Execution fee",
                        quantity: 1,
                        unit: "generation",
                    },
                    countUnits: () => 1,
                },
            ],
        },
        title: "FLUX.2 Max",
        description:
            "Combine details from several reference pictures while keeping subjects consistent in the finished image.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 8, // Replicate and OpenRouter both cap the API at 8 reference images.
    },
    "microsoft/mai-image-2.6-flash": {
        holdUsage: maiImageHold,
        aliases: ["microsoft/mai-image-2.5-flash"],
        provider: "azure",
        publisher: "Microsoft",
        category: "image",
        addedDate: new Date("2026-09-22").getTime(),
        // Provider retires this route on 2027-05-01.
        paidOnly: false,
        priceMultiplier: 0.75,
        perUserRpm: 12,
        // Azure Global Standard meters, verified 2026-09-22 in both regions.
        cost: {
            promptTextTokens: perMillion(1.75),
            promptImageTokens: perMillion(2.5),
            completionImageTokens: perMillion(19),
        },
        title: "MAI Image 2.6 Flash",
        description:
            "Create or edit realistic pictures with readable text, such as a label on a product.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 5, // Azure MAI edits accept 1 to 5 `image` parts.
    },
    "microsoft/mai-image-2.6": {
        holdUsage: maiImageHold,
        aliases: [],
        provider: "azure",
        publisher: "Microsoft",
        category: "image",
        addedDate: new Date("2026-09-23").getTime(),
        // Provider retires this route on 2027-05-01.
        paidOnly: false,
        priceMultiplier: 0.75,
        perUserRpm: 12,
        // Azure Global Standard meters, verified 2026-09-23.
        cost: {
            promptTextTokens: perMillion(5),
            promptImageTokens: perMillion(8),
            completionImageTokens: perMillion(38),
        },
        title: "MAI Image 2.6",
        description:
            "Build a realistic scene from detailed instructions and up to five reference images.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 5, // Azure MAI edits accept 1 to 5 `image` parts.
    },
    "microsoft/mai-image-2.7": {
        holdUsage: maiImageHold,
        aliases: [],
        provider: "azure",
        publisher: "Microsoft",
        category: "image",
        addedDate: new Date("2026-11-17").getTime(),
        // Provider retires this route on 2027-02-17.
        paidOnly: false,
        priceMultiplier: 0.75,
        perUserRpm: 12,
        // Azure rates as listed by the Azure provider on OpenRouter and Vercel, checked 2026-11-17.
        cost: {
            promptTextTokens: perMillion(5),
            promptImageTokens: perMillion(8),
            completionImageTokens: perMillion(34),
        },
        title: "MAI Image 2.7",
        description:
            "Describe precise changes to an image and guide the edit with up to five reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 5, // Azure MAI edits accept 1 to 5 `image` parts.
    },
    "microsoft/mai-image-2.7-flash": {
        holdUsage: maiImageHold,
        aliases: [],
        provider: "azure",
        publisher: "Microsoft",
        category: "image",
        addedDate: new Date("2026-11-17").getTime(),
        // Provider retires this route on 2027-02-17.
        paidOnly: false,
        priceMultiplier: 0.75,
        perUserRpm: 12,
        // Azure rates as listed by the Azure provider on OpenRouter and Vercel, checked 2026-11-17.
        cost: {
            promptTextTokens: perMillion(1.75),
            promptImageTokens: perMillion(2.5),
            completionImageTokens: perMillion(10),
        },
        title: "MAI Image 2.7 Flash",
        description:
            "Quickly try changes to an image using a description and up to five reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 5, // Azure MAI edits accept 1 to 5 `image` parts.
    },
    "google/gemini-2.5-flash-image": {
        holdUsage: geminiImageHold([1_290, 1_290, 1_290], 30),
        aliases: ["nanobanana"],
        provider: "google",
        publisher: "Google",
        category: "image",
        addedDate: new Date("2025-10-07").getTime(),
        // Vertex AI model page.
        // Provider retires this route on 2027-03-15.
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Gemini 2.5 Flash Image via Vertex AI
            promptTextTokens: perMillion(0.3), // per 1M tokens
            promptImageTokens: perMillion(0.3), // per 1M tokens
            completionTextTokens: perMillion(2.5), // text output tokens
            completionImageTokens: perMillion(30), // per 1M tokens, 1290 tokens/image
        },
        title: "Nano Banana",
        description:
            "Create an image or quickly revise one by describing what to change.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 3, // Pollinations cap for Gemini 2.5 Flash Image route.
    },
    "google/gemini-3.1-flash-image": {
        holdUsage: geminiImageHold([1_120, 1_680, 2_520], 0),
        aliases: ["nanobanana2", "nanobanana-2"],
        provider: "google",
        publisher: "Google",
        category: "image",
        addedDate: new Date("2026-02-27").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Gemini 3.1 Flash Image via Vertex AI
            promptCachedTokens: perMillion(0.05),
            promptTextTokens: perMillion(0.5), // per 1M tokens
            promptImageTokens: perMillion(0.5), // per 1M tokens
            completionTextTokens: perMillion(3), // text/reasoning output tokens
            completionImageTokens: perMillion(60), // per 1M tokens, 2520 tokens/image
        },
        title: "Nano Banana 2",
        description:
            "Create or edit images with sharp details and legible lettering.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 14, // Pollinations cap for Gemini 3.1 Flash Image route.
    },
    "google/gemini-3.1-flash-lite-image": {
        holdUsage: geminiImageHold([1_120, 1_120, 1_120], 0),
        aliases: ["nanobanana2lite", "nanobanana-lite", "nanobanana-2-lite"],
        provider: "google",
        publisher: "Google",
        category: "image",
        addedDate: new Date("2026-06-30").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Gemini 3.1 Flash-Lite Image (GA) via Vertex AI — half of nanobanana-2
            promptCachedTokens: perMillion(0.025),
            promptTextTokens: perMillion(0.25), // per 1M tokens
            promptImageTokens: perMillion(0.25), // per 1M tokens
            completionTextTokens: perMillion(1.5), // text/reasoning output tokens
            completionImageTokens: perMillion(30), // per 1M tokens, 1120 tokens/1K image = $0.0336
        },
        title: "Nano Banana 2 Lite",
        description:
            "Quickly draft an image or try several small edits to a picture.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 14, // Pollinations cap for Gemini 3.1 Flash-Lite Image route.
    },
    "google/gemini-nano-banana-3": {
        holdUsage: geminiImageHold([1_120, 1_680, 3_780], 4_000),
        aliases: [],
        provider: "google",
        publisher: "Google",
        category: "image",
        addedDate: new Date("2026-12-08").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Gemini API standard SKUs, Cloud Billing service AEFD-7695-64FA.
            promptTextTokens: perMillion(1.5),
            promptImageTokens: perMillion(1.5),
            promptCachedTokens: perMillion(0.15),
            completionTextTokens: perMillion(7.5),
            completionImageTokens: perMillion(30),
        },
        title: "Nano Banana 3",
        description: "Generate and edit images at up to 4K resolution",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 14, // Gemini Nano Banana family provider limit.
        supportsTransparency: true,
    },
    "google/gemini-nano-banana-2.1": {
        holdUsage: geminiImageHold([1_120, 1_680, 1_680], 1_900),
        aliases: [],
        provider: "google",
        publisher: "Google",
        category: "image",
        addedDate: new Date("2026-10-06").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Vertex global standard pricing; cached input includes images.
            promptTextTokens: perMillion(1.5),
            promptImageTokens: perMillion(1.5),
            promptCachedTokens: perMillion(0.15),
            completionTextTokens: perMillion(7.5),
            completionImageTokens: perMillion(30),
        },
        title: "Nano Banana 2.1",
        description:
            "Create or edit an image up to 2K using a description and reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 14, // Gemini Nano Banana 2.1 provider limit.
    },
    "google/gemini-3-pro-image": {
        holdUsage: geminiImageHold([1_120, 1_120, 2_000], 470),
        aliases: ["nanobanana-pro"],
        provider: "google",
        publisher: "Google",
        category: "image",
        addedDate: new Date("2025-12-01").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Gemini 3 Pro Image via Vertex AI
            // 1K/2K image: 1120 tokens = $0.134/image ($120/M tokens)
            // 4K image: 2000 tokens = $0.24/image
            promptTextTokens: perMillion(2), // per 1M tokens
            promptImageTokens: perMillion(2), // per 1M tokens
            promptCachedTokens: perMillion(0.2),
            completionTextTokens: perMillion(12), // text/reasoning output tokens
            completionImageTokens: perMillion(120), // per 1M tokens, 1120 tokens per 1K image
        },
        title: "Nano Banana Pro",
        description: "Turn a complex brief into a detailed image up to 4K.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 14, // Gemini 3 Pro Image provider limit.
    },
    "bytedance/seedream-5.0-lite": {
        aliases: ["seedream5"],
        provider: "replicate",
        publisher: "ByteDance",
        category: "image",
        addedDate: new Date("2026-02-27").getTime(),
        priceMultiplier: 1,
        perUserRpm: 60,
        paidOnly: true,
        cost: {
            completionImageTokens: 0.035, // per image
        },
        title: "Seedream 5.0 Lite",
        description:
            "Create or edit 2K and 3K images with built-in visual reasoning for detailed instructions and reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 14, // Pollinations route cap from Replicate schema.
    },
    "bytedance-seed/seedream-5-5": {
        aliases: ["seedream-5.5", "bytedance/seedream-5.5"],
        provider: "vercel",
        publisher: "ByteDance",
        category: "image",
        addedDate: new Date("2026-11-17").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        billing: {
            resolveTotalCost: (_output, input) => input?.providerBilling?.units,
        },
        cost: {
            promptImageTokens: 0.008,
            completionImageTokens: 0.02,
        },
        ...defineCostVariants(
            {
                "2k": {
                    promptImageTokens: 0.008,
                    completionImageTokens: 0.035,
                },
            },
            matchResolution("2k"),
            {
                "2k": {
                    label: "2K",
                    description: "High-resolution output.",
                },
            },
            "1K",
            [
                {
                    key: "resolution",
                    label: "Resolution",
                    values: { "": "1K", "2k": "2K" },
                },
            ],
        ),
        resolutions: ["1k", "2k"],
        title: "Seedream 5.5",
        description:
            "ByteDance image generation and editing with up to ten references",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 10,
    },
    "bytedance/seedream-5.0-flash": {
        aliases: [],
        provider: "openrouter",
        publisher: "ByteDance",
        category: "image",
        addedDate: new Date("2026-10-02").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            // OpenRouter Seed endpoint, verified 2026-10-05: a flat $0.018 per
            // image at both 1K and 2K, plus the 5.5% credit fee.
            completionImageTokens: 0.018 * 1.055, // per image
        },
        ...defineCostVariants(
            {
                "2k": { completionImageTokens: 0.018 * 1.055 },
            },
            matchResolution("2k"),
            {
                "2k": {
                    label: "2K",
                    description:
                        "Applies when the requested image resolution is 2K.",
                },
            },
            "1K",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "1K",
                        "2k": "2K",
                    },
                },
            ],
        ),
        resolutions: ["1k", "2k"],
        title: "Seedream 5.0 Flash",
        description:
            "Create a 1K or 2K image from a description and up to ten reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 10,
    },
    "bytedance/seedream-5.0-pro": {
        aliases: ["seedream-5-pro", "seedream-pro-5", "seedream5-pro"],
        provider: "vercel",
        publisher: "ByteDance",
        category: "image",
        addedDate: new Date("2026-07-10").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            promptImageTokens: 0.003, // per reference image, including the first
            completionImageTokens: 0.09, // per 2K image; settle from gateway receipt
        },
        title: "Seedream 5.0 Pro",
        description:
            "Combine details from up to ten reference pictures to create or edit a 2K image.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 10,
    },
    "bytedance/seedream-4.0": {
        aliases: ["seedream"],
        provider: "replicate",
        publisher: "ByteDance",
        category: "image",
        addedDate: new Date("2025-10-07").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            completionImageTokens: 0.03, // per image
        },
        title: "Seedream 4.0",
        description:
            "Turn a description into a realistic scene or use reference pictures to guide an edit.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 10, // Pollinations route cap from Replicate schema.
    },
    "bytedance/seedream-4.5": {
        aliases: ["seedream-pro"],
        provider: "vercel",
        publisher: "ByteDance",
        category: "image",
        addedDate: new Date("2025-12-04").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            completionImageTokens: 0.04, // per image
        },
        aspectRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "21:9", "adaptive"],
        title: "Seedream 4.5",
        description:
            "Create lifelike scenes and portraits with up to fourteen reference pictures to guide the details.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 14,
    },
    // Ideogram 4.0 (turbo/balanced/quality) via Replicate. These are official
    // Replicate models (is_official=true) → billed a FLAT price per output
    // image set by the publisher, NOT per-second of GPU time. The price is
    // therefore independent of the resolution preset the handler picks, and all
    // v4 presets sit in a single 3.4–4.2 MP band (no 1K/2K/4K tier split). So a
    // flat per-image cost is correct regardless of aspect ratio / resolution.
    "ideogram-ai/ideogram-v4-turbo": {
        aliases: ["ideogram-v4-turbo"],
        provider: "replicate",
        publisher: "Ideogram",
        category: "image",
        addedDate: new Date("2026-06-15").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            completionImageTokens: 0.03, // flat per image — ideogram-ai/ideogram-v4-turbo
        },
        title: "Ideogram 4.0 Turbo",
        description:
            "Quickly turn a headline or slogan into an image with crisp lettering.",
        inputModalities: ["text"],
        outputModalities: ["image"],
    },
    "ideogram-ai/ideogram-vector-1": {
        // fal bills 16 cents, sometimes up to 20.
        holdUsage: unitsHold({ completionImageTokens: 20 }),
        aliases: [],
        provider: "fal",
        publisher: "Ideogram",
        category: "image",
        addedDate: Date.parse("2026-11-19"),
        priceMultiplier: 1,
        paidOnly: true,
        cost: { completionImageTokens: 0.01 }, // fal reports integer cents as billable units.
        outputFormats: {
            svg: { mode: "native", input_modalities: ["text", "image"] },
        },
        title: "Ideogram Vector 1",
        description:
            "Create editable SVG artwork from a prompt and up to five reference images.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 5,
    },
    "ideogram-ai/ideogram-v4-balanced": {
        aliases: ["ideogram-v4-balanced"],
        provider: "replicate",
        publisher: "Ideogram",
        category: "image",
        addedDate: new Date("2026-06-15").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            completionImageTokens: 0.06, // flat per image — ideogram-ai/ideogram-v4-balanced
        },
        title: "Ideogram 4.0 Balanced",
        description:
            "Create posters and other designs that balance readable lettering with image detail.",
        inputModalities: ["text"],
        outputModalities: ["image"],
    },
    "ideogram-ai/ideogram-v4-quality": {
        aliases: ["ideogram-v4-quality"],
        provider: "replicate",
        publisher: "Ideogram",
        category: "image",
        addedDate: new Date("2026-06-15").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            completionImageTokens: 0.1, // flat per image — ideogram-ai/ideogram-v4-quality
        },
        title: "Ideogram 4.0 Quality",
        description:
            "Create detailed artwork with carefully rendered lettering for a finished design.",
        inputModalities: ["text"],
        outputModalities: ["image"],
    },
    "openai/gpt-image-1-mini": {
        holdUsage: gptImageHold(1_584, true),
        aliases: ["gpt-image", "gpt-image-1-mini", "gptimage"],
        provider: "azure",
        publisher: "OpenAI",
        category: "image",
        addedDate: new Date("2025-10-10").getTime(),
        // Provider retires this route on 2027-04-07.
        priceMultiplier: 0.75,
        // Quest overflow spills onto the cash OpenAI fallback.
        paidOnly: true,
        cost: {
            promptTextTokens: perMillion(2.0), // per 1M tokens
            promptCachedTokens: perMillion(0.2), // per 1M tokens
            promptImageTokens: perMillion(2.5), // per 1M tokens
            completionImageTokens: perMillion(8), // per 1M tokens
        },
        title: "GPT Image 1 Mini",
        description:
            "Draft images or try everyday edits, such as changing the background of a picture.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 16, // GPT Image edit endpoint accepts up to 16 input images.
        supportsTransparency: true,
    },
    "openai/gpt-image-1.5": {
        holdUsage: gptImageHold(1_584, true),
        aliases: ["gpt-image-1.5", "gpt-image-large", "gptimage-large"],
        provider: "azure",
        publisher: "OpenAI",
        category: "image",
        addedDate: new Date("2025-12-23").getTime(),
        // Provider retires this route on 2027-06-16.
        priceMultiplier: 0.75,
        // Quest overflow spills onto the cash OpenAI fallback.
        paidOnly: true,
        cost: {
            // Official pricing: https://techcommunity.microsoft.com/blog/azure-ai-foundry-blog/introducing-openai%E2%80%99s-gpt-image-1-5-in-microsoft-foundry/4478139
            promptTextTokens: perMillion(5), // per 1M tokens
            promptCachedTokens: perMillion(1.25), // per 1M tokens
            promptImageTokens: perMillion(8), // per 1M tokens
            completionTextTokens: perMillion(10), // per 1M tokens
            completionImageTokens: perMillion(32), // per 1M tokens
        },
        title: "GPT Image 1.5",
        description:
            "Create a detailed image or describe a small change to make in an existing picture.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 16, // GPT Image edit endpoint accepts up to 16 input images.
        supportsTransparency: true,
    },
    "openai/gpt-image-2": {
        holdUsage: gptImageHold(1_756),
        aliases: ["gpt-image-2"],
        provider: "azure",
        publisher: "OpenAI",
        category: "image",
        addedDate: new Date("2026-04-22").getTime(),
        // Provider retires this route on 2027-10-21.
        // Quest overflow spills onto the cash OpenAI fallback.
        paidOnly: true,
        priceMultiplier: 0.75,
        cost: {
            promptTextTokens: perMillion(5), // per 1M tokens
            promptCachedTokens: perMillion(1.25), // per 1M tokens
            promptImageTokens: perMillion(8), // per 1M tokens
            completionImageTokens: perMillion(30), // per 1M tokens
        },
        title: "GPT Image 2",
        description:
            "Turn detailed instructions into a high-resolution image or use them to edit a picture.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 16, // GPT Image edit endpoint accepts up to 16 input images.
    },
    "openai/gpt-image-2.5-flare": {
        holdUsage: gptImageHold(439),
        aliases: [],
        provider: "azure",
        publisher: "OpenAI",
        category: "image",
        addedDate: new Date("2026-09-08").getTime(),
        // Azure model catalog; the retirement schedule says 2027-09-09.
        // Provider retires this route on 2027-09-08.
        paidOnly: true,
        priceMultiplier: 0.75,
        cost: {
            // https://developers.openai.com/api/docs/models/gpt-image-2.5-flare
            promptTextTokens: perMillion(5),
            promptCachedTokens: perMillion(1.25),
            promptImageTokens: perMillion(8),
            completionImageTokens: perMillion(30),
        },
        title: "GPT Image 2.5 Flare",
        description:
            "Quickly draft images and use reference pictures to guide targeted changes.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 16,
        supportsTransparency: true,
    },
    "openai/gpt-image-2.5-sunburst": {
        holdUsage: gptImageHold(1_834),
        aliases: [],
        provider: "azure",
        publisher: "OpenAI",
        category: "image",
        addedDate: new Date("2026-09-08").getTime(),
        // Azure model catalog; the retirement schedule says 2027-09-09.
        // Provider retires this route on 2027-09-08.
        paidOnly: true,
        priceMultiplier: 0.75,
        cost: {
            // https://developers.openai.com/api/docs/models/gpt-image-2.5-sunburst
            promptTextTokens: perMillion(5),
            promptCachedTokens: perMillion(1.25),
            promptImageTokens: perMillion(8),
            completionImageTokens: perMillion(30),
        },
        title: "GPT Image 2.5 Sunburst",
        description:
            "Build a detailed scene or use a reference picture to guide a precise edit.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 16,
        supportsTransparency: true,
    },
    "openai/gpt-image-2.6-flare": {
        holdUsage: gptImageHold(1_758),
        aliases: [],
        provider: "openai",
        publisher: "OpenAI",
        category: "image",
        cacheVersion: "preserve-output-format-v1",
        addedDate: new Date("2026-11-05").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // https://developers.openai.com/api/docs/models/gpt-image-2.6-flare
            promptTextTokens: perMillion(5),
            promptCachedTokens: perMillion(1.25),
            promptImageTokens: perMillion(8),
            completionImageTokens: perMillion(30),
        },
        billing: GPT_IMAGE_26_BILLING,
        outputFormats: {
            png: { mode: "default", input_modalities: ["text", "image"] },
            webp: { mode: "selectable", input_modalities: ["text", "image"] },
            gif: GPT_IMAGE_26_GIF,
        },
        title: "GPT Image 2.6 Flare",
        description:
            "Quickly generate or edit an image while keeping details from your reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 16,
        supportsTransparency: true,
    },
    "openai/gpt-image-2.6-sunburst": {
        holdUsage: gptImageHold(2_127),
        aliases: [],
        provider: "openai",
        publisher: "OpenAI",
        category: "image",
        addedDate: new Date("2026-11-05").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // https://developers.openai.com/api/docs/models/gpt-image-2.6-sunburst
            promptTextTokens: perMillion(5),
            promptCachedTokens: perMillion(1.25),
            promptImageTokens: perMillion(8),
            completionImageTokens: perMillion(30),
        },
        billing: GPT_IMAGE_26_BILLING,
        outputFormats: {
            jpeg: { mode: "default", input_modalities: ["text", "image"] },
            gif: GPT_IMAGE_26_GIF,
        },
        title: "GPT Image 2.6 Sunburst",
        description:
            "Arrange a detailed scene and refine individual elements while preserving details from your references.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 16,
        supportsTransparency: true,
    },
    "black-forest-labs/flux.1-schnell": {
        aliases: ["flux"],
        provider: "vast",
        publisher: "Black Forest Labs",
        category: "image",
        addedDate: new Date("2025-10-07").getTime(),
        priceMultiplier: 1,
        paidOnly: false,
        perUserRpm: 60,
        cost: {
            completionImageTokens: 0.002, // per image
        },
        title: "FLUX.1 Schnell",
        description:
            "Turn text into quick image drafts to explore several ideas.",
        inputModalities: ["text"],
        outputModalities: ["image"],
    },
    "meta/muse-image-2": {
        aliases: [],
        provider: "fal",
        publisher: "Meta",
        category: "image",
        addedDate: new Date("2026-12-17").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        perUserRpm: 12,
        // fal list rate per generated image (2026-12-17). Charges use fal's
        // reported units at its live unit price.
        cost: {
            completionImageTokens: 0.01, // per image
        },
        title: "Muse Image 2",
        description:
            "Generate or edit photorealistic images and graphics with accurate text, using up to ten reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 10,
    },
    "tongyi-mai/z-image-turbo": {
        aliases: ["z-image", "z-image-turbo", "zimage"],
        provider: "vast",
        publisher: "Alibaba",
        category: "image",
        addedDate: new Date("2025-12-08").getTime(),
        priceMultiplier: 1,
        paidOnly: false,
        perUserRpm: 60,
        cost: {
            completionImageTokens: 0.004, // per image
        },
        title: "Z-Image Turbo",
        description:
            "Quickly generate a sharp image from a description using built-in upscaling.",
        inputModalities: ["text"],
        outputModalities: ["image"],
    },
    "openmoss/moss-image": {
        aliases: [],
        provider: "vast",
        publisher: "OpenMOSS",
        category: "image",
        addedDate: new Date("2026-12-10").getTime(),
        priceMultiplier: 0.5,
        paidOnly: false,
        perUserRpm: 20,
        cost: {
            completionImageTokens: 0.004, // per image
        },
        title: "MOSS Image",
        description:
            "Generate detailed native-resolution images with strong text rendering from a text prompt.",
        inputModalities: ["text"],
        outputModalities: ["image"],
    },
    "google/veo-3.1-fast": {
        aliases: [
            "veo-3.1-fast",
            "veo-720p",
            "video",
            "veo-1080p",
            "veo-3.1-fast-1080p",
            "veo-1080",
            "veo",
        ],
        provider: "google",
        publisher: "Google",
        category: "video",
        selectableAspectRatios: VIDEO_ORIENTATIONS,
        addedDate: new Date("2025-11-27").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            completionVideoSeconds: 0.08, // per sec (720p video)
            completionAudioSeconds: 0.02, // per sec when audio is enabled
        },
        ...defineCostVariants(
            {
                "1080p": {
                    completionVideoSeconds: 0.1, // per sec (1080p video)
                },
            },
            matchResolution("1080p"),
            {
                "1080p": {
                    label: "1080p",
                    description:
                        "Applies when the requested video resolution is 1080p.",
                },
            },
            "720p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "720p",
                        "1080p": "1080p",
                    },
                },
            ],
        ),
        resolutions: ["720p", "1080p"],
        // Omitted size/audio used to give portrait video with billed audio.
        cacheVersion: "2026-09-30-landscape-audio-opt-in",
        title: "Veo 3.1 Fast",
        description:
            "Create a short video from text or opening and closing images, with optional sound.",
        inputModalities: ["text", "image"],
        outputModalities: ["video"],
        videoCapabilities: ["start_frame", "end_frame", "audio_output"],
        minDuration: 4,
        maxDuration: 8,
        defaultDuration: 4,
        allowedDurations: [4, 6, 8],
    },
    "google/gemini-omni-1.2-flash": {
        maxReferenceVideoSeconds: 15,
        holdUsage: geminiOmniHold(GEMINI_OMNI_VIDEO_TOKENS_PER_SECOND),
        aliases: [],
        provider: "google",
        publisher: "Google",
        category: "video",
        addedDate: new Date("2026-11-05").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Vertex AI pricing verified 2026-11-05:
        // https://cloud.google.com/model-garden/pricing
        // Video output is priced per token: 1931, 5792, 8688 and 17376 tokens per
        // second at 360p, 720p, 1080p and 4k (with audio). Input of every
        // modality is $1.50/M; input video is up to 5792 tokens per second.
        cost: {
            promptTextTokens: perMillion(1.5),
            promptImageTokens: perMillion(1.5),
            promptVideoTokens: perMillion(1.5),
            promptAudioTokens: perMillion(1.5),
            completionTextTokens: perMillion(9),
            completionVideoTokens: perMillion(12),
        },
        resolutions: ["720p", "360p", "1080p", "4k"],
        aspectRatios: VIDEO_ORIENTATIONS,
        title: "Gemini Omni 1.2 Flash",
        description:
            "Create up to 15 seconds of video with synchronized sound at up to 4K, from text, opening and closing images, or reference images and clips; edit a clip at its own length or extend it (extend returns the clip with the new part appended).",
        inputModalities: ["text", "image", "video"],
        outputModalities: ["video"],
        videoCapabilities: [
            "start_frame",
            "end_frame",
            "audio_output",
            "reference_images",
            "reference_videos",
        ],
        maxReferenceImages: 6,
        maxReferenceVideos: 3,
        frameConflicts: "all",
        minDuration: 3,
        maxDuration: 15,
        defaultDuration: 5,
        videoTasks: ["reference", "edit", "extend"],
    },
    "bytedance/seedance-1-pro-fast": {
        aliases: ["seedance-pro"],
        provider: "fal",
        publisher: "ByteDance",
        category: "video",
        selectableAspectRatios: VIDEO_ULTRAWIDE,
        addedDate: new Date("2025-12-04").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // fal bills $1 per 1M video tokens (2026-10-24); these are the 16:9
        // per-second equivalents. Charges use fal's reported units at its
        // live endpoint price, and fal doesn't charge input images.
        cost: {
            promptImageTokens: 0,
            completionVideoSeconds: 0.021021, // per sec at 720p
        },
        ...defineCostVariants(
            {
                "480p": {
                    completionVideoSeconds: 0.0099225,
                },
                "1080p": {
                    completionVideoSeconds: 0.0486,
                },
            },
            matchResolution("480p", "1080p"),
            {
                "480p": {
                    label: "480p",
                    description:
                        "Applies when the requested video resolution is 480p.",
                },
                "1080p": {
                    label: "1080p",
                    description:
                        "Applies when the requested video resolution is 1080p.",
                },
            },
            "720p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "720p",
                        "480p": "480p",
                        "1080p": "1080p",
                    },
                },
            ],
        ),
        resolutions: ["720p", "480p", "1080p"],
        title: "Seedance 1.0 Pro Fast",
        description:
            "Animate a starting image or describe a short video up to 1080p.",
        inputModalities: ["text", "image"],
        outputModalities: ["video"],
        videoCapabilities: ["start_frame"],
        minDuration: 2,
        maxDuration: 10,
        defaultDuration: 5,
    },
    "bytedance/seedance-2.0": {
        aliases: ["seedance-2", "seedance-2.0"],
        provider: "replicate",
        publisher: "ByteDance",
        category: "video",
        selectableAspectRatios: VIDEO_ULTRAWIDE,
        addedDate: new Date("2026-05-07").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // non_video_in tier @ 720p; see Economics' replicate connector guide
        cost: {
            completionVideoSeconds: 0.18,
        },
        ...defineCostVariants(
            {
                video_in: {
                    completionVideoSeconds: 0.22,
                },
            },
            ({ input }) => (input?.hasReferenceVideo ? "video_in" : undefined),
            {
                video_in: {
                    label: "720p with reference video",
                    description:
                        "Applies when the request includes a reference video input.",
                },
            },
            "720p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "720p",
                        "video_in": "720p",
                    },
                },
                {
                    "key": "reference_video",
                    "label": "Video input",
                    "values": {
                        "": "No",
                        "video_in": "Yes",
                    },
                },
            ],
        ),
        resolutions: ["720p"],
        title: "Seedance 2.0",
        description:
            "Create 720p video with synchronized sound. With a reference video, leave the aspect ratio, dimensions and duration unset to let the model choose the length.",
        inputModalities: ["text", "image", "video", "audio"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "start_frame",
            "end_frame",
            "audio_output",
            "reference_images",
            "reference_videos",
            "reference_audios",
        ],
        frameConflicts: "images",
        maxReferenceImages: 9,
        maxReferenceVideos: 3,
        maxReferenceAudios: 3,
        // Replicate: total 15 s; needs a reference image or video.
        audioInputConstraints: {
            max_total_seconds: 15,
            requires_reference_visual: true,
        },
        minDuration: 4,
        maxDuration: 15,
        defaultDuration: 5,
        // With a reference video and no duration, Replicate picks up to 15 s.
        billedSecondsFollowReference: true,
    },
    "bytedance/seedance-2.0-mini": {
        aliases: ["seedance-2.0-mini"],
        provider: "replicate",
        publisher: "ByteDance",
        category: "video",
        selectableAspectRatios: VIDEO_ULTRAWIDE,
        addedDate: new Date("2026-08-14").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // Replicate per output second: 480p $0.04 (video_in $0.05),
        // 720p $0.09 (video_in $0.11).
        cost: {
            completionVideoSeconds: 0.09,
        },
        ...defineCostVariants(
            {
                "480p": {
                    completionVideoSeconds: 0.04,
                },
                video_in_480p: {
                    completionVideoSeconds: 0.05,
                },
                video_in_720p: {
                    completionVideoSeconds: 0.11,
                },
            },
            ({ input }) => {
                if (!input?.hasReferenceVideo) {
                    return input?.resolution === "480p" ? "480p" : undefined;
                }
                return input.resolution === "480p"
                    ? "video_in_480p"
                    : "video_in_720p";
            },
            {
                "480p": {
                    label: "480p",
                    description:
                        "Applies when the requested video resolution is 480p.",
                },
                video_in_480p: {
                    label: "480p with reference video",
                    description:
                        "Applies when the request includes a reference video input at 480p.",
                },
                video_in_720p: {
                    label: "720p with reference video",
                    description:
                        "Applies when the request includes a reference video input at 720p.",
                },
            },
            "720p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "720p",
                        "480p": "480p",
                        "video_in_480p": "480p",
                        "video_in_720p": "720p",
                    },
                },
                {
                    "key": "reference_video",
                    "label": "Video input",
                    "values": {
                        "": "No",
                        "480p": "No",
                        "video_in_480p": "Yes",
                        "video_in_720p": "Yes",
                    },
                },
            ],
        ),
        resolutions: ["720p", "480p"],
        title: "Seedance 2.0 Mini",
        description:
            "Choose opening and closing images for a clip up to ten seconds long with synchronized sound, or guide it with reference images, videos and audio.",
        inputModalities: ["text", "image", "video", "audio"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "start_frame",
            "end_frame",
            "audio_output",
            "reference_images",
            "reference_videos",
            "reference_audios",
        ],
        frameConflicts: "images",
        maxReferenceImages: 9,
        maxReferenceVideos: 3,
        maxReferenceAudios: 3,
        // Replicate: total 15 s; needs a reference image or video.
        audioInputConstraints: {
            max_total_seconds: 15,
            requires_reference_visual: true,
        },
        minDuration: 4,
        // Replicate allows 15 s; capped at the verified synchronous latency limit.
        maxDuration: 10,
        defaultDuration: 5,
        // With a reference video and no duration, Replicate picks up to 15 s,
        // Replicate's duration maximum, above this maxDuration.
        billedSecondsFollowReference: true,
        maxPickedSeconds: 15,
    },
    "bytedance/seedance-2.0-fast": {
        aliases: ["seedance-2.0-fast"],
        provider: "replicate",
        publisher: "ByteDance",
        category: "video",
        selectableAspectRatios: VIDEO_ULTRAWIDE,
        addedDate: new Date("2026-08-14").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // Replicate 480p per output second: $0.07, video_in $0.08; 720p misses
        // the latency limit.
        cost: {
            completionVideoSeconds: 0.07,
        },
        ...defineCostVariants(
            {
                video_in: {
                    completionVideoSeconds: 0.08,
                },
            },
            ({ input }) => (input?.hasReferenceVideo ? "video_in" : undefined),
            {
                video_in: {
                    label: "480p with reference video",
                    description:
                        "Applies when the request includes a reference video input.",
                },
            },
            "480p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "480p",
                        "video_in": "480p",
                    },
                },
                {
                    "key": "reference_video",
                    "label": "Video input",
                    "values": {
                        "": "No",
                        "video_in": "Yes",
                    },
                },
            ],
        ),
        resolutions: ["480p"],
        title: "Seedance 2.0 Fast",
        description:
            "Animate opening and closing images into a four- or five-second clip with synchronized sound, or guide it with reference images, videos and audio.",
        inputModalities: ["text", "image", "video", "audio"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "start_frame",
            "end_frame",
            "audio_output",
            "reference_images",
            "reference_videos",
            "reference_audios",
        ],
        frameConflicts: "images",
        maxReferenceImages: 9,
        maxReferenceVideos: 3,
        maxReferenceAudios: 3,
        // Replicate: total 15 s; needs a reference image or video.
        audioInputConstraints: {
            max_total_seconds: 15,
            requires_reference_visual: true,
        },
        minDuration: 4,
        // Replicate allows 15 s; capped at the verified synchronous latency limit.
        maxDuration: 5,
        defaultDuration: 5,
        // With a reference video and no duration, Replicate picks up to 15 s,
        // Replicate's duration maximum, above this maxDuration.
        billedSecondsFollowReference: true,
        maxPickedSeconds: 15,
    },
    "alibaba/wan-2.6": {
        aliases: ["wan2.6", "wan-i2v", "wan"],
        provider: "alibaba",
        publisher: "Alibaba",
        category: "video",
        selectableAspectRatios: VIDEO_ORIENTATIONS,
        addedDate: new Date("2026-01-21").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // Alibaba wan2.6-t2v / wan2.6-i2v, locked to 720p ($0.10/s). Native audio is bundled
        // into the per-second rate, so there is no separate audio line.
        cost: {
            completionVideoSeconds: 0.1, // per sec (720p, includes audio)
        },
        resolutions: ["720p"],
        title: "Wan 2.6",
        description:
            "Turn a description or starting image into a 720p video with sound lasting five, ten, or fifteen seconds.",
        inputModalities: ["text", "image"],
        outputModalities: ["video"],
        videoCapabilities: ["start_frame", "audio_output"],
        minDuration: 5,
        maxDuration: 15,
        defaultDuration: 5,
        allowedDurations: [5, 10, 15],
    },
    "alibaba/wan-2.2-fast": {
        aliases: ["wan2.2", "wan-2.2", "wan-fast"],
        provider: "fal",
        publisher: "Alibaba",
        category: "video",
        selectableAspectRatios: VIDEO_BASIC,
        addedDate: new Date("2026-03-23").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // Fal wan-2.2-turbo, locked to 480p. Silent, fixed ~5s clip billed
        // flat ($0.01/s x 5s = $0.05). Primary moved off Replicate, which
        // returned 4xx on ~48% of requests (31 req, 15 errors_4xx,
        // 2026-10-21 /models/status); Replicate stays as a fallback-only route.
        cost: {
            promptImageTokens: 0,
            completionVideoSeconds: 0.01, // per sec (480p, silent)
        },
        // task_type=edit runs on fal's video-to-video endpoint, $0.04/s at
        // 480p (fal counts video seconds at 16 fps). It settles on fal's
        // billable units at the live price.
        ...defineCostVariants(
            {
                video_in: {
                    promptImageTokens: 0,
                    completionVideoSeconds: 0.04,
                },
            },
            ({ input }) => (input?.hasReferenceVideo ? "video_in" : undefined),
            {
                video_in: {
                    label: "Video edit",
                    description:
                        "Applies when task_type=edit restyles a reference video.",
                },
            },
            "Text/image",
            [
                {
                    "key": "input",
                    "label": "Input",
                    "values": {
                        "": "Text/image",
                        "video_in": "Video",
                    },
                },
            ],
        ),
        resolutions: ["480p"],
        title: "Wan 2.2",
        description:
            "Draft a five-second silent clip using text or images for the opening and closing frames, or restyle the first five seconds of a video.",
        inputModalities: ["text", "image", "video"],
        outputModalities: ["video"],
        videoCapabilities: ["start_frame", "end_frame", "reference_videos"],
        maxReferenceVideos: 1,
        frameConflicts: "all",
        videoTasks: ["edit"],
        minDuration: 5,
        maxDuration: 5,
        defaultDuration: 5,
    },
    "alibaba/wan-2.7": {
        maxReferenceVideoSeconds: 10,
        holdUsage: wan27Hold,
        aliases: [
            "wan2.7",
            "wan-2.7",
            "wan-pro-1080p",
            "wan2.7-1080p",
            "wan-pro-1080",
            "wan-pro",
        ],
        provider: "replicate",
        publisher: "Alibaba",
        category: "video",
        selectableAspectRatios: VIDEO_STANDARD,
        addedDate: new Date("2026-05-26").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // Replicate wan-2.7. Audio is bundled into the per-second rate. T2V,
        // R2V and videoedit (task_type=edit) are $0.10/s at both resolutions;
        // I2V, which also serves task_type=extend, is $0.10/s at 720p and
        // $0.15/s at 1080p. R2V and edit never set hasImage, so they land on
        // the base or "1080p" sheet; the extend handler sets hasImage. An
        // edit's reported seconds include the source clip (3 s in, 3 s out,
        // 6 billed on 2026-12-18).
        cost: {
            completionVideoSeconds: 0.1, // per sec (720p, includes audio; also R2V)
        },
        ...defineCostVariants(
            {
                "1080p": {
                    completionVideoSeconds: 0.1,
                },
                "1080p_image": {
                    completionVideoSeconds: 0.15,
                },
            },
            ({ input }) => {
                if (input?.resolution !== "1080p") return undefined;
                return input.hasImage ? "1080p_image" : "1080p";
            },
            {
                "1080p": {
                    label: "1080p text-to-video",
                    description:
                        "Applies to 1080p requests without an input image.",
                },
                "1080p_image": {
                    label: "1080p image-to-video",
                    description:
                        "Applies to 1080p requests with an input image or task_type=extend.",
                },
            },
            "720p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "720p",
                        "1080p": "1080p",
                        "1080p_image": "1080p",
                    },
                },
                {
                    "key": "input",
                    "label": "Input",
                    "values": {
                        "": "Any",
                        "1080p": "Text/video",
                        "1080p_image": "Image",
                    },
                },
            ],
        ),
        resolutions: ["720p", "1080p"],
        title: "Wan 2.7",
        description:
            "Create videos with sound up to 15 seconds long from text or keyframes. With reference images or videos, the limit is 10 seconds. Edits a 2-10 second clip at its own length, or extends it and returns the whole clip, with duration as the total length.",
        inputModalities: ["text", "image", "video"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "start_frame",
            "end_frame",
            "audio_output",
            "reference_images",
            "reference_videos",
        ],
        frameConflicts: "all",
        videoTasks: ["auto", "reference", "edit", "extend"],
        minDuration: 2,
        maxDuration: 15,
        defaultDuration: 5,
    },
    "alibaba/wan-3.0": {
        aliases: ["wan-3.0"],
        provider: "alibaba",
        publisher: "Alibaba",
        category: "video",
        selectableAspectRatios: VIDEO_STANDARD,
        addedDate: new Date("2026-08-25").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // Alibaba Prime Singapore list rates; input video is also billed.
        cost: {
            promptVideoSeconds: 0.068,
            completionVideoSeconds: 0.068, // per sec at 480p
        },
        ...defineCostVariants(
            {
                "720p": {
                    promptVideoSeconds: 0.14,
                    completionVideoSeconds: 0.14,
                },
                "1080p": {
                    promptVideoSeconds: 0.28,
                    completionVideoSeconds: 0.28,
                },
            },
            matchResolution("720p", "1080p"),
            {
                "720p": {
                    label: "720p",
                    description:
                        "Applies when the requested video resolution is 720p.",
                },
                "1080p": {
                    label: "1080p",
                    description:
                        "Applies when the requested video resolution is 1080p.",
                },
            },
            "480p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "480p",
                        "720p": "720p",
                        "1080p": "1080p",
                    },
                },
            ],
        ),
        resolutions: ["480p", "720p", "1080p"],
        title: "Wan 3.0",
        description:
            "Guide a clip with images, video, or audio references and choose whether to include sound.",
        inputModalities: ["text", "image", "video", "audio"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "start_frame",
            "end_frame",
            "audio_output",
            "reference_images",
            "reference_videos",
            "reference_audios",
        ],
        frameConflicts: "all",
        maxReferenceAudios: 5,
        // Alibaba: 1-15 s per clip, 15 s total (fal fallback: 5 clips, 15 s total).
        audioInputConstraints: {
            min_seconds: 1,
            max_seconds: 15,
            max_total_seconds: 15,
        },
        minDuration: 2,
        maxDuration: 15,
        defaultDuration: 5,
        // Alibaba and fal accept up to 15 s of reference video in total.
        maxReferenceVideoSeconds: 15,
        // Without a duration, the provider keeps the source length.
        billedSecondsFollowReference: true,
    },
    "alibaba/happywan": {
        maxReferenceVideoSeconds: 45,
        holdUsage: happyWanHold(1),
        aliases: [],
        provider: "fal",
        publisher: "Alibaba",
        category: "video",
        selectableAspectRatios: VIDEO_ULTRAWIDE,
        addedDate: new Date("2026-12-08").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // fal at 50% off until 2027-01-14 00:00 UTC. Charges follow fal's
        // reported units and live unit price, including reference video.
        cost: {
            completionVideoSeconds: 0.025, // per sec at 480p
        },
        ...defineCostVariants(
            {
                "720p": {
                    completionVideoSeconds: 0.05,
                },
                "1080p": {
                    completionVideoSeconds: 0.1,
                },
            },
            matchResolution("720p", "1080p"),
            {
                "720p": {
                    label: "720p",
                    description:
                        "Applies when the requested video resolution is 720p.",
                },
                "1080p": {
                    label: "1080p",
                    description:
                        "Applies when the requested video resolution is 1080p.",
                },
            },
            "480p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "480p",
                        "720p": "720p",
                        "1080p": "1080p",
                    },
                },
            ],
        ),
        resolutions: ["480p", "720p", "1080p"],
        title: "HappyWan",
        description:
            "Make sound-synced clips up to 15 seconds from text, frames, or references; edit a clip at its own length or extend it (extend returns only the new part).",
        inputModalities: ["text", "image", "video", "audio"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "start_frame",
            "end_frame",
            "audio_output",
            "reference_images",
            "reference_videos",
            "reference_audios",
        ],
        frameConflicts: "all",
        minDuration: 2,
        maxDuration: 15,
        defaultDuration: 5,
        videoTasks: ["auto", "reference", "edit", "extend"],
    },
    "alibaba/happywan-prime": {
        maxReferenceVideoSeconds: 45,
        holdUsage: happyWanHold(0.6),
        aliases: [],
        provider: "fal",
        publisher: "Alibaba",
        category: "video",
        selectableAspectRatios: VIDEO_ULTRAWIDE,
        addedDate: new Date("2026-12-08").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // fal at 50% off until 2027-01-14 00:00 UTC. Charges follow fal's
        // reported units and live unit price, including reference video.
        cost: {
            completionVideoSeconds: 0.034, // per sec at 480p
        },
        ...defineCostVariants(
            {
                "720p": {
                    completionVideoSeconds: 0.07,
                },
                "1080p": {
                    completionVideoSeconds: 0.14,
                },
            },
            matchResolution("720p", "1080p"),
            {
                "720p": {
                    label: "720p",
                    description:
                        "Applies when the requested video resolution is 720p.",
                },
                "1080p": {
                    label: "1080p",
                    description:
                        "Applies when the requested video resolution is 1080p.",
                },
            },
            "480p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "480p",
                        "720p": "720p",
                        "1080p": "1080p",
                    },
                },
            ],
        ),
        resolutions: ["480p", "720p", "1080p"],
        title: "HappyWan Prime",
        description:
            "Faster sound-synced clips up to 45 seconds from text, frames, or references; edit a clip at its own length or extend it (extend returns only the new part).",
        inputModalities: ["text", "image", "video", "audio"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "start_frame",
            "end_frame",
            "audio_output",
            "reference_images",
            "reference_videos",
            "reference_audios",
        ],
        frameConflicts: "all",
        minDuration: 2,
        maxDuration: 45,
        defaultDuration: 5,
        videoTasks: ["auto", "reference", "edit", "extend"],
    },
    "alibaba/wan-2.7-image": {
        aliases: ["wan2.7-image", "wan-img", "wan-image"],
        provider: "alibaba",
        publisher: "Alibaba",
        category: "image",
        addedDate: new Date("2026-04-02").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Alibaba Singapore: $0.03 per generated or edited image.
        cost: {
            completionImageTokens: 0.03, // per image
        },
        title: "Wan 2.7 Image",
        description:
            "Create an image up to 2K or edit an existing picture by describing the change.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 9, // Pollinations route cap.
    },
    "alibaba/wan-2.7-image-pro": {
        aliases: ["wan2.7-image-pro", "wan-img-pro", "wan-image-pro"],
        provider: "replicate",
        publisher: "Alibaba",
        category: "image",
        addedDate: new Date("2026-04-02").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // Moved off Alibaba DashScope ($0.075) to Replicate wan-2.7-image-pro,
        // which prices Pro identically to standard ($0.03/img).
        cost: {
            completionImageTokens: 0.03, // per image
        },
        title: "Wan 2.7 Image Pro",
        description:
            "Create or edit a detailed 4K image from a description and reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 9, // Pollinations route cap.
    },
    "qwen/qwen-image": {
        aliases: [
            "qwen-image-plus",
            "qwen-image-2512",
            "qwen-image-edit",
            "qwen-image-edit-plus",
            "qwen-image",
        ],
        provider: "replicate",
        publisher: "Qwen",
        category: "image",
        addedDate: new Date("2026-03-23").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Moved off Alibaba DashScope to Replicate: qwen/qwen-image (t2i,
        // $0.025) + qwen/qwen-image-edit-plus (edit, $0.03).
        cost: {
            completionImageTokens: 0.025, // per t2i image
        },
        ...defineCostVariants(
            {
                edit: {
                    completionImageTokens: 0.03, // per edited image
                },
            },
            ({ input }) => (input?.hasImage ? "edit" : undefined),
            {
                edit: {
                    label: "Image editing",
                    description:
                        "Applies when the request includes one or more input images.",
                },
            },
            "Image generation",
            [
                {
                    "key": "operation",
                    "label": "Operation",
                    "values": {
                        "": "Generation",
                        "edit": "Editing",
                    },
                },
            ],
        ),
        title: "Qwen Image",
        description:
            "Create or edit images with readable words on signs, labels, and other objects.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 3, // Replicate qwen-image-edit-plus works best with 1 to 3.
    },
    "qwen/qwen-image-2.1": {
        holdUsage: qwenImageHold,
        aliases: [],
        provider: "fal",
        publisher: "Qwen",
        category: "image",
        addedDate: new Date("2026-09-20").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Fal pricing: $0.02 per megapixel for text-to-image and $0.11/3 per
        // megapixel for edits. gen bills the megapixels fal reports. Fal
        // rounds output up to whole megapixels of 2^20 px, adds half a
        // megapixel per reference and doubles edits for the guidance_scale gen
        // sends (measured 2026-09-25). Usage counts millionths of a megapixel
        // (UInt32 usage columns), so perMillion(x) = $x per megapixel.
        cost: {
            completionImageTokens: perMillion(0.02),
        },
        priceUnits: {
            completionImageTokens: { unit: "megapixel", quantity: 1_000_000 },
        },
        ...defineCostVariants(
            {
                edit: {
                    completionImageTokens: perMillion(0.11 / 3),
                },
            },
            ({ input }) => (input?.hasImage ? "edit" : undefined),
            {
                edit: {
                    label: "Image editing",
                    description:
                        "Applies when the request includes one or more input images.",
                },
            },
            "Image generation",
            [
                {
                    "key": "operation",
                    "label": "Operation",
                    "values": {
                        "": "Generation",
                        "edit": "Editing",
                    },
                },
            ],
        ),
        title: "Qwen Image 2.1",
        description:
            "Create or edit a design with readable lettering and up to ten reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 10,
    },
    "qwen/qwen-image-2.1-turbo": {
        aliases: [],
        provider: "alibaba",
        publisher: "Qwen",
        category: "image",
        addedDate: new Date("2026-10-11").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Alibaba Singapore (International) list price (2026-10-13): $0.016 per
        // output image, whatever the reference image count.
        cost: {
            completionImageTokens: 0.016, // per image
        },
        title: "Qwen Image 2.1 Turbo",
        description:
            "Quickly try image variations using a description and up to ten reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 10,
    },
    "qwen/qwen-image-2.1-pro": {
        aliases: [],
        provider: "alibaba",
        publisher: "Qwen",
        category: "image",
        addedDate: new Date("2026-10-18").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // Alibaba Singapore (International) list price (2026-10-18): $0.04 per
        // output image. Beijing and the global regions list $0.035333.
        cost: {
            completionImageTokens: 0.04, // per image
        },
        title: "Qwen Image 2.1 Pro",
        description:
            "Create a new scene or guide an edit by combining up to ten reference images.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 10,
    },
    "qwen/qwen-image-3": {
        aliases: ["qwen-image-3"],
        provider: "alibaba",
        publisher: "Qwen",
        category: "image",
        addedDate: new Date("2026-07-23").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            promptImageTokens: 0.003, // per reference image ingested
            completionImageTokens: 0.04, // per image up to 2,250,000 pixels
        },
        ...defineCostVariants(
            {
                "2k": {
                    promptImageTokens: 0.003,
                    completionImageTokens: 0.075,
                },
            },
            ({ input }) =>
                // DashScope bills 2K above 2,250,000 output pixels.
                (input?.megapixels ?? 0) > 2.25 ? "2k" : undefined,
            {
                "2k": {
                    label: "2K",
                    description:
                        "Applies when the requested output exceeds 2,250,000 total pixels (about 1500×1500).",
                },
            },
            "1K",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "1K",
                        "2k": "2K",
                    },
                },
            ],
        ),
        title: "Qwen Image 3",
        description:
            "Create or edit intricate layouts with crisp text in multiple languages.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 3,
    },
    "x-ai/grok-imagine-image": {
        aliases: ["grok-imagine-image", "grok-imagine"],
        provider: "xai",
        publisher: "xAI",
        category: "image",
        addedDate: new Date("2026-02-25").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            promptImageTokens: 0.002, // per input image on edits
            completionImageTokens: 0.02, // per image
        },
        title: "Grok Imagine",
        description:
            "Create realistic images or quickly edit a photo by describing the change.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 5, // xAI image edits accept up to 5 `images`.
    },
    "x-ai/grok-imagine-image-2.0": {
        aliases: ["grok-imagine-image-2.0"],
        provider: "xai",
        publisher: "xAI",
        category: "image",
        addedDate: new Date("2026-08-14").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // xAI direct API rates; a low 1K probe cost $0.04 (2026-10-24).
        cost: {
            promptImageTokens: 0.01,
            completionImageTokens: 0.06, // medium, 1K
        },
        ...defineCostVariants(
            {
                low_1k: {
                    promptImageTokens: 0.01,
                    completionImageTokens: 0.04,
                },
                low_2k: {
                    promptImageTokens: 0.01,
                    completionImageTokens: 0.06,
                },
                medium_2k: {
                    promptImageTokens: 0.01,
                    completionImageTokens: 0.08,
                },
            },
            ({ input }) => {
                if (input?.quality === "low") {
                    return input.resolution === "2k" ? "low_2k" : "low_1k";
                }
                return input?.resolution === "2k" ? "medium_2k" : undefined;
            },
            {
                low_1k: {
                    label: "Low · 1K",
                    description: "Applies to low-quality 1K requests.",
                },
                low_2k: {
                    label: "Low · 2K",
                    description: "Applies to low-quality 2K requests.",
                },
                medium_2k: {
                    label: "Medium · 2K",
                    description: "Applies to medium-quality 2K requests.",
                },
            },
            "Medium · 1K",
            [
                {
                    "key": "quality",
                    "label": "Quality",
                    "values": {
                        "": "Medium",
                        "low_1k": "Low",
                        "low_2k": "Low",
                        "medium_2k": "Medium",
                    },
                },
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "1K",
                        "low_1k": "1K",
                        "low_2k": "2K",
                        "medium_2k": "2K",
                    },
                },
            ],
        ),
        resolutions: ["1k", "2k"],
        title: "Grok Imagine Image 2.0",
        description:
            "Create or edit a detailed 1K or 2K image with up to three reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 3,
    },
    "recraft/recraft-v4.1-pro-vector": {
        aliases: ["recraft-v4.1-pro-vector"],
        provider: "fal",
        publisher: "Recraft",
        category: "image",
        addedDate: Date.parse("2026-11-20"),
        priceMultiplier: 1,
        paidOnly: true,
        // Native, editable SVG; fal bills $0.30 per output vector.
        cost: { completionImageTokens: 0.3 },
        outputFormats: { svg: { mode: "native", input_modalities: ["text"] } },
        aspectRatios: RECRAFT_FAL_ASPECT_RATIOS,
        title: "Recraft V4.1 Pro Vector",
        description:
            "Create detailed, high-resolution, editable SVG illustrations from a text prompt.",
        inputModalities: ["text"],
        outputModalities: ["image"],
        maxReferenceImages: 0,
    },
    "sourceful/riverflow-v2.7-pro": {
        // Complex jobs bill up to 2.5 times the listed starting price.
        holdUsage: unitsHold(
            { completionImageTokens: 2.5 },
            { completionImageTokens: 1 },
        ),
        aliases: [],
        provider: "openrouter",
        publisher: "Sourceful",
        category: "image",
        addedDate: new Date("2026-12-22").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // OpenRouter list prices plus its 5.5% fee (2026-12-22). They are
        // starting prices: a job is billed from its reported cost.
        cost: { completionImageTokens: 0.13 * 1.055 },
        ...defineCostVariants(
            {
                "2k": { completionImageTokens: 0.15 * 1.055 },
                "4k": { completionImageTokens: 0.17 * 1.055 },
            },
            matchResolution("2k", "4k"),
            {
                "2k": {
                    label: "2K",
                    description:
                        "Applies when the requested image resolution is 2K.",
                },
                "4k": {
                    label: "4K",
                    description:
                        "Applies when the requested image resolution is 4K.",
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
        resolutions: ["1k", "2k", "4k"],
        aspectRatios: ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9", "adaptive"],
        title: "Riverflow 2.7 Pro",
        description:
            "Plan, check and refine an image or an edit at 1K to 4K, using up to ten reference pictures. Complex jobs can cost more than the listed price.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 10,
        supportsTransparency: true,
    },
    "recraft/recraft-v4.1-vector": {
        aliases: [
            "recraft-vector",
            "recraft-svg",
            "recraft-v4.1-svg",
            "recraft-v4.1-vector",
        ],
        provider: "openrouter",
        publisher: "Recraft",
        category: "image",
        addedDate: new Date("2026-07-24").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            completionImageTokens: 0.08 * 1.055, // fixed per output SVG
        },
        outputFormats: {
            svg: { mode: "native", input_modalities: ["text", "image"] },
        },
        title: "Recraft V4.1 Vector",
        description:
            "Turn text or a reference picture into an editable SVG that stays sharp at any size.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 1,
    },
    "quiverai/arrow-2": {
        // Reserve near p95 when possible. Accept a balance near the median.
        holdUsage: unitsHold(
            { completionTextTokens: 31_000 },
            { completionTextTokens: 10_000 },
        ),
        aliases: [],
        provider: "quiverai",
        publisher: "QuiverAI",
        category: "image",
        addedDate: Date.parse("2026-11-19"),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            promptTextTokens: perMillion(4),
            completionTextTokens: perMillion(20),
        },
        outputFormats: {
            svg: { mode: "native", input_modalities: ["text", "image"] },
        },
        title: "Arrow 2",
        description:
            "Generate editable SVG illustrations, icons, and diagrams from text and reference images.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 14,
    },
    "recraft/recraft-v4.1-flash": {
        aliases: [],
        provider: "fal",
        publisher: "Recraft",
        category: "image",
        addedDate: new Date("2026-09-23").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            // fal recraft/v4.1/flash/text-to-image: $0.007 per image, one
            // billable unit per image (probe, 2026-10-24).
            completionImageTokens: 0.007,
        },
        aspectRatios: RECRAFT_FAL_ASPECT_RATIOS,
        title: "Recraft V4.1 Flash",
        description:
            "Turn a written brief into a quick illustration for a design draft.",
        inputModalities: ["text"],
        outputModalities: ["image"],
    },
    "x-ai/grok-imagine-video": {
        aliases: ["grok-imagine-video", "grok-video-pro"],
        provider: "replicate",
        publisher: "xAI",
        category: "video",
        selectableAspectRatios: VIDEO_STANDARD,
        addedDate: new Date("2026-03-23").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            promptImageTokens: 0, // included in output-video price
            completionVideoSeconds: 0.07, // per reported output second at 720p
        },
        ...defineCostVariants(
            {
                // Replicate meters an edit by output seconds at its untiered
                // rate and lists no source-video fee.
                edit: {
                    completionVideoSeconds: 0.05,
                },
            },
            ({ input }) => (input?.hasReferenceVideo ? "edit" : undefined),
            {
                edit: {
                    label: "Video edit",
                    description:
                        "Applies when task_type=edit changes a source video.",
                },
            },
            "720p",
            [
                {
                    "key": "task",
                    "label": "Task",
                    "values": {
                        "": "Generate",
                        "edit": "Edit",
                    },
                },
            ],
        ),
        resolutions: ["720p"],
        title: "Grok Video Pro",
        description:
            "Turn a prompt or starting image into a 720p video up to fifteen seconds long, or edit a clip of up to 8.7 seconds at its own length.",
        inputModalities: ["text", "image", "video"],
        outputModalities: ["video"],
        videoCapabilities: ["start_frame", "reference_videos"],
        frameConflicts: "all",
        maxReferenceVideos: 1,
        minDuration: 1,
        maxDuration: 15,
        defaultDuration: 5,
        videoTasks: ["edit"],
        // An edit keeps the source length, up to 8.7 seconds.
        billedSecondsFollowReference: true,
        maxPickedSeconds: 8.7,
    },
    "x-ai/grok-imagine-video-1.5": {
        aliases: ["grok-imagine-video-1.5"],
        provider: "xai",
        publisher: "xAI",
        category: "video",
        selectableAspectRatios: VIDEO_STANDARD,
        addedDate: new Date("2026-08-03").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            // xAI direct API rates; a 1 s 480p probe cost $0.08 (2026-10-24).
            promptImageTokens: 0.01, // per start-frame image
            completionVideoSeconds: 0.14, // per sec at 720p
        },
        ...defineCostVariants(
            {
                "480p": {
                    completionVideoSeconds: 0.08,
                },
                "1080p": {
                    completionVideoSeconds: 0.25,
                },
            },
            matchResolution("480p", "1080p"),
            {
                "480p": {
                    label: "480p",
                    description:
                        "Applies when the requested video resolution is 480p.",
                },
                "1080p": {
                    label: "1080p",
                    description:
                        "Applies when the requested video resolution is 1080p.",
                },
            },
            "720p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "720p",
                        "480p": "480p",
                        "1080p": "1080p",
                    },
                },
            ],
        ),
        resolutions: ["720p", "480p", "1080p"],
        title: "Grok Imagine Video 1.5",
        description:
            "Animate an opening image or describe a scene to create video with synchronized sound.",
        inputModalities: ["text", "image"],
        outputModalities: ["video", "audio"],
        videoCapabilities: ["start_frame", "audio_output"],
        minDuration: 1,
        maxDuration: 15,
        defaultDuration: 5,
    },
    "x-ai/grok-imagine-video-1.5-lite": {
        aliases: [],
        provider: "xai",
        publisher: "xAI",
        category: "video",
        selectableAspectRatios: VIDEO_STANDARD,
        addedDate: new Date("2026-10-06").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            // xAI direct API rates (docs.x.ai, 2026-10-06).
            promptImageTokens: 0.01, // per start-frame image
            completionVideoSeconds: 0.03, // per sec at 720p
        },
        ...defineCostVariants(
            {
                "480p": {
                    completionVideoSeconds: 0.02,
                },
                "1080p": {
                    completionVideoSeconds: 0.14,
                },
            },
            matchResolution("480p", "1080p"),
            {
                "480p": {
                    label: "480p",
                    description:
                        "Applies when the requested video resolution is 480p.",
                },
                "1080p": {
                    label: "1080p",
                    description:
                        "Applies when the requested video resolution is 1080p.",
                },
            },
            "720p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "720p",
                        "480p": "480p",
                        "1080p": "1080p",
                    },
                },
            ],
        ),
        resolutions: ["720p", "480p", "1080p"],
        title: "Grok Imagine Video 1.5 Lite",
        description:
            "Quickly draft a video up to 1080p from text or a starting image.",
        inputModalities: ["text", "image"],
        outputModalities: ["video"],
        videoCapabilities: ["start_frame"],
        minDuration: 1,
        maxDuration: 15,
        defaultDuration: 5,
    },
    "bytedance/seedance-2.5-flash": {
        maxReferenceVideoSeconds: 30,
        holdUsage: seedanceTokenHold,
        aliases: ["seedance-2.5-flash"],
        provider: "vercel",
        publisher: "ByteDance",
        category: "video",
        selectableAspectRatios: VIDEO_ULTRAWIDE,
        addedDate: new Date("2026-11-18").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        billing: {
            resolveTotalCost: (_output, input) => input?.providerBilling?.units,
        },
        cost: { completionVideoTokens: perMillion(7) },
        ...defineCostVariants(
            {
                "720p": {
                    completionVideoTokens: perMillion(7),
                },
                video_in_480p: {
                    completionVideoTokens: perMillion(4.3),
                },
                video_in_720p: {
                    completionVideoTokens: perMillion(4.3),
                },
            },
            ({ input }) => {
                if (!input?.hasReferenceVideo) {
                    return input?.resolution === "720p" ? "720p" : undefined;
                }
                return input.resolution === "720p"
                    ? "video_in_720p"
                    : "video_in_480p";
            },
            {
                "720p": {
                    label: "720p",
                    description:
                        "Applies when the requested video resolution is 720p.",
                },
                video_in_480p: {
                    label: "480p with reference video",
                    description:
                        "Applies when the request includes a reference video input at 480p.",
                },
                video_in_720p: {
                    label: "720p with reference video",
                    description:
                        "Applies when the request includes a reference video input at 720p.",
                },
            },
            "480p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "480p",
                        "720p": "720p",
                        "video_in_480p": "480p",
                        "video_in_720p": "720p",
                    },
                },
                {
                    "key": "reference_video",
                    "label": "Video input",
                    "values": {
                        "": "No",
                        "720p": "No",
                        "video_in_480p": "Yes",
                        "video_in_720p": "Yes",
                    },
                },
            ],
        ),
        resolutions: ["480p", "720p"],
        title: "Seedance 2.5 Flash",
        description:
            "Fast video generation from text, keyframes, and multimodal references with optional audio; edits keep the source length, and extensions return the source with the new part",
        inputModalities: ["text", "image", "video", "audio"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "start_frame",
            "end_frame",
            "reference_images",
            "reference_videos",
            "reference_audios",
            "audio_output",
        ],
        frameConflicts: "all",
        minDuration: 4,
        maxDuration: 30,
        defaultDuration: 5,
        // Vercel passes omni_reference_task_type to ModelArk.
        videoTasks: ["auto", "reference", "edit", "extend"],
    },
    "bytedance/seedance-2.5": {
        aliases: ["seedance-2.5"],
        provider: "replicate",
        publisher: "ByteDance",
        category: "video",
        selectableAspectRatios: VIDEO_ULTRAWIDE,
        addedDate: new Date("2026-08-09").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            completionVideoSeconds: 0.1028, // per sec at 480p
        },
        ...defineCostVariants(
            {
                "720p": {
                    completionVideoSeconds: 0.2312,
                },
                video_in_480p: {
                    completionVideoSeconds: 0.4304,
                },
                video_in_720p: {
                    completionVideoSeconds: 0.9676,
                },
            },
            ({ input }) => {
                if (!input?.hasReferenceVideo) {
                    return input?.resolution === "720p" ? "720p" : undefined;
                }
                return input.resolution === "720p"
                    ? "video_in_720p"
                    : "video_in_480p";
            },
            {
                "720p": {
                    label: "720p",
                    description:
                        "Applies when the requested video resolution is 720p.",
                },
                video_in_480p: {
                    label: "480p with reference video",
                    description:
                        "Applies when the request includes a reference video input at 480p.",
                },
                video_in_720p: {
                    label: "720p with reference video",
                    description:
                        "Applies when the request includes a reference video input at 720p.",
                },
            },
            "480p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "480p",
                        "720p": "720p",
                        "video_in_480p": "480p",
                        "video_in_720p": "720p",
                    },
                },
                {
                    "key": "reference_video",
                    "label": "Video input",
                    "values": {
                        "": "No",
                        "720p": "No",
                        "video_in_480p": "Yes",
                        "video_in_720p": "Yes",
                    },
                },
            ],
        ),
        resolutions: ["480p", "720p"],
        title: "Seedance 2.5",
        description:
            "Create a four-second clip with synchronized sound. With a reference video and an automatic aspect ratio, the model chooses the clip length.",
        inputModalities: ["text", "image", "video", "audio"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "start_frame",
            "end_frame",
            "audio_output",
            "reference_images",
            "reference_videos",
            "reference_audios",
        ],
        frameConflicts: "all",
        maxReferenceImages: 30,
        maxReferenceVideos: 10,
        maxReferenceAudios: 10,
        // Replicate: total 30 s; needs a reference image or video.
        audioInputConstraints: {
            max_total_seconds: 30,
            requires_reference_visual: true,
        },
        minDuration: 4,
        maxDuration: 4,
        defaultDuration: 4,
        billedSecondsFollowReference: true,
        // Edits follow the reference video, up to Replicate's 30 s output cap.
        maxPickedSeconds: 30,
    },
    "bytedance/seedance-2.6": {
        maxReferenceVideoSeconds: 30,
        holdUsage: seedanceTokenHold,
        aliases: ["seedance-2.6"],
        provider: "vercel",
        publisher: "ByteDance",
        category: "video",
        selectableAspectRatios: VIDEO_ULTRAWIDE,
        addedDate: new Date("2026-12-18").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        billing: {
            resolveTotalCost: (_output, input) => input?.providerBilling?.units,
        },
        // Vercel AI Gateway rates per million video tokens (2026-12-18), which
        // cover input and output video. OpenRouter lists the same rates; fal
        // charges about twice as much.
        cost: { completionVideoTokens: perMillion(11.7) },
        ...defineCostVariants(
            {
                "1080p": {
                    completionVideoTokens: perMillion(12.8),
                },
                video_in_720p: {
                    completionVideoTokens: perMillion(7),
                },
                video_in_1080p: {
                    completionVideoTokens: perMillion(7.7),
                },
            },
            ({ input }) => {
                const hd = input?.resolution === "1080p";
                if (input?.hasReferenceVideo) {
                    return hd ? "video_in_1080p" : "video_in_720p";
                }
                return hd ? "1080p" : undefined;
            },
            {
                "1080p": {
                    label: "1080p",
                    description:
                        "Applies when the requested video resolution is 1080p.",
                },
                video_in_720p: {
                    label: "720p with reference video",
                    description:
                        "Applies when the request includes a reference video input at 720p.",
                },
                video_in_1080p: {
                    label: "1080p with reference video",
                    description:
                        "Applies when the request includes a reference video input at 1080p.",
                },
            },
            "720p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "720p",
                        "1080p": "1080p",
                        "video_in_720p": "720p",
                        "video_in_1080p": "1080p",
                    },
                },
                {
                    "key": "reference_video",
                    "label": "Video input",
                    "values": {
                        "": "No",
                        "1080p": "No",
                        "video_in_720p": "Yes",
                        "video_in_1080p": "Yes",
                    },
                },
            ],
        ),
        resolutions: ["720p", "1080p"],
        title: "Seedance 2.6",
        description:
            "Create a video up to thirty seconds long, with synchronized sound, from text, opening and closing images or reference media; edits a source video or extends it. With a reference video and an automatic aspect ratio, the model chooses the clip length.",
        inputModalities: ["text", "image", "video", "audio"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "start_frame",
            "end_frame",
            "audio_output",
            "reference_images",
            "reference_videos",
            "reference_audios",
        ],
        // Vercel passes omni_reference_task_type to ModelArk.
        videoTasks: ["auto", "reference", "edit", "extend"],
        frameConflicts: "all",
        minDuration: 4,
        maxDuration: 30,
        defaultDuration: 5,
    },
    "bytedance/seedance-2.6-flash": {
        maxReferenceVideoSeconds: 30,
        holdUsage: seedanceTokenHold,
        aliases: [],
        provider: "vercel",
        publisher: "ByteDance",
        category: "video",
        selectableAspectRatios: VIDEO_ULTRAWIDE,
        addedDate: new Date("2026-12-22").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        billing: {
            // Only the OpenRouter fallback returns a receipt. Its rates are
            // 1.25x Vercel's on every tier, so 0.8x of it is the Vercel quote.
            // Recheck the ratio when either price list changes.
            resolveTotalCost: (_output, input) => {
                const receipt = input?.providerBilling?.units;
                return receipt === undefined ? undefined : receipt * 0.8;
            },
        },
        // Vercel AI Gateway rates per million video tokens (2026-12-22), which
        // cover input and output video.
        cost: {
            // Clip duration is tracked separately and is included in video tokens.
            completionVideoSeconds: 0,
            completionVideoTokens: perMillion(3.76),
        },
        ...defineCostVariants(
            {
                "1080p": {
                    completionVideoTokens: perMillion(3.36),
                },
                video_in_720p: {
                    completionVideoTokens: perMillion(2.24),
                },
                video_in_1080p: {
                    completionVideoTokens: perMillion(2),
                },
            },
            ({ input }) => {
                const hd = input?.resolution === "1080p";
                if (input?.hasReferenceVideo) {
                    return hd ? "video_in_1080p" : "video_in_720p";
                }
                return hd ? "1080p" : undefined;
            },
            {
                "1080p": {
                    label: "1080p",
                    description:
                        "Applies when the requested video resolution is 1080p.",
                },
                video_in_720p: {
                    label: "720p with reference video",
                    description:
                        "Applies when the request includes a reference video input at 720p.",
                },
                video_in_1080p: {
                    label: "1080p with reference video",
                    description:
                        "Applies when the request includes a reference video input at 1080p.",
                },
            },
            "720p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "720p",
                        "1080p": "1080p",
                        "video_in_720p": "720p",
                        "video_in_1080p": "1080p",
                    },
                },
                {
                    "key": "reference_video",
                    "label": "Video input",
                    "values": {
                        "": "No",
                        "1080p": "No",
                        "video_in_720p": "Yes",
                        "video_in_1080p": "Yes",
                    },
                },
            ],
        ),
        resolutions: ["720p", "1080p"],
        title: "Seedance 2.6 Flash",
        description:
            "Draft and iterate faster on video up to thirty seconds long, with synchronized sound, from text, opening and closing images or reference media; edits a source video or extends it. With a reference video and an automatic aspect ratio, the model chooses the clip length.",
        inputModalities: ["text", "image", "video", "audio"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "start_frame",
            "end_frame",
            "audio_output",
            "reference_images",
            "reference_videos",
            "reference_audios",
        ],
        // Vercel passes omni_reference_task_type to ModelArk.
        videoTasks: ["auto", "reference", "edit", "extend"],
        frameConflicts: "all",
        minDuration: 4,
        maxDuration: 30,
        defaultDuration: 5,
    },
    "alibaba/happyhorse-1.1": {
        aliases: ["happyhorse", "happy-horse-1.1", "happyhorse-1.1"],
        provider: "openrouter",
        publisher: "Alibaba",
        category: "video",
        selectableAspectRatios: [...VIDEO_ULTRAWIDE, "9:21"],
        addedDate: new Date("2026-07-18").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            completionVideoSeconds: 0.0988 * 1.055, // per sec at 720p
        },
        resolutions: ["720p"],
        title: "HappyHorse 1.1",
        description:
            "Turn a description or opening image into a 720p clip up to fifteen seconds long.",
        inputModalities: ["text", "image"],
        outputModalities: ["video"],
        videoCapabilities: ["start_frame"],
        minDuration: 3,
        maxDuration: 15,
        defaultDuration: 5,
        // OpenRouter bills at least 5 seconds per clip.
        minBilledSeconds: 5,
    },
    "kwaivgi/kling-v3.0-std": {
        aliases: [],
        provider: "fal",
        publisher: "Kuaishou",
        category: "video",
        addedDate: new Date("2026-09-19").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // fal.ai kling-video/v3/standard direct published rates (2026-09-22).
        // No OpenRouter credit fee: fal is the only route (#15176 review
        // found OpenRouter applies a 5-second billing minimum and returns
        // 1080p for a requested 720p, so it is not a compatible fallback).
        // Base is $0.084/s silent; audio adds $0.042/s ($0.126/s with audio).
        cost: {
            completionVideoSeconds: 0.084, // per sec at 720p
            completionAudioSeconds: 0.042, // per sec when audio is enabled
        },
        aspectRatios: KLING_ASPECT_RATIOS,
        resolutions: ["720p"],
        title: "Kling 3.0 Standard",
        description:
            "Guide a 720p clip with opening and closing images and add synchronized sound.",
        inputModalities: ["text", "image"],
        outputModalities: ["video", "audio"],
        videoCapabilities: ["start_frame", "end_frame", "audio_output"],
        minDuration: 3,
        maxDuration: 15,
        defaultDuration: 5,
    },
    "kwaivgi/kling-v3.0-pro": {
        aliases: [],
        provider: "azure",
        publisher: "Kuaishou",
        category: "video",
        addedDate: new Date("2026-11-13").getTime(),
        // Azure costs 10% more than fal. Keep the existing public quote.
        priceMultiplier: 1 / 1.1,
        paidOnly: true,
        cost: {
            completionVideoSeconds: 0.1232,
            completionAudioSeconds: 0.0616,
        },
        aspectRatios: KLING_ASPECT_RATIOS,
        resolutions: ["1080p"],
        title: "Kling 3.0 Pro",
        description:
            "1080p video from text or start and end frames with optional synchronized audio",
        inputModalities: ["text", "image"],
        outputModalities: ["video", "audio"],
        videoCapabilities: ["start_frame", "end_frame", "audio_output"],
        minDuration: 3,
        maxDuration: 15,
        defaultDuration: 5,
    },
    "kwaivgi/kling-v4.0-flash": {
        maxReferenceVideoSeconds: 20,
        holdUsage: klingFlashHold,
        aliases: [],
        provider: "fal",
        publisher: "Kuaishou",
        category: "video",
        addedDate: new Date("2026-11-21").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // fal.ai kling-video/v4/flash published rate (2026-11-21).
        // Flat $0.094/s at 720p; native audio is included in base rate.
        cost: {
            completionVideoSeconds: 0.094,
        },
        // fal kling/v4/flash video-to-video and reference-to-video with video
        // (2026-12-18): $0.063/s on output seconds plus the longer of input
        // and output seconds.
        ...defineCostVariants(
            { video_in: { completionVideoSeconds: 0.063 } },
            ({ input }) => (input?.hasReferenceVideo ? "video_in" : undefined),
            {
                video_in: {
                    label: "720p with video input",
                    description:
                        "Applies with a source or reference video. Billed on output seconds plus the longer of the input and output.",
                },
            },
            "720p",
            [
                {
                    key: "reference_video",
                    label: "Video input",
                    values: { "": "No", video_in: "Yes" },
                },
            ],
        ),
        aspectRatios: KLING_FLASH_ASPECT_RATIOS,
        resolutions: ["720p"],
        title: "Kling 4.0 Flash",
        description:
            "Fast 720p video from text, a starting image or reference media with synchronized native audio; edits a 3-20 second source video.",
        inputModalities: ["text", "image", "video"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "start_frame",
            "audio_output",
            "reference_images",
            "reference_videos",
        ],
        videoTasks: ["reference", "edit"],
        maxReferenceImages: 10,
        maxReferenceVideos: 5,
        minDuration: 3,
        maxDuration: 20,
        defaultDuration: 5,
    },
    "lightricks/ltx-2.5-fast": {
        aliases: [],
        provider: "replicate",
        publisher: "Lightricks",
        category: "video",
        addedDate: new Date("2026-11-13").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: { completionVideoSeconds: 0.03 },
        ...defineCostVariants(
            {
                "1080p": { completionVideoSeconds: 0.06 },
                "2k": { completionVideoSeconds: 0.12 },
                "4k": { completionVideoSeconds: 0.24 },
            },
            matchResolution("1080p", "2k", "4k"),
            {
                "1080p": { label: "1080p", description: "Output at 1080p." },
                "2k": { label: "2k", description: "Output at 2k." },
                "4k": { label: "4k", description: "Output at 4k." },
            },
            "720p",
            [
                {
                    key: "resolution",
                    label: "Resolution",
                    values: {
                        "": "720p",
                        "1080p": "1080p",
                        "2k": "2k",
                        "4k": "4k",
                    },
                },
            ],
        ),
        resolutions: ["720p", "1080p", "2k", "4k"],
        aspectRatios: LTX_ASPECT_RATIOS,
        title: "LTX 2.5 Fast",
        description:
            "Fast video up to 4K with synchronized audio and optional start and end frames",
        inputModalities: ["text", "image"],
        outputModalities: ["video", "audio"],
        videoCapabilities: ["start_frame", "end_frame", "audio_output"],
        minDuration: 6,
        maxDuration: 20,
        defaultDuration: 6,
        allowedDurations: [6, 8, 10, 12, 14, 16, 18, 20],
    },
    "lightricks/ltx-2.5-pro": {
        aliases: [],
        provider: "fal",
        publisher: "Lightricks",
        category: "video",
        addedDate: new Date("2026-11-13").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: { completionVideoSeconds: 0.12 },
        ...defineCostVariants(
            { "1080p": { completionVideoSeconds: 0.17 } },
            matchResolution("1080p"),
            { "1080p": { label: "1080p", description: "Output at 1080p." } },
            "720p",
            [
                {
                    key: "resolution",
                    label: "Resolution",
                    values: { "": "720p", "1080p": "1080p" },
                },
            ],
        ),
        resolutions: ["720p", "1080p"],
        aspectRatios: LTX_ASPECT_RATIOS,
        title: "LTX 2.5 Pro",
        description:
            "High-fidelity video at 720p or 1080p with synchronized audio and optional start and end frames",
        inputModalities: ["text", "image"],
        outputModalities: ["video", "audio"],
        videoCapabilities: ["start_frame", "end_frame", "audio_output"],
        minDuration: 6,
        maxDuration: 10,
        defaultDuration: 6,
        allowedDurations: [6, 8, 10],
    },
    "black-forest-labs/flux-3-max": {
        aliases: [],
        provider: "fal",
        publisher: "Black Forest Labs",
        category: "video",
        addedDate: new Date("2026-10-20").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // fal list rates per output second, effective 2026-12-08 UTC.
        cost: { completionVideoSeconds: 0.17 },
        ...defineCostVariants(
            {
                "1080p": { completionVideoSeconds: 0.29 },
            },
            matchResolution("1080p"),
            {
                "1080p": {
                    label: "1080p",
                    description:
                        "Applies when the requested video resolution is 1080p.",
                },
            },
            "720p",
            [
                {
                    key: "resolution",
                    label: "Resolution",
                    values: { "": "720p", "1080p": "1080p" },
                },
            ],
        ),
        resolutions: ["720p", "1080p"],
        // The fal adapter also snaps width/height to 2:1, but callers cannot request it.
        aspectRatios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
        title: "FLUX 3 Max",
        description:
            "Create a video up to twenty seconds long with optional sound and control over its opening and closing images.",
        inputModalities: ["text", "image"],
        outputModalities: ["video", "audio"],
        videoCapabilities: ["start_frame", "end_frame", "audio_output"],
        minDuration: 5,
        maxDuration: 20,
        defaultDuration: 5,
    },
    "black-forest-labs/flux-3.1-video": {
        aliases: [],
        provider: "fal",
        publisher: "Black Forest Labs",
        category: "video",
        addedDate: new Date("2026-12-09").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // fal list rates per output second, 25% off until Jan 6 at 08:00 UTC.
        // Charges use fal's reported units at its live unit price.
        cost: flux31VideoCost(0.12),
        ...defineCostVariants(
            {
                "1080p": flux31VideoCost(0.22),
                reference: flux31VideoCost(0.13),
                "1080p_reference": flux31VideoCost(0.23),
            },
            ({ input }) => {
                const hd = input?.resolution === "1080p";
                if (input?.hasReferences)
                    return hd ? "1080p_reference" : "reference";
                return hd ? "1080p" : undefined;
            },
            {
                "1080p": {
                    label: "1080p",
                    description:
                        "Applies when the requested video resolution is 1080p.",
                },
                reference: {
                    label: "720p with references",
                    description:
                        "Applies when the request includes reference images, videos or audio at 720p.",
                },
                "1080p_reference": {
                    label: "1080p with references",
                    description:
                        "Applies when the request includes reference images, videos or audio at 1080p.",
                },
            },
            "720p",
            [
                {
                    key: "resolution",
                    label: "Resolution",
                    values: {
                        "": "720p",
                        "1080p": "1080p",
                        reference: "720p",
                        "1080p_reference": "1080p",
                    },
                },
                {
                    key: "references",
                    label: "References",
                    values: {
                        "": "None",
                        "1080p": "None",
                        reference: "Included",
                        "1080p_reference": "Included",
                    },
                },
            ],
        ),
        resolutions: ["720p", "1080p"],
        aspectRatios: FLUX31_VIDEO_ASPECT_RATIOS,
        title: "FLUX 3.1 Video",
        description:
            "Video up to twenty seconds long with sound, from text, an opening image, or up to eight reference images, videos and audio clips. To edit a clip, pass it as a reference video and describe the change.",
        inputModalities: ["text", "image", "video", "audio"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "start_frame",
            "reference_images",
            "reference_videos",
            "reference_audios",
            "audio_output",
        ],
        frameConflicts: "all",
        minDuration: 5,
        maxDuration: 20,
        defaultDuration: 5,
    },
    "heygen/heygen-avatar-6": heygenAvatar6("HeyGen Avatar 6", 0.1, 0.145),
    "heygen/heygen-avatar-6-turbo": heygenAvatar6(
        "HeyGen Avatar 6 Turbo",
        0.05,
        0.0875,
    ),
    "heygen/heygen-video-1": {
        aliases: [],
        provider: "fal",
        publisher: "HeyGen",
        category: "video",
        selectableAspectRatios: VIDEO_ULTRAWIDE,
        addedDate: new Date("2026-09-30").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // fal heygen/heygen-video list price (2026-12-20): $0.02/s at 480p,
        // $0.035/s at 768p. Charges use fal's reported units at its live
        // endpoint price, and fal doesn't charge the first frame.
        cost: {
            promptImageTokens: 0,
            completionVideoSeconds: 0.02, // per sec at 480p
        },
        ...defineCostVariants(
            {
                "768p": { completionVideoSeconds: 0.035 },
            },
            matchResolution("768p"),
            {
                "768p": {
                    label: "768p",
                    description:
                        "Applies when the requested video resolution is 768p.",
                },
            },
            "480p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "480p",
                        "768p": "768p",
                    },
                },
            ],
        ),
        resolutions: ["480p", "768p"],
        title: "HeyGen Video 1",
        description:
            "Create a video from text or an opening image, complete with dialogue, background sounds, and effects.",
        inputModalities: ["text", "image"],
        outputModalities: ["video", "audio"],
        videoCapabilities: ["start_frame", "audio_output"],
        minDuration: 5,
        maxDuration: 15,
        defaultDuration: 5,
    },
    "meta/muse-video-2": {
        maxReferenceVideoSeconds: 30,
        aliases: [],
        provider: "fal",
        publisher: "Meta",
        category: "video",
        addedDate: new Date("2026-12-17").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        perUserRpm: 2,
        // fal: 50% off from launch until Jan 1. Quote the same rate on failover.
        // Edit and extend also bill each input video second at this rate.
        cost: {
            get completionVideoSeconds() {
                return museVideoRate();
            },
            get promptVideoSeconds() {
                return museVideoRate();
            },
        },
        resolutions: ["720p"],
        aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
        title: "Muse Video 2",
        description:
            "Create a video up to thirty seconds long, with sound and dialogue, from text, an opening image or reference media; edits a source video (5 seconds unless duration is set) or extends it, returning only the new part.",
        inputModalities: ["text", "image", "video", "audio"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "start_frame",
            "audio_output",
            "reference_images",
            "reference_videos",
            "reference_audios",
        ],
        videoTasks: ["reference", "edit", "extend"],
        frameConflicts: "all",
        // fal: each video at least 4 s, 30 s in total; audio uses the first 30 s.
        maxReferenceImages: 20,
        maxReferenceVideos: 5,
        maxReferenceAudios: 5,
        minDuration: 4,
        maxDuration: 30,
        defaultDuration: 5,
    },
    "minimax/minimax-h3-image": {
        ...MINIMAX_H3_IMAGE,
        aliases: ["minimax-h3-image"],
        title: "MiniMax H3 Image",
        description:
            "Generate images up to 4K and combine up to 16 references in a single edit",
        cost: {
            promptTextTokens: perMillion(2.3),
            promptImageTokens: perMillion(1.5),
            completionImageTokens: perMillion(3.8),
        },
    },
    "minimax/minimax-h3-image-highspeed": {
        ...MINIMAX_H3_IMAGE,
        aliases: ["minimax-h3-image-highspeed"],
        title: "MiniMax H3 Image Highspeed",
        description:
            "Generate images quickly at up to 4K and combine up to 16 references in a single edit",
        cost: {
            promptTextTokens: perMillion(2.3),
            promptImageTokens: perMillion(3),
            completionImageTokens: perMillion(7.6),
        },
    },
    "minimax/minimax-h3": {
        aliases: ["minimax-h3"],
        provider: "fal",
        publisher: "MiniMax",
        category: "video",
        addedDate: new Date("2026-08-14").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            completionVideoSeconds: 0.05, // fal, 480p per second, verified 2026-08-14.
        },
        ...defineCostVariants(
            {
                "768p": { completionVideoSeconds: 0.06 },
                "2k": { completionVideoSeconds: 0.13 },
            },
            matchResolution("768p", "2k"),
            {
                "768p": {
                    label: "768p",
                    description:
                        "Applies when the requested video resolution is 768p.",
                },
                "2k": {
                    label: "2K",
                    description:
                        "Applies when the requested video resolution is 2K.",
                },
            },
            "480p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "480p",
                        "768p": "768p",
                        "2k": "2K",
                    },
                },
            ],
        ),
        resolutions: ["480p", "768p", "2k"],
        aspectRatios: ["16:9"],
        title: "MiniMax H3",
        description:
            "Turn a description into a five-second clip with synchronized stereo sound.",
        inputModalities: ["text"],
        outputModalities: ["video", "audio"],
        videoCapabilities: ["audio_output"],
        minDuration: 5,
        maxDuration: 5,
        defaultDuration: 5,
    },
    "minimax/minimax-h3-max": {
        maxReferenceVideoSeconds: 15,
        holdUsage: minimaxH3MaxHold(0.05, 0.02),
        aliases: [],
        provider: "fal",
        publisher: "MiniMax",
        category: "video",
        addedDate: new Date("2026-09-24").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // fal reports resolution-weighted units including reference-media charges.
        // Keep output duration separate; charge the current endpoint price below.
        cost: { completionVideoSeconds: 0 },
        // Retain resolution selection for the catalog and analytics. All
        // resolutions are billed by provider units, not output duration.
        ...defineCostVariants(
            {
                "768p": { completionVideoSeconds: 0 },
                "1080p": { completionVideoSeconds: 0 },
            },
            matchResolution("768p", "1080p"),
            {
                "768p": {
                    label: "768p",
                    description:
                        "768p video billed from provider-reported units.",
                },
                "1080p": {
                    label: "1080p",
                    description:
                        "1080p video billed from provider-reported units.",
                },
            },
            "480p",
            [
                {
                    key: "resolution",
                    label: "Resolution",
                    values: { "": "480p", "768p": "768p", "1080p": "1080p" },
                },
            ],
        ),
        billing: {
            adjustments: [
                {
                    id: "fal.minimax_h3_max.provider_units.v1",
                    description:
                        "Provider cost including resolution and reference media",
                    kind: "video",
                    unit: "provider unit",
                    unitCost: 1,
                    publicPricing: {
                        label: "Provider cost",
                        quantity: 1,
                        unit: "USD",
                    },
                    countUnits: (_output, input) =>
                        input?.providerBilling?.units ?? 0,
                    resolveUnitCost: (_output, _model, input) =>
                        input?.providerBilling?.unitCost ?? 0,
                },
            ],
        },
        resolutions: ["480p", "768p", "1080p"],
        aspectRatios: MINIMAX_H3_MAX_ASPECT_RATIOS,
        title: "MiniMax H3 Max",
        description:
            "Guide a video with images, clips, or audio references to create a scene with synchronized sound; extends a source video, returning it with the new footage appended.",
        inputModalities: ["text", "image", "video", "audio"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "start_frame",
            "end_frame",
            "audio_output",
            "reference_images",
            "reference_videos",
            "reference_audios",
        ],
        videoTasks: ["reference", "extend"],
        frameConflicts: "all",
        maxReferenceAudios: 3,
        // fal reference-to-video: 2-15 s per clip, 15 s total.
        audioInputConstraints: {
            min_seconds: 2,
            max_seconds: 15,
            max_total_seconds: 15,
        },
        minDuration: 5,
        maxDuration: 15,
        defaultDuration: 5,
        allowedDurations: [5, 10, 15],
    },
    "minimax/minimax-h3-max-turbo": {
        maxReferenceVideoSeconds: 15,
        holdUsage: minimaxH3MaxHold(0.025, 0.02),
        aliases: [],
        provider: "fal",
        publisher: "MiniMax",
        category: "video",
        addedDate: new Date("2026-09-04").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // fal reports resolution-weighted units for the selected resolution.
        // Keep output duration separate; charge the current endpoint price below.
        cost: { completionVideoSeconds: 0 },
        // Retain resolution selection for the catalog and analytics. All
        // resolutions are billed by provider units, not output duration.
        ...defineCostVariants(
            {
                "768p": { completionVideoSeconds: 0 },
                "1080p": { completionVideoSeconds: 0 },
            },
            matchResolution("768p", "1080p"),
            {
                "768p": {
                    label: "768p",
                    description:
                        "768p video billed from provider-reported units.",
                },
                "1080p": {
                    label: "1080p",
                    description:
                        "1080p video billed from provider-reported units.",
                },
            },
            "480p",
            [
                {
                    key: "resolution",
                    label: "Resolution",
                    values: { "": "480p", "768p": "768p", "1080p": "1080p" },
                },
            ],
        ),
        billing: {
            adjustments: [
                {
                    id: "fal.minimax_h3_max_turbo.provider_units.v1",
                    description:
                        "Provider cost including resolution and reference media",
                    kind: "video",
                    unit: "provider unit",
                    unitCost: 1,
                    publicPricing: {
                        label: "Provider cost",
                        quantity: 1,
                        unit: "USD",
                    },
                    countUnits: (_output, input) =>
                        input?.providerBilling?.units ?? 0,
                    resolveUnitCost: (_output, _model, input) =>
                        input?.providerBilling?.unitCost ?? 0,
                },
            ],
        },
        resolutions: ["480p", "768p", "1080p"],
        aspectRatios: MINIMAX_H3_MAX_ASPECT_RATIOS,
        title: "MiniMax H3 Max Turbo",
        description:
            "Quickly turn opening and closing images or reference media into a clip up to fifteen seconds long with synchronized sound; extends a source video, returning it with the new footage appended.",
        inputModalities: ["text", "image", "video", "audio"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "start_frame",
            "end_frame",
            "audio_output",
            "reference_images",
            "reference_videos",
            "reference_audios",
        ],
        videoTasks: ["reference", "extend"],
        frameConflicts: "all",
        maxReferenceAudios: 3,
        // fal reference-to-video: 2-15 s per clip, 15 s total.
        audioInputConstraints: {
            min_seconds: 2,
            max_seconds: 15,
            max_total_seconds: 15,
        },
        minDuration: 5,
        maxDuration: 15,
        defaultDuration: 5,
        allowedDurations: [5, 10, 15],
    },
    "black-forest-labs/flux.2-klein-4b": {
        aliases: ["flux-klein", "klein"],
        provider: "vast",
        publisher: "Black Forest Labs",
        category: "image",
        addedDate: new Date("2026-01-17").getTime(),
        priceMultiplier: 1,
        paidOnly: false,
        perUserRpm: 60,
        cost: {
            completionImageTokens: 0.005,
        },
        title: "FLUX.2 Klein 4B",
        description:
            "Quickly generate or edit an image up to 2.4 megapixels using reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 10, // Pollinations self-hosted route cap.
    },
    "prunaai/p-image": {
        aliases: ["pruna-image", "pruna", "p-image"],
        provider: "deepinfra",
        publisher: "Pruna",
        category: "image",
        addedDate: new Date("2026-03-14").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            completionImageTokens: 0.005, // per image
        },
        title: "P-Image",
        description:
            "Try out visual ideas quickly by turning short descriptions into image drafts.",
        inputModalities: ["text"],
        outputModalities: ["image"],
    },
    "prunaai/p-image-edit": {
        aliases: ["pruna-edit", "pruna-image-edit", "p-image-edit"],
        provider: "deepinfra",
        publisher: "Pruna",
        category: "image",
        addedDate: new Date("2026-03-14").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            completionImageTokens: 0.01, // per image
        },
        title: "P-Image-Edit",
        description:
            "Provide at least one source image and describe what to change, such as the background or colors.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 5, // Pollinations route cap.
    },
    "inferenceport-ai/lightning-image-turbo": {
        aliases: [],
        provider: "inferenceport",
        publisher: "InferencePort",
        category: "image",
        addedDate: new Date("2026-09-12").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        perUserRpm: 15,
        cost: {
            completionImageTokens: 0.02, // per image
        },
        sizes: ["1024x1024"],
        title: "Lightning Image Turbo",
        description:
            "Use up to two reference pictures to guide the image you describe.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 2,
    },
    // Both P-Video providers bill standard output seconds by resolution:
    // 720p $0.02/s and 1080p $0.04/s in standard mode.
    "prunaai/p-video": {
        aliases: [
            "pruna-video",
            "p-video-720p",
            "p-video-1080p",
            "pruna-video-1080p",
            "p-video",
        ],
        provider: "deepinfra",
        publisher: "Pruna",
        category: "video",
        selectableAspectRatios: VIDEO_STANDARD,
        addedDate: new Date("2026-03-14").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            completionVideoSeconds: 0.02, // 720p per second
        },
        ...defineCostVariants(
            {
                "1080p": {
                    completionVideoSeconds: 0.04,
                },
            },
            matchResolution("1080p"),
            {
                "1080p": {
                    label: "1080p",
                    description:
                        "Applies when the requested video resolution is 1080p.",
                },
            },
            "720p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "720p",
                        "1080p": "1080p",
                    },
                },
            ],
        ),
        resolutions: ["720p", "1080p"],
        title: "P-Video",
        description:
            "Turn a description or opening image into a short 720p or 1080p video.",
        inputModalities: ["text", "image"],
        outputModalities: ["video"],
        videoCapabilities: ["start_frame"],
        minDuration: 1,
        maxDuration: 10,
        defaultDuration: 5,
    },
    "prunaai/p-video-2-pro-replace": {
        aliases: [],
        provider: "replicate",
        publisher: "Pruna",
        category: "video",
        addedDate: new Date("2026-12-04").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: { completionVideoSeconds: 0.1 },
        ...defineCostVariants(
            {
                "480p": { completionVideoSeconds: 0.05 },
                "1080p": { completionVideoSeconds: 0.12 },
                "2k": { completionVideoSeconds: 0.14 },
                "4k": { completionVideoSeconds: 0.18 },
            },
            matchResolution("480p", "1080p", "2k", "4k"),
            {
                "480p": { label: "480p", description: "480p output." },
                "1080p": { label: "1080p", description: "1080p output." },
                "2k": { label: "2K", description: "2K output." },
                "4k": { label: "4K", description: "4K output." },
            },
            "768p",
            [
                {
                    key: "resolution",
                    label: "Resolution",
                    values: {
                        "": "768p",
                        "480p": "480p",
                        "1080p": "1080p",
                        "2k": "2K",
                        "4k": "4K",
                    },
                },
            ],
        ),
        aspectRatios: [],
        resolutions: ["768p", "480p", "1080p", "2k", "4k"],
        title: "P-Video-2-Pro-Replace",
        description:
            "Use photos to replace up to two people in a clip of 10 seconds or less. The result keeps the original length, scene, motion and soundtrack.",
        inputModalities: ["text", "image", "video"],
        outputModalities: ["video"],
        videoCapabilities: [
            "reference_images",
            "reference_videos",
            "audio_output",
        ],
        maxReferenceImages: 2,
        maxReferenceVideos: 1,
        minDuration: 1,
        defaultDuration: 5, // Estimate only. The source sets the output length.
        maxDuration: 10,
        billedSecondsFollowReference: true,
    },
    // Replicate bills each output second: $0.025 in draft mode, $0.045 at
    // full quality (model readme, checked 2026-12-18).
    "prunaai/p-video-edit": {
        aliases: [],
        provider: "replicate",
        publisher: "Pruna",
        category: "video",
        addedDate: new Date("2026-12-18").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: { completionVideoSeconds: 0.025 },
        ...defineCostVariants(
            { full: { completionVideoSeconds: 0.045 } },
            ({ input }) =>
                input?.quality === "high" || input?.quality === "hd"
                    ? "full"
                    : undefined,
            {
                full: {
                    label: "Full quality",
                    description: "Applies when quality is high.",
                },
            },
            "Draft",
            [
                {
                    key: "quality",
                    label: "Quality",
                    values: { "": "Draft", full: "Full" },
                },
            ],
        ),
        aspectRatios: [],
        // Measured on a draft edit (848x480 from a 640x360 source); the
        // provider takes no resolution input.
        resolutions: ["480p"],
        title: "P-Video Edit",
        description:
            "Change a clip of up to 15 seconds with a text instruction, optionally matching up to four reference photos. Keeps the source length, motion and soundtrack. Renders a fast draft unless quality is high.",
        inputModalities: ["text", "image", "video"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "reference_images",
            "reference_videos",
            "audio_output",
        ],
        videoTasks: ["edit"],
        maxReferenceImages: 4,
        maxReferenceVideos: 1,
        minDuration: 1,
        defaultDuration: 5, // Estimate only. The source sets the output length.
        maxDuration: 15,
        billedSecondsFollowReference: true,
    },
    "prunaai/p-video-2-pro-lipsync": {
        aliases: [],
        provider: "replicate",
        publisher: "Pruna",
        category: "video",
        addedDate: new Date("2026-12-04").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: { completionVideoSeconds: 0.025 },
        aspectRatios: [],
        resolutions: ["source"],
        title: "P-Video-2-Pro-Lipsync",
        description:
            "Dub a video with new speech while preserving the original framing and background. The clip ends at 60 seconds or when either input ends, whichever comes first.",
        inputModalities: ["video", "audio"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "reference_videos",
            "reference_audios",
            "audio_output",
        ],
        maxReferenceVideos: 1,
        maxReferenceAudios: 1,
        audioInputConstraints: { requires_reference_visual: true },
        minDuration: 1,
        maxDuration: 60,
        defaultDuration: 5, // Estimate only. The shorter input sets the output length.
        billedSecondsFollowReference: true,
    },
    "prunaai/p-video-upscale": {
        aliases: [],
        provider: "replicate",
        publisher: "Pruna",
        category: "video",
        addedDate: new Date("2026-12-04").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: { completionVideoSeconds: 0.007 },
        ...defineCostVariants(
            {
                "720p": { completionVideoSeconds: 0.0035 },
                "2k": { completionVideoSeconds: 0.014 },
                "4k": { completionVideoSeconds: 0.028 },
            },
            matchResolution("720p", "2k", "4k"),
            {
                "720p": { label: "720p", description: "Billed at 720p." },
                "2k": { label: "2K", description: "Billed at 2K." },
                "4k": { label: "4K", description: "Billed at 4K." },
            },
            "1080p",
            [
                {
                    key: "resolution",
                    label: "Returned resolution",
                    values: {
                        "": "1080p",
                        "720p": "720p",
                        "2k": "2K",
                        "4k": "4K",
                    },
                },
            ],
        ),
        aspectRatios: [],
        resolutions: ["1080p", "720p", "2k", "4k"],
        title: "P-Video Upscale Turbo",
        description:
            "Upscale a clip to 4K while preserving its length, aspect ratio and audio. Optionally increase the frame rate to 60 fps.",
        inputModalities: ["video"],
        outputModalities: ["video", "audio"],
        videoCapabilities: ["reference_videos", "audio_output"],
        maxReferenceVideos: 1,
        minDuration: 1,
        maxDuration: 100,
        defaultDuration: 5, // Estimate only. The source sets the output length.
        billedSecondsFollowReference: true,
    },
    "mirelo/sfx-2.0": {
        aliases: [],
        provider: "fal",
        publisher: "Mirelo AI",
        category: "video",
        selectableAspectRatios: [],
        addedDate: new Date("2026-10-15").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // fal's price per returned second from 2026-12-14, after Mirelo's
        // launch promo ($0.010) ended. Charges use fal's reported seconds at
        // its live endpoint price.
        cost: { completionVideoSeconds: 0.015 },
        // The output keeps the source video's dimensions.
        resolutions: ["source"],
        title: "Mirelo SFX 2.0",
        description:
            "Add sound effects to an existing video that match the action on screen.",
        inputModalities: ["text", "video"],
        outputModalities: ["video", "audio"],
        videoCapabilities: ["reference_videos", "audio_output"],
        maxReferenceVideos: 1,
        // Up to the first 120 seconds of the source; fal bills the seconds it returns.
        minDuration: 1,
        maxDuration: 120,
        defaultDuration: 120,
        billedSecondsFollowReference: true,
    },
} as const satisfies Record<string, ModelDefinition>;

export const IMAGE_SERVICES = mergeFallbacks(
    IMAGE_BASE_SERVICES,
    IMAGE_FALLBACKS,
);

const isVideoService = (svc: {
    outputModalities?: readonly string[];
}): boolean => svc.outputModalities?.includes("video") ?? false;

export const getVideoModelIds = (): string[] =>
    Object.keys(IMAGE_SERVICES).filter((id) =>
        isVideoService(IMAGE_SERVICES[id as ImageModelName]),
    );

export const getImageModelIds = (): string[] =>
    Object.keys(IMAGE_SERVICES).filter(
        (id) => !isVideoService(IMAGE_SERVICES[id as ImageModelName]),
    );
