import { UpstreamError } from "@shared/error.ts";
import type { StreamedVideoGenerationResult } from "../createAndReturnVideos.ts";
import type { ImageParams } from "../params.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import { toDataUri } from "../utils/imageDownload.ts";
import {
    runReplicatePrediction,
    toReplicateUpstreamError,
} from "../utils/replicateClient.ts";
import { videoBody } from "../utils/videoBody.ts";
import { resolveGrokAspectRatio } from "./openRouterVideoModel.ts";

export async function callGrokReplicateVideoAPI(
    prompt: string,
    params: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    const source = params.reference_videos?.[0];
    if (source && params.task_type !== "edit") {
        throw UpstreamError.fromProvider(400, {
            message: `${params.model} uses reference_videos only as the source video of task_type=edit.`,
        });
    }
    // An edit keeps the source's length, shape and resolution, so it takes
    // only the prompt and the source. Replicate rejects a video URL whose path
    // has no .mp4/.mov/.webm extension, so send the bytes instead.
    const input = source
        ? { prompt, video: await toDataUri(source) }
        : {
              prompt,
              duration: params.duration ?? 5,
              resolution: "720p",
              aspect_ratio: resolveGrokAspectRatio(params),
              ...(params.seed === undefined ? {} : { seed: params.seed }),
              ...(params.image[0] ? { image: params.image[0] } : {}),
          };
    try {
        const result = await runReplicatePrediction<typeof input, string>({
            model: "xai/grok-imagine-video",
            input,
            // Replicate's documented platform prediction limit.
            predictionDeadlineMinutes: 30,
        });
        const seconds = result.videoOutputDurationSeconds;
        if (
            typeof seconds !== "number" ||
            !Number.isFinite(seconds) ||
            seconds <= 0
        ) {
            throw UpstreamError.fromProvider(502, {
                message:
                    "Replicate Grok response is missing output video duration",
            });
        }
        const response = await fetchUpstream(result.output, {
            errorLabel: "Failed to download Grok video",
        });
        return {
            ...videoBody(response),
            durationSeconds: seconds,
            trackingData: {
                actualModel: params.model,
                usage: {
                    ...(params.image[0] ? { promptImageTokens: 1 } : {}),
                    completionVideoSeconds: seconds,
                },
            },
        };
    } catch (error) {
        throw toReplicateUpstreamError(error, "Grok video generation failed");
    }
}
