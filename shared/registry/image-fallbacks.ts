import { defineCostVariants, matchResolution } from "./cost-variants";
import type { FallbackMap } from "./merge-fallbacks";
import { flux31VideoCost, perMillion } from "./price-helpers";

/**
 * Fallback routes for the image catalog, keyed by the model they serve and
 * then by the id each route is registered under. Each route declares its
 * provider, paidOnly flag and any other overrides. See
 * `FallbackDefinition`.
 */
export const IMAGE_FALLBACKS = {
    "meta/muse-image-2": {
        "meta/muse-image-2:vercel": { provider: "vercel", paidOnly: true },
    },
    "meta/muse-video-2": {
        "meta/muse-video-2:vercel": {
            provider: "vercel",
            paidOnly: true,
            cost: { completionVideoSeconds: 0.08 },
        },
    },
    "alibaba/happywan": {
        "alibaba/happywan:replicate": {
            provider: "replicate",
            paidOnly: true,
            // Replicate has no discount. It reports billed seconds at the output
            // resolution, including reference video.
            cost: { completionVideoSeconds: 0.05 },
            costVariants: {
                "720p": { completionVideoSeconds: 0.1 },
                "1080p": { completionVideoSeconds: 0.2 },
            },
        },
    },
    "alibaba/happywan-prime": {
        "alibaba/happywan-prime:replicate": {
            provider: "replicate",
            paidOnly: true,
            // Reference video is weighted at 60% of the output rate.
            cost: { completionVideoSeconds: 0.068 },
            costVariants: {
                "720p": { completionVideoSeconds: 0.14 },
                "1080p": { completionVideoSeconds: 0.28 },
            },
        },
    },
    "prunaai/p-video": {
        "prunaai/p-video:replicate": { provider: "replicate", paidOnly: true },
    },
    "bytedance/seedance-2.5-flash": {
        "bytedance/seedance-2.5-flash:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            cost: { completionVideoTokens: perMillion(7 * 1.055) },
            costVariants: {
                "720p": { completionVideoTokens: perMillion(7 * 1.055) },
                video_in_480p: {
                    completionVideoTokens: perMillion(4.3 * 1.055),
                },
                video_in_720p: {
                    completionVideoTokens: perMillion(4.3 * 1.055),
                },
            },
        },
    },
    "bytedance/seedance-2.6": {
        "bytedance/seedance-2.6:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-12-18").getTime(),
            // OpenRouter rates equal Vercel's (2026-12-18), plus its 5.5% fee.
            // Seedance 2.6 forwards edit and extend to the pinned Seed provider.
            cost: { completionVideoTokens: perMillion(11.7 * 1.055) },
            costVariants: {
                "1080p": { completionVideoTokens: perMillion(12.8 * 1.055) },
                video_in_720p: {
                    completionVideoTokens: perMillion(7 * 1.055),
                },
                video_in_1080p: {
                    completionVideoTokens: perMillion(7.7 * 1.055),
                },
            },
        },
    },
    "bytedance/seedance-2.6-flash": {
        "bytedance/seedance-2.6-flash:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-12-22").getTime(),
            // OpenRouter Seed rates (2026-12-22), plus its 5.5% fee. They are
            // 25% above Vercel's.
            cost: {
                completionVideoSeconds: 0,
                completionVideoTokens: perMillion(4.7 * 1.055),
            },
            costVariants: {
                "1080p": { completionVideoTokens: perMillion(4.2 * 1.055) },
                video_in_720p: {
                    completionVideoTokens: perMillion(2.8 * 1.055),
                },
                video_in_1080p: {
                    completionVideoTokens: perMillion(2.5 * 1.055),
                },
            },
        },
    },
    "black-forest-labs/flux-3.1-video": {
        // OpenRouter high-tier list rates plus its 5.5% fee (2026-12-23).
        "black-forest-labs/flux-3.1-video:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            cost: flux31VideoCost(0.12 * 1.055),
            costVariants: {
                "1080p": flux31VideoCost(0.22 * 1.055),
                reference: flux31VideoCost(0.13 * 1.055),
                "1080p_reference": flux31VideoCost(0.23 * 1.055),
            },
        },
    },
    "minimax/minimax-h3-image": {
        "minimax/minimax-h3-image:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            cost: {
                promptTextTokens: perMillion(2.3 * 1.055),
                promptImageTokens: perMillion(1.5 * 1.055),
                completionImageTokens: perMillion(3.8 * 1.055),
            },
        },
    },
    "minimax/minimax-h3-image-highspeed": {
        "minimax/minimax-h3-image-highspeed:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            cost: {
                promptTextTokens: perMillion(2.3 * 1.055),
                promptImageTokens: perMillion(3 * 1.055),
                completionImageTokens: perMillion(7.6 * 1.055),
            },
        },
    },
    "kwaivgi/kling-v3.0-pro": {
        "kwaivgi/kling-v3.0-pro:fal": {
            provider: "fal",
            paidOnly: true,
            priceMultiplier: 1,
            cost: {
                completionVideoSeconds: 0.112,
                completionAudioSeconds: 0.056,
            },
        },
    },
    "lightricks/ltx-2.5-fast": {
        "lightricks/ltx-2.5-fast:fal": {
            provider: "fal",
            paidOnly: true,
            cost: { completionVideoSeconds: 0.09 },
            costVariants: {
                "1080p": { completionVideoSeconds: 0.13 },
                "2k": { completionVideoSeconds: 0.19 },
                "4k": { completionVideoSeconds: 0.3 },
            },
        },
    },
    "lightricks/ltx-2.5-pro": {
        "lightricks/ltx-2.5-pro:azure": {
            provider: "azure",
            paidOnly: true,
        },
    },
    "stability-ai/stable-diffusion-3.5-large": {
        "stability-ai/stable-diffusion-3.5-large:stability": {
            provider: "stability",
            paidOnly: true,
            cost: { completionImageTokens: 0.065 },
        },
    },
    "stability-ai/stable-image-core": {
        "stability-ai/stable-image-core:stability": {
            provider: "stability",
            paidOnly: true,
            cost: { completionImageTokens: 0.03 },
        },
    },
    "bytedance-seed/seedream-5-5": {
        "bytedance-seed/seedream-5-5:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            cost: {
                promptImageTokens: 0.008 * 1.055,
                completionImageTokens: 0.02 * 1.055,
            },
            costVariants: {
                "2k": {
                    promptImageTokens: 0.008 * 1.055,
                    completionImageTokens: 0.035 * 1.055,
                },
            },
        },
    },
    "bytedance/seedream-4.5": {
        "bytedance/seedream-4.5:openrouter": {
            // Same ByteDance host and rate plus OpenRouter's 5.5% credit fee.
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-12-24").getTime(),
            cost: { completionImageTokens: 0.04 * 1.055 },
        },
    },
    "bytedance/seedream-5.0-pro": {
        "bytedance/seedream-5.0-pro:replicate": {
            provider: "replicate",
            paidOnly: true,
            cost: { completionImageTokens: 0.09 },
        },
    },
    "google/gemini-omni-1.2-flash": {
        "google/gemini-omni-1.2-flash:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-12-18").getTime(),
            // Pinned to Google AI Studio at Vertex list rates, verified
            // 2026-12-18. Vercel serves Omni only as a text model. AI Studio
            // refuses uploaded video there, so edits, extensions and video
            // references have no backup.
        },
    },
    "google/gemini-nano-banana-3": {
        "google/gemini-nano-banana-3:vercel": {
            provider: "vercel",
            paidOnly: true,
            addedDate: new Date("2026-12-18").getTime(),
            // Pinned to Vertex, unlike the AI Studio primary, at Google list
            // rates, verified 2026-12-18.
            // The gateway drops `background` and returns an opaque PNG
            // (2026-12-24).
            supportsTransparency: false,
        },
    },
    "google/gemini-nano-banana-2.1": {
        "google/gemini-nano-banana-2.1:vercel": {
            provider: "vercel",
            paidOnly: true,
            // Pinned to Google. Gateway cached-input rate verified 2026-11-11.
            // Record the reported charge and keep the caller's Vertex price.
            cost: {
                promptTextTokens: perMillion(1.5),
                promptImageTokens: perMillion(1.5),
                promptCachedTokens: perMillion(0.15),
                completionTextTokens: perMillion(7.5),
                completionImageTokens: perMillion(30),
            },
        },
    },
    "alibaba/wan-2.7-image": {
        "alibaba/wan-2.7-image:replicate": {
            provider: "replicate",
            paidOnly: true,
        },
    },
    "alibaba/wan-3.0": {
        "alibaba/wan-3.0:fal": {
            provider: "fal",
            paidOnly: true,
            // fal lists Alibaba's per-second rates and also bills input video
            // seconds, so the route inherits the Alibaba cost sheet.
        },
    },
    "google/veo-3.1-fast": {
        "google/veo-3.1-fast:replicate": {
            provider: "replicate",
            paidOnly: true,
            // https://replicate.com/google/veo-3.1-fast: $0.10/s silent,
            // $0.15/s with audio at either resolution. Keep the caller's
            // Google quote; absorb the approved $0–$0.05/s fallback difference.
            cost: {
                completionVideoSeconds: 0.1,
                completionAudioSeconds: 0.05,
            },
        },
    },
    "openai/gpt-image-1-mini": {
        "openai/gpt-image-1-mini:openai": {
            provider: "openai",
            paidOnly: true,
            addedDate: new Date("2026-09-03").getTime(),
            // OpenAI shutdown_date.
            // Provider retires this route on 2026-12-01.
        },
    },
    "openai/gpt-image-1.5": {
        "openai/gpt-image-1.5:openai": {
            provider: "openai",
            paidOnly: true,
            addedDate: new Date("2026-09-03").getTime(),
            // OpenAI shutdown_date.
            // Provider retires this route on 2026-12-01.
        },
    },
    "openai/gpt-image-2": {
        "openai/gpt-image-2:openai": {
            provider: "openai",
            paidOnly: true,
            addedDate: new Date("2026-09-03").getTime(),
        },
    },
    "openai/gpt-image-2.5-flare": {
        "openai/gpt-image-2.5-flare:openai": {
            provider: "openai",
            paidOnly: true,
            addedDate: new Date("2026-09-14").getTime(),
        },
    },
    "openai/gpt-image-2.5-sunburst": {
        "openai/gpt-image-2.5-sunburst:openai": {
            provider: "openai",
            paidOnly: true,
            addedDate: new Date("2026-09-14").getTime(),
        },
    },
    "openai/gpt-image-2.6-flare": {
        "openai/gpt-image-2.6-flare:fal": {
            provider: "fal",
            paidOnly: true,
            cost: {},
        },
    },
    "openai/gpt-image-2.6-sunburst": {
        "openai/gpt-image-2.6-sunburst:fal": {
            provider: "fal",
            paidOnly: true,
            cost: {},
        },
    },
    "black-forest-labs/flux-3-image": {
        "black-forest-labs/flux-3-image:openrouter": {
            // Same BFL host and rates plus OpenRouter's 5.5% credit fee.
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-12-24").getTime(),
            cost: { completionImageTokens: 0.048 * 1.055 },
            costVariants: { "2k": { completionImageTokens: 0.1 * 1.055 } },
        },
    },
    "black-forest-labs/flux-3-1-image": {
        "black-forest-labs/flux-3-1-image:fal": {
            // fal lists the same rates; its receipts set our cost.
            provider: "fal",
            paidOnly: true,
        },
    },
    "black-forest-labs/flux.1-kontext-pro": {
        "black-forest-labs/flux.1-kontext-pro:replicate": {
            provider: "replicate",
            paidOnly: true,
            addedDate: new Date("2026-09-01").getTime(),
        },
    },
    "black-forest-labs/flux.1.1-pro": {
        "black-forest-labs/flux.1.1-pro:azure:sweden": {
            provider: "azure",
            paidOnly: false,
        },
        // Replicate's official model: $0.04 per output image (model page, 2026-10-24).
        "black-forest-labs/flux.1.1-pro:replicate": {
            provider: "replicate",
            paidOnly: true,
            addedDate: new Date("2026-10-24").getTime(),
        },
    },
    "black-forest-labs/flux.2-pro": {
        "black-forest-labs/flux.2-pro:replicate": {
            provider: "replicate",
            paidOnly: true,
            addedDate: new Date("2026-09-01").getTime(),
            billing: {
                adjustments: [
                    {
                        id: "replicate.flux_2_pro.run.v1",
                        description: "Replicate FLUX.2 Pro execution fee",
                        kind: "image",
                        unit: "generation",
                        unitCost: 0.015,
                        publicPricing: {
                            label: "Execution fee",
                            quantity: 1,
                            unit: "generation",
                        },
                        countUnits: () => 1,
                    },
                ],
            },
        },
    },
    "black-forest-labs/flux.2-max": {
        "black-forest-labs/flux.2-max:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-09-13").getTime(),
            // OpenRouter (BFL's own "black-forest-labs/us-3" deployment). The
            // handler records OpenRouter's reported usage.cost (plus the
            // 5.5% credit fee, #14895) as this route's cost, since BFL bills
            // tiered megapixels of the size it picks. These rates only
            // describe the route: $0.07 per output megapixel with the fee,
            // no input charge, no execution fee.
            cost: {
                promptImageTokens: 0,
                completionImageTokens: 0.07 * 1.055,
            },
            billing: {
                adjustments: [],
            },
        },
    },
    "qwen/qwen-image-3": {
        "qwen/qwen-image-3:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-10-14").getTime(),
            // OpenRouter's qwen/qwen-image-3-pro on Alibaba: the primary's
            // exact checkpoint. The handler records OpenRouter's reported
            // usage.cost plus the 5.5% credit fee; these rates describe the
            // route at 1K.
            cost: {
                promptImageTokens: 0.003 * 1.055,
                completionImageTokens: 0.04 * 1.055,
            },
            costVariants: {
                "2k": {
                    promptImageTokens: 0.003 * 1.055,
                    completionImageTokens: 0.075 * 1.055,
                },
            },
        },
    },
    "qwen/qwen-image-2.1-pro": {
        "qwen/qwen-image-2.1-pro:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-10-18").getTime(),
            // OpenRouter's Alibaba endpoint. Maintainer probe (2026-10-18):
            // usage.cost is $0.046 per image before the 5.5% credit fee, so this
            // route is above the $0.04 primary price. Up to 4 references.
            cost: {
                completionImageTokens: 0.046 * 1.055,
            },
        },
    },
    "prunaai/p-image": {
        // Replicate's official model: flat $0.005 per output image (model page, 2026-10-24).
        "prunaai/p-image:replicate": {
            provider: "replicate",
            paidOnly: true,
            addedDate: new Date("2026-10-24").getTime(),
        },
    },
    "prunaai/p-image-edit": {
        "prunaai/p-image-edit:replicate": {
            provider: "replicate",
            paidOnly: true,
            addedDate: new Date("2026-09-01").getTime(),
        },
    },
    "microsoft/mai-image-2.6-flash": {
        "microsoft/mai-image-2.6-flash:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-10-24").getTime(),
            // OpenRouter's only endpoint is Azure, at our deployment's rates.
            cost: {
                promptTextTokens: perMillion(1.75) * 1.055,
                promptImageTokens: perMillion(2.5) * 1.055,
                completionImageTokens: perMillion(19) * 1.055,
            },
        },
    },
    "google/gemini-2.5-flash-image": {
        "google/gemini-2.5-flash-image:vercel": {
            provider: "vercel",
            paidOnly: true,
            addedDate: new Date("2026-12-18").getTime(),
            // Pinned to Google AI Studio at Google list rates, verified 2026-12-18.
        },
        "google/gemini-2.5-flash-image:openrouter:vertex-global": {
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            addedDate: new Date("2026-09-21").getTime(),
            // OpenRouter expiration_date.
            // Provider retires this route on 2027-03-15.
            cost: {
                promptTextTokens: perMillion(0.3) * 1.055,
                promptImageTokens: perMillion(0.3) * 1.055,
                completionTextTokens: perMillion(2.5) * 1.055,
                completionImageTokens: perMillion(30) * 1.055,
            },
        },
    },
    "google/gemini-3.1-flash-image": {
        "google/gemini-3.1-flash-image:vercel": {
            provider: "vercel",
            paidOnly: true,
            addedDate: new Date("2026-12-18").getTime(),
            // Pinned to Google AI Studio at Google list rates, verified 2026-12-18.
        },
        "google/gemini-3.1-flash-image:openrouter:vertex-global": {
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            addedDate: new Date("2026-09-21").getTime(),
            cost: {
                promptTextTokens: perMillion(0.5) * 1.055,
                promptImageTokens: perMillion(0.5) * 1.055,
                completionTextTokens: perMillion(3) * 1.055,
                completionImageTokens: perMillion(60) * 1.055,
            },
        },
    },
    "google/gemini-3.1-flash-lite-image": {
        "google/gemini-3.1-flash-lite-image:vercel": {
            provider: "vercel",
            paidOnly: true,
            addedDate: new Date("2026-12-18").getTime(),
            // Pinned to Google AI Studio at Google list rates, verified 2026-12-18.
        },
        "google/gemini-3.1-flash-lite-image:openrouter:vertex-global": {
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            addedDate: new Date("2026-09-21").getTime(),
            cost: {
                promptTextTokens: perMillion(0.25) * 1.055,
                promptImageTokens: perMillion(0.25) * 1.055,
                completionTextTokens: perMillion(1.5) * 1.055,
                completionImageTokens: perMillion(30) * 1.055,
            },
        },
    },
    "google/gemini-3-pro-image": {
        "google/gemini-3-pro-image:vercel": {
            provider: "vercel",
            paidOnly: true,
            addedDate: new Date("2026-12-18").getTime(),
            // Pinned to Google AI Studio at Google list rates, verified 2026-12-18.
        },
        "google/gemini-3-pro-image:openrouter:ai-studio-global": {
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 1,
            addedDate: new Date("2026-09-21").getTime(),
            cost: {
                promptTextTokens: perMillion(2) * 1.055,
                promptImageTokens: perMillion(2) * 1.055,
                completionTextTokens: perMillion(12) * 1.055,
                completionImageTokens: perMillion(120) * 1.055,
            },
        },
    },
    "black-forest-labs/flux.1-schnell": {
        "black-forest-labs/flux.1-schnell:deepinfra": {
            provider: "deepinfra",
            paidOnly: true,
            addedDate: new Date("2026-09-01").getTime(),
            // Per 1024² image at 4 steps; the handler records DeepInfra's
            // reported charge, which scales with image area.
            cost: { completionImageTokens: 0.002 },
        },
    },
    "krea/krea-2-medium": {
        "krea/krea-2-medium:replicate": {
            provider: "replicate",
            paidOnly: true,
            addedDate: new Date("2026-09-01").getTime(),
        },
    },
    "bytedance/seedream-5.0-lite": {
        "bytedance/seedream-5.0-lite:fal": {
            provider: "fal",
            paidOnly: true,
            addedDate: new Date("2026-09-01").getTime(),
            maxReferenceImages: 10,
        },
    },
    "black-forest-labs/flux.2-klein-4b": {
        "black-forest-labs/flux.2-klein-4b:fal": {
            provider: "fal",
            paidOnly: true,
            addedDate: new Date("2026-12-05").getTime(),
            // fal bills $0.005/MP (edit $0.01/MP); larger and edited images
            // cost more than the caller's $0.005 and are absorbed.
            maxReferenceImages: 4,
        },
    },
    "heygen/heygen-avatar-6": {
        "heygen/heygen-avatar-6:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            cost: { completionVideoSeconds: 0.1 * 1.055 },
            costVariants: { "2k": { completionVideoSeconds: 0.145 * 1.055 } },
        },
    },
    "heygen/heygen-avatar-6-turbo": {
        "heygen/heygen-avatar-6-turbo:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-11-20").getTime(),
            cost: { completionVideoSeconds: 0.05 * 1.055 },
            ...defineCostVariants(
                { "2k": { completionVideoSeconds: 0.0875 * 1.055 } },
                matchResolution("2k"),
                {
                    "2k": {
                        label: "2K",
                        description: "Applies at 2K resolution.",
                    },
                },
                "1080p",
            ),
        },
    },
    "heygen/heygen-video-1": {
        "heygen/heygen-video-1:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-10-24").getTime(),
            // OpenRouter HeyGen rates ($0.02/s at 480p, $0.035/s at 768p,
            // verified 2026-12-20), plus the 5.5% credit fee.
            // The handler bills OpenRouter's reported cost.
            cost: { completionVideoSeconds: 0.02 * 1.055 },
            ...defineCostVariants(
                { "768p": { completionVideoSeconds: 0.035 * 1.055 } },
                matchResolution("768p"),
                {
                    "768p": {
                        label: "768p",
                        description:
                            "Applies when the requested video resolution is 768p.",
                    },
                },
                "480p",
            ),
        },
    },
    "x-ai/grok-imagine-video": {
        "x-ai/grok-imagine-video:fal": {
            provider: "fal",
            paidOnly: true,
            cost: {
                promptImageTokens: 0.002,
                completionVideoSeconds: 0.07,
            },
        },
    },
    "x-ai/grok-imagine-video-1.5": {
        "x-ai/grok-imagine-video-1.5:fal": {
            provider: "fal",
            paidOnly: true,
            addedDate: new Date("2026-09-01").getTime(),
            cost: {
                promptImageTokens: 0.01, // per start-frame image
                completionVideoSeconds: 0.14, // per sec at 720p
            },
            costVariants: {
                "480p": {
                    completionVideoSeconds: 0.08,
                },
                "1080p": {
                    completionVideoSeconds: 0.25,
                },
            },
        },
    },
    "x-ai/grok-imagine-image-2.0": {
        "x-ai/grok-imagine-image-2.0:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-10-24").getTime(),
            cost: {
                promptImageTokens: 0.01 * 1.055,
                completionImageTokens: 0.06 * 1.055, // medium, 1K
            },
            costVariants: {
                low_1k: {
                    promptImageTokens: 0.01 * 1.055,
                    completionImageTokens: 0.04 * 1.055,
                },
                low_2k: {
                    promptImageTokens: 0.01 * 1.055,
                    completionImageTokens: 0.06 * 1.055,
                },
                medium_2k: {
                    promptImageTokens: 0.01 * 1.055,
                    completionImageTokens: 0.08 * 1.055,
                },
            },
        },
    },
    "x-ai/grok-imagine-video-1.5-lite": {
        "x-ai/grok-imagine-video-1.5-lite:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-10-06").getTime(),
            cost: {
                promptImageTokens: 0.01 * 1.055, // per start-frame image
                completionVideoSeconds: 0.03 * 1.055, // per sec at 720p
            },
            costVariants: {
                "480p": {
                    completionVideoSeconds: 0.02 * 1.055,
                },
                "1080p": {
                    completionVideoSeconds: 0.14 * 1.055,
                },
            },
        },
    },
    "alibaba/wan-2.6": {
        "alibaba/wan-2.6:replicate": { provider: "replicate", paidOnly: true },
        "alibaba/wan-2.6:fal": {
            provider: "fal",
            paidOnly: true,
            addedDate: new Date("2026-09-01").getTime(),
        },
    },
    "alibaba/wan-2.2-fast": {
        // Replicate is fallback-only: its 4xx rate (~48%, 2026-10-21
        // /models/status) is terminal (400/422 don't retry), so it must not
        // be tried first. No :fal route: primary is already Fal, and a
        // same-endpoint auto-retry would only regenerate on shared Fal faults.
        "alibaba/wan-2.2-fast:replicate": {
            provider: "replicate",
            paidOnly: true,
        },
    },
    "bytedance/seedance-1-pro-fast": {
        "bytedance/seedance-1-pro-fast:replicate": {
            provider: "replicate",
            paidOnly: true,
            addedDate: new Date("2026-10-24").getTime(),
            // Replicate per-second rates by resolution (2026-10-24).
            cost: { completionVideoSeconds: 0.025 },
            ...defineCostVariants(
                {
                    "480p": { completionVideoSeconds: 0.015 },
                    "1080p": { completionVideoSeconds: 0.06 },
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
            ),
        },
    },
    "recraft/recraft-v4.1-pro-vector": {
        "recraft/recraft-v4.1-pro-vector:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: Date.parse("2026-11-20"),
            // OpenRouter fixed $0.30 per SVG plus 5.5% credit fee.
            cost: { completionImageTokens: 0.3 * 1.055 },
        },
    },
    "recraft/recraft-v4.1-flash": {
        "recraft/recraft-v4.1-flash:openrouter": {
            provider: "openrouter",
            paidOnly: true,
            addedDate: new Date("2026-10-24").getTime(),
            // $0.007 per image plus the 5.5% OpenRouter credit fee.
            cost: { completionImageTokens: 0.007 * 1.055 },
        },
    },
    "tongyi-mai/z-image-turbo": {
        "tongyi-mai/z-image-turbo:fal": {
            provider: "fal",
            paidOnly: true,
            addedDate: new Date("2026-08-10").getTime(),
            // Fal bills $0.005 per output megapixel, rounded up per image; the
            // handler passes fal's reported count as `megapixels`. The token
            // line stays at zero; the adjustment below records the exact
            // provider cost while the caller keeps the public zimage flat price.
            cost: {
                completionImageTokens: 0,
            },
            billing: {
                adjustments: [
                    {
                        id: "fal.zimage.output_megapixels.v1",
                        description: "Fal output image megapixels",
                        kind: "image",
                        unit: "megapixel",
                        unitCost: 0.005,
                        publicPricing: {
                            label: "Output megapixels",
                            quantity: 1,
                            unit: "megapixel",
                        },
                        countUnits: (_output, input) =>
                            Math.max(0, input?.megapixels ?? 0),
                    },
                ],
            },
        },
    },
} as const satisfies FallbackMap;
