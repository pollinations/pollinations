import { z } from "zod";
import { readResponseBytes } from "../../../../shared/response-bytes.ts";
import { validateUserMediaUrl } from "../../../../shared/user-media-url.ts";
import { requireApiKey } from "../utils/authUtils.js";
import {
    buildUrl,
    createMCPResponse,
    createTextContent,
    fetchMediaLink,
    fetchResponseWithAuth,
    readMediaLink,
    requestMedia,
} from "../utils/coreUtils.js";

// gen's input limit for audio uploads (transcription, voice isolation,
// voice changing and stem separation).
const AUDIO_MAX_MB = 50;
const SOURCE_AUDIO_TIMEOUT_MS = 60_000;

function publicAudioUrl(source) {
    const validation = validateUserMediaUrl(source);
    if (!validation.ok || validation.url.protocol !== "https:") {
        throw new Error(
            "source must be a public HTTPS URL without credentials or an IP address",
        );
    }
    return validation.url;
}

/** Fetch the audio bytes we were asked to process from a validated public URL. */
async function fetchPublicAudio(source, maxMb, context) {
    // Check the key with gen first, so a request without a valid key cannot
    // make this server fetch a URL it names.
    const keyCheck = await fetchResponseWithAuth(
        buildUrl("/account/key"),
        {},
        context,
    );
    await keyCheck.body?.cancel().catch(() => undefined);
    let response;
    try {
        // Workers reject redirect: "error"; use "manual" and refuse 3xx below.
        response = await fetch(source, {
            redirect: "manual",
            signal: AbortSignal.timeout(SOURCE_AUDIO_TIMEOUT_MS),
        });
    } catch {
        throw new Error(
            "Could not fetch source audio. Use a directly accessible public HTTPS URL.",
        );
    }
    if (
        response.type === "opaqueredirect" ||
        (response.status >= 300 && response.status < 400)
    ) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(
            "Source audio URL redirects. Use the final, directly accessible HTTPS URL.",
        );
    }
    if (!response.ok) {
        throw new Error(`Source returned HTTP ${response.status}`);
    }
    const bytes = await readResponseBytes(
        response,
        maxMb * 1024 * 1024,
        () => new Error(`Source audio must be ${maxMb} MB or smaller.`),
    );
    return {
        // The MIME essence only: parameters can make Blob drop the whole type.
        blob: new Blob([bytes], {
            type: response.headers.get("content-type")?.split(";")[0].trim(),
        }),
        filename: source.pathname.split("/").pop() || "audio",
    };
}

/**
 * Send one audio file to a gen endpoint that stores the result and answers with
 * its public URL. The bytes never travel through the server, so a missing
 * enclosure link is an error rather than a base64 fallback.
 */
async function transformSpeech(params, context, { endpoint, name }) {
    requireApiKey(context);
    const { source, ...fields } = params;
    const { blob, filename } = await fetchPublicAudio(
        publicAudioUrl(source),
        AUDIO_MAX_MB,
        context,
    );

    const form = new FormData();
    form.append("file", blob, filename);
    for (const [field, value] of Object.entries(fields)) {
        if (value !== undefined) form.append(field, value);
    }

    const { contentType, mediaUrl } = await fetchMediaLink(
        buildUrl(endpoint),
        { method: "POST", body: form },
        context,
    );
    return createMCPResponse([
        {
            type: "resource_link",
            uri: mediaUrl,
            name,
            mimeType: contentType,
        },
        createTextContent({ url: mediaUrl, mimeType: contentType }, true),
    ]);
}

