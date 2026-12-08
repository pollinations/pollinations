import { UpstreamError } from "@shared/error.ts";
import debug from "debug";
import googleCloudAuth from "@/text/auth/googleCloudAuth.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { sleep } from "../util.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import { downloadUserImage, toDataUri } from "../utils/imageDownload.ts";
import {
    runReplicatePrediction,
    toReplicateUpstreamError,
} from "../utils/replicateClient.ts";
import type { TrackingData } from "../utils/trackingHeaders.ts";

// Logger
const logOps = debug("pollinations:veo:ops");
const logError = debug("pollinations:veo:error");

/**
 * Helper to download and encode an image for Veo API
 */
async function processImageForVeo(
    imageUrl: string,
    label: string,
): Promise<{ bytesBase64Encoded: string; mimeType: string }> {
    try {
        const { buffer, mimeType } = await downloadUserImage(imageUrl);
        logOps(`${label} processed successfully, mimeType:`, mimeType);
        return { bytesBase64Encoded: buffer.toString("base64"), mimeType };
    } catch (error) {
        const errorMessage =
            error instanceof Error ? error.message : String(error);
        logError(`Error processing ${label}:`, errorMessage);
        throw UpstreamError.fromProvider(400, {
            message: `Failed to process ${label}: ${errorMessage}`,
        });
    }
}

// Explicit aspectRatio wins; otherwise only caller-set dimensions pick the
// orientation, with square dimensions and omitted dimensions defaulting wide.
function veoAspectRatio(params: ImageParams): "16:9" | "9:16" {
    if (params.aspectRatio === "16:9" || params.aspectRatio === "9:16") {
        return params.aspectRatio;
    }
    return params.dimensionsExplicit && params.height > params.width
        ? "9:16"
        : "16:9";
}

// Veo API constants
const LOCATION = "us-central1"; // Veo is only available in us-central1
const MODEL_ID = "veo-3.1-fast-generate-001";

/**
 * Result of video generation
 */
export interface VideoGenerationResult {
    buffer: Buffer;
    mimeType: string;
    durationSeconds: number;
    trackingData: TrackingData & { actualModel: string };
}

export type StreamedVideoGenerationResult = Omit<
    VideoGenerationResult,
    "buffer"
> & {
    stream: ReadableStream<Uint8Array>;
    length: number;
};

interface VeoOperationResponse {
    name?: string;
    done?: boolean;
    error?: {
        code: number;
        message: string;
    };
    response?: {
        videos?: Array<{
            bytesBase64Encoded?: string;
            gcsUri?: string;
            mimeType?: string;
        }>;
    };
    metadata?: unknown;
}

/**
 * Generates a Veo 3.1 Fast video at the explicitly selected resolution.
 * @param {"720p" | "1080p"} resolution - Upstream resolution
 * @param {string} prompt - The prompt for video generation
 * @param {ImageParams} safeParams - The parameters for video generation
 * @returns {Promise<VideoGenerationResult>}
 */
