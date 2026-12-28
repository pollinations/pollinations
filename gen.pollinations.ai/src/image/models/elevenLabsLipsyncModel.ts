import { UpstreamError } from "@shared/error.ts";
import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { sleep } from "../util.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import { providerJob } from "../utils/providerJob.ts";
import { readSourceVideo } from "../utils/sourceVideo.ts";
import { videoBody } from "../utils/videoBody.ts";
import { chargedAfterGeneration } from "./prunaModel.ts";
import type { StreamedVideoGenerationResult } from "./veoVideoModel.ts";

const MODEL = "elevenlabs/eleven-lipsync-v1";
const ENDPOINT = "https://api.elevenlabs.io/v1/lipsync";
const POLL_INTERVAL_MS = 5_000;
// Until ElevenLabs reports the length, while an over-long job is still free to delete.
const MEASURE_INTERVAL_MS = 1_000;
const REQUEST_TIMEOUT_MS = 30_000;
// Includes time in ElevenLabs' queue.
const MAX_WAIT_MS = 60 * 60_000;
// ElevenLabs runs two of our jobs at once and queues or refuses the rest. Only
// a submitted job outlives the coordinator's 14-minute step, so stop well before.
const MAX_SLOT_WAIT_MS = 8 * 60_000;
const SLOT_RETRY_MS = 15_000;
// Allow container timestamp rounding at the boundary.
const MAX_SECONDS = IMAGE_SERVICES[MODEL].maxDuration + 0.1;
const TOO_LONG = `Source video must be ${IMAGE_SERVICES[MODEL].maxDuration} seconds or shorter.`;
const MAX_PIXELS = 1920 * 1080;

// Problems with the caller's files. Any other code is a provider failure.
const INPUT_ERRORS = new Set([
    "audio_longer_than_video",
    "no_audio",
    "source_download_failed",
    "source_media_unreadable",
    "source_too_long",
]);

type LipsyncJob = {
    lipsync_id?: string;
    status?: string;
    duration_s?: number | null;
    outputs?: { synced_video?: string } | null;
    error?: { code?: string; message?: string } | null;
};

export async function callElevenLabsLipsyncAPI(
    params: ImageParams,
): Promise<StreamedVideoGenerationResult> {
    const apiKey = getImageEnv("ELEVENLABS_API_KEY");
    if (!apiKey) {
        throw UpstreamError.fromProvider(500, {
            message: "ELEVENLABS_API_KEY is not configured",
        });
    }
    const headers = { "xi-api-key": apiKey };
    const saved = providerJob.getStore();
    const deadline = (saved?.admittedAt ?? Date.now()) + MAX_WAIT_MS;

    // A resumed generation polls its saved job instead of paying for another.
    let id = saved?.id;
    if (!id) {
        const response = await submitWhenFree(
            await buildRequest(params),
            headers,
        );
        id = ((await response.json()) as LipsyncJob).lipsync_id;
        if (!id) {
            throw UpstreamError.fromProvider(502, {
                message: "ElevenLabs returned no lip sync job ID.",
            });
        }
        await saved?.onSubmitted(id);
    }

    const { seconds, url } = await waitForJob(id, headers, deadline);
    const video = await chargedAfterGeneration(seconds, async () =>
        videoBody(
            await fetchUpstream(url, {
                errorLabel: "Failed to download the ElevenLabs lip sync video",
            }),
        ),
    );
    return {
        ...video,
        durationSeconds: seconds,
        trackingData: {
            actualModel: params.model,
            // ElevenLabs charges exactly the seconds it reports, unrounded.
            usage: { completionVideoSeconds: seconds },
        },
    };
}

