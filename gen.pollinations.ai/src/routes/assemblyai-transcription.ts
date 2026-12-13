import type { Logger } from "@logtape/logtape";
import { ensureUpstreamOk, UpstreamError } from "@shared/error.ts";
import {
    buildUsageHeaders,
    createAudioSecondsUsage,
} from "@shared/registry/usage-headers.ts";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
    assertTranscriptionResponseFormat,
    buildTranscriptionResponse,
    type NormalizedDiarizedSegment,
    type NormalizedWord,
    TRANSCRIPTION_RESPONSE_FORMATS,
} from "./transcription-response.ts";

/**
 * AssemblyAI serves srt/vtt from its own rendered subtitle endpoint, so it
 * supports the two formats the shared formatter cannot.
 */
const ASSEMBLYAI_RESPONSE_FORMATS = [
    ...TRANSCRIPTION_RESPONSE_FORMATS,
    "srt",
    "vtt",
] as const;

const ASSEMBLYAI_API_BASE = "https://api.assemblyai.com";
const ASSEMBLYAI_POLL_INTERVAL_MS = 2_000;
// AssemblyAI bills a submitted job even when we stop polling. An hour of audio
// usually finishes in under a minute, but its queue can add minutes when busy.
const ASSEMBLYAI_TRANSCRIPTION_TIMEOUT_MS = 600_000;
const ASSEMBLYAI_REQUEST_TIMEOUT_MS = 60_000;
const ASSEMBLYAI_POLL_REQUEST_TIMEOUT_MS = 30_000;
const ASSEMBLYAI_MODELS: Record<string, string> = {
    "assemblyai/universal-2": "universal-2",
    "assemblyai/universal-3.5-pro": "universal-3-5-pro",
};

interface AssemblyAiUploadResponse {
    upload_url?: string;
}

interface AssemblyAiWord {
    text?: string;
    word?: string;
    start?: number;
    end?: number;
}

interface AssemblyAiUtterance {
    text?: string;
    start?: number;
    end?: number;
    speaker?: string | null;
}

interface AssemblyAiTranscriptResponse {
    id?: string;
    status?: "queued" | "processing" | "completed" | "error";
    error?: string;
    text?: string | null;
    audio_duration?: number | null;
    language_code?: string | null;
    words?: AssemblyAiWord[] | null;
    utterances?: AssemblyAiUtterance[] | null;
}

export async function transcribeWithAssemblyAi(opts: {
    file: File;
    language?: string;
    prompt?: string;
    responseFormat?: string;
    temperature?: number;
    model: string;
    apiKey: string;
    log: Logger;
    speakersExpected?: number;
}): Promise<Response> {
    const {
        file,
        language,
        prompt,
        responseFormat = "json",
        temperature,
        model,
        apiKey,
        log,
        speakersExpected,
    } = opts;

    if (!apiKey) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message:
                "AssemblyAI transcription service is not configured (missing API key)",
        });
    }

    assertTranscriptionResponseFormat(
        responseFormat,
        "AssemblyAI model",
        ASSEMBLYAI_RESPONSE_FORMATS,
    );
    if (
        temperature !== undefined &&
        (!Number.isFinite(temperature) || temperature < 0 || temperature > 1)
    ) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: "temperature must be a number between 0 and 1",
        });
    }

    const speechModel = ASSEMBLYAI_MODELS[model];
    if (!speechModel) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: `Unsupported AssemblyAI model: ${model}`,
        });
    }

    log.info("AssemblyAI transcription: model={model}, format={format}", {
        model,
        format: responseFormat,
    });

    const uploadData = await uploadAssemblyAiFile(file, apiKey);
    const submitted = await submitAssemblyAiTranscript({
        uploadUrl: uploadData.upload_url,
        speechModel,
        language,
        prompt,
        temperature,
        speakerLabels: responseFormat === "diarized_json",
        speakersExpected,
        apiKey,
    });
    const transcript = await pollAssemblyAiTranscript({
        id: submitted.id,
        apiKey,
        log,
    });

    const duration = getAssemblyAiDuration(transcript, log);
    const usageHeaders = buildUsageHeaders(
        model,
        createAudioSecondsUsage(duration),
    );

    if (responseFormat === "srt" || responseFormat === "vtt") {
        return fetchAssemblyAiSubtitles({
            id: submitted.id,
            responseFormat,
            apiKey,
            usageHeaders,
        });
    }

    return buildAssemblyAiTranscriptResponse({
        transcript,
        responseFormat,
        duration,
        usageHeaders,
    });
}

