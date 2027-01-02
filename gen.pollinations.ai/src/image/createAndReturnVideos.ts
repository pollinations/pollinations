import type { MediaMeasurements } from "./quote.ts";
/**
 * Video generation handler for Pollinations
 * Separate from image logic - no logo processing, no JPEG conversion, no EXIF metadata
 */

import { getVideoModelIds } from "@shared/registry/image.ts";
import debug from "debug";
import { callAlibabaVideo } from "./models/alibabaVideoModel.ts";
import {
    callFalFallbackVideo,
    callMireloSfxAPI,
} from "./models/falFallbackMediaModel.ts";
import {
    callFlux31VideoAPI,
    callFluxMaxVideoAPI,
} from "./models/fluxMaxVideoModel.ts";
import { callGeminiOmniAPI } from "./models/geminiOmniVideoModel.ts";
import { callGrokReplicateVideoAPI } from "./models/grokReplicateVideoModel.ts";
import {
    callHappyWanAPI,
    callHappyWanFalAPI,
} from "./models/happyWanVideoModel.ts";
import { callHeygenAvatar6 } from "./models/heygenAvatar6Model.ts";
import { callKlingVideoAPI } from "./models/klingVideoModel.ts";
import { callLtxFastVideo } from "./models/ltxFastVideoModel.ts";
import { callLtxVideo } from "./models/ltxVideoModel.ts";
import {
    callMinimaxH3API,
    callMinimaxH3MaxAPI,
    callMinimaxH3MaxTurboAPI,
} from "./models/minimaxH3Model.ts";
import { callMuseVideoVercelAPI } from "./models/museVideoVercelModel.ts";
import {
    callHappyHorseAPI,
    callHeyGenVideoAPI,
    callOpenRouterFlux31VideoAPI,
    callOpenRouterGeminiOmniAPI,
    callOpenRouterGrokVideoAPI,
    callOpenRouterSeedanceAPI,
} from "./models/openRouterVideoModel.ts";
import {
    callPrunaEditAPI,
    callPrunaLipsyncAPI,
    callPrunaReplaceAPI,
    callPrunaUpscaleTurboAPI,
    callPrunaVideoAPI,
} from "./models/prunaModel.ts";
import { callSeedance25API } from "./models/seedance25VideoModel.ts";
import { callVercelSeedanceAPI } from "./models/seedanceFlashVercelModel.ts";
import { callSeedanceProAPI } from "./models/seedanceReplicateVideoModel.ts";
import { callSeedanceV2API } from "./models/seedanceV2VideoModel.ts";
import {
    callVeoAPI,
    callVeoReplicateAPI,
    type StreamedVideoGenerationResult,
    type VideoGenerationResult,
} from "./models/veoVideoModel.ts";
import { callWan3FalAPI } from "./models/wan3FalVideoModel.ts";
import {
    callWanAPI,
    callWanFastAPI,
    callWanProAPI,
} from "./models/wanVideoModel.ts";
import { callXaiVideoAPI } from "./models/xaiVideoModel.ts";
import type { ImageParams } from "./params.ts";

export type { StreamedVideoGenerationResult, VideoGenerationResult };

const logOps = debug("pollinations:video:ops");
const VIDEO_MODEL_IDS = new Set(getVideoModelIds());

