import { ensureUpstreamOk, UpstreamError } from "@shared/error.ts";
import { AUDIO_SERVICES } from "@shared/registry/audio.ts";
import {
    buildUsageHeaders,
    createCompletionAudioSecondsUsage,
} from "@shared/registry/usage-headers.ts";
import { readResponseBytes } from "@shared/response-bytes.ts";
import { type CheckedVideo, copyCheckedVideo } from "../utils/checked-video.ts";
import { stemInputSeconds } from "./stem-separation.ts";

const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const MAX_PROMPT_CHARACTERS = 4100;
// Both music models stop here; ElevenLabs itself accepts 600 seconds.
const MAX_VIDEO_SECONDS = AUDIO_SERVICES["elevenlabs/music-v2.5"].maxDuration;
// The requested output is 192 kbps CBR and as long as the video: songs for
// videos of 4 to 299 seconds were within 0.03 seconds. The margin also covers
// encoder padding and a last frame that the two sides time differently.
const MP3_BYTES_PER_SECOND = 24_000;
const SONG_MARGIN_SECONDS = 1;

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

/** Copies and measures the video, so its exact cost is known before paying. */
export async function prepareMusicVideo(
    media: CloudflareBindings["MEDIA"],
    prompt: string,
    url: string,
): Promise<CheckedVideo> {
    if (prompt.length > MAX_PROMPT_CHARACTERS) {
        throw new UpstreamError(400, {
            message: `The prompt must be ${MAX_PROMPT_CHARACTERS} characters or shorter with reference_video.`,
        });
    }
    const video = await copyCheckedVideo(
        media,
        "reference_video",
        url,
        MAX_VIDEO_BYTES,
    );
    // Allow sub-millisecond container timestamp rounding at the boundary.
    if (video.seconds > MAX_VIDEO_SECONDS + 0.001) {
        throw new UpstreamError(400, {
            message: `reference_video must be ${MAX_VIDEO_SECONDS} seconds or shorter.`,
        });
    }
    return video;
}

/** Composes a soundtrack as long as `video` with an ElevenLabs Music model. */
export async function generateVideoMusic(opts: {
    media: CloudflareBindings["MEDIA"];
    modelName: "elevenlabs/music-v2" | "elevenlabs/music-v2.5";
    modelId: string;
    prompt: string;
    video: CheckedVideo;
    apiKey: string;
}): Promise<Response> {
    const { video } = opts;
    const stored = await opts.media.get(video.id);
    if (!stored?.body) {
        throw new UpstreamError(503, {
            message: "Could not read the stored reference_video. Try again.",
        });
    }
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
    // The fixed length aborts an upload that breaks off, so ElevenLabs never
    // bills music for half a video.
    const body = new FixedLengthStream(head.length + video.size + tail.length);
    const file = stored.body;
    const upload = async () => {
        const start = body.writable.getWriter();
        await start.write(head);
        start.releaseLock();
        await file.pipeTo(body.writable, { preventClose: true });
        const end = body.writable.getWriter();
        await end.write(tail);
        await end.close();
    };
    // The fetch below reports a failed upload.
    upload().catch((cause) =>
        Promise.allSettled([body.writable.abort(cause), file.cancel(cause)]),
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
        throw UpstreamError.fromProvider(502, {
            message: "Could not send reference_video to the music provider.",
            cause,
        });
    });
    const response = await ensureUpstreamOk(upstream, url);
    // ElevenLabs keeps no copy of the song, so one that does not arrive whole
    // is never charged: the caller pays only for the retry that delivers.
    const audio = await readSong(response, video.seconds).catch((cause) => {
        throw UpstreamError.fromProvider(502, {
            message:
                "The music provider returned no usable song. This request was not charged.",
            cause,
        });
    });
    const songId = response.headers.get("song-id");
    return new Response(audio, {
        headers: {
            "Content-Type": "audio/mpeg",
            // ElevenLabs bills the video's seconds but does not report them.
            ...buildUsageHeaders(
                opts.modelName,
                createCompletionAudioSecondsUsage(video.seconds),
            ),
            ...(songId && {
                "song-id": songId,
                "x-elevenlabs-song-id": songId,
            }),
        },
    });
}

async function readSong(response: Response, videoSeconds: number) {
    const audio = await readResponseBytes(
        response,
        Math.ceil((videoSeconds + SONG_MARGIN_SECONDS) * MP3_BYTES_PER_SECOND),
        (total) => new Error(`${total} bytes is longer than the video`),
    );
    // Throws unless the bytes are audio with a length.
    const seconds = await stemInputSeconds(new File([audio], "song.mp3"));
    if (Math.abs(seconds - videoSeconds) > SONG_MARGIN_SECONDS)
        throw new Error(
            `${seconds} seconds for a ${videoSeconds}-second video`,
        );
    return audio;
}
