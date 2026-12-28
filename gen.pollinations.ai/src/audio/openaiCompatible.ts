import { communityTranscriptionSeconds } from "@shared/community-endpoints.ts";
import {
    assertCommunityTranscriptionSeconds,
    MAX_COMMUNITY_MEDIA_RESPONSE_BYTES,
} from "@shared/community-media.ts";
import { UpstreamError, upstreamRequestIdHeader } from "@shared/error.ts";
import {
    buildUsageHeaders,
    createAudioSecondsUsage,
    createAudioTokenUsage,
} from "@shared/registry/usage-headers.ts";
import { limitResponseBytes } from "@shared/response-bytes.ts";
import { ALL_FORMATS, BlobSource, Input } from "mediabunny";
import { buildTranscriptionResponse } from "../routes/transcription-response.ts";
import { postUpstream, readUpstreamJson } from "../utils/upstream-response.ts";

const SPEECH_MIME_TYPES: Record<string, string> = {
    mp3: "audio/mpeg",
    opus: "audio/ogg",
    aac: "audio/aac",
    flac: "audio/flac",
    wav: "audio/wav",
    pcm: "audio/pcm",
};

/**
 * One `/v1/audio/speech` call for first-party providers and community rows.
 * Billing meters the input text in code points, the count every first-party
 * TTS model stores in completionAudioTokens. `untrusted` (community rows)
 * caps the relayed audio, which is also written to the media cache.
 */
export async function openAICompatibleSpeech(opts: {
    url: string;
    headers: Record<string, string>;
    body: {
        model: string;
        input: string;
        voice: string;
        response_format: string;
        speed?: number;
    };
    modelId: string;
    untrusted?: boolean;
}): Promise<Response> {
    const { url, body, modelId } = opts;
    const response = await postUpstream(
        url,
        {
            headers: { ...opts.headers, "Content-Type": "application/json" },
            body: JSON.stringify(body),
        },
        "Speech endpoint",
        opts.untrusted,
    );

    // OpenAI documents application/octet-stream, so any binary body is audio;
    // only an error-shaped body (JSON, text, HTML) is refused. An unlabelled
    // or octet-stream body is labelled from the requested format.
    // Compare the bare media type, but relay the header whole: parameters
    // such as audio/pcm's rate are needed to play the audio.
    const contentType = response.headers.get("content-type") ?? "";
    const mediaType = contentType.split(";")[0].trim().toLowerCase();
    // A community endpoint must label its audio, as its registration probe
    // already requires.
    if (
        /json|^text\//.test(mediaType) ||
        (opts.untrusted && !mediaType.startsWith("audio/"))
    ) {
        await response.body?.cancel().catch(() => undefined);
        throw new UpstreamError(502, {
            message: `Speech endpoint '${modelId}' did not return binary audio (got ${mediaType})`,
            requestUrl: new URL(url),
        });
    }

    const audio = opts.untrusted
        ? limitResponseBytes(
              response,
              MAX_COMMUNITY_MEDIA_RESPONSE_BYTES,
              () =>
                  new UpstreamError(502, {
                      message: "Community speech response is too large",
                      requestUrl: new URL(url),
                  }),
          )
        : response;
    return new Response(audio.body, {
        status: 200,
        headers: {
            "Content-Type":
                mediaType && mediaType !== "application/octet-stream"
                    ? // Lowercase the media type: the media cache and the
                      // billing guard match audio/* case-sensitively.
                      contentType.replace(/^[^;]*/, mediaType)
                    : (SPEECH_MIME_TYPES[body.response_format] ?? "audio/mpeg"),
            ...buildUsageHeaders(
                modelId,
                createAudioTokenUsage([...body.input].length),
            ),
            // A community endpoint's ids are its owner's, not ours to relay.
            ...(opts.untrusted
                ? {}
                : upstreamRequestIdHeader(response.headers)),
        },
    });
}

/** Multipart body for `/v1/audio/transcriptions`, always asking for verbose_json. */
export function transcriptionForm(opts: {
    file: File;
    model: string;
    language?: string | null;
    prompt?: string | null;
    temperature?: number;
}): FormData {
    const { file, language, prompt, temperature } = opts;
    const form = new FormData();
    const filename =
        file.name && file.name !== "blob" ? file.name : "audio.mp3";
    form.append("file", file, filename);
    form.append("model", opts.model);
    if (language) form.append("language", language);
    if (prompt) form.append("prompt", prompt);
    if (temperature !== undefined) {
        form.append("temperature", String(temperature));
    }
    // verbose_json is the shape that reports the audio duration transcription
    // is billed on; plain json gives back a bare { text }. The caller's format
    // is served from the parsed result.
    form.append("response_format", "verbose_json");
    return form;
}