export async function createAndReturnVideo(
    prompt: string,
    safeParams: ImageParams,
    measured?: MediaMeasurements,
): Promise<VideoGenerationResult | StreamedVideoGenerationResult> {
    logOps("Starting video generation", safeParams.model);

    let result: VideoGenerationResult | StreamedVideoGenerationResult;
    switch (safeParams.model) {
        case "google/gemini-omni-1.2-flash":
            result = await callGeminiOmniAPI(prompt, safeParams);
            break;
        case "google/gemini-omni-1.2-flash:openrouter":
            result = await callOpenRouterGeminiOmniAPI(prompt, safeParams);
            break;
        case "google/veo-3.1-fast":
            result = await callVeoAPI(prompt, safeParams);
            break;
        case "google/veo-3.1-fast:replicate":
            result = await callVeoReplicateAPI(prompt, safeParams);
            break;
        case "bytedance/seedance-1-pro-fast:replicate":
            result = await callSeedanceProAPI(prompt, safeParams);
            break;
        case "bytedance/seedance-1-pro-fast":
        case "alibaba/wan-2.6:fal":
        case "alibaba/wan-2.2-fast":
        case "x-ai/grok-imagine-video:fal":
        case "x-ai/grok-imagine-video-1.5:fal":
        case "heygen/heygen-video-1":
        case "meta/muse-video-2":
            result = await callFalFallbackVideo(prompt, safeParams);
            break;
        case "meta/muse-video-2:vercel":
            result = await callMuseVideoVercelAPI(prompt, safeParams);
            break;
        case "heygen/heygen-avatar-6":
        case "heygen/heygen-avatar-6:openrouter":
        case "heygen/heygen-avatar-6-turbo":
        case "heygen/heygen-avatar-6-turbo:openrouter":
            result = await callHeygenAvatar6(prompt, safeParams);
            break;
        case "mirelo/sfx-2.0":
            result = await callMireloSfxAPI(prompt, safeParams);
            break;
        case "bytedance/seedance-2.0":
        case "bytedance/seedance-2.0-mini":
        case "bytedance/seedance-2.0-fast":
            result = await callSeedanceV2API(prompt, safeParams);
            break;
        case "alibaba/wan-2.6":
            result = await callAlibabaVideo(prompt, safeParams, "2.6");
            break;
        case "alibaba/wan-2.6:replicate":
            result = await callWanAPI(prompt, safeParams);
            break;
        case "alibaba/wan-2.2-fast:replicate":
            result = await callWanFastAPI(prompt, safeParams);
            break;
        case "alibaba/wan-2.7":
            result = await callWanProAPI(prompt, safeParams);
            break;
        case "alibaba/wan-3.0":
            result = await callAlibabaVideo(prompt, safeParams, "3.0");
            break;
        case "alibaba/wan-3.0:fal":
            result = await callWan3FalAPI(prompt, safeParams);
            break;
        case "alibaba/happywan":
            result = await callHappyWanFalAPI(prompt, safeParams, "standard");
            break;
        case "alibaba/happywan-prime":
            result = await callHappyWanFalAPI(prompt, safeParams, "prime");
            break;
        case "alibaba/happywan:replicate":
            result = await callHappyWanAPI(prompt, safeParams, "standard");
            break;
        case "alibaba/happywan-prime:replicate":
            result = await callHappyWanAPI(prompt, safeParams, "prime");
            break;
        case "prunaai/p-video":
        case "prunaai/p-video:replicate":
            result = await callPrunaVideoAPI(prompt, safeParams);
            break;
        case "prunaai/p-video-upscale":
            result = await callPrunaUpscaleTurboAPI(safeParams);
            break;
        case "prunaai/p-video-2-pro-lipsync":
            result = await callPrunaLipsyncAPI(safeParams);
            break;
        case "prunaai/p-video-2-pro-replace":
            result = await callPrunaReplaceAPI(prompt, safeParams, measured);
            break;
        case "prunaai/p-video-edit":
            result = await callPrunaEditAPI(prompt, safeParams, measured);
            break;
        case "x-ai/grok-imagine-video":
            result = await callGrokReplicateVideoAPI(prompt, safeParams);
            break;
        case "x-ai/grok-imagine-video-1.5-lite:openrouter":
            result = await callOpenRouterGrokVideoAPI(prompt, safeParams);
            break;
        case "kwaivgi/kling-v3.0-std":
        case "kwaivgi/kling-v3.0-pro":
        case "kwaivgi/kling-v4.0-flash":
        case "kwaivgi/kling-v3.0-pro:fal":
            result = await callKlingVideoAPI(
                prompt,
                safeParams,
                safeParams.model,
            );
            break;
        case "lightricks/ltx-2.5-pro":
        case "lightricks/ltx-2.5-pro:azure":
            result = await callLtxVideo(prompt, safeParams);
            break;
        case "lightricks/ltx-2.5-fast":
        case "lightricks/ltx-2.5-fast:fal":
            result = await callLtxFastVideo(prompt, safeParams);
            break;
        case "black-forest-labs/flux-3-max":
            result = await callFluxMaxVideoAPI(prompt, safeParams);
            break;
        case "black-forest-labs/flux-3.1-video":
            result = await callFlux31VideoAPI(prompt, safeParams);
            break;
        case "black-forest-labs/flux-3.1-video:openrouter":
            result = await callOpenRouterFlux31VideoAPI(prompt, safeParams);
            break;
        case "x-ai/grok-imagine-video-1.5":
            result = await callXaiVideoAPI(
                prompt,
                safeParams,
                "grok-imagine-video-1.5",
            );
            break;
        case "x-ai/grok-imagine-video-1.5-lite":
            result = await callXaiVideoAPI(
                prompt,
                safeParams,
                "grok-imagine-video-1.5-lite",
            );
            break;
        case "bytedance/seedance-2.5-flash":
        case "bytedance/seedance-2.6":
        case "bytedance/seedance-2.6-flash":
            result = await callVercelSeedanceAPI(prompt, safeParams);
            break;
        case "bytedance/seedance-2.5-flash:openrouter":
        case "bytedance/seedance-2.6:openrouter":
        case "bytedance/seedance-2.6-flash:openrouter":
            result = await callOpenRouterSeedanceAPI(prompt, safeParams);
            break;
        case "bytedance/seedance-2.5":
            result = await callSeedance25API(prompt, safeParams);
            break;
        case "alibaba/happyhorse-1.1":
            result = await callHappyHorseAPI(prompt, safeParams);
            break;
        case "heygen/heygen-video-1:openrouter":
            result = await callHeyGenVideoAPI(prompt, safeParams);
            break;
        case "minimax/minimax-h3":
            result = await callMinimaxH3API(prompt, safeParams);
            break;
        case "minimax/minimax-h3-max":
            result = await callMinimaxH3MaxAPI(
                prompt,
                safeParams,
                measured?.falPrice,
            );
            break;
        case "minimax/minimax-h3-max-turbo":
            result = await callMinimaxH3MaxTurboAPI(
                prompt,
                safeParams,
                measured?.falPrice,
            );
            break;
        default:
            throw new Error(
                `Video generation not supported for model: ${safeParams.model}`,
            );
    }

    logOps("Video generation complete:", {
        durationSeconds: result.durationSeconds,
        bytes: "stream" in result ? result.length : result.buffer.length,
    });
    return result;
}

/**
 * Check if a model is a video model by looking at the shared registry.
 */
export function isVideoModel(model: string): boolean {
    return VIDEO_MODEL_IDS.has(model);
}
