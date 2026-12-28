import { UpstreamError } from "@shared/error.ts";
import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import {
    fetchUserMedia,
    validateUserMediaUrl,
} from "@shared/user-media-url.ts";
import { Input, MP4, QTFF, ReadableStreamSource, WEBM } from "mediabunny";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { sleep } from "../util.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import { providerJob } from "../utils/providerJob.ts";
import { videoBody } from "../utils/videoBody.ts";
import { chargedAfterGeneration } from "./prunaModel.ts";
import type { StreamedVideoGenerationResult } from "./veoVideoModel.ts";

const MODEL = "elevenlabs/eleven-lipsync-v1";
const ENDPOINT = "https://api.elevenlabs.io/v1/lipsync";
const POLL_INTERVAL_MS = 5_000;
const REQUEST_TIMEOUT_MS = 30_000;
// The submission carries the whole source video.
const SUBMIT_TIMEOUT_MS = 5 * 60_000;
// Includes time in ElevenLabs' queue.
const MAX_WAIT_MS = 60 * 60_000;
// ElevenLabs runs two of our jobs at once and queues or refuses the rest. Only
// a submitted job outlives the coordinator's 14-minute step, so stop well before.
const MAX_SLOT_WAIT_MS = 8 * 60_000;
const SLOT_RETRY_MS = 15_000;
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
        const response = await submitWhenFree(checkInputs(params), headers);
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

type Source = { video: URL; audio?: URL };

function checkInputs(params: ImageParams): Source {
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

    const videoUrl = validateUserMediaUrl(video);
    const audioUrl = audio ? validateUserMediaUrl(audio) : undefined;
    if (!videoUrl.ok || audioUrl?.ok === false) {
        throw new UpstreamError(400, {
            message: "Provide publicly accessible source URLs.",
        });
    }
    return { video: videoUrl.url, audio: audioUrl?.url };
}

async function submitWhenFree(
    source: Source,
    headers: Record<string, string>,
): Promise<Response> {
    const busyUntil = Date.now() + MAX_SLOT_WAIT_MS;
    while (true) {
        try {
            return await submitJob(source, headers);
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

async function submitJob(
    { video, audio }: Source,
    headers: Record<string, string>,
): Promise<Response> {
    const refused = new AbortController();
    const signal = AbortSignal.any([
        refused.signal,
        AbortSignal.timeout(SUBMIT_TIMEOUT_MS),
    ]);
    const source = await fetchUserMedia(video, signal).catch(() => undefined);
    if (!source?.ok || !source.body) {
        await source?.body?.cancel().catch(() => undefined);
        throw new UpstreamError(400, {
            message: "Could not download the source video.",
        });
    }

    // ElevenLabs charges for whatever video it receives, so it gets the bytes
    // checked here, not a URL that could serve it a longer video. The form is
    // only completed, and the job only created, once the check passes.
    const declared = source.headers.get("content-type");
    const mimeType = declared?.startsWith("video/") ? declared : "video/mp4";
    const boundary = crypto.randomUUID();
    const field = (name: string) =>
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"`;
    const encoder = new TextEncoder();
    const inspected = new TransformStream<Uint8Array, Uint8Array>();
    const inspector = inspected.writable.getWriter();
    let refusal: unknown;
    const check = checkSourceVideo(inspected.readable).catch((error) => {
        refusal = error;
        refused.abort();
    });
    const upload = new TransformStream<Uint8Array, Uint8Array>({
        start(controller) {
            controller.enqueue(
                encoder.encode(
                    `${field("model_id")}\r\n\r\neleven_lipsync_v1\r\n${
                        audio
                            ? `${field("audio_url")}\r\n\r\n${audio.href}\r\n`
                            : ""
                    }${field("video_file")}; filename="source"\r\nContent-Type: ${mimeType}\r\n\r\n`,
                ),
            );
        },
        async transform(chunk, controller) {
            // Rejects once the check has read all it needs.
            await inspector.write(chunk).catch(() => undefined);
            if (refusal) throw refusal;
            controller.enqueue(chunk);
        },
        async flush(controller) {
            await inspector.close().catch(() => undefined);
            await check;
            if (refusal) throw refusal;
            controller.enqueue(encoder.encode(`\r\n--${boundary}--\r\n`));
        },
    });
    // A refusal also fails the request that reads the upload.
    source.body.pipeTo(upload.writable).catch(() => undefined);
    try {
        return await fetchUpstream(ENDPOINT, {
            method: "POST",
            headers: {
                ...headers,
                "content-type": `multipart/form-data; boundary=${boundary}`,
            },
            body: upload.readable,
            signal,
            errorLabel: "ElevenLabs lip sync failed",
        });
    } catch (error) {
        throw refusal ?? error;
    }
}

async function checkSourceVideo(
    stream: ReadableStream<Uint8Array>,
): Promise<void> {
    const input = new Input({
        formats: [MP4, QTFF, WEBM],
        source: new ReadableStreamSource(stream),
    });
    try {
        const track = await input.getPrimaryVideoTrack();
        // The longest track, which can be the soundtrack.
        const duration = track && (await input.computeDuration());
        if (!duration || !Number.isFinite(duration) || duration < 0) {
            throw new Error("No video track");
        }
        const { maxDuration } = IMAGE_SERVICES[MODEL];
        // Allow container timestamp rounding at the boundary.
        if (duration > maxDuration + 0.1) {
            throw new UpstreamError(400, {
                message: `Source video must be ${maxDuration} seconds or shorter.`,
            });
        }
        // Larger sources cost 1.5x and failed in every live test (2026-12-28).
        if (track.displayWidth * track.displayHeight > MAX_PIXELS) {
            throw new UpstreamError(400, {
                message: `Source video must be 1080p or smaller. This one is ${track.displayWidth}x${track.displayHeight}.`,
            });
        }
    } catch (error) {
        throw error instanceof UpstreamError
            ? error
            : new UpstreamError(400, {
                  message:
                      "Could not read the source video. Use a public MP4, MOV, or WebM URL.",
              });
    } finally {
        // Also cancels the stream.
        input.dispose();
    }
}

async function waitForJob(
    id: string,
    headers: Record<string, string>,
    deadline: number,
): Promise<{ seconds: number; url: string }> {
    while (Date.now() < deadline) {
        await sleep(POLL_INTERVAL_MS);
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