export async function transcribeAudio(params, context) {
    requireApiKey(context);
    const { blob, filename } = await fetchPublicAudio(
        publicAudioUrl(params.source),
        AUDIO_MAX_MB,
        context,
    );

    const form = new FormData();
    form.append("file", blob, filename);
    if (params.model) form.append("model", params.model);
    if (params.language) form.append("language", params.language);
    if (params.prompt) form.append("prompt", params.prompt);
    if (params.temperature !== undefined) {
        form.append("temperature", String(params.temperature));
    }
    if (params.response_format) {
        form.append("response_format", params.response_format);
    }
    if (params.speakers_expected !== undefined) {
        form.append("speakers_expected", String(params.speakers_expected));
    }

    const response = await fetchResponseWithAuth(
        buildUrl("/v1/audio/transcriptions"),
        { method: "POST", body: form },
        context,
    );

    // Every format but plain json passes through untouched: text, srt and vtt
    // are not JSON, and gen's verbose_json and diarized_json carry segments,
    // speakers and usage next to `text`.
    if (params.response_format && params.response_format !== "json") {
        return createMCPResponse([createTextContent(await response.text())]);
    }

    const result = await response.json();
    if (typeof result?.text !== "string") {
        throw new Error("Transcription returned no text");
    }
    return createMCPResponse([
        createTextContent(result.text),
        createTextContent({ usage: result.usage }, true),
    ]);
}

export async function isolateSpeech(params, context) {
    return transformSpeech(params, context, {
        endpoint: "/v1/audio/voice-isolator",
        name: "Isolated speech",
    });
}

export async function changeVoice(params, context) {
    return transformSpeech(params, context, {
        endpoint: "/v1/audio/voice-changer",
        name: "Voice-changed audio",
    });
}

export async function separateStems(params, context) {
    return transformSpeech(params, context, {
        endpoint: "/alpha/audio/stem-separation",
        name: "Separated stems",
    });
}

async function generateAudio(params, context) {
    requireApiKey(context);

    const { text, async: asyncFlag, ...options } = params;
    const url = buildUrl(`/audio/${encodeURIComponent(text)}`, options);
    const { job, response } = await requestMedia(url, {}, context, asyncFlag);
    if (job) return createMCPResponse([createTextContent(job, true)]);
    const { contentType, mediaUrl } = await readMediaLink(response);
    return createMCPResponse([
        {
            type: "resource_link",
            uri: mediaUrl,
            name: "Generated audio",
            mimeType: contentType,
        },
        createTextContent(
            { url: mediaUrl, text, ...options, mimeType: contentType },
            true,
        ),
    ]);
}

