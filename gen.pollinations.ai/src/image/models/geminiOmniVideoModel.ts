import { UpstreamError } from "@shared/error.ts";
import debug from "debug";
import googleCloudAuth from "@/text/auth/googleCloudAuth.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import { downloadUserImage } from "../utils/imageDownload.ts";
import type { VideoGenerationResult } from "./veoVideoModel.ts";

const logOps = debug("pollinations:gemini-omni:ops");

// Vertex model IDs, keyed by the public model ID.
const UPSTREAM_MODEL_IDS = {
    "google/gemini-omni-1.2-flash": "gemini-omni-1.2-flash",
} as const;
type GeminiOmniModel = keyof typeof UPSTREAM_MODEL_IDS;
const RESOLUTIONS = ["360p", "720p", "1080p", "4k"] as const;

type ModalityTokens = {
    modality?: "text" | "image" | "audio" | "video" | "document";
    tokens?: number;
};

type GeminiOmniResponse = {
    status?: string;
    error?: {
        message?: string;
    };
    usage?: {
        input_tokens_by_modality?: ModalityTokens[];
        output_tokens_by_modality?: ModalityTokens[];
        total_thought_tokens?: number;
        total_tokens?: number;
    };
    steps?: Array<{
        content?: Array<{
            type?: string;
            data?: string;
            mime_type?: string;
        }>;
    }>;
};

function tokensFor(
    rows: ModalityTokens[] | undefined,
    modality: ModalityTokens["modality"],
): number | undefined {
    const total = rows
        ?.filter((row) => row.modality === modality)
        .reduce((sum, row) => sum + (row.tokens ?? 0), 0);
    return total && total > 0 ? total : undefined;
}

// Vertex fetches only gs:// URIs, so media goes inline.
async function mediaInput(type: "image" | "video", url: string) {
    const { buffer, mimeType } = await downloadUserImage(url);
    return { type, data: buffer.toString("base64"), mime_type: mimeType };
}

/** Output shape shared by the Vertex route and its OpenRouter backup. */
export function geminiOmniShape(params: ImageParams) {
    return {
        duration: params.duration ?? 5,
        // params.ts limits resolution to the registry's list.
        resolution: (params.resolution ??
            "720p") as (typeof RESOLUTIONS)[number],
        aspectRatio:
            params.aspectRatio === "16:9" || params.aspectRatio === "9:16"
                ? params.aspectRatio
                : params.dimensionsExplicit && params.height > params.width
                  ? "9:16"
                  : "16:9",
    };
}

export async function callGeminiOmniAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<VideoGenerationResult> {
    const publicModel = safeParams.model as GeminiOmniModel;
    if (safeParams.fps !== undefined && safeParams.fps !== 24) {
        throw UpstreamError.fromProvider(400, {
            message: `${publicModel} outputs video at 24 FPS.`,
        });
    }
    const { duration, resolution, aspectRatio } = geminiOmniShape(safeParams);

    const projectId = getImageEnv("GOOGLE_PROJECT_ID");
    if (!projectId) {
        throw UpstreamError.fromProvider(500, {
            message: "GOOGLE_PROJECT_ID environment variable is required",
        });
    }
    const accessToken = await googleCloudAuth.getAccessToken();
    if (!accessToken) {
        throw UpstreamError.fromProvider(500, {
            message: "Failed to get Google Cloud access token",
        });
    }

    // Edit and extend change the first reference video, which Gemini Omni
    // takes as the only video; other modes use references as guidance.
    const referenceImages = safeParams.reference_images ?? [];
    const referenceVideos = safeParams.reference_videos ?? [];
    const taskType = safeParams.task_type;
    const followsSource = taskType === "edit" || taskType === "extend";
    if (followsSource && referenceVideos.length > 1) {
        throw UpstreamError.fromProvider(400, {
            message: `${publicModel} ${taskType} takes one video: pass only the source as reference_videos.`,
        });
    }
    const task = followsSource
        ? taskType
        : referenceImages.length || referenceVideos.length
          ? "reference_to_video"
          : safeParams.image.length
            ? "image_to_video"
            : "text_to_video";
    const input = [
        { type: "text" as const, text: prompt },
        ...(await Promise.all([
            ...safeParams.image.map((url) => mediaInput("image", url)),
            ...referenceVideos.map((url) => mediaInput("video", url)),
            ...referenceImages.map((url) => mediaInput("image", url)),
        ])),
    ];
    const endpoint = `https://aiplatform.googleapis.com/v1beta1/projects/${projectId}/locations/global/interactions`;
    const response = await fetchUpstream(endpoint, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            model: UPSTREAM_MODEL_IDS[publicModel],
            store: false,
            input,
            response_format: [
                {
                    type: "video",
                    resolution,
                    // The source sets the shape; an edit also keeps its length,
                    // and Vertex rejects an aspect ratio for edits.
                    ...(followsSource ? {} : { aspect_ratio: aspectRatio }),
                    ...(taskType === "edit"
                        ? {}
                        : { duration: `${duration}s` }),
                },
            ],
            generation_config: {
                seed: safeParams.seed,
                video_config: { task },
            },
        }),
        errorLabel: "Gemini Omni API request failed",
    });
    const data = (await response.json()) as GeminiOmniResponse;
    const video = data.steps
        ?.flatMap((step) => step.content ?? [])
        .find((content) => content.type === "video" && content.data);
    if (data.status !== "completed" || !video?.data) {
        const detail =
            data.error?.message ?? `status: ${data.status ?? "unknown"}`;
        throw UpstreamError.fromProvider(502, {
            message: `Gemini Omni API returned no completed video (${detail})`,
            requestUrl: new URL(endpoint),
        });
    }

    const inputUsage = data.usage?.input_tokens_by_modality;
    const outputUsage = data.usage?.output_tokens_by_modality;
    const promptTextTokens = tokensFor(inputUsage, "text");
    const promptImageTokens = tokensFor(inputUsage, "image");
    const promptVideoTokens = tokensFor(inputUsage, "video");
    const promptAudioTokens = tokensFor(inputUsage, "audio");
    const completionTextTokens = tokensFor(outputUsage, "text");
    const completionVideoTokens = tokensFor(outputUsage, "video");
    const completionReasoningTokens = data.usage?.total_thought_tokens;
    if (!completionVideoTokens) {
        // Vertex already made the video. Without an upstream status this
        // error skips the fallback, which would generate and pay again.
        throw new Error("Gemini Omni API returned no billable video usage");
    }
    const usage = {
        ...(promptTextTokens ? { promptTextTokens } : {}),
        ...(promptImageTokens ? { promptImageTokens } : {}),
        ...(promptVideoTokens ? { promptVideoTokens } : {}),
        ...(promptAudioTokens ? { promptAudioTokens } : {}),
        ...(completionTextTokens ? { completionTextTokens } : {}),
        completionVideoTokens,
        ...(completionReasoningTokens ? { completionReasoningTokens } : {}),
        ...(data.usage?.total_tokens
            ? { totalTokenCount: data.usage.total_tokens }
            : {}),
    };

    logOps("Gemini Omni generation complete", {
        task,
        duration,
        resolution,
        aspectRatio,
    });

    return {
        buffer: Buffer.from(video.data, "base64"),
        mimeType: video.mime_type ?? "video/mp4",
        durationSeconds: duration,
        trackingData: {
            actualModel: publicModel,
            usage,
        },
    };
}
