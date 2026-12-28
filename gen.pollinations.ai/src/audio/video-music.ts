import { ensureUpstreamOk, UpstreamError } from "@shared/error.ts";
import { AUDIO_SERVICES } from "@shared/registry/audio.ts";
import {
    buildUsageHeaders,
    createCompletionAudioSecondsUsage,
} from "@shared/registry/usage-headers.ts";
import {
    fetchUserMedia,
    validateUserMediaUrl,
} from "@shared/user-media-url.ts";
import { readSourceVideoDuration } from "../image/models/prunaModel.ts";

const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const MAX_PROMPT_CHARACTERS = 4100;
const VIDEO_TRANSFER_TIMEOUT_MS = 120_000;
// The requested output is 192 kbps CBR; its header and encoder padding add
// about 0.06 seconds to the video's length.
const MP3_BYTES_PER_SECOND = 24_000;
const MP3_PADDING_SECONDS = 0.1;

/** Options that ElevenLabs' video endpoint cannot apply. */
export function requireVideoMusicOptions(
    options: Record<string, unknown>,
    responseFormat: string,
): void {
    const unsupported = Object.keys(options).find(
        (name) => (options[name] ?? false) !== false,
    );
    if (unsupported) {
        throw new UpstreamError(400, {
            message: `${unsupported} cannot be combined with reference_video. The music follows the video's length.`,
        });
    }
    if (responseFormat !== "mp3") {
        throw new UpstreamError(400, {
            message: "Music for a reference_video supports mp3 output only.",
        });
    }
}

async function openVideo(
    url: string,
): Promise<{ body: ReadableStream<Uint8Array>; size: number }> {
    const source = validateUserMediaUrl(url);
    if (!source.ok) {
        throw new UpstreamError(400, {
            message:
                "reference_video must be a public HTTP(S) URL without credentials",
        });
    }
    const response = await fetchUserMedia(
        source.url,
        AbortSignal.timeout(VIDEO_TRANSFER_TIMEOUT_MS),
    ).catch(() => undefined);
    const size = Number(response?.headers.get("content-length"));
    if (response?.ok && response.body && size > 0 && size <= MAX_VIDEO_BYTES) {
        return { body: response.body, size };
    }
    await response?.body?.cancel();
    let message = `Failed to fetch reference_video from ${source.url.hostname}`;
    if (response?.ok) {
        message = size
            ? "reference_video must be 50 MB or smaller."
            : "The server of reference_video must send its size in a Content-Length header.";
    }
    throw new UpstreamError(400, { message });
}

/** Composes a soundtrack as long as `videoUrl` with an ElevenLabs Music model. */
export async function generateVideoMusic(opts: {
    modelName: "elevenlabs/music-v2" | "elevenlabs/music-v2.5";
    modelId: string;
    prompt: string;
    videoUrl: string;
    apiKey: string;
}): Promise<Response> {
    if (opts.prompt.length > MAX_PROMPT_CHARACTERS) {
        throw new UpstreamError(400, {
            message: `The prompt must be ${MAX_PROMPT_CHARACTERS} characters or shorter with reference_video.`,
        });
    }
    const { maxDuration } = AUDIO_SERVICES[opts.modelName];
    // ElevenLabs answers an unreadable file with an opaque 500.
    const videoSeconds = await readSourceVideoDuration(opts.videoUrl, true);
    // Allow sub-millisecond container timestamp rounding at the boundary.
    if (videoSeconds > maxDuration + 0.001) {
        throw new UpstreamError(400, {
            message: `reference_video must be ${maxDuration} seconds or shorter.`,
        });
    }

    const video = await openVideo(opts.videoUrl);
    const boundary = crypto.randomUUID();
    const field = (name: string, value: string) =>
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const encoder = new TextEncoder();
    const head = encoder.encode(
        field("model_id", opts.modelId) +
            field("description", opts.prompt) +
            `--${boundary}\r\nContent-Disposition: form-data; name="videos"; filename="video.mp4"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    );
    const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
    // Stream the file through: FormData would hold several copies in memory.
    // The fixed length aborts the upload when the source breaks off, so
    // ElevenLabs never bills music for half a video.
    const body = new FixedLengthStream(head.length + video.size + tail.length);
    const reader = video.body.getReader();
    const writer = body.writable.getWriter();
    // A source that breaks off is the caller's error, not a provider outage.
    let sourceBroke = false;
    const upload = async () => {
        await writer.write(head);
        let sent = 0;
        for (;;) {
            const { done, value } = await reader.read().catch((cause) => {
                sourceBroke = true;
                throw cause;
            });
            if (done) break;
            sent += value.length;
            await writer.write(value);
        }
        sourceBroke = sent !== video.size;
        await writer.write(tail);
        await writer.close();
    };
    // The fetch below reports a failed upload.
    upload().catch((cause) =>
        Promise.allSettled([writer.abort(cause), reader.cancel(cause)]),
    );

    const url =
        "https://api.elevenlabs.io/v1/music/video-to-music?output_format=mp3_44100_192";
    const upstream = await fetch(url, {
        method: "POST",
        headers: {
            "xi-api-key": opts.apiKey,
            "Content-Type": `multipart/form-data; boundary=${boundary}`,
        },
        body: body.readable,
    }).catch((cause) => {
        if (sourceBroke) {
            throw new UpstreamError(400, {
                message:
                    "reference_video broke off before it was complete. Check that its URL serves the whole file.",
                cause,
            });
        }
        throw UpstreamError.fromProvider(502, {
            message: "Could not send reference_video to the music provider.",
            cause,
        });
    });
    const response = await ensureUpstreamOk(upstream, url);
    // ElevenLabs bills a finished song even when its download breaks off.
    const audio = await response.arrayBuffer().catch((cause) => {
        throw UpstreamError.fromProvider(502, {
            message:
                "The music's download broke off. The music was generated, so this request was charged.",
            cause,
            billedUsage: createCompletionAudioSecondsUsage(videoSeconds),
        });
    });
    // ElevenLabs bills the file's seconds but does not report them. The source
    // is read twice, so a server that swaps in a longer video the second time
    // is billed by the output instead.
    const seconds = Math.max(
        videoSeconds,
        audio.byteLength / MP3_BYTES_PER_SECOND - MP3_PADDING_SECONDS,
    );
    const songId = response.headers.get("song-id");
    return new Response(audio, {
        headers: {
            "Content-Type": "audio/mpeg",
            ...buildUsageHeaders(
                opts.modelName,
                createCompletionAudioSecondsUsage(seconds),
            ),
            ...(songId && {
                "song-id": songId,
                "x-elevenlabs-song-id": songId,
            }),
        },
    });
}