/**
 * One `/v1/audio/transcriptions` call for first-party whisper servers and
 * community rows. `untrusted` (community rows) caps the reported duration at
 * what the upload holds.
 */
export async function openAICompatibleTranscription(opts: {
    url: string;
    headers: Record<string, string>;
    form: FormData;
    file: File;
    modelId: string;
    responseFormat: string;
    untrusted?: boolean;
    /** The billed field, for first-party providers that keep their own. */
    meter?: (body: Record<string, unknown>) => unknown;
}): Promise<Response> {
    const { url, modelId, file } = opts;
    let response: Response;
    try {
        response = await postUpstream(
            url,
            { headers: opts.headers, body: opts.form },
            "Transcription endpoint",
            opts.untrusted,
        );
    } catch (error) {
        // Community endpoints that only speak plain json (gpt-4o-transcribe
        // and friends) reject verbose_json. Say so when that is the
        // complaint, so the owner knows what their endpoint has to support.
        if (
            opts.untrusted &&
            error instanceof UpstreamError &&
            error.upstreamStatus === 400 &&
            // The raw body, so a complaint named only in `param` counts too.
            /response_format|verbose_json/i.test(error.responseBody ?? "")
        ) {
            throw new UpstreamError(502, {
                message: `Transcription endpoint '${modelId}' rejected response_format=verbose_json. Pollinations requests verbose_json because it reports the audio duration that transcription is billed on; models that only support plain json cannot be used yet.`,
                requestUrl: new URL(url),
                responseBody: error.responseBody,
            });
        }
        throw error;
    }

    const body = await readUpstreamJson(
        response,
        url,
        "Transcription endpoint",
    );
    // The duration is the meter, so an endpoint that does not report one is a
    // provider regression rather than a free request.
    const record = (body ?? {}) as Record<string, unknown>;
    const metered = opts.meter
        ? opts.meter(record)
        : communityTranscriptionSeconds(body);
    const duration =
        typeof metered === "number" && metered > 0 ? metered : null;
    if (duration === null) {
        throw new UpstreamError(502, {
            message:
                "Transcription endpoint did not report the audio duration (expected verbose_json's top-level duration, or usage.seconds) that transcription is billed on",
            requestUrl: new URL(url),
        });
    }
    if (typeof record.text !== "string") {
        throw new UpstreamError(502, {
            message: "Transcription endpoint did not return transcription text",
            requestUrl: new URL(url),
        });
    }
    if (opts.untrusted) {
        assertCommunityTranscriptionSeconds(
            duration,
            await audioSeconds(file),
            file.size,
        );
    }

    return buildTranscriptionResponse({
        normalized: {
            text: record.text,
            language:
                typeof record.language === "string"
                    ? record.language
                    : undefined,
            // OVH rounds usage.seconds up to a whole second, so this can
            // exceed the audio length by under a second. Reporting the billed
            // figure keeps duration, usage and the usage headers on one number.
            duration,
            words: timed(record.words, "word"),
            segments: timed(record.segments, "text"),
            // Nothing here asks the endpoint to diarize; callers reject
            // diarized_json rather than answer it with an empty list.
            diarizedSegments: [],
        },
        responseFormat: opts.responseFormat,
        usageHeaders: buildUsageHeaders(
            modelId,
            createAudioSecondsUsage(duration),
        ),
    });
}

// Keep the endpoint's own timings. Entries that are not fully timed are
// skipped rather than defaulted, so a partial upstream degrades to fewer
// segments instead of wrong ones.
function timed<K extends "word" | "text">(
    value: unknown,
    textKey: K,
): ({ start: number; end: number } & Record<K, string>)[] {
    if (!Array.isArray(value)) return [];
    return value.flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const {
            start,
            end,
            [textKey]: text,
        } = entry as Record<string, unknown>;
        if (
            typeof start !== "number" ||
            typeof end !== "number" ||
            typeof text !== "string"
        ) {
            return [];
        }
        return [
            { start, end, [textKey]: text } as {
                start: number;
                end: number;
            } & Record<K, string>,
        ];
    });
}

async function audioSeconds(file: Blob): Promise<number> {
    const input = new Input({
        formats: ALL_FORMATS,
        source: new BlobSource(file),
    });
    try {
        return await input.computeDuration();
    } catch {
        return Number.NaN;
    } finally {
        input.dispose();
    }
}