async function uploadAssemblyAiFile(
    file: File,
    apiKey: string,
): Promise<{ upload_url: string }> {
    const uploadUrl = `${ASSEMBLYAI_API_BASE}/v2/upload`;
    const uploadResponse = await ensureUpstreamOk(
        await fetch(uploadUrl, {
            method: "POST",
            headers: {
                Authorization: apiKey,
                "Content-Type": "application/octet-stream",
            },
            body: file,
            signal: AbortSignal.timeout(ASSEMBLYAI_REQUEST_TIMEOUT_MS),
        }),
        uploadUrl,
    );
    const uploadData =
        (await uploadResponse.json()) as AssemblyAiUploadResponse;
    if (!uploadData.upload_url) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message: "AssemblyAI upload response missing upload_url",
        });
    }
    return { upload_url: uploadData.upload_url };
}

async function submitAssemblyAiTranscript(opts: {
    uploadUrl: string;
    speechModel: string;
    language?: string;
    prompt?: string;
    temperature?: number;
    speakerLabels?: boolean;
    speakersExpected?: number;
    apiKey: string;
}): Promise<{ id: string }> {
    const {
        uploadUrl,
        speechModel,
        language,
        prompt,
        temperature,
        speakerLabels,
        speakersExpected,
        apiKey,
    } = opts;
    const transcriptRequest: Record<string, unknown> = {
        audio_url: uploadUrl,
        speech_models: [speechModel],
        punctuate: true,
        format_text: true,
    };
    if (language) {
        transcriptRequest.language_code = toAssemblyAiLanguageCode(language);
    } else {
        transcriptRequest.language_detection = true;
    }
    if (speechModel === "universal-3-5-pro") {
        if (prompt) transcriptRequest.prompt = prompt;
        if (temperature !== undefined)
            transcriptRequest.temperature = temperature;
    }
    if (speakerLabels) {
        transcriptRequest.speaker_labels = true;
        if (speakersExpected !== undefined) {
            transcriptRequest.speakers_expected = speakersExpected;
        }
    }

    const transcriptUrl = `${ASSEMBLYAI_API_BASE}/v2/transcript`;
    const submitResponse = await ensureUpstreamOk(
        await fetch(transcriptUrl, {
            method: "POST",
            headers: {
                Authorization: apiKey,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(transcriptRequest),
            signal: AbortSignal.timeout(ASSEMBLYAI_REQUEST_TIMEOUT_MS),
        }),
        transcriptUrl,
    );
    const submitted =
        (await submitResponse.json()) as AssemblyAiTranscriptResponse;
    if (!submitted.id) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message: "AssemblyAI transcription response missing id",
        });
    }
    return { id: submitted.id };
}

async function pollAssemblyAiTranscript(opts: {
    id: string;
    apiKey: string;
    log: Logger;
}): Promise<AssemblyAiTranscriptResponse> {
    const { id, apiKey, log } = opts;
    const deadline = Date.now() + ASSEMBLYAI_TRANSCRIPTION_TIMEOUT_MS;
    const transcriptUrl = `${ASSEMBLYAI_API_BASE}/v2/transcript/${id}`;

    while (Date.now() < deadline) {
        const remainingMs = Math.max(1, deadline - Date.now());
        const response = await ensureUpstreamOk(
            await fetch(transcriptUrl, {
                headers: { Authorization: apiKey },
                signal: AbortSignal.timeout(
                    Math.min(ASSEMBLYAI_POLL_REQUEST_TIMEOUT_MS, remainingMs),
                ),
            }),
            transcriptUrl,
        );
        const transcript =
            (await response.json()) as AssemblyAiTranscriptResponse;

        if (transcript.status === "completed") {
            return transcript;
        }

        if (transcript.status === "error") {
            const message =
                transcript.error || "AssemblyAI transcription failed";
            throw new UpstreamError(getAssemblyAiErrorStatus(message), {
                message,
            });
        }

        log.debug(
            "AssemblyAI transcription pending: id={id}, status={status}",
            {
                id,
                status: transcript.status || "unknown",
            },
        );
        await delay(ASSEMBLYAI_POLL_INTERVAL_MS);
    }

    throw new UpstreamError(504 as ContentfulStatusCode, {
        message: "AssemblyAI transcription timed out",
    });
}