const generateVeoVideo = async (
    resolution: "720p" | "1080p",
    prompt: string,
    safeParams: ImageParams,
): Promise<VideoGenerationResult> => {
    const PROJECT_ID = getImageEnv("GOOGLE_PROJECT_ID");

    if (!PROJECT_ID) {
        throw UpstreamError.fromProvider(500, {
            message: "GOOGLE_PROJECT_ID environment variable is required",
        });
    }

    logOps("Calling Veo API with prompt:", prompt);

    // Get access token
    const accessToken = await googleCloudAuth.getAccessToken();
    if (!accessToken) {
        throw UpstreamError.fromProvider(500, {
            message: "Failed to get Google Cloud access token",
        });
    }

    // Determine video parameters - pass through to Veo API, let it validate
    const durationSeconds = safeParams.duration || 4;
    // Audio is disabled by default - user must explicitly pass audio=true to enable
    const generateAudio = safeParams.audio === true;
    const aspectRatio = veoAspectRatio(safeParams);

    // Check for input image (image-to-video)
    const hasImage = safeParams.image && safeParams.image.length > 0;

    // Check if we have a second image for last frame interpolation
    const hasLastFrame =
        Array.isArray(safeParams.image) && safeParams.image.length > 1;

    logOps("Video params:", {
        durationSeconds,
        aspectRatio,
        generateAudio,
        resolution,
        hasImage,
        hasLastFrame,
    });

    // Build instance object
    const instance: {
        prompt: string;
        image?: { bytesBase64Encoded: string; mimeType: string };
        lastFrame?: { bytesBase64Encoded: string; mimeType: string };
    } = {
        prompt: prompt,
    };

    // Add image for I2V generation (Veo supports 1 reference image as first frame)
    if (hasImage) {
        const imageUrl = Array.isArray(safeParams.image)
            ? safeParams.image[0]
            : safeParams.image;
        logOps("Adding first frame image for I2V:", imageUrl);
        instance.image = await processImageForVeo(imageUrl, "first frame");
    }

    // Add lastFrame for video interpolation (image[1] = last frame)
    if (hasLastFrame) {
        const lastFrameUrl = safeParams.image[1];
        logOps("Adding last frame image for interpolation:", lastFrameUrl);
        instance.lastFrame = await processImageForVeo(
            lastFrameUrl,
            "last frame",
        );
    }

    // Build request body
    const requestBody = {
        instances: [instance],
        parameters: {
            sampleCount: 1,
            durationSeconds: durationSeconds,
            aspectRatio: aspectRatio,
            personGeneration: "allow_all",
            addWatermark: true,
            generateAudio: generateAudio,
            resolution: resolution,
        },
    };

    // Log request (hide base64)
    const logSafeRequest = {
        ...requestBody,
        instances: requestBody.instances.map((inst) => ({
            ...inst,
            image: inst.image
                ? { ...inst.image, bytesBase64Encoded: "[BASE64]" }
                : undefined,
            lastFrame: inst.lastFrame
                ? { ...inst.lastFrame, bytesBase64Encoded: "[BASE64]" }
                : undefined,
        })),
    };
    logOps("Veo API request body:", JSON.stringify(logSafeRequest, null, 2));

    // Step 1: Start video generation with predictLongRunning

    const generateEndpoint = `https://${LOCATION}-aiplatform.googleapis.com/v1/projects/${PROJECT_ID}/locations/${LOCATION}/publishers/google/models/${MODEL_ID}:predictLongRunning`;
    logOps("Generate endpoint:", generateEndpoint);

    const generateResponse = await fetchUpstream(generateEndpoint, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${accessToken}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify(requestBody),
        errorLabel: "Veo API request failed",
    });

    const generateData: VeoOperationResponse = await generateResponse.json();
    logOps("Generate response:", JSON.stringify(generateData, null, 2));

    if (!generateData.name) {
        throw UpstreamError.fromProvider(500, {
            message: "Veo API did not return operation name",
            requestUrl: new URL(generateEndpoint),
        });
    }

    // Step 2: Poll for completion using fetchPredictOperation

    const videoBuffer = await pollVeoOperation(generateData.name, accessToken);

    return {
        buffer: videoBuffer,
        mimeType: "video/mp4",
        durationSeconds: durationSeconds,
        trackingData: {
            actualModel: "google/veo-3.1-fast",
            usage: {
                completionVideoSeconds: durationSeconds,
                ...(generateAudio
                    ? { completionAudioSeconds: durationSeconds }
                    : {}),
            },
        },
    };
};

/** Veo 3.1 Fast; request resolution defaults to the 720p base tier. */
export const callVeoAPI = (
    prompt: string,
    safeParams: ImageParams,
): Promise<VideoGenerationResult> =>
    generateVeoVideo(
        safeParams.resolution === "1080p" ? "1080p" : "720p",
        prompt,
        safeParams,
    );

/** Same Veo family through Replicate, using its shared prediction client. */
export async function callVeoReplicateAPI(
    prompt: string,
    params: ImageParams,
): Promise<VideoGenerationResult> {
    const generateAudio = params.audio === true;
    try {
        const { output, videoOutputDurationSeconds } =
            await runReplicatePrediction<Record<string, unknown>, string>({
                model: "google/veo-3.1-fast",
                input: {
                    prompt,
                    duration: params.duration ?? 4,
                    resolution: params.resolution ?? "720p",
                    aspect_ratio: veoAspectRatio(params),
                    generate_audio: generateAudio,
                    ...(params.image[0]
                        ? { image: await toDataUri(params.image[0]) }
                        : {}),
                    ...(params.image[1]
                        ? { last_frame: await toDataUri(params.image[1]) }
                        : {}),
                },
            });
        const response = await fetchUpstream(output, {
            errorLabel: "Failed to download Veo video",
        }).catch((error: unknown) => {
            // The prediction succeeded, so Replicate billed the output
            // seconds (and audio when requested); a failed download still
            // settles them.
            const durationSeconds =
                videoOutputDurationSeconds ?? params.duration ?? 4;
            throw Object.assign(error as object, {
                billedUsage: {
                    completionVideoSeconds: durationSeconds,
                    ...(generateAudio
                        ? { completionAudioSeconds: durationSeconds }
                        : {}),
                },
            });
        });
        const durationSeconds =
            videoOutputDurationSeconds ?? params.duration ?? 4;
        return {
            buffer: Buffer.from(await response.arrayBuffer()),
            mimeType: "video/mp4",
            durationSeconds,
            trackingData: {
                actualModel: params.model,
                usage: {
                    completionVideoSeconds: durationSeconds,
                    ...(generateAudio
                        ? { completionAudioSeconds: durationSeconds }
                        : {}),
                },
            },
        };
    } catch (error) {
        throw toReplicateUpstreamError(error, "Veo generation failed");
    }
}