async function buildRequest(params: ImageParams): Promise<FormData> {
    const [video, ...otherVideos] = params.reference_videos ?? [];
    const [audio, ...otherAudios] = params.reference_audios ?? [];
    if (!video || otherVideos.length || otherAudios.length) {
        throw new UpstreamError(400, {
            message:
                "Provide exactly one source video and at most one replacement audio track.",
        });
    }
    if (
        params.duration !== undefined ||
        params.aspectRatio ||
        params.audio === false ||
        params.fps !== undefined
    ) {
        throw new UpstreamError(400, {
            message:
                "The source video sets the duration, aspect ratio and frame rate, and the output always has sound.",
        });
    }

    const source = await readSourceVideo(video);
    if (source.duration > MAX_SECONDS) {
        throw new UpstreamError(400, { message: TOO_LONG });
    }
    // Larger sources cost 1.5x and failed in every live test (2026-12-28).
    if (source.width * source.height > MAX_PIXELS) {
        throw new UpstreamError(400, {
            message: `Source video must be 1080p or smaller. This one is ${source.width}x${source.height}.`,
        });
    }

    const body = new FormData();
    body.append("model_id", "eleven_lipsync_v1");
    body.append("video_url", video);
    if (audio) body.append("audio_url", audio);
    return body;
}

async function submitWhenFree(
    body: FormData,
    headers: Record<string, string>,
): Promise<Response> {
    const busyUntil = Date.now() + MAX_SLOT_WAIT_MS;
    while (true) {
        try {
            return await fetchUpstream(ENDPOINT, {
                method: "POST",
                headers,
                body,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                errorLabel: "ElevenLabs lip sync failed",
            });
        } catch (error) {
            const busy =
                error instanceof UpstreamError && error.upstreamStatus === 429;
            if (!busy) throw error;
            if (Date.now() >= busyUntil) {
                throw new UpstreamError(503, {
                    message:
                        "Lip sync is busy with other videos. Try again in a few minutes.",
                });
            }
        }
        await sleep(SLOT_RETRY_MS);
    }
}

async function waitForJob(
    id: string,
    headers: Record<string, string>,
    deadline: number,
): Promise<{ seconds: number; url: string }> {
    let measured = false;
    while (Date.now() < deadline) {
        await sleep(measured ? POLL_INTERVAL_MS : MEASURE_INTERVAL_MS);
        const job = await fetchUpstream(`${ENDPOINT}/${id}`, {
            headers,
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            errorLabel: "ElevenLabs lip sync status check failed",
        })
            .then((response) => response.json() as Promise<LipsyncJob>)
            .catch((error: unknown) => {
                // The job keeps running and is charged, so only a definite
                // refusal ends the wait.
                const status =
                    error instanceof UpstreamError
                        ? (error.upstreamStatus ?? 502)
                        : 502;
                if (status < 500 && status !== 429 && status !== 408) {
                    throw error;
                }
                return undefined;
            });

        if (job?.status === "failed" || job?.status === "rejected") {
            const { code, message } = job.error ?? {};
            throw UpstreamError.fromProvider(
                code && INPUT_ERRORS.has(code) ? 400 : 502,
                { message: message ?? "ElevenLabs lip sync failed." },
            );
        }
        measured ||= !!job?.duration_s;
        // The URL or its header may have understated the length. Deleting the
        // job refunds it until processing starts; after that it is billed.
        if (
            job?.status === "queued" &&
            job.duration_s &&
            job.duration_s > MAX_SECONDS
        ) {
            const deleted = await fetchUpstream(`${ENDPOINT}/${id}`, {
                method: "DELETE",
                headers,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            }).catch(() => undefined);
            if (deleted) throw new UpstreamError(400, { message: TOO_LONG });
        }
        if (job?.status === "completed") {
            const seconds = job.duration_s;
            const url = job.outputs?.synced_video;
            if (!url || !seconds || !Number.isFinite(seconds) || seconds < 0) {
                throw UpstreamError.fromProvider(502, {
                    message:
                        "ElevenLabs returned no lip sync video or billable duration.",
                });
            }
            return { seconds, url };
        }
    }
    throw UpstreamError.fromProvider(504, {
        message: "ElevenLabs lip sync timed out.",
    });
}