export const audioTools = [
    [
        "generateAudio",
        "Generate speech, music, or sound and return an unlisted media.pollinations.ai resource link.",
        {
            text: z
                .string()
                .min(1)
                .describe("Text to speak or a music/sound description"),
            voice: z
                .string()
                .optional()
                .describe(
                    "Voice for speech generation. Use listModels with type=audio for voice metadata",
                ),
            response_format: z
                .enum(["mp3", "opus", "aac", "flac", "wav", "pcm"])
                .optional()
                .describe("Audio output format (default: mp3)"),
            model: z
                .string()
                .optional()
                .describe("Audio model. Use listModels with type=audio"),
            reference_video: z
                .url()
                .optional()
                .describe(
                    "Public HTTP(S) video URL to create sound effects or music for, where supported",
                ),
            duration: z
                .number()
                .optional()
                .describe("Duration in seconds where supported"),
            seconds: z
                .number()
                .min(1)
                .max(380)
                .optional()
                .describe("Duration for stable-audio models"),
            steps: z
                .number()
                .int()
                .min(1)
                .max(100)
                .optional()
                .describe("Sampling steps for stable-audio models"),
            negative_prompt: z
                .string()
                .optional()
                .describe("Negative prompt for stable-audio models"),
            instrumental: z
                .boolean()
                .optional()
                .describe("Generate instrumental music where supported"),
            instructions: z
                .string()
                .optional()
                .describe(
                    "Emotion or style instruction where supported; the required voice description for elevenlabs/voice-design-v4",
                ),
            loop: z
                .boolean()
                .optional()
                .describe("Loop the generated sound effect where supported"),
            prompt_influence: z
                .number()
                .min(0)
                .max(1)
                .optional()
                .describe("Prompt influence for sound effects"),
            seed: z.number().int().optional().describe("Random seed"),
            safe: z
                .union([z.string(), z.boolean()])
                .optional()
                .describe("Pollinations safety options"),
            async: z
                .boolean()
                .optional()
                .describe(
                    "Return a job id immediately instead of waiting for the audio; poll getGenerationJob for the result",
                ),
        },
        generateAudio,
    ],
    [
        "transcribeAudio",
        "Transcribe spoken audio from a public HTTPS URL. Use listModels with type=audio for transcription models.",
        {
            source: z
                .url()
                .describe(
                    "Direct public HTTPS URL for an audio file, up to 50 MB",
                ),
            model: z
                .string()
                .optional()
                .describe(
                    "Transcription model. Use listModels with type=audio for the live list",
                ),
            language: z
                .string()
                .optional()
                .describe("Optional ISO-639-1 language hint, such as en or fr"),
            prompt: z
                .string()
                .optional()
                .describe(
                    "Optional text to guide transcription style or spelling",
                ),
            temperature: z
                .number()
                .min(0)
                .max(1)
                .optional()
                .describe("Sampling temperature where supported (0-1)"),
            response_format: z
                .enum([
                    "json",
                    "text",
                    "srt",
                    "verbose_json",
                    "vtt",
                    "diarized_json",
                ])
                .optional()
                .describe(
                    "Transcript format (default: json). srt, vtt and text return plain text; diarized_json needs a diarization-capable model",
                ),
            speakers_expected: z
                .number()
                .int()
                .min(1)
                .optional()
                .describe(
                    "Number of speakers, only used with response_format=diarized_json",
                ),
        },
        transcribeAudio,
    ],
    [
        "isolateSpeech",
        "Remove music, ambient sound, and other background noise from an audio or video file while preserving spoken audio, and return the audio as a resource link.",
        {
            source: z
                .url()
                .describe(
                    "Direct public HTTPS URL of an audio or video file, up to 50 MB",
                ),
            model: z
                .string()
                .optional()
                .describe(
                    "Speech-isolation model. Use listModels with type=audio for the live list",
                ),
        },
        isolateSpeech,
    ],
    [
        "changeVoice",
        "Transform the speaker identity in a public audio file while preserving its words, timing, emotion, and delivery; accepts preset voice names or custom voice IDs, and returns the audio as a resource link.",
        {
            source: z
                .url()
                .describe(
                    "Direct public HTTPS URL of an audio file, up to 50 MB",
                ),
            voice: z
                .string()
                .describe(
                    "Target voice name or voice ID. Use listModels with type=audio for voice metadata",
                ),
            model: z
                .string()
                .optional()
                .describe(
                    "Voice-change model. Use listModels with type=audio for the live list",
                ),
            response_format: z
                .enum(["mp3", "opus", "aac", "wav", "pcm"])
                .optional()
                .describe("Audio output format (default: mp3)"),
        },
        changeVoice,
    ],
    [
        "separateStems",
        "Split a song or other mixed audio file into separate MP3 stems (vocals and instrumental, or vocals, drums, bass, guitar, piano, and other) and return a ZIP of them as a resource link. Billed per input second; use listModels with type=audio for pricing.",
        {
            source: z
                .url()
                .describe(
                    "Direct public HTTPS URL of an audio file, up to 50 MB",
                ),
            stem_variation_id: z
                .enum(["two_stems_v1", "six_stems_v1"])
                .optional()
                .describe(
                    "two_stems_v1 for vocals and instrumental, six_stems_v1 for vocals, drums, bass, guitar, piano, and other (default)",
                ),
            model: z
                .string()
                .optional()
                .describe(
                    "Stem-separation model. Use listModels with type=audio for the live list",
                ),
        },
        separateStems,
    ],
];