async function fetchAssemblyAiSubtitles(opts: {
    id: string;
    responseFormat: string;
    apiKey: string;
    usageHeaders: Record<string, string>;
}): Promise<Response> {
    const { id, responseFormat, apiKey, usageHeaders } = opts;
    const subtitleUrl = `${ASSEMBLYAI_API_BASE}/v2/transcript/${id}/${responseFormat}`;
    const subtitleResponse = await ensureUpstreamOk(
        await fetch(subtitleUrl, {
            headers: { Authorization: apiKey },
            signal: AbortSignal.timeout(ASSEMBLYAI_REQUEST_TIMEOUT_MS),
        }),
        subtitleUrl,
    );
    return new Response(await subtitleResponse.text(), {
        headers: {
            "Content-Type": "text/plain; charset=utf-8",
            ...usageHeaders,
        },
    });
}

function buildAssemblyAiTranscriptResponse(opts: {
    transcript: AssemblyAiTranscriptResponse;
    responseFormat: string;
    duration: number;
    usageHeaders: Record<string, string>;
}): Response {
    const { transcript, responseFormat, duration, usageHeaders } = opts;

    // AssemblyAI reports times in milliseconds — convert to seconds and fall
    // back across its field aliases while normalizing into the shared shape.
    return buildTranscriptionResponse({
        normalized: {
            text: transcript.text || "",
            language: transcript.language_code || undefined,
            duration,
            words: toNormalizedWords(transcript.words),
            // AssemblyAI reports words and utterances, not segments;
            // verbose_json falls back to one segment spanning the file.
            segments: [],
            diarizedSegments: toNormalizedDiarizedSegments(
                transcript.utterances,
            ),
        },
        responseFormat,
        usageHeaders,
    });
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function toAssemblyAiLanguageCode(language: string): string {
    const code = language.trim().toLowerCase().replace("-", "_");
    return code === "en" ? "en_us" : code;
}

function getAssemblyAiErrorStatus(message: string): 400 | 500 {
    const normalized = message.toLowerCase();
    if (
        normalized.includes("no spoken audio") ||
        normalized.includes("does not appear to contain audio") ||
        normalized.includes("transcoding failed")
    ) {
        return 400;
    }
    return 500;
}

function getAssemblyAiDuration(
    transcript: AssemblyAiTranscriptResponse,
    log: Logger,
): number {
    if (
        typeof transcript.audio_duration === "number" &&
        Number.isFinite(transcript.audio_duration) &&
        transcript.audio_duration > 0
    ) {
        return transcript.audio_duration;
    }

    const lastWordEndMs = transcript.words?.at(-1)?.end;
    if (
        typeof lastWordEndMs === "number" &&
        Number.isFinite(lastWordEndMs) &&
        lastWordEndMs > 0
    ) {
        return lastWordEndMs / 1000;
    }

    log.warn("AssemblyAI response missing positive audio_duration; failing closed");
    throw new UpstreamError(502 as ContentfulStatusCode, {
        message: "AssemblyAI transcription response missing positive audio duration",
    });
}

function toNormalizedWords(
    words: AssemblyAiWord[] | null | undefined,
): NormalizedWord[] {
    return (
        words?.map((word) => ({
            word: word.text || word.word || "",
            start: typeof word.start === "number" ? word.start / 1000 : 0,
            end: typeof word.end === "number" ? word.end / 1000 : 0,
        })) ?? []
    );
}

function toNormalizedDiarizedSegments(
    utterances: AssemblyAiUtterance[] | null | undefined,
): NormalizedDiarizedSegment[] {
    return (
        utterances?.map((utterance) => ({
            start:
                typeof utterance.start === "number"
                    ? utterance.start / 1000
                    : 0,
            end: typeof utterance.end === "number" ? utterance.end / 1000 : 0,
            text: utterance.text || "",
            speaker: utterance.speaker ?? null,
        })) ?? []
    );
}