/**
 * Poll Veo operation until completion using fetchPredictOperation
 * @param {string} operationName - The operation name from generate response
 * @param {string} accessToken - Google Cloud access token
 * @returns {Promise<Buffer>} - The video buffer
 */
async function pollVeoOperation(
    operationName: string,
    accessToken: string,
): Promise<Buffer> {
    const PROJECT_ID = getImageEnv("GOOGLE_PROJECT_ID");

    // Extract model from operation name
    const modelMatch = operationName.match(/models\/([^/]+)\/operations/);
    const model = modelMatch ? modelMatch[1] : MODEL_ID;

    const pollUrl = `https://${LOCATION}-aiplatform.googleapis.com/v1/projects/${PROJECT_ID}/locations/${LOCATION}/publishers/google/models/${model}:fetchPredictOperation`;
    logOps("Poll URL:", pollUrl);

    const maxAttempts = 90; // 3 minutes max
    let delayMs = 2000;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        logOps(`Poll attempt ${attempt}/${maxAttempts}...`);

        const pollResponse = await fetch(pollUrl, {
            method: "POST",
            headers: {
                "Authorization": `Bearer ${accessToken}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                operationName: operationName,
            }),
        });

        if (!pollResponse.ok) {
            const errorText = await pollResponse.text();
            logError("Poll error:", pollResponse.status, errorText);
            // Continue polling on non-fatal errors
            await sleep(delayMs);
            delayMs = Math.min(delayMs * 1.2, 30000); // Exponential backoff, cap at 30s
            continue;
        }

        const pollData: VeoOperationResponse = await pollResponse.json();
        logOps("Poll response done:", pollData.done);

        if (pollData.done) {
            // Check for error
            if (pollData.error) {
                logError("Veo operation error:", pollData.error);

                // Vertex AI uses gRPC status codes for errors:
                // - 3 = INVALID_ARGUMENT (bad input/prompt)
                // - 9 = FAILED_PRECONDITION (content policy violation)
                // See: https://cloud.google.com/vertex-ai/generative-ai/docs/video/responsible-ai-and-usage-guidelines
                const errorCode = pollData.error.code;
                const isClientError =
                    errorCode === 400 || errorCode === 3 || errorCode === 9;

                throw UpstreamError.fromProvider(isClientError ? 400 : 500, {
                    message: `Video generation failed: ${pollData.error.message}`,
                    requestUrl: new URL(pollUrl),
                });
            }

            // Check for videos
            if (
                pollData.response?.videos &&
                pollData.response.videos.length > 0
            ) {
                const video = pollData.response.videos[0];

                if (video.bytesBase64Encoded) {
                    const buffer = Buffer.from(
                        video.bytesBase64Encoded,
                        "base64",
                    );
                    logOps(
                        "Video received, size:",
                        (buffer.length / 1024 / 1024).toFixed(2),
                        "MB",
                    );
                    return buffer;
                }

                if (video.gcsUri) {
                    // If we get a GCS URI instead of base64, throw error
                    // (This shouldn't happen with the current API but just in case)
                    throw UpstreamError.fromProvider(500, {
                        message:
                            "Video returned as GCS URI which is not supported",
                        requestUrl: new URL(pollUrl),
                    });
                }
            }

            throw UpstreamError.fromProvider(500, {
                message: "No video data in response",
                requestUrl: new URL(pollUrl),
            });
        }

        // Not done yet, wait and try again
        await sleep(delayMs);
        delayMs = Math.min(delayMs * 1.2, 30000); // Exponential backoff, cap at 30s
    }

    throw UpstreamError.fromProvider(504, {
        message: "Video generation timed out after 3 minutes",
        requestUrl: new URL(pollUrl),
    });
}
