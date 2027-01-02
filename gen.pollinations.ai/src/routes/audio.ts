import type { Logger } from "@logtape/logtape";
import {
    collectUpstreamHeaders,
    ensureUpstreamOk,
    UpstreamError,
    upstreamRequestIdHeader,
} from "@shared/error.ts";
import { pcmToWav } from "@shared/pcm-to-wav.ts";
import {
    AUDIO_SERVICES,
    AUDIO_VOICES,
    type AudioModelName,
    GEMINI_TTS_VOICES,
    MAI_VOICE_21_VOICES,
    QWEN_AUDIO_31_FLASH_VOICES,
    QWEN_AUDIO_31_PLUS_VOICES,
    resolveElevenLabsVoiceId,
} from "@shared/registry/audio.ts";
import {
    billedCharacters,
    durationError,
    getRegistryModelDefinition,
    type ModelDefinition,
    type Usage,
} from "@shared/registry/registry.ts";
import {
    buildUsageHeaders,
    createAudioSecondsUsage,
    createAudioTokenUsage,
    createCompletionAudioSecondsUsage,
    PROVIDER_BILLING_HEADERS,
} from "@shared/registry/usage-headers.ts";
import { readResponseBytes } from "@shared/response-bytes.ts";
import { SafeSchema } from "@shared/schemas/safety.ts";
import {
    fetchUserMedia,
    validateUserMediaUrl,
} from "@shared/user-media-url.ts";
import {
    errorResponseDescriptions,
    mediaResponseHeaders,
} from "@shared/utils/api-docs.ts";
import { type Context, Hono } from "hono";
import { every } from "hono/combine";
import { createMiddleware } from "hono/factory";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { describeRoute } from "hono-openapi";
import { z } from "zod";
import type { Env } from "@/env.ts";
import { requireAlibabaUsage } from "@/image/utils/alibabaClient.ts";
import { auth } from "@/middleware/auth.ts";
import { balance } from "@/middleware/balance.ts";
import { prepareGenerationRequest } from "@/middleware/generation-cache.ts";
import { deduplicateGeneration } from "@/middleware/generation-deduplication.ts";
import { audioCache } from "@/middleware/media-cache.ts";
import { resolveModel } from "@/middleware/model.ts";
import { edgeRateLimit } from "@/middleware/rate-limit-edge.ts";
import { applySafetyToInput, withSafetyHeaders } from "@/middleware/safety.ts";
import { textCache } from "@/middleware/text-cache.ts";
import { track } from "@/middleware/track.ts";
import { runFalJob, runFalJobResponse } from "@/model3d/models/falClient.ts";
import { toUpstreamError } from "@/model3d/modelUtils.ts";
import googleCloudAuth from "@/text/auth/googleCloudAuth.ts";
import { arrayBufferToBase64, normalizeSeed } from "@/util.ts";
import {
    generationAccess,
    requireGenerationAccess,
} from "@/utils/generation-access.ts";
import {
    callCommunitySpeechEndpoint,
    callCommunityTranscriptionEndpoint,
} from "../audio/communityEndpoint.ts";
import { generateLyria35 } from "../audio/lyria.ts";
import { transcribeMai } from "../audio/mai-transcription.ts";
import { generateSoniloSfx, SONILO_MODEL } from "../audio/sonilo.ts";
import { audioUploadCost, stemInputSeconds } from "../audio/stem-separation.ts";
import {
    generateVideoMusic,
    prepareMusicVideo,
    requireVideoMusicOptions,
} from "../audio/video-music.ts";
import { toSimplified } from "../audio/zh-simplified.ts";
import {
    type FallbackCandidate,
    isRetryableFallbackError,
    withModelFallbackResponse,
} from "../fallback.ts";
import { falBillableUnits } from "../image/utils/falBillableUnits.ts";
import type { CheckedVideo } from "../utils/checked-video.ts";
import { requireModelAttemptAccess } from "../utils/generation-access.ts";
import { streamForm } from "../utils/stream-form.ts";
import { audioAttemptCost } from "../utils/wallet-hold.ts";
import { transcribeWithAssemblyAi } from "./assemblyai-transcription.ts";
import {
    generateElevenLabsVoiceDesign,
    requireVoiceDesignLengths,
    requireVoiceDesignRequest,
    VOICE_DESIGN_MODEL,
} from "./elevenlabs-voice-design.ts";
import {
    mediaBodyLimit,
    type SimpleAudioQuery,
    urlOnlyBodyLimit,
} from "./generation-handlers.ts";
import {
    ensureCloneOk,
    retryRateLimit,
    withClonedVoice,
} from "./qwen-voice-clone.ts";
import {
    assertTranscriptionResponseFormat,
    buildTranscriptionResponse,
    type NormalizedDiarizedSegment,
    type NormalizedSegment,
    type NormalizedWord,
    UNDIARIZED_TRANSCRIPTION_RESPONSE_FORMATS,
} from "./transcription-response.ts";
import { generateZonosSpeech } from "./zonos-speech.ts";

export const CreateSpeechRequestSchema = z
    .object({
        model: z.string().min(1).optional(),
        input: z.string().min(1).max(10000).meta({
            description:
                "The text to generate audio for. Maximum 10000 characters.",
            example: "Hello, welcome to Pollinations!",
        }),
        safe: SafeSchema,
        voice: z
            .string()
            .min(1)
            .default("alloy")
            .meta({
                description: `The voice to use. Model-specific presets include ${AUDIO_VOICES.join(", ")}; ElevenLabs models also accept a custom voice ID.`,
                example: "rachel",
            }),
        response_format: z
            .enum(["mp3", "opus", "aac", "flac", "wav", "pcm"])
            .optional()
            .meta({
                description:
                    "The audio format for the output. Grok TTS supports mp3, wav, and pcm; Fish Audio supports mp3 and pcm; MAI-Voice-2.1 and MAI-Voice-2.1 Flash support mp3 and 24 kHz pcm; Gemini TTS defaults to wav and supports wav or raw 24 kHz pcm; other explicit formats are rejected; CSM and Kokoro support mp3, opus, flac, wav, and pcm; qwen/qwen3-tts-flash and qwen/qwen-audio-3.0-tts-flash return WAV regardless of this setting; Qwen-Audio 3.1 supports mp3, opus, wav, and 24 kHz pcm; google/lyria-3.5, google/lyria-3-clip-preview, ElevenLabs sound effects, and sonilo/sonilo-1.1-sfx support mp3 only; elevenlabs/voice-design-v4 supports mp3, opus, and 44.1 kHz pcm.",
                example: "mp3",
            }),
        duration: z.number().min(0.5).max(380).optional().meta({
            description:
                "Output duration in seconds for music and sound effects. Each model lists its range as min_duration and max_duration, or allowed_durations, in /audio/models.",
            example: 30,
        }),
        seconds: z.number().min(0.5).max(380).optional().meta({
            description: "Alias for duration.",
            example: 30,
        }),
        steps: z.number().int().min(1).max(100).optional().meta({
            description:
                "Sampling steps (stability-ai/stable-audio-3-medium 1-100, stability-ai/stable-audio-3 4-8).",
            example: 8,
        }),
        negative_prompt: z.string().max(10000).optional().meta({
            description: "Negative prompt for stability-ai/stable-audio-3.",
            example: "distortion, vocals",
        }),
        loop: z.boolean().optional().meta({
            description:
                "Loop the generated sound effect (ElevenLabs sound effects only)",
            example: false,
        }),
        prompt_influence: z.number().min(0).max(1).optional().meta({
            description:
                "How strictly to follow the prompt, 0-1 (ElevenLabs sound effects only)",
            example: 0.3,
        }),
        instrumental: z.boolean().optional().meta({
            description:
                "If true, guarantees instrumental output (elevenlabs/music-v2 and elevenlabs/music-v2.5 only)",
            example: false,
        }),
        store_for_inpainting: z.boolean().optional().meta({
            description:
                "If true, stores an ElevenLabs Music v2 or v2.5 song and returns its song ID for later inpainting.",
            example: false,
        }),
        reference_audio: z.url().optional().meta({
            description:
                "Public HTTP(S) audio URL for voice cloning on zyphra/zonos3-mini, qwen/qwen-audio-3.1-tts-flash, or qwen/qwen-audio-3.1-tts-plus, music conditioning, or audio-to-audio generation.",
            example:
                "https://media.pollinations.ai/3f9c1e2a-7b4d-4e2f-9a1c-8d6b5e4f3a2b",
        }),
        reference_video: z.url().optional().meta({
            description:
                "Public HTTP(S) URL of the video to create sound effects for (`sonilo/sonilo-1.1-sfx`) or music for (`elevenlabs/music-v2`, `elevenlabs/music-v2.5`).",
            example:
                "https://media.pollinations.ai/3f9c1e2a-7b4d-4e2f-9a1c-8d6b5e4f3a2b",
        }),
        strength: z.number().min(0).max(1).optional().meta({
            description:
                "How much the output may depart from reference_audio, 0-1: 0 keeps the input, 1 ignores it (stability-ai/stable-audio-3-medium and stability-ai/stable-audio-3 audio-to-audio only). Omit for the provider default.",
            example: 0.5,
        }),
        conditioning_ref: z.unknown().optional().meta({
            description:
                "ElevenLabs Music v2 or v2.5 AudioRefChunk to apply to the generated chunk. reference_audio creates this automatically; advanced clients can reuse x-elevenlabs-reference-song-id here on later requests.",
        }),
        composition_plan: z.unknown().optional().meta({
            description:
                "ElevenLabs composition_plan for music generation/inpainting. Cannot be combined with a plain prompt upstream.",
        }),
        seed: z
            .number()
            .int()
            .min(-1)
            .max(4294967295)
            .optional()
            .transform(normalizeSeed)
            .meta({
                description:
                    "Seed for deterministic output. Same seed + params = best-effort return of the same cached result. -1 maps to the stable compatibility seed, as on `GET /audio`. Omit for random.",
                example: 42,
            }),
        instructions: z.string().optional().meta({
            description:
                "Emotion/style instruction (Gemini TTS and Qwen-Audio 3.0 and 3.1), e.g. 'excited and cheerful'. For elevenlabs/voice-design-v4, the required voice description, 20-1000 characters.",
            example: "speak softly and warmly",
        }),
        speed: z.number().min(0.25).max(4).optional().meta({
            description:
                "Speech speed, 0.25-4 (openai/tts-1 and openai/tts-1-hd only; other models accept only 1).",
            example: 1.25,
        }),
        stream_format: z.enum(["audio"]).optional().meta({
            description:
                'Only "audio" is supported. OpenAI\'s "sse" speech events are not implemented, and the response is always an audio file.',
            example: "audio",
        }),
    })
    .meta({ $id: "CreateSpeechRequest" });

type CreateSpeechRequest = z.infer<typeof CreateSpeechRequestSchema>;

type AudioContext = Context<Env>;

async function withAudioFallback(
    c: AudioContext,
    attempt: (candidate: FallbackCandidate) => Promise<Response>,
    model = c.var.model,
    beforeHold?: (candidate: FallbackCandidate) => Promise<void>,
): Promise<Response> {
    return withModelFallbackResponse(
        model,
        attempt,
        c.var.track?.attempts,
        (candidate) =>
            requireModelAttemptAccess(
                c,
                candidate,
                beforeHold && (() => beforeHold(candidate)),
            ),
        // Only the attempt that ends the request is billed, so an attempt the
        // provider already charged for (a paid music reference upload) ends it.
        (error) =>
            !(error instanceof UpstreamError && error.billedUsage) &&
            isRetryableFallbackError(error),
    );
}
type AudioRefChunk = {
    song_id: string;
    range: {
        start_ms: number;
        end_ms: number;
    };
};

const ELEVENLABS_MUSIC_MODEL_IDS = {
    "elevenlabs/music-v2": "music_v2",
    "elevenlabs/music-v2.5": "music_v2_5",
} as const;

type ElevenLabsMusicModelName = keyof typeof ELEVENLABS_MUSIC_MODEL_IDS;

type GenerateMusicOptions = {
    modelName: ElevenLabsMusicModelName;
    prompt: string;
    durationSeconds?: number;
    forceInstrumental?: boolean;
    seed?: number;
    storeForInpainting?: boolean;
    conditioningRef?: unknown;
    compositionPlan?: unknown;
    referenceAudio?: File;
    apiKey: string;
    log: Logger;
};

const MAX_REFERENCE_AUDIO_SIZE = 20 * 1024 * 1024;
const REFERENCE_AUDIO_FETCH_TIMEOUT_MS = 30_000;

const AUDIO_EXTENSION_BY_TYPE: Record<string, string> = {
    "audio/aac": "aac",
    "audio/flac": "flac",
    "audio/mp4": "m4a",
    "audio/mpeg": "mp3",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
};

async function fetchReferenceAudio(referenceAudioUrl: string): Promise<File> {
    const validation = validateUserMediaUrl(referenceAudioUrl);
    if (!validation.ok) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message:
                "reference_audio must be a public HTTP(S) URL without credentials",
        });
    }
    const { url } = validation;

    let response: Response;
    try {
        response = await fetchUserMedia(
            url,
            AbortSignal.timeout(REFERENCE_AUDIO_FETCH_TIMEOUT_MS),
        );
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: `Failed to fetch reference_audio from ${url.hostname}: ${message}`,
            requestUrl: url,
        });
    }

    if (!response.ok) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: `Failed to fetch reference_audio: ${url.hostname} returned ${response.status}`,
            requestUrl: url,
            upstreamStatus: response.status,
        });
    }

    const contentType =
        response.headers
            .get("content-type")
            ?.split(";", 1)[0]
            .trim()
            .toLowerCase() || "application/octet-stream";
    if (
        !contentType.startsWith("audio/") &&
        contentType !== "application/octet-stream"
    ) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: "reference_audio must point to an audio file",
        });
    }

    const extension = AUDIO_EXTENSION_BY_TYPE[contentType] || "audio";
    let bytes: Uint8Array<ArrayBuffer>;
    try {
        bytes = await readResponseBytes(
            response,
            MAX_REFERENCE_AUDIO_SIZE,
            (total) =>
                new UpstreamError(400 as ContentfulStatusCode, {
                    message: `reference_audio is too large: ${total} bytes (max ${MAX_REFERENCE_AUDIO_SIZE})`,
                    requestUrl: url,
                }),
        );
    } catch (error) {
        if (error instanceof UpstreamError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: `Failed to read reference_audio: ${message}`,
            requestUrl: url,
        });
    }

    return new File([bytes], `reference.${extension}`, { type: contentType });
}

function mapOutputFormat(format: string): string {
    const formatMap: Record<string, string> = {
        mp3: "mp3_44100_128",
        opus: "opus_48000_128",
        aac: "m4a_aac_44100_128",
        flac: "pcm_44100", // ElevenLabs doesn't support flac, use pcm
        wav: "wav_44100",
        pcm: "pcm_44100",
    };
    return formatMap[format] || "mp3_44100_128";
}

/**
 * ElevenLabs streams WAV with a placeholder length in the RIFF header (the
 * data-chunk size and the overall RIFF size are written as 0x7FFFFFFF and never
 * back-patched once the real length is known). Tools that trust the header
 * (Python `wave`, ffmpeg) then crash or truncate. Rewrite both size fields to
 * the real byte counts. No-op if the header is already correct or not RIFF/WAVE.
 */
export function fixWavHeader(buffer: ArrayBuffer): ArrayBuffer {
    const bytes = new Uint8Array(buffer);
    if (bytes.length < 44) return buffer; // too short to be a valid WAV header
    const view = new DataView(buffer);
    const tag = (offset: number) =>
        String.fromCharCode(
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        );
    if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return buffer;

    // Walk the chunk list (offset 12 onward) to find the `data` sub-chunk,
    // honouring declared sizes rather than scanning bytes (which could match
    // "data" inside the PCM payload).
    let offset = 12;
    while (offset + 8 <= bytes.length) {
        const chunkId = tag(offset);
        const chunkSize = view.getUint32(offset + 4, true);
        if (chunkId === "data") {
            const actualDataSize = bytes.length - (offset + 8);
            if (chunkSize === actualDataSize) return buffer; // already correct
            view.setUint32(offset + 4, actualDataSize, true); // data chunk size
            view.setUint32(4, bytes.length - 8, true); // RIFF chunk size
            return buffer;
        }
        offset += 8 + chunkSize;
    }
    return buffer; // no data chunk found
}

async function buildElevenLabsAudioResponse(
    response: Response,
    responseFormat: string,
    headers: Record<string, string>,
): Promise<Response> {
    const contentType = response.headers.get("content-type") || "audio/mpeg";

    // ElevenLabs streams WAV with placeholder RIFF sizes, so WAV must be
    // buffered and repaired. Other formats keep streaming from upstream.
    if (responseFormat === "wav") {
        const audioBuffer = fixWavHeader(await response.arrayBuffer());
        return new Response(audioBuffer, {
            status: 200,
            headers: {
                "Content-Type": contentType,
                "Content-Length": String(audioBuffer.byteLength),
                ...headers,
            },
        });
    }

    return new Response(response.body, {
        status: 200,
        headers: {
            "Content-Type": contentType,
            ...headers,
        },
    });
}

const ELEVENLABS_TTS_MODEL_IDS = {
    "elevenlabs/eleven-v4": "eleven_v4",
    "elevenlabs/eleven-v4-turbo": "eleven_v4_turbo",
    "elevenlabs/eleven-v3": "eleven_v3",
    "elevenlabs/eleven-v3-conversational": "eleven_v3_conversational",
    "elevenlabs/eleven-flash-v2.5": "eleven_flash_v2_5",
    "elevenlabs/eleven-flash-v2": "eleven_flash_v2",
    "elevenlabs/eleven-multilingual-v2": "eleven_multilingual_v2",
} as const satisfies Partial<Record<AudioModelName, string>>;

const ELEVENLABS_TTS_VOICE_SETTINGS = {
    stability: 0.5,
    similarity_boost: 0.75,
    style: 0.0,
    use_speaker_boost: true,
} as const;

// An unknown caller-supplied voice is a client error, not a missing upstream route.
async function ensureElevenLabsVoiceOk(response: Response, endpoint: string) {
    if (response.status === 404) {
        const body = await response
            .clone()
            .json<{ detail?: { status?: string; message?: string } }>()
            .catch(() => null);
        if (body?.detail?.status === "voice_not_found") {
            throw new UpstreamError(400, {
                message: body.detail.message,
                upstreamStatus: response.status,
                requestUrl: new URL(endpoint),
                responseBody: await response.text(),
                upstreamHeaders: collectUpstreamHeaders(response.headers),
            });
        }
    }
    return ensureUpstreamOk(response, endpoint);
}

type ElevenLabsTtsModelName = keyof typeof ELEVENLABS_TTS_MODEL_IDS;

const ELEVENLABS_FLASH_CREDITS_PER_CHARACTER = 0.24;
// Any tag, not only phoneme and break: ElevenLabs does not bill the characters
// of tags it ignores. A bare "<", as in "1 < 23", is billed as plain text.
const ELEVENLABS_MARKUP_TAG = /<\/?[a-z][^<>]*>/i;

// Text bills by the shared character count, except tagged text on Flash v2. Only
// the character-cost header tells what that costs, because a phoneme tag bills
// the sounds in its `ph` attribute, not the tagged word.
// The header holds whole credits, at least 1, and no exact count exists per
// request. Tagged text is billed at the nearest character those credits convert
// to: at most 3 characters ($0.00012) from the exact count, over or under.
function countBilledCharacters(
    modelName: ElevenLabsTtsModelName,
    text: string,
    providerHeaders: Headers,
): number {
    if (
        modelName !== "elevenlabs/eleven-flash-v2" ||
        !ELEVENLABS_MARKUP_TAG.test(text)
    ) {
        return billedCharacters(getRegistryModelDefinition(modelName), text);
    }
    const credits = Number(providerHeaders.get("character-cost"));
    if (!Number.isFinite(credits) || credits <= 0) {
        throw new UpstreamError(502 as ContentfulStatusCode, {
            message:
                "ElevenLabs response did not include valid usage metering.",
        });
    }
    return Math.round(credits / ELEVENLABS_FLASH_CREDITS_PER_CHARACTER);
}

export async function generateElevenLabsSpeech(opts: {
    modelName: ElevenLabsTtsModelName;
    text: string;
    voice: string;
    responseFormat: string;
    seed?: number;
    apiKey: string;
    log: Logger;
}): Promise<Response> {
    const { modelName, text, voice, responseFormat, apiKey, log } = opts;
    const modelId = ELEVENLABS_TTS_MODEL_IDS[modelName];
    const isV4 = ["eleven_v4", "eleven_v4_turbo"].includes(modelId);

    if (responseFormat === "flac") {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message:
                "This speech model supports mp3, opus, aac, wav, and pcm output; flac is not supported.",
        });
    }

    if (!apiKey) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message: "TTS service is not configured (missing API key)",
        });
    }

    const voiceId = resolveElevenLabsVoiceId(voice);

    const outputFormat = mapOutputFormat(responseFormat);

    log.info("TTS request: voice={voice}, format={format}, chars={chars}", {
        voice,
        format: responseFormat,
        chars: text.length,
    });

    const elevenLabsUrl = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${outputFormat}`;

    const elevenLabsBody = {
        text,
        model_id: modelId,
        voice_settings: isV4
            ? { stability: 0.5, similarity_boost: 0.75 }
            : ELEVENLABS_TTS_VOICE_SETTINGS,
        ...(opts.seed === undefined ? {} : { seed: opts.seed }),
    };

    const rawResponse = await fetch(elevenLabsUrl, {
        method: "POST",
        headers: {
            "xi-api-key": apiKey,
            "Content-Type": "application/json",
            Accept: "audio/mpeg",
        },
        body: JSON.stringify(elevenLabsBody),
    });
    const response = await ensureElevenLabsVoiceOk(rawResponse, elevenLabsUrl);
    const characters = countBilledCharacters(modelName, text, response.headers);

    const usageHeaders = {
        ...buildUsageHeaders(modelName, createAudioTokenUsage(characters)),
        "x-tts-voice": voice,
    };

    log.info("TTS success: {chars} characters", { chars: characters });

    return buildElevenLabsAudioResponse(response, responseFormat, usageHeaders);
}

export async function generateElevenLabsSpeechWithTimestamps(opts: {
    modelName: ElevenLabsTtsModelName;
    text: string;
    voice: string;
    responseFormat: string;
    seed?: number;
    apiKey: string;
    log: Logger;
}): Promise<Response> {
    const { modelName, text, voice, responseFormat, seed, apiKey, log } = opts;
    const modelId = ELEVENLABS_TTS_MODEL_IDS[modelName];
    const isV4 = ["eleven_v4", "eleven_v4_turbo"].includes(modelId);

    if (!apiKey) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message: "TTS service is not configured (missing API key)",
        });
    }

    const voiceId = resolveElevenLabsVoiceId(voice);

    const outputFormat = mapOutputFormat(responseFormat);
    const endpoint = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps?output_format=${outputFormat}`;
    const body = {
        text,
        model_id: modelId,
        voice_settings: isV4
            ? { stability: 0.5, similarity_boost: 0.75 }
            : ELEVENLABS_TTS_VOICE_SETTINGS,
        ...(seed === undefined ? {} : { seed }),
    };

    log.info(
        "Timestamped TTS request: voice={voice}, format={format}, chars={chars}",
        {
            voice,
            format: responseFormat,
            chars: text.length,
        },
    );

    const response = await ensureElevenLabsVoiceOk(
        await fetch(endpoint, {
            method: "POST",
            headers: {
                "xi-api-key": apiKey,
                "Content-Type": "application/json",
                Accept: "application/json",
            },
            body: JSON.stringify(body),
        }),
        endpoint,
    );
    const contentType = response.headers.get("content-type") || "";
    if (!contentType.startsWith("application/json")) {
        throw new UpstreamError(502 as ContentfulStatusCode, {
            message: "ElevenLabs returned an invalid timestamp response.",
        });
    }
    const characters = countBilledCharacters(modelName, text, response.headers);

    log.info("Timestamped TTS success: {chars} characters", {
        chars: characters,
    });

    return new Response(response.body, {
        status: 200,
        headers: {
            "Content-Type": contentType,
            ...buildUsageHeaders(modelName, createAudioTokenUsage(characters)),
            "x-tts-voice": voice,
            "x-pollinations-response-format": "audio-with-timestamps",
        },
    });
}

function assertDialogueOutputFormat(responseFormat: string | undefined): void {
    if (responseFormat === "flac") {
        throw new UpstreamError(400, {
            message:
                "Dialogue supports mp3, opus, aac, wav, and pcm output; flac is not supported.",
        });
    }
}

export async function generateElevenLabsDialogue(opts: {
    inputs: { text: string; voice: string }[];
    responseFormat: string;
    seed?: number;
    apiKey: string;
    log: Logger;
}): Promise<Response> {
    const { inputs, responseFormat, seed, apiKey, log } = opts;
    assertDialogueOutputFormat(responseFormat);
    const characterCount = inputs.reduce(
        (total, input) => total + input.text.length,
        0,
    );
    if (!apiKey) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message: "Dialogue service is not configured (missing API key)",
        });
    }

    const resolvedInputs = inputs.map((input) => ({
        text: input.text,
        voice_id: resolveElevenLabsVoiceId(input.voice),
    }));
    const uniqueVoices = new Set(resolvedInputs.map((input) => input.voice_id));

    const outputFormat = mapOutputFormat(responseFormat);
    const endpoint = `https://api.elevenlabs.io/v1/text-to-dialogue?output_format=${outputFormat}`;
    const body: Record<string, unknown> = {
        inputs: resolvedInputs,
        model_id: "eleven_v3",
    };
    if (seed !== undefined) body.seed = seed;

    log.info(
        "Dialogue request: turns={turns}, voices={voices}, chars={chars}, format={format}",
        {
            turns: inputs.length,
            voices: uniqueVoices.size,
            chars: characterCount,
            format: responseFormat,
        },
    );

    const response = await ensureElevenLabsVoiceOk(
        await fetch(endpoint, {
            method: "POST",
            headers: {
                "xi-api-key": apiKey,
                "Content-Type": "application/json",
                Accept: "audio/mpeg",
            },
            body: JSON.stringify(body),
        }),
        endpoint,
    );
    const usageHeaders = buildUsageHeaders(
        "elevenlabs/eleven-v3:dialogue",
        createAudioTokenUsage(characterCount),
    );
    return buildElevenLabsAudioResponse(response, responseFormat, usageHeaders);
}

function parseDialogueInput(input: string): { text: string; voice: string }[] {
    const lines = input
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

    if (lines.length === 0) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message:
                'Dialogue input must contain at least one "voice: text" line.',
        });
    }

    return lines.map((line, index) => {
        const separator = line.indexOf(":");
        const voice = line.slice(0, separator).trim();
        const text = line.slice(separator + 1).trim();
        if (separator <= 0 || voice === "" || text === "") {
            throw new UpstreamError(400 as ContentfulStatusCode, {
                message: `Dialogue line ${index + 1} must use "voice: text" format.`,
            });
        }
        return { text, voice };
    });
}

const ELEVENLABS_AUDIO_CREDITS_PER_SECOND = 12;
// $0.002 per second at the $0.16611 per 1K credits ElevenLabs reports for our
// plan. Matches its reported cost for recorded clips from 2 to 305 seconds.
const ELEVENLABS_VOICE_CHANGER_V2_CREDITS_PER_SECOND = 12.04;

export function getElevenLabsMeteredInputSeconds(
    response: Response,
    log: Logger,
    creditsPerSecond = ELEVENLABS_AUDIO_CREDITS_PER_SECOND,
): number {
    // The provider's `character-cost` header is its metering source for these
    // audio-input APIs. Direct 1s and 61s probes returned 12 and 734 units for
    // both Voice Changer and Voice Isolator, confirming approximately 12
    // metering units per input second with no one-minute minimum. At the
    // ElevenLabs Scale-plan rate of $0.166 per 1K credits, that reconciles to
    // approximately $0.12 per input minute.
    const characterCost = Number(response.headers.get("character-cost"));
    if (!Number.isFinite(characterCost) || characterCost <= 0) {
        log.error(
            "ElevenLabs response missing valid character-cost metering: {characterCost}",
            {
                characterCost: response.headers.get("character-cost"),
            },
        );
        throw new UpstreamError(502 as ContentfulStatusCode, {
            message:
                "ElevenLabs response did not include valid input-duration metering.",
        });
    }
    return characterCost / creditsPerSecond;
}

const ELEVENLABS_VOICE_CHANGER_MODEL_IDS = {
    "elevenlabs/eleven-multilingual-sts-v2": "eleven_multilingual_sts_v2",
    "elevenlabs/eleven-voice-changer-v2": "eleven_voice_changer_v2",
} as const;

type ElevenLabsVoiceChangerModelName =
    keyof typeof ELEVENLABS_VOICE_CHANGER_MODEL_IDS;

export async function changeVoiceWithElevenLabs(opts: {
    modelName: ElevenLabsVoiceChangerModelName;
    mode?: FormDataEntryValue | null;
    audio: File;
    voice: string;
    responseFormat: string;
    apiKey: string;
    log: Logger;
}): Promise<Response> {
    const { modelName, mode, audio, voice, responseFormat, apiKey, log } = opts;
    if (modelName === "elevenlabs/eleven-voice-changer-v2") {
        if (mode && mode !== "speech" && mode !== "singing") {
            throw new UpstreamError(400 as ContentfulStatusCode, {
                message: "mode must be speech or singing.",
            });
        }
    } else if (mode === "singing") {
        // v1 predates `mode`, so any other value stays ignored there.
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message:
                "mode=singing requires the elevenlabs/eleven-voice-changer-v2 model.",
        });
    }
    if (!apiKey) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message:
                "Voice Changer service is not configured (missing API key)",
        });
    }
    if (audio.size > 50 * 1024 * 1024) {
        throw new UpstreamError(413 as ContentfulStatusCode, {
            message: "Voice Changer audio must be 50 MB or smaller.",
        });
    }
    if (audio.type && !audio.type.startsWith("audio/")) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: "Voice Changer requires an audio file.",
        });
    }

    const voiceId = resolveElevenLabsVoiceId(voice);

    const outputFormat = mapOutputFormat(responseFormat);
    const endpoint = `https://api.elevenlabs.io/v1/speech-to-speech/${encodeURIComponent(voiceId)}?output_format=${outputFormat}`;
    const formData = new FormData();
    formData.append("audio", audio, audio.name || "audio");
    formData.append("model_id", ELEVENLABS_VOICE_CHANGER_MODEL_IDS[modelName]);
    if (mode === "singing") formData.append("voice_changer_mode", mode);

    log.info(
        "Voice Changer request: voice={voice}, format={format}, bytes={bytes}",
        {
            voice,
            format: responseFormat,
            bytes: audio.size,
        },
    );

    const response = await ensureElevenLabsVoiceOk(
        await fetch(endpoint, {
            method: "POST",
            headers: {
                "xi-api-key": apiKey,
                Accept: "audio/*",
            },
            body: formData,
        }),
        endpoint,
    );
    const inputSeconds = getElevenLabsMeteredInputSeconds(
        response,
        log,
        modelName === "elevenlabs/eleven-voice-changer-v2"
            ? ELEVENLABS_VOICE_CHANGER_V2_CREDITS_PER_SECOND
            : undefined,
    );
    const usageHeaders = {
        ...buildUsageHeaders(modelName, createAudioSecondsUsage(inputSeconds)),
        "x-voice-changer-voice": voice,
    };
    log.info("Voice Changer success: inputSeconds={seconds}", {
        seconds: inputSeconds,
    });

    return buildElevenLabsAudioResponse(response, responseFormat, usageHeaders);
}

export async function isolateVoiceWithElevenLabs(opts: {
    audio: File;
    apiKey: string;
    log: Logger;
}): Promise<Response> {
    const { audio, apiKey, log } = opts;
    if (!apiKey) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message:
                "Voice Isolator service is not configured (missing API key)",
        });
    }
    if (audio.size > 50 * 1024 * 1024) {
        throw new UpstreamError(413 as ContentfulStatusCode, {
            message: "Voice Isolator input must be 50 MB or smaller.",
        });
    }
    if (
        audio.type &&
        !audio.type.startsWith("audio/") &&
        !audio.type.startsWith("video/")
    ) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: "Voice Isolator requires an audio or video file.",
        });
    }

    const endpoint = "https://api.elevenlabs.io/v1/audio-isolation";
    const formData = new FormData();
    formData.append("audio", audio, audio.name || "audio");

    log.info("Voice Isolator request: type={type}, bytes={bytes}", {
        type: audio.type,
        bytes: audio.size,
    });

    const response = await ensureUpstreamOk(
        await fetch(endpoint, {
            method: "POST",
            headers: {
                "xi-api-key": apiKey,
                Accept: "audio/mpeg",
            },
            body: formData,
        }),
        endpoint,
    );
    const inputSeconds = getElevenLabsMeteredInputSeconds(response, log);

    log.info("Voice Isolator success: inputSeconds={seconds}", {
        seconds: inputSeconds,
    });

    return new Response(response.body, {
        headers: {
            "Content-Type":
                response.headers.get("content-type") || "audio/mpeg",
            ...buildUsageHeaders(
                "elevenlabs/voice-isolator",
                createAudioSecondsUsage(inputSeconds),
            ),
        },
    });
}

interface ElevenLabsTranscriptionResponse {
    text: string;
    language_code?: string;
    audio_duration_secs?: number | null;
    words?: {
        text: string;
        start: number;
        end: number;
        speaker_id?: string | null;
        type?: string;
    }[];
}

interface GptTranscriptionResponse {
    text: string;
    usage: {
        type: "duration";
        seconds: number;
    };
}

const AZURE_GPT_TRANSCRIBE_ENDPOINT =
    "https://myceli-prod-swedencentral.openai.azure.com/openai/deployments/test-gpt-transcribe/audio/transcriptions?api-version=2025-04-01-preview";

export async function transcribeWithGpt(opts: {
    file: File;
    language?: string;
    prompt?: string;
    responseFormat?: string;
    temperature?: number;
    apiKey: string;
    modelId: "openai/gpt-transcribe" | "openai/gpt-transcribe:openai";
}): Promise<Response> {
    const {
        file,
        language,
        prompt,
        responseFormat = "json",
        temperature,
        apiKey,
        modelId,
    } = opts;
    const direct = modelId === "openai/gpt-transcribe:openai";

    if (!apiKey) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message: `${direct ? "OpenAI" : "Azure"} transcription service is not configured`,
        });
    }
    // Return the same transcript without the JSON wrapper for text callers.
    assertTranscriptionResponseFormat(responseFormat, "openai/gpt-transcribe", [
        "json",
        "text",
    ]);

    const formData = new FormData();
    formData.append("model", "gpt-transcribe");
    if (language) formData.append("language", language);
    if (prompt) formData.append("prompt", prompt);
    // Only the json answer carries usage.seconds, which the request bills on.
    formData.append("response_format", "json");
    if (temperature !== undefined) {
        formData.append("temperature", String(temperature));
    }
    formData.append("file", file, file.name || "audio");

    const endpoint = direct
        ? "https://api.openai.com/v1/audio/transcriptions"
        : AZURE_GPT_TRANSCRIBE_ENDPOINT;
    const upload = streamForm(formData);
    const response = await ensureUpstreamOk(
        await fetch(endpoint, {
            method: "POST",
            headers: {
                ...(direct
                    ? { Authorization: `Bearer ${apiKey}` }
                    : { "api-key": apiKey }),
                "Content-Type": upload.contentType,
            },
            body: upload.body,
        }),
        endpoint,
    );
    const transcript = (await response
        .json()
        .catch(() => null)) as GptTranscriptionResponse | null;
    if (
        !transcript ||
        typeof transcript.text !== "string" ||
        transcript.usage?.type !== "duration" ||
        typeof transcript.usage.seconds !== "number" ||
        !Number.isFinite(transcript.usage.seconds) ||
        transcript.usage.seconds <= 0
    ) {
        throw new UpstreamError(502 as ContentfulStatusCode, {
            message:
                "GPT Transcribe response did not include valid input-duration metering.",
        });
    }

    return buildTranscriptionResponse({
        normalized: {
            text: transcript.text,
            duration: transcript.usage.seconds,
            words: [],
            segments: [],
            diarizedSegments: [],
        },
        responseFormat,
        usageHeaders: {
            ...buildUsageHeaders(
                modelId,
                createAudioSecondsUsage(transcript.usage.seconds),
            ),
            ...upstreamRequestIdHeader(response.headers),
        },
    });
}

const ELEVENLABS_SCRIBE_SECONDS_PER_CREDIT = 2.5;
const ELEVENLABS_SCRIBE_MODELS = {
    "elevenlabs/scribe-v2": "scribe_v2",
    "elevenlabs/scribe-v3": "scribe_v3",
} as const;

function getElevenLabsScribeMeteredInputSeconds(
    response: Response,
    data: ElevenLabsTranscriptionResponse,
    log: Logger,
): number {
    if (
        typeof data.audio_duration_secs === "number" &&
        Number.isFinite(data.audio_duration_secs) &&
        data.audio_duration_secs > 0
    ) {
        return data.audio_duration_secs;
    }

    // Silent transcripts omit audio_duration_secs. The provider still returns
    // its billed character-cost meter, observed at 0.4 credits per second.
    const rawCharacterCost = response.headers.get("character-cost");
    const characterCost = Number(rawCharacterCost);
    if (
        rawCharacterCost !== null &&
        Number.isFinite(characterCost) &&
        characterCost > 0
    ) {
        return characterCost * ELEVENLABS_SCRIBE_SECONDS_PER_CREDIT;
    }

    log.error(
        "ElevenLabs scribe response missing valid duration metering: audioDuration={audioDuration}, characterCost={characterCost}",
        {
            audioDuration: data.audio_duration_secs,
            characterCost: rawCharacterCost,
        },
    );
    throw new UpstreamError(502 as ContentfulStatusCode, {
        message:
            "ElevenLabs transcription response did not include valid input-duration metering.",
    });
}

interface XaiTranscriptionResponse {
    text: string;
    language?: string;
    duration: number;
    words?: {
        text: string;
        start: number;
        end: number;
        speaker?: number;
    }[];
}

export async function transcribeWithXai(opts: {
    file: File;
    language?: string;
    responseFormat?: string;
    apiKey: string;
    log: Logger;
}): Promise<Response> {
    const { file, language, responseFormat = "json", apiKey, log } = opts;

    if (!apiKey) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message: "xAI transcription service is not configured",
        });
    }
    assertTranscriptionResponseFormat(responseFormat, "x-ai/grok-transcribe");

    const formData = new FormData();
    if (language) {
        formData.append("language", language);
        formData.append("format", "true");
    }
    if (responseFormat === "diarized_json") {
        formData.append("diarize", "true");
    }
    // xAI requires the file to be the final multipart field.
    formData.append("file", file, file.name || "audio");

    const xaiUrl = "https://api.x.ai/v1/stt";
    const upload = streamForm(formData);
    const response = await ensureUpstreamOk(
        await fetch(xaiUrl, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": upload.contentType,
            },
            body: upload.body,
        }),
        xaiUrl,
    );
    const transcript = (await response.json()) as XaiTranscriptionResponse;
    if (
        typeof transcript.text !== "string" ||
        typeof transcript.duration !== "number" ||
        !Number.isFinite(transcript.duration) ||
        transcript.duration < 0
    ) {
        throw new UpstreamError(502 as ContentfulStatusCode, {
            message: "xAI returned an invalid transcription response",
        });
    }

    log.info("xAI transcription success: {chars} chars, {duration}s", {
        chars: transcript.text.length,
        duration: transcript.duration,
    });

    return buildTranscriptionResponse({
        normalized: {
            text: transcript.text,
            language: transcript.language || undefined,
            duration: transcript.duration,
            words:
                transcript.words?.map((word) => ({
                    word: word.text,
                    start: word.start,
                    end: word.end,
                })) ?? [],
            // xAI reports word timings but no segment boundaries;
            // verbose_json falls back to one segment spanning the file.
            segments: [],
            diarizedSegments: groupXaiWordsBySpeaker(transcript.words),
        },
        responseFormat,
        usageHeaders: buildUsageHeaders(
            "x-ai/grok-transcribe",
            createAudioSecondsUsage(transcript.duration),
        ),
    });
}

function groupXaiWordsBySpeaker(
    words: XaiTranscriptionResponse["words"],
): NormalizedDiarizedSegment[] {
    if (!words?.length) return [];

    const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
    const segments: NormalizedDiarizedSegment[] = [];
    for (const word of words) {
        const speaker =
            word.speaker === undefined ? null : String(word.speaker);
        const current = segments.at(-1);
        if (current?.speaker === speaker) {
            const separator =
                cjk.test(current.text.at(-1) ?? "") &&
                cjk.test(word.text[0] ?? "")
                    ? ""
                    : " ";
            current.text = `${current.text}${separator}${word.text}`;
            current.end = word.end;
        } else {
            segments.push({
                speaker,
                text: word.text,
                start: word.start,
                end: word.end,
            });
        }
    }
    return segments;
}

const OPENROUTER_STT_ENDPOINT =
    "https://openrouter.ai/api/v1/audio/transcriptions";
const GEMINI_TRANSCRIBE_MODEL = "google/gemini-3.5-transcribe";
// Google meters audio at $0.003/min against $2 per 1M tokens: 25 tokens/s.
const GEMINI_TRANSCRIBE_TOKENS_PER_SECOND = 25;
const GEMINI_STT_FORMATS = [
    "wav",
    "mp3",
    "flac",
    "m4a",
    "ogg",
    "webm",
    "aac",
] as const;
const GEMINI_STT_FORMAT_ALIASES: Record<string, string> = {
    mp4: "m4a",
    mpeg: "mp3",
    mpga: "mp3",
    wave: "wav",
};

function resolveGeminiSttFormat(file: File): string {
    const extension = file.name.split(".").at(-1)?.toLowerCase() ?? "";
    const subtype = file.type
        .split(";")[0]
        .split("/")[1]
        ?.toLowerCase()
        .replace(/^x-/, "");
    for (const candidate of [extension, subtype ?? ""]) {
        // MPEG-4 can contain video; preserve rejection of video uploads.
        if (candidate === "mp4" && file.type.startsWith("video/")) continue;
        const format = GEMINI_STT_FORMAT_ALIASES[candidate] ?? candidate;
        if ((GEMINI_STT_FORMATS as readonly string[]).includes(format)) {
            return format;
        }
    }
    throw new UpstreamError(400 as ContentfulStatusCode, {
        message: `Unsupported audio format for ${GEMINI_TRANSCRIBE_MODEL}. Supported: ${GEMINI_STT_FORMATS.join(", ")}`,
    });
}

interface VertexTranscriptionResponse {
    candidates?: {
        content?: {
            parts?: {
                text?: string;
                audioTranscription?: {
                    text: string;
                    speakerLabel?: string;
                    words?: {
                        word: string;
                        startOffset?: string;
                        endOffset: string;
                    }[];
                };
            }[];
        };
    }[];
    usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        promptTokensDetails?: { modality: string; tokenCount: number }[];
    };
}

export async function transcribeWithVertexGemini(opts: {
    file: File;
    language?: string;
    responseFormat?: string;
    accessToken: string;
    projectId: string;
}): Promise<Response> {
    const {
        file,
        language,
        responseFormat = "json",
        accessToken,
        projectId,
    } = opts;
    assertTranscriptionResponseFormat(responseFormat, GEMINI_TRANSCRIBE_MODEL);
    const format = resolveGeminiSttFormat(file);
    if (!accessToken || !projectId) {
        throw new UpstreamError(500, {
            message: "Vertex transcription is not configured",
        });
    }
    const mimeTypes: Record<string, string> = {
        wav: "audio/wav",
        mp3: "audio/mpeg",
        flac: "audio/flac",
        m4a: "audio/mp4",
        ogg: "audio/ogg",
        webm: "audio/webm",
        aac: "audio/aac",
    };
    const wantsWords =
        responseFormat === "verbose_json" || responseFormat === "diarized_json";
    const endpoint = `https://aiplatform.googleapis.com/v1beta1/projects/${projectId}/locations/global/publishers/google/models/gemini-3.5-transcribe-preview:generateContent`;
    const response = await ensureUpstreamOk(
        await fetch(endpoint, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${accessToken}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                contents: [
                    {
                        role: "user",
                        parts: [
                            {
                                inlineData: {
                                    mimeType: mimeTypes[format],
                                    data: arrayBufferToBase64(
                                        await file.arrayBuffer(),
                                    ),
                                },
                            },
                        ],
                    },
                ],
                generationConfig: {
                    audioTranscriptionConfig: {
                        ...(language ? { languageCodes: [language] } : {}),
                        ...(wantsWords ? { wordTimestamp: true } : {}),
                        ...(responseFormat === "diarized_json"
                            ? { diarization: true }
                            : {}),
                    },
                },
            }),
        }),
        endpoint,
    );
    const data = (await response
        .json()
        .catch(() => null)) as VertexTranscriptionResponse | null;
    const usage = data?.usageMetadata;
    const audioTokens = usage?.promptTokensDetails?.find(
        (part) => part.modality === "AUDIO",
    )?.tokenCount;
    const textTokens =
        usage?.promptTokensDetails?.find((part) => part.modality === "TEXT")
            ?.tokenCount ?? 0;
    const outputTokens = usage?.candidatesTokenCount;
    const parts = data?.candidates?.[0]?.content?.parts;
    if (
        !parts ||
        typeof audioTokens !== "number" ||
        audioTokens <= 0 ||
        !Number.isInteger(audioTokens) ||
        typeof outputTokens !== "number" ||
        outputTokens < 0 ||
        !Number.isInteger(outputTokens) ||
        !Number.isInteger(textTokens) ||
        textTokens < 0 ||
        usage?.promptTokenCount !== audioTokens + textTokens
    ) {
        throw new UpstreamError(502, {
            message:
                "Vertex transcription response did not include valid token usage.",
        });
    }
    const turns = parts.flatMap((part) =>
        part.audioTranscription ? [part.audioTranscription] : [],
    );
    const words = turns.flatMap((turn) =>
        (turn.words ?? []).map((word) => ({
            word: word.word,
            start: Number.parseFloat(word.startOffset ?? "0s"),
            end: Number.parseFloat(word.endOffset),
        })),
    );
    const segments = turns
        .filter((turn) => turn.words?.length)
        .map((turn) => ({
            text: turn.text,
            start: Number.parseFloat(turn.words?.[0].startOffset ?? "0s"),
            end: Number.parseFloat(turn.words?.at(-1)?.endOffset ?? "0s"),
            speaker: turn.speakerLabel?.replace(/^spk:/, "") ?? null,
        }));
    return buildTranscriptionResponse({
        normalized: {
            text: parts
                .map((part) => part.audioTranscription?.text ?? part.text ?? "")
                .join(" "),
            duration:
                Math.round(
                    (audioTokens / GEMINI_TRANSCRIBE_TOKENS_PER_SECOND) * 100,
                ) / 100,
            words,
            segments,
            diarizedSegments: segments,
        },
        responseFormat,
        usage: {
            type: "tokens",
            input_tokens: audioTokens + textTokens,
            input_token_details: {
                audio_tokens: audioTokens,
                text_tokens: textTokens,
            },
            output_tokens: outputTokens,
            total_tokens: audioTokens + textTokens + outputTokens,
        },
        usageHeaders: buildUsageHeaders(GEMINI_TRANSCRIBE_MODEL, {
            promptAudioTokens: audioTokens,
            promptTextTokens: textTokens,
            completionTextTokens: outputTokens,
        }),
    });
}

interface OpenRouterSttResponse {
    text: string;
    usage?: { input_tokens?: number; output_tokens?: number };
    segments?: { start: number; end: number; text: string }[];
    words?: { word: string; start: number; end: number; speaker?: number }[];
}

export async function transcribeWithOpenRouterGemini(opts: {
    file: File;
    language?: string;
    responseFormat?: string;
    apiKey: string;
    log: Logger;
}): Promise<Response> {
    const { file, language, responseFormat = "json", apiKey, log } = opts;

    if (!apiKey) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message: "OpenRouter is not configured (missing API key)",
        });
    }
    assertTranscriptionResponseFormat(responseFormat, GEMINI_TRANSCRIBE_MODEL);
    const format = resolveGeminiSttFormat(file);

    // Timestamps and speaker labels are opt-in upstream: Google notes that
    // word timestamps can reduce accuracy, so plain formats skip them.
    const wantsWords =
        responseFormat === "verbose_json" || responseFormat === "diarized_json";
    const body = {
        model: GEMINI_TRANSCRIBE_MODEL,
        input_audio: {
            data: arrayBufferToBase64(await file.arrayBuffer()),
            format,
        },
        ...(language ? { language } : {}),
        ...(wantsWords
            ? {
                  response_format: "verbose_json",
                  timestamp_granularities: ["segment", "word"],
              }
            : {}),
        ...(responseFormat === "diarized_json"
            ? {
                  provider: {
                      options: {
                          "google-ai-studio": { diarization_mode: "speaker" },
                      },
                  },
              }
            : {}),
    };

    const response = await ensureUpstreamOk(
        await fetch(OPENROUTER_STT_ENDPOINT, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
        }),
        OPENROUTER_STT_ENDPOINT,
    );
    const transcript = (await response
        .json()
        .catch(() => null)) as OpenRouterSttResponse | null;
    const inputTokens = transcript?.usage?.input_tokens;
    const outputTokens = transcript?.usage?.output_tokens ?? 0;
    if (
        !transcript ||
        typeof transcript.text !== "string" ||
        typeof inputTokens !== "number" ||
        !Number.isInteger(inputTokens) ||
        inputTokens <= 0 ||
        !Number.isInteger(outputTokens) ||
        outputTokens < 0
    ) {
        throw new UpstreamError(502 as ContentfulStatusCode, {
            message:
                "OpenRouter transcription response did not include valid token usage.",
        });
    }

    log.info(
        "OpenRouter Gemini transcription: {chars} chars, {tokens} tokens",
        {
            chars: transcript.text.length,
            tokens: inputTokens,
        },
    );

    const words = transcript.words ?? [];
    const diarizedSegments = groupXaiWordsBySpeaker(
        words.map((word) => ({
            text: word.word,
            start: word.start,
            end: word.end,
            speaker: word.speaker,
        })),
    );
    return buildTranscriptionResponse({
        normalized: {
            // With diarization the provider joins speaker turns without a
            // separator ("numbers?Yes"), so rebuild the text from the turns.
            text:
                responseFormat === "diarized_json" && diarizedSegments.length
                    ? diarizedSegments.map((segment) => segment.text).join(" ")
                    : transcript.text,
            // The provider reports tokens, not seconds; the documented 25
            // tokens/s rate recovers the duration to within a token.
            duration:
                Math.round(
                    (inputTokens / GEMINI_TRANSCRIBE_TOKENS_PER_SECOND) * 100,
                ) / 100,
            words: words.map(({ word, start, end }) => ({ word, start, end })),
            segments: transcript.segments ?? [],
            diarizedSegments,
        },
        responseFormat,
        usage: {
            type: "tokens",
            input_tokens: inputTokens,
            input_token_details: { audio_tokens: inputTokens, text_tokens: 0 },
            output_tokens: outputTokens,
            total_tokens: inputTokens + outputTokens,
        },
        usageHeaders: buildUsageHeaders(
            `${GEMINI_TRANSCRIBE_MODEL}:openrouter`,
            {
                promptAudioTokens: inputTokens,
                completionTextTokens: outputTokens,
            },
        ),
    });
}

export async function transcribeWithElevenLabs(opts: {
    modelName?: keyof typeof ELEVENLABS_SCRIBE_MODELS;
    file: File;
    language?: string;
    responseFormat?: string;
    apiKey: string;
    log: Logger;
    numSpeakers?: number;
}): Promise<Response> {
    const {
        modelName = "elevenlabs/scribe-v2",
        file,
        language,
        responseFormat = "json",
        apiKey,
        log,
        numSpeakers,
    } = opts;

    if (!apiKey) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message:
                "Transcription service is not configured (missing API key)",
        });
    }

    assertTranscriptionResponseFormat(responseFormat, "scribe model");

    log.info("ElevenLabs transcription: format={format}, size={size}", {
        format: responseFormat,
        size: file.size,
    });

    const formData = new FormData();
    formData.append("file", file);
    formData.append("model_id", ELEVENLABS_SCRIBE_MODELS[modelName]);
    if (language) {
        formData.append("language_code", language);
    }
    const wantsDiarizedJson = responseFormat === "diarized_json";

    if (wantsDiarizedJson) {
        formData.append("diarize", "true");
        if (numSpeakers !== undefined) {
            formData.append("num_speakers", String(numSpeakers));
        }
    }

    const elevenLabsUrl = "https://api.elevenlabs.io/v1/speech-to-text";
    const upload = streamForm(formData);
    const rawResponse = await fetch(elevenLabsUrl, {
        method: "POST",
        headers: {
            "xi-api-key": apiKey,
            "Content-Type": upload.contentType,
        },
        body: upload.body,
    });
    const response = await ensureUpstreamOk(rawResponse, elevenLabsUrl);

    const elevenLabsData: ElevenLabsTranscriptionResponse =
        await response.json();

    // Scribe usually returns word-level timestamps; for silent audio or audio
    // with no detectable speech, the words array can be empty. Treat that as
    // a successful empty transcription rather than a server error.
    const lastWord = elevenLabsData.words?.at(-1);
    const transcriptDuration = lastWord?.end ?? 0;
    if (!lastWord) {
        log.warn(
            "ElevenLabs scribe returned no word timestamps (file size={size})",
            { size: file.size },
        );
    }

    const meteredInputSeconds = getElevenLabsScribeMeteredInputSeconds(
        response,
        elevenLabsData,
        log,
    );

    const usageHeaders = buildUsageHeaders(
        modelName,
        createAudioSecondsUsage(meteredInputSeconds),
    );

    log.info(
        "ElevenLabs transcription success: {chars} chars, transcript={transcriptDuration}s, input={inputSeconds}s",
        {
            chars: elevenLabsData.text.length,
            transcriptDuration: Math.round(transcriptDuration * 10) / 10,
            inputSeconds: Math.round(meteredInputSeconds * 10) / 10,
        },
    );

    // Scribe word/utterance values are already in seconds — normalize and
    // hand off to the shared OpenAI-compatible response formatter.
    return buildTranscriptionResponse({
        normalized: {
            text: elevenLabsData.text,
            language: elevenLabsData.language_code,
            // OpenAI's duration is the input audio, not the speech span: the
            // last word ends at 3.4s in a 10s file, and a silent file has no
            // words at all. That is also the seconds we bill.
            duration: meteredInputSeconds,
            words:
                elevenLabsData.words?.map((w) => ({
                    word: w.text,
                    start: w.start,
                    end: w.end,
                })) ?? [],
            // Scribe reports word timings but no segment boundaries;
            // verbose_json falls back to one segment spanning the file.
            segments: [],
            diarizedSegments: groupScribeUtterances(elevenLabsData.words),
        },
        responseFormat,
        usageHeaders,
    });
}

function groupScribeUtterances(
    words:
        | {
              text: string;
              start: number;
              end: number;
              speaker_id?: string | null;
              type?: string;
          }[]
        | undefined,
): { speaker: string | null; text: string; start: number; end: number }[] {
    if (!words || words.length === 0) return [];

    const utterances: {
        speaker: string | null;
        text: string;
        start: number;
        end: number;
    }[] = [];
    let current: {
        speaker: string | null;
        words: typeof words;
    } | null = null;

    for (const w of words) {
        const speaker: string | null =
            w.type === "spacing" && current
                ? current.speaker
                : (w.speaker_id ?? null);
        if (current && current.speaker === speaker) {
            current.words.push(w);
        } else {
            if (current) utterances.push(finalizeScribeUtterance(current));
            current = { speaker, words: [w] };
        }
    }
    if (current) utterances.push(finalizeScribeUtterance(current));

    return utterances;
}

function finalizeScribeUtterance(group: {
    speaker: string | null;
    words: {
        text: string;
        start: number;
        end: number;
        type?: string;
    }[];
}): { speaker: string | null; text: string; start: number; end: number } {
    const first = group.words[0];
    const last = group.words[group.words.length - 1];
    const text = group.words
        .map((w) => w.text)
        .join("")
        .trim();
    return {
        speaker: group.speaker,
        text,
        start: first?.start ?? 0,
        end: last?.end ?? first?.start ?? 0,
    };
}

function parseJsonObject(value: string, fieldName: string): unknown {
    try {
        return JSON.parse(value);
    } catch {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: `${fieldName} must be valid JSON`,
        });
    }
}

function createConditionedCompositionPlan(opts: {
    prompt: string;
    durationSeconds?: number;
    conditioningRef: unknown;
}): { chunks: unknown[] } {
    return {
        chunks: [
            {
                text: opts.prompt,
                duration_ms: Math.round((opts.durationSeconds ?? 30) * 1000),
                positive_styles: ["great production quality"],
                conditioning_ref: opts.conditioningRef,
                condition_strength: "high",
            },
        ],
    };
}

// ElevenLabs composition plans nest a handful of levels.
const MAX_MUSIC_JSON_DEPTH = 32;

function isNestedTooDeeply(value: unknown, depth = 0): boolean {
    return (
        depth > MAX_MUSIC_JSON_DEPTH ||
        (typeof value === "object" &&
            value !== null &&
            Object.values(value).some((child) =>
                isNestedTooDeeply(child, depth + 1),
            ))
    );
}

// The upload's rejection body is undocumented; ElevenLabs' other music
// copyright rejections are 4xx JSON naming it under `detail`.
function isCopyrightRejection({
    upstreamStatus = 0,
    responseBody,
}: UpstreamError) {
    if (upstreamStatus < 400 || upstreamStatus >= 500) return false;
    try {
        return /copyright/i.test(
            JSON.stringify(JSON.parse(responseBody ?? "").detail) ?? "",
        );
    } catch {
        return false;
    }
}

async function uploadMusicReference(opts: {
    file: File;
    modelId: (typeof ELEVENLABS_MUSIC_MODEL_IDS)[ElevenLabsMusicModelName];
    apiKey: string;
    log: Logger;
}): Promise<{
    song_id?: string;
    composition_plan?: { chunks?: { duration_ms?: unknown }[] };
}> {
    const uploadUrl = "https://api.elevenlabs.io/v1/music/upload";
    const formData = new FormData();
    const filename =
        opts.file.name && opts.file.name !== "blob"
            ? opts.file.name
            : "reference.mp3";
    formData.append("file", opts.file, filename);
    // ElevenLabs does not return duration or usage headers for music uploads.
    // The extracted plan contains the provider-metered chunk durations and
    // does not add to the $0.15/minute ingestion price.
    formData.append("extract_composition_plan", opts.modelId);

    opts.log.info("ElevenLabs music upload: filename={filename}, size={size}", {
        filename,
        size: opts.file.size,
    });

    const rawResponse = await fetch(uploadUrl, {
        method: "POST",
        headers: { "xi-api-key": opts.apiKey },
        body: formData,
    });
    const response = await ensureUpstreamOk(rawResponse, uploadUrl).catch(
        async (error: UpstreamError) => {
            if (!isCopyrightRejection(error)) throw error;
            // ElevenLabs keeps half the upload price for a copyright rejection,
            // which reports no duration. An unreadable file bills nothing.
            const seconds = await stemInputSeconds(opts.file).catch(() => 0);
            throw UpstreamError.fromProvider(error.upstreamStatus ?? 400, {
                message: error.message,
                requestUrl: error.requestUrl,
                responseBody: error.responseBody,
                upstreamHeaders: error.upstreamHeaders,
                billedUsage: seconds
                    ? createAudioSecondsUsage(seconds / 2)
                    : undefined,
            });
        },
    );
    return (await response.json()) as {
        song_id?: string;
        composition_plan?: { chunks?: { duration_ms?: unknown }[] };
    };
}

function getUploadedMusicDurationSeconds(upload: {
    composition_plan?: { chunks?: { duration_ms?: unknown }[] };
}): number {
    const chunks = upload.composition_plan?.chunks;
    if (!chunks?.length) {
        throw new UpstreamError(502 as ContentfulStatusCode, {
            message:
                "ElevenLabs music upload response missing reference duration",
        });
    }

    const totalMilliseconds = chunks.reduce((total, chunk) => {
        if (
            typeof chunk.duration_ms !== "number" ||
            !Number.isFinite(chunk.duration_ms) ||
            chunk.duration_ms <= 0
        ) {
            throw new UpstreamError(502 as ContentfulStatusCode, {
                message:
                    "ElevenLabs music upload response contained an invalid reference duration",
            });
        }
        return total + chunk.duration_ms;
    }, 0);

    return totalMilliseconds / 1000;
}

export async function generateMusic(
    opts: GenerateMusicOptions,
): Promise<Response> {
    const {
        modelName,
        prompt,
        durationSeconds,
        forceInstrumental,
        apiKey,
        log,
        referenceAudio,
    } = opts;

    if (!apiKey) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message: "Music service is not configured (missing API key)",
        });
    }

    const modelId = ELEVENLABS_MUSIC_MODEL_IDS[modelName];
    let uploadedSongId: string | undefined;
    let uploadedReferenceDuration: number | undefined;
    let compositionPlan = opts.compositionPlan;
    let conditioningRef = opts.conditioningRef;

    if (referenceAudio) {
        // The compose body embeds these caller fields after the paid upload,
        // and a value nested deep enough overflows JSON.stringify there, so a
        // fixed depth limit, far below that, rejects it before the upload.
        if (isNestedTooDeeply([compositionPlan, conditioningRef])) {
            throw new UpstreamError(400 as ContentfulStatusCode, {
                message:
                    "composition_plan or conditioning_ref is nested too deeply",
            });
        }
        const upload = await uploadMusicReference({
            file: referenceAudio,
            modelId,
            apiKey,
            log,
        });
        // The upload is paid once ElevenLabs answers: read its seconds first,
        // so a response without a song_id still bills them.
        uploadedReferenceDuration = getUploadedMusicDurationSeconds(upload);
        uploadedSongId = upload.song_id;
        if (!uploadedSongId) {
            throw new UpstreamError(502 as ContentfulStatusCode, {
                message: "ElevenLabs music upload response missing song_id",
                billedUsage: createAudioSecondsUsage(uploadedReferenceDuration),
            });
        }
        if (conditioningRef === undefined) {
            conditioningRef = {
                song_id: uploadedSongId,
                range: {
                    start_ms: 0,
                    end_ms: Math.min(
                        Math.round((durationSeconds ?? 30) * 1000),
                        30_000,
                    ),
                },
            } satisfies AudioRefChunk;
        }
    }

    if (compositionPlan === undefined && conditioningRef !== undefined) {
        compositionPlan = createConditionedCompositionPlan({
            prompt,
            durationSeconds,
            conditioningRef,
        });
    }

    log.info(
        "Music request: model={model}, chars={chars}, duration={duration}, instrumental={instrumental}, reference={reference}, plan={plan}",
        {
            model: modelId,
            chars: prompt.length,
            duration: durationSeconds || "auto",
            instrumental: forceInstrumental || false,
            reference: Boolean(conditioningRef),
            plan: Boolean(compositionPlan),
        },
    );

    const elevenLabsUrl = "https://api.elevenlabs.io/v1/music";

    const elevenLabsBody: Record<string, unknown> = {
        model_id: modelId,
    };
    if (compositionPlan !== undefined) {
        elevenLabsBody.composition_plan = compositionPlan;
    } else {
        elevenLabsBody.prompt = prompt;
    }
    if (durationSeconds !== undefined && compositionPlan === undefined) {
        elevenLabsBody.music_length_ms = Math.round(durationSeconds * 1000);
    }
    if (forceInstrumental && compositionPlan === undefined) {
        elevenLabsBody.force_instrumental = true;
    }
    if (opts.seed !== undefined && compositionPlan === undefined) {
        elevenLabsBody.seed = opts.seed;
    }
    if (opts.storeForInpainting) {
        elevenLabsBody.store_for_inpainting = true;
    }

    const rawResponse = await fetch(elevenLabsUrl, {
        method: "POST",
        headers: {
            "xi-api-key": apiKey,
            "Content-Type": "application/json",
            Accept: "audio/mpeg",
        },
        body: JSON.stringify(elevenLabsBody),
    });
    // The reference upload is already paid, so a failed compose still bills
    // the reference seconds ElevenLabs reported.
    const response = await ensureUpstreamOk(
        rawResponse,
        elevenLabsUrl,
        uploadedReferenceDuration === undefined
            ? undefined
            : createAudioSecondsUsage(uploadedReferenceDuration),
    );

    const contentType = response.headers.get("content-type") || "audio/mpeg";

    // Buffer response and extract duration
    const audioBuffer = await response.arrayBuffer();
    // ElevenLabs Music v2 returns 192 kbps CBR MP3 (= 24 kB/s, ffprobe-verified
    // across 10s/30s clips). Estimate duration from byte size rather than parsing
    // the container. NOTE: must match the real output bitrate or billing skews —
    // the previous 16 kB/s (128 kbps) constant over-counted seconds by 1.5x.
    const MUSIC_MP3_BYTES_PER_SECOND = 24000;
    const estimatedDuration =
        audioBuffer.byteLength / MUSIC_MP3_BYTES_PER_SECOND;

    const usage = createCompletionAudioSecondsUsage(estimatedDuration);
    if (uploadedReferenceDuration !== undefined) {
        Object.assign(
            usage,
            createAudioSecondsUsage(uploadedReferenceDuration),
        );
    }
    const usageHeaders = buildUsageHeaders(modelName, usage);
    const responseHeaders: Record<string, string> = {
        "Content-Type": contentType,
        ...usageHeaders,
    };
    const generatedSongId = response.headers.get("song-id");
    if (generatedSongId) {
        responseHeaders["song-id"] = generatedSongId;
        responseHeaders["x-elevenlabs-song-id"] = generatedSongId;
    }
    if (uploadedSongId) {
        responseHeaders["x-elevenlabs-reference-song-id"] = uploadedSongId;
    }

    log.info("Music success: {bytes} bytes, ~{duration}s", {
        bytes: audioBuffer.byteLength,
        duration: Math.round(estimatedDuration),
    });

    return new Response(audioBuffer, {
        status: 200,
        headers: responseHeaders,
    });
}

/**
 * Calls ElevenLabs Sound Effects (text -> sound effect) via /v1/sound-generation.
 * Billed in seconds at the serving registry entry's rate.
 */
type SoundEffectModel =
    | "elevenlabs/eleven-text-to-sound-v2"
    | "elevenlabs/eleven-text-to-sound-v2:fal"
    | "elevenlabs/eleven-text-to-sound-v3"
    | "elevenlabs/eleven-text-to-sound-v3:fal";

export async function generateSoundEffect(opts: {
    modelName?: SoundEffectModel;
    falKey?: string;
    prompt: string;
    durationSeconds?: number;
    loop?: boolean;
    promptInfluence?: number;
    responseFormat?: string;
    apiKey: string;
    log: Logger;
}): Promise<Response> {
    const {
        modelName = "elevenlabs/eleven-text-to-sound-v2",
        falKey,
        prompt,
        durationSeconds,
        loop,
        promptInfluence,
        responseFormat,
        apiKey,
        log,
    } = opts;

    const isFal = AUDIO_SERVICES[modelName].provider === "fal";
    if (isFal ? !falKey : !apiKey) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message:
                "Sound effects service is not configured (missing API key)",
        });
    }
    // SFX always returns 128 kbps MP3; reject other formats instead of silently
    // downgrading (default "mp3" passes).
    if (responseFormat && responseFormat !== "mp3") {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: `${modelName} only supports mp3 output; response_format=${responseFormat} is not available.`,
        });
    }

    // v2 is scheduled for provider removal on March 1, 2027.
    const modelId =
        modelName === "elevenlabs/eleven-text-to-sound-v2"
            ? "eleven_text_to_sound_v2"
            : "eleven_text_to_sound_v3";
    const elevenLabsUrl = "https://api.elevenlabs.io/v1/sound-generation";

    const body: Record<string, unknown> = { text: prompt, model_id: modelId };
    // ElevenLabs SFX supports 0.5-30s; omit to let the model decide the length.
    if (durationSeconds !== undefined) {
        body.duration_seconds = Math.min(Math.max(durationSeconds, 0.5), 30);
    }
    if (loop !== undefined) body.loop = loop;
    if (promptInfluence !== undefined) body.prompt_influence = promptInfluence;

    log.info("Sound effect request: chars={chars}, duration={duration}", {
        chars: prompt.length,
        duration: durationSeconds ?? "auto",
    });

    if (isFal) {
        const { model_id: _modelId, ...input } = body;
        const result = await runFalJobResponse(
            {
                endpoint:
                    modelName === "elevenlabs/eleven-text-to-sound-v2:fal"
                        ? "fal-ai/elevenlabs/sound-effects/v2"
                        : "elevenlabs/sound-effects/v3",
                input,
            },
            falKey,
        ).catch((error) => {
            throw toUpstreamError(error);
        });
        const units = falBillableUnits(result);
        const data = (await result.json()) as { audio?: { url?: string } };
        if (!data.audio?.url) {
            throw new UpstreamError(502, {
                message: "Sound effects returned no audio output",
            });
        }
        const audio = await ensureUpstreamOk(
            await fetch(data.audio.url),
            data.audio.url,
        );
        return new Response(audio.body, {
            headers: {
                "Content-Type": "audio/mpeg",
                ...buildUsageHeaders(
                    modelName,
                    createCompletionAudioSecondsUsage(units),
                ),
            },
        });
    }

    const rawResponse = await fetch(elevenLabsUrl, {
        method: "POST",
        headers: { "xi-api-key": apiKey, "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
    const response = await ensureUpstreamOk(rawResponse, elevenLabsUrl);

    const contentType = response.headers.get("content-type") || "audio/mpeg";
    // v3 reports rounded quota credits, not exact billed seconds: a 30s
    // request reports 361 credits but workspace analytics charges exactly
    // $0.06. No precise duration meter is returned; analytics confirms the
    // submitted duration, or a flat 5s for auto-duration (2026-11-10).
    const meteredSeconds =
        modelName === "elevenlabs/eleven-text-to-sound-v3"
            ? Number(body.duration_seconds ?? 5)
            : getElevenLabsMeteredInputSeconds(response, log);
    const usageHeaders = buildUsageHeaders(
        modelName,
        createCompletionAudioSecondsUsage(meteredSeconds),
    );

    return new Response(response.body, {
        status: 200,
        headers: { "Content-Type": contentType, ...usageHeaders },
    });
}

const XAI_TTS_ENDPOINT = "https://api.x.ai/v1/tts";

const DEEPINFRA_TTS_ENDPOINT =
    "https://api.deepinfra.com/v1/openai/audio/speech";
const LYRIA_3_CLIP_MODEL_ID = "lyria-3-clip-preview";
const DEEPINFRA_TTS_CONFIGS = {
    "sesame/csm-1b": {
        modelId: "sesame/csm-1b",
        defaultVoice: "conversational_a",
        maxCharacters: 200,
    },
    "hexgrad/kokoro-82m": {
        modelId: "hexgrad/Kokoro-82M",
        defaultVoice: "af_alloy",
        maxCharacters: 10_000,
    },
} as const satisfies Partial<
    Record<
        AudioModelName,
        {
            modelId: string;
            defaultVoice: string;
            maxCharacters: number;
        }
    >
>;

type DeepInfraTtsModelName = keyof typeof DEEPINFRA_TTS_CONFIGS;

type QwenTtsConfig = {
    modelId: string;
    endpoint: string;
    supportsInstructions: boolean;
    openAiVoices: Record<string, string>;
    /** Qwen-Audio 3.1 only: preset voices, output formats and voice cloning. */
    voices?: readonly string[];
    billsTokens?: boolean;
};

const QWEN_AUDIO_31_BUFFER_BYTES = 32 * 1024 * 1024;

const QWEN_AUDIO_31_CONTENT_TYPES: Record<string, string> = {
    mp3: "audio/mpeg",
    opus: "audio/ogg",
    wav: "audio/wav",
    pcm: "audio/pcm",
};

// Both DashScope routes return { output.audio.url, usage.characters }.
const QWEN_TTS_CONFIGS = {
    "qwen/qwen3-tts-flash": {
        modelId: "qwen3-tts-flash",
        endpoint:
            "https://dashscope-intl.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation",
        supportsInstructions: false,
        openAiVoices: {
            alloy: "Chelsie",
            echo: "Ethan",
            fable: "Cherry",
            onyx: "Ryan",
            nova: "Serena",
            shimmer: "Jada",
            coral: "Cherry",
            verse: "Ethan",
            ballad: "Ryan",
            ash: "Ethan",
            sage: "Serena",
        },
    },
    "qwen/qwen-audio-3.0-tts-flash": {
        modelId: "qwen-audio-3.0-tts-flash",
        endpoint:
            "https://dashscope-intl.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer",
        supportsInstructions: true,
        openAiVoices: {
            alloy: "loongeva_v3.6",
            echo: "loongjohn",
            fable: "loongmary",
            onyx: "loongjohn",
            nova: "loongeva_v3.6",
            shimmer: "loongmary",
            coral: "longanfengyue",
            verse: "loongjohn",
            ballad: "loongjohn",
            ash: "loongjohn",
            sage: "longanfengyue",
        },
    },
    "qwen/qwen-audio-3.1-tts-flash": {
        modelId: "qwen-audio-3.1-tts-flash",
        endpoint:
            "https://dashscope-intl.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer",
        supportsInstructions: true,
        voices: QWEN_AUDIO_31_FLASH_VOICES,
        billsTokens: true,
        openAiVoices: {
            alloy: "Ava_v3.1",
            echo: "Andy_v3.1",
            fable: "Emily_v3.1",
            onyx: "Brian_v3.1",
            nova: "Luna_v3.1",
            shimmer: "Abby_v3.1",
            coral: "Beth_v3.1",
            verse: "David_v3.1",
            ballad: "Eric_v3.1",
            ash: "Luca_v3.1",
            sage: "Donna_v3.1",
        },
    },
    "qwen/qwen-audio-3.1-tts-plus": {
        modelId: "qwen-audio-3.1-tts-plus",
        endpoint:
            "https://dashscope-intl.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer",
        supportsInstructions: true,
        voices: QWEN_AUDIO_31_PLUS_VOICES,
        openAiVoices: {
            alloy: "longanhuan_v3.1",
            echo: "xunanchuan_v3.1",
            fable: "longanlingxin_v3.1",
            onyx: "xunanchuan_v3.1",
            nova: "longanhuan_v3.1",
            shimmer: "longanlingxin_v3.1",
            coral: "longanfengyue_v3.1",
            verse: "xunanchuan_v3.1",
            ballad: "xunanchuan_v3.1",
            ash: "xunanchuan_v3.1",
            sage: "longanfengyue_v3.1",
        },
    },
} as const satisfies Partial<Record<AudioModelName, QwenTtsConfig>>;

type QwenTtsModelName = keyof typeof QWEN_TTS_CONFIGS;

type LyriaInteractionResponse = {
    status?: string;
    outputs?: Array<{
        type?: string;
        mime_type?: string;
        data?: string;
    }>;
};

export async function generateLyria3Clip(opts: {
    prompt: string;
    responseFormat: string;
    projectId: string;
    accessToken: string;
    log: Logger;
}): Promise<Response> {
    const { prompt, responseFormat, projectId, accessToken, log } = opts;

    if (responseFormat !== "mp3") {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: `google/lyria-3-clip-preview only supports mp3 output; response_format=${responseFormat} is not available.`,
        });
    }
    if (!projectId || !accessToken) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message: "Lyria service is not configured",
        });
    }

    const endpoint = `https://aiplatform.googleapis.com/v1beta1/projects/${projectId}/locations/global/interactions`;
    const rawResponse = await fetch(endpoint, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({
            model: LYRIA_3_CLIP_MODEL_ID,
            input: [{ type: "text", text: prompt }],
        }),
    });
    const response = await ensureUpstreamOk(rawResponse, endpoint);
    const result = (await response.json()) as LyriaInteractionResponse;
    const audio = result.outputs?.find(
        (output) =>
            output.type === "audio" &&
            output.mime_type === "audio/mpeg" &&
            typeof output.data === "string",
    );

    if (result.status !== "completed" || !audio?.data) {
        throw new UpstreamError(502 as ContentfulStatusCode, {
            message: "Lyria returned no completed MP3 audio output",
        });
    }

    const binary = atob(audio.data);
    const audioBytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) {
        audioBytes[index] = binary.charCodeAt(index);
    }

    log.info("Lyria success: {bytes} bytes", {
        bytes: audioBytes.byteLength,
    });

    return new Response(audioBytes, {
        status: 200,
        headers: {
            "Content-Type": "audio/mpeg",
            ...buildUsageHeaders("google/lyria-3-clip-preview", {
                // Vertex charges one fixed-price unit per generated clip.
                completionAudioTokens: 1,
            }),
        },
    });
}

function requireElevenMusicOptions(
    model: string,
    opts: {
        referenceAudio?: string;
        compositionPlan?: unknown;
        conditioningRef?: unknown;
        storeForInpainting?: boolean;
    },
): void {
    // ElevenLabs Music v2 and v2.5 support every conditioning option.
    if (model in ELEVENLABS_MUSIC_MODEL_IDS) return;

    // ElevenLabs-only options (everything except a plain reference clip).
    const usesElevenOnlyOptions =
        opts.compositionPlan !== undefined ||
        opts.conditioningRef !== undefined ||
        opts.storeForInpainting === true;

    // Stable Audio, ZONOS and Qwen-Audio 3.1 accept a reference clip on its own.
    if (
        model === "stability-ai/stable-audio-3-medium" ||
        model === "stability-ai/stable-audio-3" ||
        model === "zyphra/zonos3-mini" ||
        model === "qwen/qwen-audio-3.1-tts-flash" ||
        model === "qwen/qwen-audio-3.1-tts-plus"
    ) {
        if (usesElevenOnlyOptions) {
            throw new UpstreamError(400 as ContentfulStatusCode, {
                message:
                    "conditioning_ref, composition_plan, and store_for_inpainting are only supported with model=elevenlabs/music-v2 or elevenlabs/music-v2.5.",
            });
        }
        return;
    }

    // Any other model: none of these options are supported.
    if (!opts.referenceAudio && !usesElevenOnlyOptions) return;

    throw new UpstreamError(400 as ContentfulStatusCode, {
        message:
            "reference_audio, conditioning_ref, composition_plan, and store_for_inpainting are only supported with model=elevenlabs/music-v2 or elevenlabs/music-v2.5 (stability-ai/stable-audio-3-medium, stability-ai/stable-audio-3, zyphra/zonos3-mini, qwen/qwen-audio-3.1-tts-flash, and qwen/qwen-audio-3.1-tts-plus also accept reference_audio).",
    });
}

function requireStableAudioStrength(
    model: string,
    opts: { strength?: number; referenceAudio?: string },
): void {
    if (opts.strength === undefined) return;

    // strength sets how far Stable Audio 3 audio-to-audio may depart from
    // reference_audio, so it needs both a Stable Audio 3 model and a clip.
    if (
        model !== "stability-ai/stable-audio-3-medium" &&
        model !== "stability-ai/stable-audio-3"
    ) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message:
                "strength is only supported with model=stability-ai/stable-audio-3-medium or stability-ai/stable-audio-3.",
        });
    }
    if (!opts.referenceAudio) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message:
                "strength requires reference_audio: it sets how far audio-to-audio may depart from the input.",
        });
    }
}

function parseOptionalNumber(
    value: FormDataEntryValue | null,
    fieldName: string,
): number | undefined {
    if (value === null || value === "") return undefined;
    if (typeof value !== "string") {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: `${fieldName} must be a number`,
        });
    }
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: `${fieldName} must be a number`,
        });
    }
    return parsed;
}

function parseOptionalBoolean(
    value: FormDataEntryValue | null,
    fieldName: string,
): boolean | undefined {
    if (value === null || value === "") return undefined;
    if (typeof value !== "string") {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: `${fieldName} must be a boolean`,
        });
    }
    if (value === "true") return true;
    if (value === "false") return false;
    throw new UpstreamError(400 as ContentfulStatusCode, {
        message: `${fieldName} must be true or false`,
    });
}

function parseCreateSpeechRequest(value: unknown): CreateSpeechRequest {
    const parsed = CreateSpeechRequestSchema.safeParse(value);
    if (parsed.success) return parsed.data;

    const firstIssue = parsed.error.issues[0];
    const path = firstIssue?.path.join(".") || "body";
    throw new UpstreamError(400 as ContentfulStatusCode, {
        message: `${path}: ${firstIssue?.message || "Invalid request body"}`,
    });
}

async function parseSpeechRequest(
    c: AudioContext,
): Promise<CreateSpeechRequest> {
    const contentType = c.req.header("content-type") || "";

    if (contentType.includes("multipart/form-data")) {
        let formData: FormData;
        try {
            formData = c.get("formData") || (await c.req.formData());
        } catch {
            throw new UpstreamError(400 as ContentfulStatusCode, {
                message: "Invalid multipart form data",
            });
        }

        const input = formData.get("input");
        const referenceAudio =
            formData.get("reference_audio") ?? formData.get("file");
        const rawCompositionPlan = formData.get("composition_plan");
        const rawConditioningRef = formData.get("conditioning_ref");
        if (referenceAudio instanceof File) {
            throw new UpstreamError(400 as ContentfulStatusCode, {
                message:
                    "reference_audio must be a public HTTP(S) URL, not a file upload",
            });
        }

        const parsed: CreateSpeechRequest = {
            model: (formData.get("model") as string | null) || undefined,
            input: typeof input === "string" ? input : "",
            safe: (formData.get("safe") as string | undefined) || undefined,
            voice: (formData.get("voice") as string | null) || "alloy",
            stream_format:
                (formData.get("stream_format") as "audio" | null) ?? undefined,
            response_format:
                (formData.get("response_format") as
                    | "wav"
                    | "mp3"
                    | "flac"
                    | "opus"
                    | "aac"
                    | "pcm") || undefined,
            duration: parseOptionalNumber(formData.get("duration"), "duration"),
            // fal-ai/stable-audio-3/medium controls.
            seconds: parseOptionalNumber(formData.get("seconds"), "seconds"),
            steps: parseOptionalNumber(formData.get("steps"), "steps"),
            negative_prompt:
                (formData.get("negative_prompt") as string | null) || undefined,
            instrumental: parseOptionalBoolean(
                formData.get("instrumental"),
                "instrumental",
            ),
            store_for_inpainting: parseOptionalBoolean(
                formData.get("store_for_inpainting"),
                "store_for_inpainting",
            ),
            seed: parseOptionalNumber(formData.get("seed"), "seed"),
            instructions:
                (formData.get("instructions") as string | null) || undefined,
            speed: parseOptionalNumber(formData.get("speed"), "speed"),
            loop: parseOptionalBoolean(formData.get("loop"), "loop"),
            prompt_influence: parseOptionalNumber(
                formData.get("prompt_influence"),
                "prompt_influence",
            ),
            strength: parseOptionalNumber(formData.get("strength"), "strength"),
            conditioning_ref:
                typeof rawConditioningRef === "string"
                    ? parseJsonObject(rawConditioningRef, "conditioning_ref")
                    : undefined,
            composition_plan:
                typeof rawCompositionPlan === "string"
                    ? parseJsonObject(rawCompositionPlan, "composition_plan")
                    : undefined,
            reference_audio: referenceAudio || undefined,
            reference_video:
                (formData.get("reference_video") as string | null) || undefined,
        };

        return parseCreateSpeechRequest(parsed);
    }

    let body: unknown;
    try {
        body = await c.req.json();
    } catch {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: "Invalid JSON body",
        });
    }
    return parseCreateSpeechRequest(body);
}

export async function generateQwenTts(opts: {
    modelName: QwenTtsModelName;
    text: string;
    voice: string;
    instructions?: string;
    responseFormat: string;
    referenceAudio?: File;
    apiKey: string;
    log: Logger;
}): Promise<Response> {
    const {
        modelName,
        text,
        voice,
        instructions,
        responseFormat,
        referenceAudio,
        apiKey,
        log,
    } = opts;
    const config: QwenTtsConfig = QWEN_TTS_CONFIGS[modelName];

    if (!apiKey) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message: "Qwen TTS is not configured (missing DASHSCOPE_API_KEY)",
        });
    }

    if (instructions && !config.supportsInstructions) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: `The instructions parameter is not supported by ${modelName}`,
        });
    }

    const qwenVoice = referenceAudio
        ? "reference_audio"
        : (config.openAiVoices[voice] ?? voice);
    if (config.voices) {
        if (!(responseFormat in QWEN_AUDIO_31_CONTENT_TYPES)) {
            throw new UpstreamError(400 as ContentfulStatusCode, {
                message: `${modelName} supports mp3, opus, wav, and pcm output.`,
            });
        }
        if (!referenceAudio && !config.voices.includes(qwenVoice)) {
            throw new UpstreamError(400 as ContentfulStatusCode, {
                message: `Unknown voice for ${modelName}. Use one of: ${config.voices.join(", ")}.`,
            });
        }
    }

    log.info("Qwen TTS request: model={model}, voice={voice}, chars={chars}", {
        model: config.modelId,
        voice: qwenVoice,
        chars: text.length,
    });

    const speak = async (voiceId: string): Promise<Response> => {
        const rawResponse = await retryRateLimit(() =>
            fetch(config.endpoint, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: config.modelId,
                    // Qwen-Audio names the field `instruction`.
                    ...(config.voices
                        ? {
                              input: {
                                  text,
                                  voice: voiceId,
                                  instruction: instructions,
                                  format: responseFormat,
                                  sample_rate: 24000,
                              },
                          }
                        : {
                              input: { text, voice: voiceId },
                              parameters: instructions
                                  ? { instruction: instructions }
                                  : {},
                          }),
                }),
            }),
        );
        const response = referenceAudio
            ? await ensureCloneOk(rawResponse, config.endpoint, voiceId)
            : await ensureUpstreamOk(rawResponse, config.endpoint);

        const data = (await response.json()) as {
            output?: { audio?: { url?: string } };
            usage?: {
                characters?: number;
                input_tokens?: number;
                output_tokens?: number;
            };
        };
        const usage: Usage = config.billsTokens
            ? {
                  promptTextTokens: requireAlibabaUsage(
                      data.usage?.input_tokens,
                      "input token",
                  ),
                  completionAudioTokens: requireAlibabaUsage(
                      data.usage?.output_tokens,
                      "output token",
                  ),
              }
            : createAudioTokenUsage(
                  config.voices
                      ? requireAlibabaUsage(data.usage?.characters, "character")
                      : (data.usage?.characters ?? text.length),
              );

        const billedUsage = config.voices ? usage : undefined;
        const audioUrl = data.output?.audio?.url;
        if (!audioUrl) {
            throw new UpstreamError(502 as ContentfulStatusCode, {
                message: "Qwen TTS response missing audio URL",
                billedUsage,
            });
        }

        let audio: BodyInit | null;
        try {
            const audioResponse = await ensureUpstreamOk(
                await fetch(audioUrl),
                audioUrl,
                billedUsage,
            );
            // Read 3.1 audio here, so a broken download still bills its usage.
            // Long uncompressed speech can pass 100 MB, more than a Worker can hold.
            const buffers =
                config.voices &&
                Number(audioResponse.headers.get("content-length")) <=
                    QWEN_AUDIO_31_BUFFER_BYTES;
            audio = buffers
                ? await audioResponse.arrayBuffer()
                : audioResponse.body;
        } catch (cause) {
            if (!config.voices || cause instanceof UpstreamError) throw cause;
            throw new UpstreamError(502 as ContentfulStatusCode, {
                message: "Qwen TTS audio download failed",
                cause,
                billedUsage,
            });
        }

        return new Response(audio, {
            status: 200,
            headers: {
                "Content-Type": config.voices
                    ? QWEN_AUDIO_31_CONTENT_TYPES[responseFormat]
                    : "audio/wav",
                ...buildUsageHeaders(modelName, usage),
                "x-tts-voice": qwenVoice,
            },
        });
    };

    return referenceAudio
        ? withClonedVoice(
              {
                  targetModel: config.modelId,
                  clip: referenceAudio,
                  apiKey,
                  log,
              },
              speak,
          )
        : speak(qwenVoice);
}

const OPENROUTER_SPEECH_ENDPOINT = "https://openrouter.ai/api/v1/audio/speech";
const OPENROUTER_FISH_TTS_MODEL = "fish-audio/s2.1-pro";

export async function generateOpenRouterFishSpeech(opts: {
    text: string;
    voice: string;
    responseFormat: string;
    apiKey: string;
    log: Logger;
}): Promise<Response> {
    const { text, voice, responseFormat, apiKey, log } = opts;

    if (!apiKey) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message: "OpenRouter is not configured (missing API key)",
        });
    }

    const inputBytes = new TextEncoder().encode(text).byteLength;
    log.info(
        "Fish Audio request: voice={voice}, format={format}, utf8Bytes={utf8Bytes}",
        { voice, format: responseFormat, utf8Bytes: inputBytes },
    );

    const response = await ensureUpstreamOk(
        await fetch(OPENROUTER_SPEECH_ENDPOINT, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                model: OPENROUTER_FISH_TTS_MODEL,
                input: text,
                voice,
                response_format: responseFormat,
                provider: {
                    only: ["Fish Audio"],
                    allow_fallbacks: false,
                },
            }),
        }),
        OPENROUTER_SPEECH_ENDPOINT,
    );

    const generationId = response.headers.get("x-generation-id");
    log.info("Fish Audio success: {utf8Bytes} UTF-8 bytes", {
        utf8Bytes: inputBytes,
    });

    return new Response(response.body, {
        status: 200,
        headers: {
            "Content-Type":
                response.headers.get("content-type") ||
                (responseFormat === "pcm" ? "audio/pcm" : "audio/mpeg"),
            ...buildUsageHeaders(
                "fish-audio/s2.1-pro",
                createAudioTokenUsage(inputBytes),
            ),
            "x-tts-voice": voice,
            ...(generationId ? { "x-generation-id": generationId } : {}),
        },
    });
}

const GEMINI_TTS_MODELS = {
    "google/gemini-3.8-flash-tts": "gemini-3.8-flash-tts",
    "google/gemini-3.8-flash-lite-tts": "gemini-3.8-flash-lite-tts",
} as const;

// Canonical model id -> the suffix Azure expects on its voice ids.
const MAI_TTS_MODEL_SUFFIXES = {
    "microsoft/mai-voice-2.1": "MAI-Voice-2.1",
    "microsoft/mai-voice-2.1-flash": "MAI-Voice-2.1-Flash",
} as const;
const MAI_TTS_DEFAULT_VOICE = "en-US-Harper";

export function resolveMaiSpeechVoice(
    modelName: keyof typeof MAI_TTS_MODEL_SUFFIXES,
    requestedVoice: string,
): string {
    const suffix = MAI_TTS_MODEL_SUFFIXES[modelName];
    // The speech schema defaults voice to "alloy"; for MAI that means unset.
    const requested =
        requestedVoice === "alloy" ? MAI_TTS_DEFAULT_VOICE : requestedVoice;
    const base = requested.endsWith(`:${suffix}`)
        ? requested.slice(0, -(suffix.length + 1))
        : requested;
    const match = MAI_VOICE_21_VOICES.find(
        (v) => v.toLowerCase() === base.toLowerCase(),
    );
    if (!match) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: `Invalid voice for ${modelName}: ${requestedVoice}. Supported voices: ${MAI_VOICE_21_VOICES.join(", ")} (optionally suffixed with :${suffix}).`,
        });
    }
    return `${match}:${suffix}`;
}

export async function generateMaiSpeech(opts: {
    modelName: keyof typeof MAI_TTS_MODEL_SUFFIXES;
    routeId: string;
    provider: string;
    text: string;
    voice: string;
    responseFormat: string;
    apiKey: string;
    log: Logger;
}): Promise<Response> {
    const {
        modelName,
        routeId,
        provider,
        text,
        voice,
        responseFormat,
        apiKey,
    } = opts;
    if (responseFormat !== "mp3" && responseFormat !== "pcm")
        throw new UpstreamError(400, {
            message: "MAI speech supports mp3 and 24 kHz pcm.",
        });
    if (!apiKey)
        throw new UpstreamError(500, {
            message: "MAI speech provider is not configured.",
        });
    const resolvedVoice = resolveMaiSpeechVoice(modelName, voice);
    const gateway = provider === "vercel";
    const url = gateway
        ? "https://ai-gateway.vercel.sh/v4/ai/speech-model"
        : "https://swedencentral.tts.speech.microsoft.com/cognitiveservices/v1";
    const escapeXml = (value: string) =>
        value.replace(
            /[&<>"']/g,
            (ch) =>
                ({
                    "&": "&amp;",
                    "<": "&lt;",
                    ">": "&gt;",
                    '"': "&quot;",
                    "'": "&apos;",
                })[ch] ?? ch,
        );
    // The zh-CN voices misread Traditional characters; they read Simplified well.
    const spoken = resolvedVoice.startsWith("zh-CN")
        ? toSimplified(text)
        : text;
    const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${resolvedVoice.slice(0, 5)}"><voice name="${escapeXml(resolvedVoice)}">${escapeXml(spoken)}</voice></speak>`;
    const response = await ensureUpstreamOk(
        await fetch(url, {
            method: "POST",
            headers: gateway
                ? {
                      Authorization: `Bearer ${apiKey}`,
                      "Content-Type": "application/json",
                      "ai-gateway-protocol-version": "0.0.1",
                      "ai-speech-model-specification-version": "4",
                      "ai-model-id": modelName,
                  }
                : {
                      "Ocp-Apim-Subscription-Key": apiKey,
                      "Content-Type": "application/ssml+xml; charset=utf-8",
                      "User-Agent": "pollinations",
                      "X-Microsoft-OutputFormat":
                          responseFormat === "mp3"
                              ? "audio-24khz-160kbitrate-mono-mp3"
                              : "raw-24khz-16bit-mono-pcm",
                  },
            body: gateway
                ? JSON.stringify({
                      text: spoken,
                      voice: resolvedVoice.split(":")[0],
                      outputFormat: responseFormat,
                  })
                : ssml,
        }),
        url,
    );
    let audio: BodyInit | null = response.body;
    let characters = text.length;
    let providerCost: number | undefined;
    if (gateway) {
        const parsed = z
            .object({
                audio: z.string().min(1),
                providerMetadata: z.object({
                    gateway: z.object({
                        cost: z.coerce.number().finite().positive(),
                    }),
                }),
                usage: z
                    .object({
                        inputCharacters: z.number().nonnegative().optional(),
                    })
                    .passthrough()
                    .optional(),
            })
            .safeParse(await response.json());
        if (!parsed.success)
            throw new UpstreamError(502, {
                message: "MAI speech returned invalid audio.",
            });
        audio = Uint8Array.from(atob(parsed.data.audio), (ch) =>
            ch.charCodeAt(0),
        );
        characters = parsed.data.usage?.inputCharacters ?? characters;
        providerCost = parsed.data.providerMetadata.gateway.cost;
    }
    // Binary providers do not report characters; reconcile against provider billing before merge.
    return new Response(audio, {
        headers: {
            "Content-Type":
                responseFormat === "pcm" ? "audio/pcm" : "audio/mpeg",
            "x-tts-voice": resolvedVoice,
            ...buildUsageHeaders(routeId, createAudioTokenUsage(characters)),
            ...(providerCost === undefined
                ? {}
                : {
                      [PROVIDER_BILLING_HEADERS.units]: String(providerCost),
                      [PROVIDER_BILLING_HEADERS.unitCost]: "1",
                  }),
        },
    });
}

const GEMINI_TTS_ENDPOINT =
    "https://generativelanguage.googleapis.com/v1beta/interactions";

const GeminiSpeechResponseSchema = z.object({
    status: z.literal("completed"),
    usage: z.object({
        total_input_tokens: z.number().int().nonnegative(),
        total_output_tokens: z.number().int().positive(),
        input_tokens_by_modality: z.array(
            z.object({
                modality: z.enum(["text", "audio"]),
                tokens: z.number().int().nonnegative(),
            }),
        ),
        output_tokens_by_modality: z.array(
            z.object({
                modality: z.literal("audio"),
                tokens: z.number().int().nonnegative(),
            }),
        ),
        total_cached_tokens: z.literal(0),
        total_thought_tokens: z.literal(0),
        total_tool_use_tokens: z.literal(0),
    }),
    steps: z.array(
        z.object({
            content: z
                .array(
                    z.object({
                        type: z.string(),
                        mime_type: z.string().optional(),
                        data: z.string().optional(),
                    }),
                )
                .optional(),
        }),
    ),
});

// Validate the actual speech and billable usage together: a successful HTTP
// response without usable audio or provider usage must never settle a charge.
export function parseGeminiSpeechResponse(
    data: unknown,
    responseFormat: string,
) {
    const parsed = GeminiSpeechResponseSchema.safeParse(data);
    if (!parsed.success) {
        throw new UpstreamError(502, {
            message: "Google returned incomplete speech or invalid usage",
        });
    }
    // Google bills the public usage totals. raw_prompt_token and invocation
    // counters include internal tokens; adding them would double-count usage.
    // https://discuss.ai.google.dev/t/182722/2
    // Input totals also count the voice's built-in audio prompt; only text
    // input is billed, as on Google's price list.
    const { usage, steps } = parsed.data;
    if (
        usage.input_tokens_by_modality.reduce(
            (sum, entry) => sum + entry.tokens,
            0,
        ) !== usage.total_input_tokens ||
        usage.output_tokens_by_modality.reduce(
            (sum, entry) => sum + entry.tokens,
            0,
        ) !== usage.total_output_tokens
    ) {
        throw new UpstreamError(502, {
            message: "Google returned inconsistent speech usage",
        });
    }
    const blocks = steps
        .flatMap((step) => step.content ?? [])
        .filter((block) => block.type === "audio");
    const block = blocks[0];
    const expectedMime = responseFormat === "pcm" ? "audio/l16" : "audio/wav";
    if (
        blocks.length !== 1 ||
        !block?.data ||
        block.mime_type?.split(";")[0] !== expectedMime
    ) {
        throw new UpstreamError(502, {
            message: "Google returned missing or unexpected speech audio",
        });
    }
    let bytes: Uint8Array<ArrayBuffer>;
    try {
        bytes = Uint8Array.from(atob(block.data), (char) => char.charCodeAt(0));
    } catch {
        throw new UpstreamError(502, {
            message: "Google returned invalid speech audio encoding",
        });
    }
    if (!bytes.length || (responseFormat === "pcm" && bytes.length % 2 !== 0)) {
        throw new UpstreamError(502, {
            message: "Google returned empty or truncated speech audio",
        });
    }
    if (
        responseFormat === "wav" &&
        (new TextDecoder().decode(bytes.subarray(0, 4)) !== "RIFF" ||
            new TextDecoder().decode(bytes.subarray(8, 12)) !== "WAVE")
    ) {
        throw new UpstreamError(502, {
            message: "Google returned invalid WAV audio",
        });
    }
    return {
        bytes,
        usage: {
            promptTextTokens: usage.input_tokens_by_modality
                .filter((entry) => entry.modality === "text")
                .reduce((sum, entry) => sum + entry.tokens, 0),
            completionAudioTokens: usage.total_output_tokens,
        },
    };
}

function resolveGeminiSpeechVoice(
    modelName: string,
    requestedVoice: string,
    responseFormat: string,
) {
    const voice = GEMINI_TTS_VOICES.find(
        (candidate) =>
            candidate.toLowerCase() ===
            (requestedVoice === "alloy"
                ? "Kore"
                : requestedVoice
            ).toLowerCase(),
    );
    if (!voice) {
        throw new UpstreamError(400, {
            message: `Invalid voice for ${modelName}: ${requestedVoice}. Supported voices: ${GEMINI_TTS_VOICES.join(", ")}.`,
        });
    }
    if (responseFormat !== "wav" && responseFormat !== "pcm") {
        throw new UpstreamError(400, {
            message: `Unsupported response_format for ${modelName}: ${responseFormat}. Supported formats: wav, pcm.`,
        });
    }
    return voice;
}

export async function generateGeminiSpeech(opts: {
    modelName: keyof typeof GEMINI_TTS_MODELS;
    text: string;
    voice: string;
    responseFormat: string;
    instructions?: string;
    apiKey?: string;
    log: Logger;
}): Promise<Response> {
    const { modelName, text, responseFormat, instructions, apiKey, log } = opts;
    const voice = resolveGeminiSpeechVoice(
        modelName,
        opts.voice,
        responseFormat,
    );
    if (!apiKey) {
        throw new UpstreamError(500, {
            message: "Google Gemini is not configured (missing API key)",
        });
    }
    const response = await ensureUpstreamOk(
        await fetch(GEMINI_TTS_ENDPOINT, {
            method: "POST",
            headers: {
                "x-goog-api-key": apiKey,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                model: GEMINI_TTS_MODELS[modelName],
                store: false,
                input: [
                    {
                        type: "user_input",
                        content: [
                            {
                                type: "text",
                                text,
                                ...(instructions
                                    ? {
                                          annotations: [
                                              {
                                                  type: "speech_metadata",
                                                  style: instructions,
                                              },
                                          ],
                                      }
                                    : {}),
                            },
                        ],
                    },
                ],
                response_format: {
                    type: "audio",
                    mime_type:
                        responseFormat === "pcm" ? "audio/l16" : "audio/wav",
                },
                generation_config: { speech_config: [{ voice }] },
            }),
        }),
        GEMINI_TTS_ENDPOINT,
    );
    const { bytes, usage } = parseGeminiSpeechResponse(
        await response.json(),
        responseFormat,
    );
    log.info("Gemini TTS success: model={model}, usage={usage}", {
        model: modelName,
        usage,
    });
    return new Response(bytes, {
        headers: {
            "Content-Type":
                responseFormat === "pcm"
                    ? "audio/pcm;rate=24000;channels=1"
                    : "audio/wav",
            ...buildUsageHeaders(modelName, usage),
            "x-tts-voice": voice,
        },
    });
}

// Speech responses carry audio only. The generation record becomes available
// asynchronously; wait for its native tokens before returning billable audio.
export async function readOpenRouterSpeechUsage(
    generationId: string,
    apiKey: string,
) {
    const endpoint = `https://openrouter.ai/api/v1/generation?id=${encodeURIComponent(generationId)}`;
    for (let attempt = 0; attempt < 30; attempt++) {
        const response = await fetch(endpoint, {
            headers: { Authorization: `Bearer ${apiKey}` },
        });
        if (response.status === 404) {
            await response.body?.cancel();
            if (attempt < 29) {
                await new Promise((resolve) => setTimeout(resolve, 2000));
            }
            continue;
        }
        await ensureUpstreamOk(response, endpoint);
        const parsed = z
            .object({
                data: z.object({
                    native_tokens_prompt: z.number().int().nonnegative(),
                    native_tokens_completion: z.number().int().positive(),
                    total_cost: z.number().nonnegative(),
                }),
            })
            .safeParse(await response.json());
        if (!parsed.success)
            throw new UpstreamError(502, {
                message: "OpenRouter returned invalid speech usage",
            });
        return {
            promptTextTokens: parsed.data.data.native_tokens_prompt,
            completionAudioTokens: parsed.data.data.native_tokens_completion,
        };
    }
    throw new UpstreamError(502, {
        message: "OpenRouter speech usage is not available",
        requestUrl: new URL(endpoint),
        upstreamStatus: 404,
        upstreamHeaders: { "x-generation-id": generationId },
    });
}

export async function generateOpenRouterGeminiSpeech(opts: {
    modelName: string;
    upstreamModel: keyof typeof GEMINI_TTS_MODELS;
    text: string;
    voice: string;
    responseFormat: string;
    instructions?: string;
    apiKey: string;
}): Promise<Response> {
    const {
        modelName,
        upstreamModel,
        text,
        responseFormat,
        instructions,
        apiKey,
    } = opts;
    const voice = resolveGeminiSpeechVoice(
        upstreamModel,
        opts.voice,
        responseFormat,
    );
    if (!apiKey)
        throw new UpstreamError(500, {
            message: "OpenRouter is not configured (missing API key)",
        });
    const response = await ensureUpstreamOk(
        await fetch(OPENROUTER_SPEECH_ENDPOINT, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                model: upstreamModel,
                input: text,
                voice,
                response_format: "pcm",
                ...(instructions ? { instructions } : {}),
                provider: {
                    only: ["google-ai-studio"],
                    allow_fallbacks: false,
                },
            }),
        }),
        OPENROUTER_SPEECH_ENDPOINT,
    );
    const pcm = new Uint8Array(await response.arrayBuffer());
    const generationId = response.headers.get("x-generation-id");
    if (!pcm.length || pcm.length % 2 !== 0 || !generationId)
        throw new UpstreamError(502, {
            message:
                "OpenRouter returned incomplete speech audio or no generation ID",
        });
    const usage = await readOpenRouterSpeechUsage(generationId, apiKey);
    return new Response(responseFormat === "pcm" ? pcm : pcmToWav(pcm, 24000), {
        headers: {
            "Content-Type":
                responseFormat === "pcm"
                    ? "audio/pcm;rate=24000;channels=1"
                    : "audio/wav",
            ...buildUsageHeaders(modelName, usage),
            "x-tts-voice": voice,
            "x-generation-id": generationId,
        },
    });
}

export async function generateXaiSpeech(opts: {
    text: string;
    voice: string;
    responseFormat: string;
    apiKey: string;
    log: Logger;
}): Promise<Response> {
    const { text, responseFormat, apiKey, log } = opts;
    const inputCharacters = [...text].length;

    if (!apiKey) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message: "Grok TTS is not configured (missing API key)",
        });
    }

    const voice = opts.voice === "alloy" ? "eve" : opts.voice;

    log.info("xAI TTS request: voice={voice}, format={format}, chars={chars}", {
        voice,
        format: responseFormat,
        chars: inputCharacters,
    });

    const response = await ensureUpstreamOk(
        await fetch(XAI_TTS_ENDPOINT, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                text,
                voice_id: voice,
                language: "auto",
                output_format: {
                    codec: responseFormat,
                    sample_rate: 24000,
                    ...(responseFormat === "mp3" ? { bit_rate: 128000 } : {}),
                },
            }),
        }),
        XAI_TTS_ENDPOINT,
    ).catch((error: unknown) => {
        // xAI uses 404 for an unknown caller-supplied voice, not just routing.
        if (
            error instanceof UpstreamError &&
            error.upstreamStatus === 404 &&
            error.message === `TTS synthesis failed: Voice '${voice}' not found`
        ) {
            throw new UpstreamError(400, error);
        }
        throw error;
    });

    log.info("xAI TTS success: voice={voice}, chars={chars}", {
        voice,
        chars: inputCharacters,
    });

    return new Response(response.body, {
        status: 200,
        headers: {
            "Content-Type":
                response.headers.get("content-type") ||
                (responseFormat === "wav"
                    ? "audio/wav"
                    : responseFormat === "pcm"
                      ? "audio/pcm"
                      : "audio/mpeg"),
            ...buildUsageHeaders(
                "x-ai/grok-tts",
                createAudioTokenUsage(inputCharacters),
            ),
            "x-tts-voice": voice,
        },
    });
}

export async function generateOpenAISpeech(opts: {
    modelName:
        | "openai/tts-1"
        | "openai/tts-1-hd"
        | "openai/tts-1:openai"
        | "openai/tts-1-hd:openai";
    text: string;
    voice: string;
    responseFormat: string;
    speed?: number;
    apiKey: string;
}): Promise<Response> {
    const { modelName, text, voice, responseFormat, speed, apiKey } = opts;
    const direct = modelName.endsWith(":openai");
    if (!apiKey) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message: `${direct ? "OpenAI" : "Azure"} speech service is not configured`,
        });
    }
    const characters = [...text].length;
    const upstreamModel = modelName.slice("openai/".length).split(":")[0];
    const deployment = upstreamModel === "tts-1" ? "tts" : "tts-hd";
    const endpoint = direct
        ? "https://api.openai.com/v1/audio/speech"
        : `https://myceli-prod-swedencentral.openai.azure.com/openai/deployments/${deployment}/audio/speech?api-version=2025-04-01-preview`;
    const response = await ensureUpstreamOk(
        await fetch(endpoint, {
            method: "POST",
            headers: {
                ...(direct
                    ? { Authorization: `Bearer ${apiKey}` }
                    : { "api-key": apiKey }),
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                model: upstreamModel,
                input: text,
                voice,
                response_format: responseFormat,
                speed,
            }),
        }),
        endpoint,
    );
    return new Response(response.body, {
        headers: {
            "Content-Type":
                response.headers.get("content-type") || "audio/mpeg",
            ...buildUsageHeaders(modelName, createAudioTokenUsage(characters)),
            ...upstreamRequestIdHeader(response.headers),
        },
    });
}

export async function generateDeepInfraSpeech(opts: {
    modelName: DeepInfraTtsModelName;
    text: string;
    voice: string;
    responseFormat: string;
    apiKey: string;
    log: Logger;
}): Promise<Response> {
    const { modelName, text, responseFormat, apiKey, log } = opts;
    const config = DEEPINFRA_TTS_CONFIGS[modelName];
    const inputCharacters = [...text].length;

    if (!apiKey) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message: `${modelName} speech is not configured (missing DEEPINFRA_API_KEY)`,
        });
    }

    if (inputCharacters > config.maxCharacters) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: `Input text too long: ${inputCharacters} characters. Maximum is ${config.maxCharacters}.`,
        });
    }

    const voice = opts.voice === "alloy" ? config.defaultVoice : opts.voice;

    log.info(
        "DeepInfra TTS request: model={model}, voice={voice}, format={format}, chars={chars}",
        {
            model: config.modelId,
            voice,
            format: responseFormat,
            chars: inputCharacters,
        },
    );

    const response = await ensureUpstreamOk(
        await fetch(DEEPINFRA_TTS_ENDPOINT, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                model: config.modelId,
                input: text,
                voice,
                response_format: responseFormat,
            }),
        }),
        DEEPINFRA_TTS_ENDPOINT,
    );

    const usageHeaders = {
        ...buildUsageHeaders(modelName, createAudioTokenUsage(inputCharacters)),
        "x-tts-voice": voice,
    };

    log.info("DeepInfra TTS success: model={model}, chars={chars}", {
        model: config.modelId,
        chars: inputCharacters,
    });

    return new Response(response.body, {
        status: 200,
        headers: {
            "Content-Type":
                response.headers.get("content-type") || "audio/mpeg",
            ...usageHeaders,
        },
    });
}

/**
 * Dispatches the resolved text-to-audio model and wraps the result in safety
 * headers. Shared by the GET /audio/:text and POST /v1/audio/speech handlers.
 */
// fal queue endpoint. The blocking `fal.run` route returns a 524 once a job has
// waited about two minutes for a runner, and fal may still run and bill it.
const STABLE_AUDIO_3_MEDIUM_ENDPOINT =
    "fal-ai/stable-audio-3/medium/text-to-audio";
// A reference clip switches fal to audio-to-audio (style transfer) — a separate
// endpoint with its own flat fee.
const STABLE_AUDIO_3_MEDIUM_A2A_ENDPOINT =
    "fal-ai/stable-audio-3/medium/audio-to-audio";

// Stable Audio 3 Large runs on Stability's direct API, which is asynchronous:
// the POST returns 202 + { id } and the rendered audio is retrieved by polling
// /v2beta/results/{id}.
const STABLE_AUDIO_3_LARGE_ENDPOINT =
    "https://api.stability.ai/v2beta/audio/stable-audio/text-to-audio";
// A reference clip switches Large to audio-to-audio (style transfer) — a
// separate endpoint that takes the clip in an `audio` field. Stability bills it
// the same flat 26 credits/$0.26 as text-to-audio.
const STABLE_AUDIO_3_LARGE_A2A_ENDPOINT =
    "https://api.stability.ai/v2beta/audio/stable-audio/audio-to-audio";
const STABILITY_RESULTS_ENDPOINT = "https://api.stability.ai/v2beta/results";

// fal returns the generated file as a URL (or {url}) on a fal.media CDN, not
// inline bytes — we fetch it and stream the bytes into Media.
type FalAudioOutput = {
    audio?: string | { url?: string; content_type?: string };
    seed?: number;
};

export async function generateStableAudio3Medium(opts: {
    prompt: string;
    seconds?: number;
    steps?: number;
    seed?: number;
    referenceAudio?: File;
    strength?: number;
    falKey?: string;
    log: Logger;
}): Promise<Response> {
    const {
        prompt,
        seconds,
        steps,
        seed,
        referenceAudio,
        strength,
        falKey,
        log,
    } = opts;

    if (!falKey) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message:
                "Stable Audio 3 Medium is not configured (missing FAL_KEY)",
        });
    }

    // A reference clip switches fal from text-to-audio to audio-to-audio
    // (style transfer) — a different endpoint, body field, and flat fee.
    const isAudioToAudio = referenceAudio !== undefined;
    const duration = seconds ?? 30;
    const input: Record<string, unknown> = {
        prompt,
        duration,
    };
    if (steps !== undefined) input.num_inference_steps = steps;
    if (seed !== undefined) input.seed = seed;
    if (isAudioToAudio) {
        // fal a2a takes the reference clip as a data-URI `audio_url`.
        const mime = referenceAudio.type || "audio/wav";
        input.audio_url = `data:${mime};base64,${arrayBufferToBase64(
            await referenceAudio.arrayBuffer(),
        )}`;
        // fal's init_noise_level (0-1, default 0.9) is the a2a strength.
        if (strength !== undefined) input.init_noise_level = strength;
    }

    const endpoint = isAudioToAudio
        ? STABLE_AUDIO_3_MEDIUM_A2A_ENDPOINT
        : STABLE_AUDIO_3_MEDIUM_ENDPOINT;

    log.info(
        "Stable Audio 3 Medium {mode} request: chars={chars}, duration={duration}, steps={steps}, strength={strength}",
        {
            mode: isAudioToAudio ? "audio-to-audio" : "text-to-audio",
            chars: prompt.length,
            duration,
            steps: steps ?? "(default)",
            strength: input.init_noise_level ?? "(default)",
        },
    );

    let result: FalAudioOutput;
    try {
        result = (await runFalJob(
            { endpoint, input },
            falKey,
        )) as FalAudioOutput;
    } catch (error) {
        throw toUpstreamError(error);
    }
    const audioUrl =
        typeof result.audio === "string" ? result.audio : result.audio?.url;
    if (!audioUrl) {
        throw new UpstreamError(502 as ContentfulStatusCode, {
            message: "Stable Audio 3 Medium returned no audio URL",
        });
    }

    const fileResponse = await ensureUpstreamOk(
        await fetch(audioUrl),
        audioUrl,
    );
    // fal SA3 Medium defaults to MP3 output, but its CDN serves the file as
    // application/octet-stream — only trust the header when it's a real audio/*
    // type, otherwise label it audio/mpeg so clients play it correctly.
    const headerContentType = fileResponse.headers.get("content-type");
    const contentType = headerContentType?.startsWith("audio/")
        ? headerContentType
        : "audio/mpeg";

    // Flat per-generation fee: always one output audio unit, plus one input
    // audio unit when a reference clip switches fal to audio-to-audio. The
    // registry prices the base + audio-input surcharge (see its cost block).
    const usageHeaders = buildUsageHeaders(
        "stability-ai/stable-audio-3-medium",
        {
            completionAudioTokens: 1,
            promptAudioTokens: isAudioToAudio ? 1 : 0,
        },
    );

    return new Response(fileResponse.body, {
        status: 200,
        headers: {
            "Content-Type": contentType,
            ...usageHeaders,
        },
    });
}

export async function generateStableAudio3Large(opts: {
    prompt: string;
    seconds?: number;
    steps?: number;
    seed?: number;
    negativePrompt?: string;
    referenceAudio?: File;
    strength?: number;
    responseFormat: string;
    apiKey?: string;
    log: Logger;
}): Promise<Response> {
    const {
        prompt,
        seconds = 190,
        steps,
        seed,
        negativePrompt,
        referenceAudio,
        strength,
        responseFormat,
        apiKey,
        log,
    } = opts;

    if (!apiKey) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message:
                "Stable Audio 3 Large is not configured (missing STABILITY_API_KEY)",
        });
    }

    // A reference clip switches Large to audio-to-audio (style transfer): a
    // different endpoint that takes the clip in `audio`. Both modes need
    // `duration` (the clip does not set the output length; Stability defaults
    // to 190 s) and bill the same flat fee.
    const isAudioToAudio = referenceAudio !== undefined;
    const endpoint = isAudioToAudio
        ? STABLE_AUDIO_3_LARGE_A2A_ENDPOINT
        : STABLE_AUDIO_3_LARGE_ENDPOINT;
    const duration = seconds;

    const formData = new FormData();
    formData.append("prompt", prompt);
    // The direct API's only accepted `model` value is "stable-audio-3".
    formData.append("model", "stable-audio-3");
    formData.append("output_format", responseFormat);
    formData.append("duration", String(duration));
    if (isAudioToAudio) {
        formData.append("audio", referenceAudio);
        // 0 keeps the clip unchanged; 1 (Stability's default) ignores it.
        if (strength !== undefined) {
            formData.append("strength", String(strength));
        }
    }
    if (steps !== undefined) formData.append("steps", String(steps));
    if (seed !== undefined) formData.append("seed", String(seed));
    if (negativePrompt) formData.append("negative_prompt", negativePrompt);

    log.info(
        "Stable Audio 3 Large {mode} request: chars={chars}, duration={duration}, steps={steps}, strength={strength}, hasNegativePrompt={hasNegativePrompt}",
        {
            mode: isAudioToAudio ? "audio-to-audio" : "text-to-audio",
            chars: prompt.length,
            duration,
            steps: steps ?? "(default)",
            strength: strength ?? "(default)",
            hasNegativePrompt: Boolean(negativePrompt),
        },
    );

    // Submit returns 202 + { id }. Note the two endpoints want different Accept
    // values — submit requires `audio/*`, while the results endpoint rejects
    // `audio/*` and expects `*/*` (binary) or `application/json`.
    const submitResponse = await ensureUpstreamOk(
        await fetch(endpoint, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                Accept: "audio/*",
            },
            body: formData,
        }),
        endpoint,
    );

    const { id } = (await submitResponse.json()) as { id?: string };
    if (!id) {
        throw new UpstreamError(500 as ContentfulStatusCode, {
            message: "Stable Audio 3 Large did not return a generation id",
        });
    }

    // Poll until done (202 = still rendering, 200 = audio ready). CF Workers
    // have wall-clock limits; cap at 180s (long-form renders run longer than
    // the ~seconds a short clip takes).
    const resultUrl = `${STABILITY_RESULTS_ENDPOINT}/${id}`;
    const maxPollTime = 180_000;
    const pollInterval = 2_000;
    const startTime = Date.now();
    let consecutiveErrors = 0;

    while (Date.now() - startTime < maxPollTime) {
        await new Promise((r) => setTimeout(r, pollInterval));

        const pollResponse = await fetch(resultUrl, {
            headers: {
                Authorization: `Bearer ${apiKey}`,
                Accept: "*/*",
            },
        });

        if (pollResponse.status === 202) {
            consecutiveErrors = 0;
            continue;
        }

        if (!pollResponse.ok) {
            if (++consecutiveErrors >= 3) {
                const errorText = await pollResponse.text();
                throw new UpstreamError(502 as ContentfulStatusCode, {
                    message:
                        errorText ||
                        `Stable Audio 3 Large polling failed: ${pollResponse.status}`,
                    upstreamStatus: pollResponse.status,
                    responseBody: errorText,
                });
            }
            continue;
        }

        const usageHeaders = buildUsageHeaders("stability-ai/stable-audio-3", {
            completionAudioTokens: 1,
        });

        return new Response(pollResponse.body, {
            status: 200,
            headers: {
                "Content-Type":
                    pollResponse.headers.get("content-type") ||
                    (responseFormat === "wav" ? "audio/wav" : "audio/mpeg"),
                ...usageHeaders,
            },
        });
    }

    throw new UpstreamError(504 as ContentfulStatusCode, {
        message: "Stable Audio 3 Large generation timed out",
    });
}

async function dispatchAudioGeneration(
    c: AudioContext,
    model: string,
    opts: {
        text: string;
        voice: string;
        responseFormat: string;
        // Present when this candidate is a community endpoint; speech models
        // are dispatched through their upstream instead of a first-party
        // provider below.
        communityEndpoint?: FallbackCandidate["communityEndpoint"];
        seed?: number;
        duration?: number;
        steps?: number;
        negativePrompt?: string;
        instrumental?: boolean;
        storeForInpainting?: boolean;
        conditioningRef?: unknown;
        compositionPlan?: unknown;
        referenceAudio?: File;
        referenceVideo?: string;
        musicVideo?: CheckedVideo;
        strength?: number;
        instructions?: string;
        speed?: number;
        loop?: boolean;
        promptInfluence?: number;
        apiKey: string;
        dashScopeApiKey: string;
        deepInfraApiKey: string;
        xaiApiKey: string;
        openRouterApiKey: string;
        falKey?: string;
        stabilityApiKey?: string;
        log: Logger;
    },
): Promise<Response> {
    const {
        text,
        voice,
        responseFormat,
        seed,
        duration,
        steps,
        negativePrompt,
        instrumental,
        storeForInpainting,
        conditioningRef,
        compositionPlan,
        referenceAudio,
        referenceVideo,
        musicVideo,
        strength,
        instructions,
        speed,
        loop,
        promptInfluence,
        apiKey,
        dashScopeApiKey,
        deepInfraApiKey,
        xaiApiKey,
        openRouterApiKey,
        falKey,
        stabilityApiKey,
        log,
        communityEndpoint,
    } = opts;

    if (communityEndpoint?.modality === "speech") {
        return withSafetyHeaders(
            c,
            await callCommunitySpeechEndpoint(
                communityEndpoint,
                { input: text, voice, responseFormat },
                c.env.BETTER_AUTH_SECRET,
            ),
        );
    }

    if (model in ELEVENLABS_MUSIC_MODEL_IDS && musicVideo) {
        const modelName = model as ElevenLabsMusicModelName;
        return withSafetyHeaders(
            c,
            await generateVideoMusic({
                modelName,
                modelId: ELEVENLABS_MUSIC_MODEL_IDS[modelName],
                prompt: text,
                video: musicVideo,
                media: c.env.MEDIA,
                apiKey,
            }),
        );
    }

    if (model in ELEVENLABS_MUSIC_MODEL_IDS) {
        return withSafetyHeaders(
            c,
            await generateMusic({
                modelName: model as ElevenLabsMusicModelName,
                prompt: text,
                durationSeconds: duration,
                forceInstrumental: instrumental,
                seed,
                storeForInpainting,
                conditioningRef,
                compositionPlan,
                referenceAudio,
                apiKey,
                log,
            }),
        );
    }

    if (model === SONILO_MODEL) {
        return withSafetyHeaders(
            c,
            await generateSoniloSfx({
                prompt: text,
                referenceVideo,
                responseFormat,
                falKey,
            }),
        );
    }

    if (model === "google/lyria-3.5" || model === "google/lyria-3.5:fal") {
        return withSafetyHeaders(
            c,
            await generateLyria35({
                model,
                prompt: text,
                responseFormat,
                durationSeconds: duration,
                referenceAudio,
                geminiApiKey: c.env.GEMINI_API_KEY,
                falKey: c.env.FAL_KEY,
            }),
        );
    }

    if (model === "google/lyria-3-clip-preview") {
        const googleEnvKeys = [
            "GOOGLE_PRIVATE_KEY",
            "GOOGLE_PRIVATE_KEY_ID",
            "GOOGLE_CLIENT_EMAIL",
        ] as const;
        for (const key of googleEnvKeys) {
            const value = c.env[key];
            if (typeof value === "string") process.env[key] = value;
        }
        const accessToken = await googleCloudAuth.getAccessToken();

        return withSafetyHeaders(
            c,
            await generateLyria3Clip({
                prompt: text,
                responseFormat,
                projectId: c.env.GOOGLE_PROJECT_ID,
                accessToken: accessToken ?? "",
                log,
            }),
        );
    }

    if (model === "stability-ai/stable-audio-3-medium") {
        return withSafetyHeaders(
            c,
            await generateStableAudio3Medium({
                prompt: text,
                seconds: duration,
                steps,
                seed,
                referenceAudio,
                strength,
                falKey,
                log,
            }),
        );
    }

    if (model === "stability-ai/stable-audio-3") {
        return withSafetyHeaders(
            c,
            await generateStableAudio3Large({
                prompt: text,
                seconds: duration,
                steps,
                seed,
                negativePrompt,
                referenceAudio,
                strength,
                responseFormat,
                apiKey: stabilityApiKey,
                log,
            }),
        );
    }

    if (
        model === "elevenlabs/eleven-text-to-sound-v2" ||
        model === "elevenlabs/eleven-text-to-sound-v2:fal" ||
        model === "elevenlabs/eleven-text-to-sound-v3" ||
        model === "elevenlabs/eleven-text-to-sound-v3:fal"
    ) {
        return withSafetyHeaders(
            c,
            await generateSoundEffect({
                modelName: model,
                falKey,
                prompt: text,
                durationSeconds: duration,
                loop,
                promptInfluence,
                responseFormat,
                apiKey,
                log,
            }),
        );
    }

    switch (model) {
        case "elevenlabs/eleven-v4":
        case "elevenlabs/eleven-v4-turbo":
        case "elevenlabs/eleven-v3":
        case "elevenlabs/eleven-v3-conversational":
        case "elevenlabs/eleven-flash-v2.5":
        case "elevenlabs/eleven-flash-v2":
        case "elevenlabs/eleven-multilingual-v2":
            return withSafetyHeaders(
                c,
                await generateElevenLabsSpeech({
                    modelName: model,
                    text,
                    voice,
                    responseFormat,
                    seed,
                    apiKey,
                    log,
                }),
            );
        case "qwen/qwen3-tts-flash":
        case "qwen/qwen-audio-3.0-tts-flash":
        case "qwen/qwen-audio-3.1-tts-flash":
        case "qwen/qwen-audio-3.1-tts-plus":
            return withSafetyHeaders(
                c,
                await generateQwenTts({
                    modelName: model,
                    text,
                    voice,
                    instructions,
                    responseFormat,
                    referenceAudio,
                    apiKey: dashScopeApiKey,
                    log,
                }),
            );
        case "x-ai/grok-tts":
            return withSafetyHeaders(
                c,
                await generateXaiSpeech({
                    text,
                    voice,
                    responseFormat,
                    apiKey: xaiApiKey,
                    log,
                }),
            );
        case "openai/tts-1":
        case "openai/tts-1-hd":
        case "openai/tts-1:openai":
        case "openai/tts-1-hd:openai":
            return withSafetyHeaders(
                c,
                await generateOpenAISpeech({
                    modelName: model,
                    text,
                    voice,
                    responseFormat,
                    speed,
                    apiKey: model.endsWith(":openai")
                        ? c.env.OPENAI_API_KEY
                        : c.env.AZURE_MYCELI_PROD_SWEDEN_API_KEY,
                }),
            );
        case "zyphra/zonos3-mini":
            return withSafetyHeaders(
                c,
                await generateZonosSpeech(
                    c.env.ZONOS3_CONTAINER,
                    text,
                    voice,
                    responseFormat,
                    referenceAudio,
                ),
            );
        case "fish-audio/s2.1-pro":
            return withSafetyHeaders(
                c,
                await generateOpenRouterFishSpeech({
                    text,
                    voice,
                    responseFormat,
                    apiKey: openRouterApiKey,
                    log,
                }),
            );
        case "microsoft/mai-voice-2.1":
        case "microsoft/mai-voice-2.1:vercel":
        case "microsoft/mai-voice-2.1-flash":
        case "microsoft/mai-voice-2.1-flash:vercel":
        case "microsoft/mai-voice-2.1-flash:openrouter": {
            const upstreamModel = (
                model in MAI_TTS_MODEL_SUFFIXES ? model : c.var.model.resolved
            ) as keyof typeof MAI_TTS_MODEL_SUFFIXES;
            const provider = AUDIO_SERVICES[model as AudioModelName].provider;
            return withSafetyHeaders(
                c,
                await generateMaiSpeech({
                    modelName: upstreamModel,
                    routeId: model,
                    provider,
                    text,
                    voice,
                    responseFormat,
                    apiKey:
                        provider === "vercel"
                            ? (c.env.AI_GATEWAY_API_KEY ?? "")
                            : c.env.AZURE_MYCELI_PROD_SWEDEN_API_KEY,
                    log,
                }),
            );
        }
        case "google/gemini-3.8-flash-tts":
        case "google/gemini-3.8-flash-lite-tts":
            return withSafetyHeaders(
                c,
                await generateGeminiSpeech({
                    modelName: model,
                    text,
                    voice,
                    responseFormat,
                    apiKey: c.env.GEMINI_API_KEY,
                    instructions,
                    log,
                }),
            );
        case "google/gemini-3.8-flash-tts:openrouter:ai-studio":
        case "google/gemini-3.8-flash-lite-tts:openrouter:ai-studio":
            return withSafetyHeaders(
                c,
                await generateOpenRouterGeminiSpeech({
                    modelName: model,
                    upstreamModel:
                        model ===
                        "google/gemini-3.8-flash-tts:openrouter:ai-studio"
                            ? "google/gemini-3.8-flash-tts"
                            : "google/gemini-3.8-flash-lite-tts",
                    text,
                    voice,
                    responseFormat,
                    instructions,
                    apiKey: openRouterApiKey,
                }),
            );
        case "sesame/csm-1b":
        case "hexgrad/kokoro-82m":
            return withSafetyHeaders(
                c,
                await generateDeepInfraSpeech({
                    modelName: model,
                    text,
                    voice,
                    responseFormat,
                    apiKey: deepInfraApiKey,
                    log,
                }),
            );
        default:
            throw new UpstreamError(500 as ContentfulStatusCode, {
                message: `No audio provider route configured for model: ${model}`,
            });
    }
}

// `seconds` is an alias for `duration`. Models list the durations they accept
// in the registry; the others ignore it.
export function resolveAudioDuration(
    model: string,
    definition: ModelDefinition,
    duration: number | undefined,
): number | undefined {
    if (duration === undefined) return undefined;
    const message = durationError(model, definition, duration);
    if (message) {
        throw new UpstreamError(400 as ContentfulStatusCode, { message });
    }
    return duration;
}

async function generateAudioFromSpeechRequest(
    c: AudioContext,
    request: CreateSpeechRequest,
    log: Logger,
): Promise<Response> {
    const {
        input,
        safe,
        voice,
        response_format,
        steps,
        negative_prompt,
        instrumental,
        store_for_inpainting,
        conditioning_ref,
        composition_plan,
        reference_audio,
        reference_video,
        strength,
        seed,
        instructions,
        speed,
        loop,
        prompt_influence,
    } = request;
    let safeInput: Promise<string> | undefined;
    let safeDialogueInputs:
        | Promise<{ text: string; voice: string }[]>
        | undefined;
    let referenceAudio: Promise<File> | undefined;
    let musicVideo: CheckedVideo | undefined;

    const requestedDuration = request.duration ?? request.seconds;
    const requestedModel = c.var.model;
    // fal v2 accepts a narrower range than the direct ElevenLabs route.
    const eligibleModel =
        requestedDuration !== undefined &&
        (requestedDuration < 0.5 || requestedDuration > 22)
            ? {
                  ...requestedModel,
                  fallbackEntries: requestedModel.fallbackEntries?.filter(
                      (entry) =>
                          entry.id !== "elevenlabs/eleven-text-to-sound-v2:fal",
                  ),
              }
            : requestedModel;

    const prepareAttempt = async (candidate: FallbackCandidate) => {
        // Declared provider routes retain their public model's options; caller
        // alternatives use their own model's defaults and validation.
        const model = candidate.definition?.fallbackOnly
            ? c.var.model.resolved
            : candidate.id;
        const responseFormat =
            response_format ?? (model in GEMINI_TTS_MODELS ? "wav" : "mp3");
        const duration = resolveAudioDuration(
            model,
            candidate.definition ?? c.var.model.definition,
            requestedDuration,
        );

        // Speed 1 is every model's normal output, so clients that always send
        // the OpenAI default keep working on other models.
        if (
            speed !== undefined &&
            speed !== 1 &&
            !["openai/tts-1", "openai/tts-1-hd"].includes(model)
        ) {
            throw new UpstreamError(400 as ContentfulStatusCode, {
                message:
                    "The speed parameter is only supported by openai/tts-1 and openai/tts-1-hd",
            });
        }

        requireElevenMusicOptions(model, {
            referenceAudio: reference_audio,
            compositionPlan: composition_plan,
            conditioningRef: conditioning_ref,
            storeForInpainting: store_for_inpainting,
        });
        if (reference_video && model in ELEVENLABS_MUSIC_MODEL_IDS) {
            requireVideoMusicOptions(
                {
                    duration,
                    instrumental,
                    reference_audio,
                    composition_plan,
                    conditioning_ref,
                    store_for_inpainting,
                },
                responseFormat,
            );
        } else if (reference_video && model !== SONILO_MODEL) {
            throw new UpstreamError(400 as ContentfulStatusCode, {
                message: `reference_video is only supported with model=${SONILO_MODEL}, elevenlabs/music-v2, or elevenlabs/music-v2.5.`,
            });
        }
        requireStableAudioStrength(model, {
            strength,
            referenceAudio: reference_audio,
        });

        if (candidate.id === "elevenlabs/eleven-v3:dialogue") {
            safeDialogueInputs ??= (async () => {
                const inputs = parseDialogueInput(input);
                const safeTexts = await applySafetyToInput(
                    c,
                    inputs.map((turn) => turn.text),
                    safe,
                );
                return inputs.map((turn, index) => ({
                    ...turn,
                    text: safeTexts[index],
                }));
            })();
            const inputs = await safeDialogueInputs;
            return async () =>
                withSafetyHeaders(
                    c,
                    await generateElevenLabsDialogue({
                        inputs,
                        responseFormat,
                        seed,
                        apiKey: c.env.ELEVENLABS_API_KEY,
                        log,
                    }),
                );
        }

        if (candidate.id === VOICE_DESIGN_MODEL) {
            const instructions = requireVoiceDesignRequest(
                request,
                responseFormat,
            );
            const [text, description] = await applySafetyToInput(
                c,
                [input, instructions],
                safe,
            );
            requireVoiceDesignLengths(
                text,
                description,
                " after safety redaction",
            );
            return async () =>
                withSafetyHeaders(
                    c,
                    await generateElevenLabsVoiceDesign({
                        description,
                        text,
                        responseFormat,
                        seed,
                        apiKey: c.env.ELEVENLABS_API_KEY,
                        log,
                    }),
                );
        }

        safeInput ??= applySafetyToInput(c, input, safe);
        const text = await safeInput;
        if (reference_video && model in ELEVENLABS_MUSIC_MODEL_IDS) {
            // Measured before the hold below sets its exact cost aside.
            musicVideo ??= await prepareMusicVideo(
                c.env.MEDIA,
                text,
                reference_video,
            );
        }
        return async () => {
            if (reference_audio) {
                referenceAudio ??= fetchReferenceAudio(reference_audio);
            }
            return dispatchAudioGeneration(c, candidate.id, {
                text,
                voice,
                responseFormat,
                communityEndpoint: candidate.communityEndpoint,
                seed,
                duration,
                steps,
                negativePrompt: negative_prompt,
                instrumental,
                storeForInpainting: store_for_inpainting,
                conditioningRef: conditioning_ref,
                compositionPlan: composition_plan,
                referenceAudio: await referenceAudio,
                referenceVideo: reference_video,
                musicVideo,
                strength,
                instructions,
                speed,
                loop,
                promptInfluence: prompt_influence,
                apiKey: c.env.ELEVENLABS_API_KEY,
                dashScopeApiKey: c.env.DASHSCOPE_API_KEY,
                deepInfraApiKey: c.env.DEEPINFRA_API_KEY,
                xaiApiKey: c.env.XAI_API_KEY,
                openRouterApiKey: c.env.OPENROUTER_API_KEY,
                falKey: c.env.FAL_KEY,
                stabilityApiKey: c.env.STABILITY_API_KEY,
                log,
            });
        };
    };
    c.set("attemptCost", ({ id, definition }) =>
        audioAttemptCost(
            definition,
            musicVideo && id in ELEVENLABS_MUSIC_MODEL_IDS
                ? { input, duration: musicVideo.seconds }
                : request,
        ),
    );
    // Speech learns which text to scan from the candidate (dialogue has
    // separate turns). Settle any scan fee before reserving generation funds:
    // an unsized generation may set aside the account's entire balance.
    let prepared!: () => Promise<Response>;
    return withAudioFallback(
        c,
        () => prepared(),
        eligibleModel,
        async (candidate) => {
            prepared = await prepareAttempt(candidate);
        },
    );
}

export const speechAudioCache = every(
    createMiddleware<Env>(async (c, next) => {
        // Cached speech in a cloned voice needs the same access as a new request.
        if (
            c.var.model.resolved === "zyphra/zonos3-mini" ||
            c.var.model.resolved === "qwen/qwen-audio-3.1-tts-flash" ||
            c.var.model.resolved === "qwen/qwen-audio-3.1-tts-plus"
        ) {
            await requireGenerationAccess(c.var, c.env, true);
        }
        if (c.var.model.resolved === "elevenlabs/eleven-v3:dialogue") {
            // The GET route also answers HEAD, so the query supplies the format.
            const responseFormat =
                c.req.method === "GET" || c.req.method === "HEAD"
                    ? c.req.query("response_format")
                    : (await parseSpeechRequest(c)).response_format;
            assertDialogueOutputFormat(responseFormat);
        }
        await next();
    }),
    audioCache,
);

export async function handleSimpleAudio(c: AudioContext): Promise<Response> {
    const log = c.get("log").getChild("generate");

    const { text } = c.req.valid("param" as never) as { text: string };
    const query = c.req.valid("query" as never) as SimpleAudioQuery;
    return await generateAudioFromSpeechRequest(
        c,
        parseCreateSpeechRequest({
            input: text,
            safe: query.safe,
            voice: query.voice,
            response_format: query.response_format,
            seed: query.seed,
            duration: query.duration,
            seconds: query.seconds,
            steps: query.steps,
            negative_prompt: query.negative_prompt,
            instrumental: query.instrumental,
            instructions: query.instructions,
            loop: query.loop,
            prompt_influence: query.prompt_influence,
            reference_video: query.reference_video,
        }),
        log,
    );
}

export async function handleVoiceChanger(c: AudioContext): Promise<Response> {
    const log = c.get("log").getChild("voice-changer");
    const formData = c.get("formData");
    if (!formData) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: "Invalid multipart form data",
        });
    }

    const audio = formData.get("file") ?? formData.get("audio");
    if (!(audio instanceof File)) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: "Missing required audio file.",
        });
    }
    const voice = formData.get("voice");
    const responseFormat = formData.get("response_format");
    const resolvedFormat =
        typeof responseFormat === "string" && responseFormat !== ""
            ? responseFormat
            : "mp3";
    if (!["mp3", "opus", "aac", "wav", "pcm"].includes(resolvedFormat)) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: "response_format must be mp3, opus, aac, wav, or pcm.",
        });
    }

    return withAudioFallback(c, (candidate) =>
        changeVoiceWithElevenLabs({
            modelName: candidate.id as ElevenLabsVoiceChangerModelName,
            mode: formData.get("mode"),
            audio,
            voice: typeof voice === "string" && voice !== "" ? voice : "alloy",
            responseFormat: resolvedFormat,
            apiKey: c.env.ELEVENLABS_API_KEY,
            log,
        }),
    );
}

export async function handleVoiceIsolator(c: AudioContext): Promise<Response> {
    const log = c.get("log").getChild("voice-isolator");
    const formData = c.get("formData");
    if (!formData) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: "Invalid multipart form data",
        });
    }
    const audio = formData.get("file") ?? formData.get("audio");
    if (!(audio instanceof File)) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: "Missing required audio file.",
        });
    }
    return withAudioFallback(c, () =>
        isolateVoiceWithElevenLabs({
            audio,
            apiKey: c.env.ELEVENLABS_API_KEY,
            log,
        }),
    );
}

export async function handleSpeech(c: AudioContext): Promise<Response> {
    const log = c.get("log").getChild("tts");
    return await generateAudioFromSpeechRequest(
        c,
        await parseSpeechRequest(c),
        log,
    );
}

export async function handleSpeechWithTimestamps(
    c: AudioContext,
): Promise<Response> {
    const log = c.get("log").getChild("tts-timestamps");
    const {
        input,
        safe,
        voice,
        response_format = "mp3",
        seed,
    } = await parseSpeechRequest(c);
    const modelName = c.var.model.resolved;
    if (!(modelName in ELEVENLABS_TTS_MODEL_IDS)) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message:
                "Timestamped speech requires a model advertising /v1/audio/speech/with-timestamps in /audio/models.",
        });
    }
    if (response_format === "flac") {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message:
                "Timestamped speech supports mp3, opus, aac, wav, and pcm output.",
        });
    }
    const safeInput = await applySafetyToInput(c, input, safe);
    c.set("attemptCost", ({ definition }) =>
        audioAttemptCost(definition, { input }),
    );
    return withAudioFallback(c, (candidate) =>
        generateElevenLabsSpeechWithTimestamps({
            modelName: candidate.id as ElevenLabsTtsModelName,
            text: safeInput,
            voice,
            responseFormat: response_format,
            seed,
            apiKey: c.env.ELEVENLABS_API_KEY,
            log,
        }),
    );
}

/** Each Whisper route: whether it runs on DeepInfra (else OVH) and its upstream model ID. */
const WHISPER_UPSTREAMS: Record<
    string,
    { isDeepInfra: boolean; model: string }
> = {
    "openai/whisper-large-v3": {
        isDeepInfra: false,
        model: "whisper-large-v3",
    },
    "openai/whisper-large-v3:deepinfra": {
        isDeepInfra: true,
        model: "openai/whisper-large-v3",
    },
    "openai/whisper-large-v3-turbo": {
        isDeepInfra: true,
        model: "openai/whisper-large-v3-turbo",
    },
};

/** Multipart body for the OVH and DeepInfra Whisper endpoints. */
export function buildWhisperForm(opts: {
    file: File;
    language?: string | null;
    prompt?: string | null;
    temperature?: number;
    isDeepInfra: boolean;
    model: string;
}): FormData {
    const { file, language, prompt, temperature, isDeepInfra, model } = opts;
    const form = new FormData();
    const filename =
        file.name && file.name !== "blob" ? file.name : "audio.mp3";
    form.append("file", file, filename);
    if (language) form.append("language", language);
    if (prompt) form.append("prompt", prompt);
    if (temperature !== undefined)
        form.append("temperature", String(temperature));
    form.append("response_format", "verbose_json");
    form.append("model", model);
    if (isDeepInfra) {
        // DeepInfra returns segments either way, and drops words when
        // both granularities are requested.
        form.append("timestamp_granularities", "word");
    } else {
        // OVH leaves segments empty unless asked; srt/vtt cues are those.
        form.append("timestamp_granularities[]", "word");
        form.append("timestamp_granularities[]", "segment");
    }
    return form;
}

export async function handleTranscription(c: AudioContext): Promise<Response> {
    const log = c.get("log").getChild("transcription");
    const formData = c.get("formData");
    if (!formData) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: "Invalid multipart form data",
        });
    }

    const file = formData.get("file");
    const language = formData.get("language") as string | null;
    const prompt = formData.get("prompt") as string | null;
    const responseFormat = formData.get("response_format") as string | null;
    const temperature = parseOptionalNumber(
        formData.get("temperature"),
        "temperature",
    );
    if (temperature !== undefined && (temperature < 0 || temperature > 1)) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: "temperature must be between 0 and 1",
        });
    }
    const speakersExpected = parsePositiveInt(
        formData.get("speakers_expected"),
        "speakers_expected",
    );

    if (!file) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: "Missing required field: file",
        });
    }
    if (!(file instanceof File) || file.size === 0) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: "The file field must contain a non-empty audio file",
        });
    }
    if (speakersExpected !== undefined && responseFormat !== "diarized_json") {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: "speakers_expected requires response_format=diarized_json",
        });
    }

    c.var.track.setPricingInput({
        hasDiarization: responseFormat === "diarized_json",
        hasPrompt: Boolean(prompt),
    });

    const result = await withAudioFallback(c, async (candidate) => {
        if (candidate.communityEndpoint) {
            return callCommunityTranscriptionEndpoint(
                candidate.communityEndpoint,
                {
                    file,
                    language: language || undefined,
                    prompt: prompt || undefined,
                    responseFormat: responseFormat || undefined,
                    temperature,
                },
                c.env.BETTER_AUTH_SECRET,
            );
        }
        if (
            candidate.id === "microsoft/mai-transcribe-2" ||
            candidate.id === "microsoft/mai-transcribe-2:vercel" ||
            candidate.id === "microsoft/mai-transcribe-2.5" ||
            candidate.id === "microsoft/mai-transcribe-2.5:vercel"
        ) {
            return transcribeMai({
                file,
                language,
                prompt,
                responseFormat,
                temperature,
                modelId: candidate.id,
                apiKey:
                    candidate.definition?.provider === "vercel"
                        ? (c.env.AI_GATEWAY_API_KEY ?? "")
                        : c.env.AZURE_MYCELI_PROD_SWEDEN_API_KEY,
            });
        }
        if (candidate.id === "x-ai/grok-transcribe") {
            return transcribeWithXai({
                file,
                language: language || undefined,
                responseFormat: responseFormat || undefined,
                apiKey: c.env.XAI_API_KEY,
                log,
            });
        }
        if (candidate.id === GEMINI_TRANSCRIBE_MODEL) {
            for (const key of [
                "GOOGLE_PRIVATE_KEY",
                "GOOGLE_PRIVATE_KEY_ID",
                "GOOGLE_CLIENT_EMAIL",
            ] as const) {
                const value = c.env[key];
                if (typeof value === "string") process.env[key] = value;
            }
            return transcribeWithVertexGemini({
                file,
                language: language || undefined,
                responseFormat: responseFormat || undefined,
                accessToken: (await googleCloudAuth.getAccessToken()) ?? "",
                projectId: c.env.GOOGLE_PROJECT_ID,
            });
        }
        if (candidate.id === `${GEMINI_TRANSCRIBE_MODEL}:openrouter`) {
            return transcribeWithOpenRouterGemini({
                file,
                language: language || undefined,
                responseFormat: responseFormat || undefined,
                apiKey: c.env.OPENROUTER_API_KEY,
                log,
            });
        }
        if (
            candidate.id === "openai/gpt-transcribe" ||
            candidate.id === "openai/gpt-transcribe:openai"
        ) {
            return transcribeWithGpt({
                file,
                language: language || undefined,
                prompt: prompt || undefined,
                responseFormat: responseFormat || undefined,
                temperature,
                modelId: candidate.id,
                apiKey:
                    candidate.id === "openai/gpt-transcribe:openai"
                        ? c.env.OPENAI_API_KEY
                        : c.env.AZURE_MYCELI_PROD_SWEDEN_API_KEY,
            });
        }
        if (
            candidate.id === "elevenlabs/scribe-v2" ||
            candidate.id === "elevenlabs/scribe-v3"
        ) {
            return transcribeWithElevenLabs({
                modelName: candidate.id,
                file,
                language: language || undefined,
                responseFormat: responseFormat || undefined,
                apiKey: c.env.ELEVENLABS_API_KEY,
                log,
                numSpeakers: speakersExpected,
            });
        }
        if (
            candidate.id === "assemblyai/universal-2" ||
            candidate.id === "assemblyai/universal-3.5-pro"
        ) {
            return transcribeWithAssemblyAi({
                file,
                language: language || undefined,
                prompt: prompt || undefined,
                responseFormat: responseFormat || undefined,
                temperature,
                model: candidate.id,
                apiKey: (c.env as unknown as { ASSEMBLYAI_API_KEY: string })
                    .ASSEMBLYAI_API_KEY,
                log,
                speakersExpected,
            });
        }

        const upstream = WHISPER_UPSTREAMS[candidate.id];
        if (!upstream) {
            throw new UpstreamError(500 as ContentfulStatusCode, {
                message: `No transcription route for ${candidate.id}`,
            });
        }
        const { isDeepInfra } = upstream;
        const providerApiKey = isDeepInfra
            ? c.env.DEEPINFRA_API_KEY
            : c.env.OVHCLOUD_API_KEY;
        if (!providerApiKey) {
            throw new UpstreamError(500 as ContentfulStatusCode, {
                message:
                    "Transcription service is not configured (missing API key)",
            });
        }
        assertTranscriptionResponseFormat(responseFormat, "whisper model", [
            ...UNDIARIZED_TRANSCRIPTION_RESPONSE_FORMATS,
            "srt",
            "vtt",
        ]);

        const upload = streamForm(
            buildWhisperForm({
                file,
                language,
                prompt,
                temperature,
                ...upstream,
            }),
        );

        const whisperUrl = isDeepInfra
            ? "https://api.deepinfra.com/v1/audio/transcriptions"
            : "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/audio/transcriptions";
        const response = await ensureUpstreamOk(
            await fetch(whisperUrl, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${providerApiKey}`,
                    "Content-Type": upload.contentType,
                },
                body: upload.body,
            }),
            whisperUrl,
        );

        let whisper: WhisperVerboseJson;
        try {
            whisper = JSON.parse(await response.text());
        } catch {
            throw new UpstreamError(502 as ContentfulStatusCode, {
                message: "Whisper returned an unexpected (non-JSON) response",
            });
        }
        const billedSeconds = isDeepInfra
            ? whisper.duration
            : extractWhisperUsage(whisper, log);
        if (typeof billedSeconds !== "number" || billedSeconds <= 0) {
            throw new UpstreamError(502 as ContentfulStatusCode, {
                message:
                    "Whisper response did not include valid duration metering",
            });
        }
        const usageHeaders = buildUsageHeaders(
            candidate.id,
            createAudioSecondsUsage(billedSeconds),
        );
        return buildTranscriptionResponse({
            normalized: {
                text: whisper.text,
                language: whisper.language || undefined,
                // OVH rounds usage.seconds up to a whole second, so this
                // can exceed the audio length by under a second. Reporting
                // the billed figure keeps duration, usage and the usage
                // headers on one number.
                duration: billedSeconds,
                words: whisper.words ?? [],
                segments: whisper.segments ?? [],
                // OVH is not asked to diarize, so diarized_json is rejected
                // by the undiarized format set rather than answered empty.
                diarizedSegments: [],
            },
            responseFormat: responseFormat ?? "json",
            usageHeaders,
        });
    });
    c.var.track.overrideResponseTracking(result.clone());
    return result;
}

export const audioRoutes = new Hono<Env>()
    .use("*", edgeRateLimit)
    // resolveModel parses the body before auth, so cap it first: JSON speech
    // requests at the URL-only limit, uploads at the media limit.
    .use("*", (c, next) =>
        (c.req.path.includes("/speech") ? urlOnlyBodyLimit : mediaBodyLimit)(
            c,
            next,
        ),
    )
    .use("*", auth(), balance)
    .post(
        "/voice-changer",
        describeRoute({
            tags: ["🔊 Audio"],
            summary: "Transform a Voice",
            description:
                "Transform the speaker identity in an audio file while preserving its words, timing, emotion, and delivery. Accepts preset voice names or custom ElevenLabs voice IDs.",
            requestBody: {
                required: true,
                content: {
                    "multipart/form-data": {
                        schema: {
                            type: "object",
                            required: ["file"],
                            properties: {
                                model: {
                                    type: "string",
                                    default:
                                        "elevenlabs/eleven-multilingual-sts-v2",
                                },
                                file: {
                                    type: "string",
                                    format: "binary",
                                    description:
                                        "Source audio, up to 50 MB. ElevenLabs supports clips up to five minutes. `audio` is accepted as an alias.",
                                },
                                voice: {
                                    type: "string",
                                    default: "alloy",
                                    description:
                                        "Target preset voice name or custom ElevenLabs voice ID.",
                                },
                                mode: {
                                    type: "string",
                                    enum: ["speech", "singing"],
                                    default: "speech",
                                    description:
                                        "`singing` keeps the melody of a sung recording and requires `elevenlabs/eleven-voice-changer-v2`. Upload vocals without accompaniment; copyrighted music is refused with a 400 error. `elevenlabs/eleven-multilingual-sts-v2` (the default model) returns a 400 error for `singing` and ignores any other value; `elevenlabs/eleven-voice-changer-v2` returns a 400 error for an unknown value.",
                                },
                                response_format: {
                                    type: "string",
                                    enum: ["mp3", "opus", "aac", "wav", "pcm"],
                                    default: "mp3",
                                },
                            },
                        },
                    },
                },
            },
            responses: {
                200: {
                    description: "Success - Returns transformed speech",
                    headers: mediaResponseHeaders,
                    content: {
                        "audio/mpeg": {
                            schema: { type: "string", format: "binary" },
                        },
                        "audio/opus": {
                            schema: { type: "string", format: "binary" },
                        },
                        "audio/aac": {
                            schema: { type: "string", format: "binary" },
                        },
                        "audio/wav": {
                            schema: { type: "string", format: "binary" },
                        },
                        "audio/pcm": {
                            schema: { type: "string", format: "binary" },
                        },
                    },
                },
                ...errorResponseDescriptions(400, 401, 402, 403, 429, 500),
            },
        }),
        resolveModel("generate.audio", {
            defaultModel: "elevenlabs/eleven-multilingual-sts-v2",
            supportedEndpoint: "/v1/audio/voice-changer",
        }),
        track("generate.audio"),
        prepareGenerationRequest,
        audioCache,
        every(audioUploadCost, generationAccess),
        deduplicateGeneration,
        handleVoiceChanger,
    )
    .post(
        "/voice-isolator",
        describeRoute({
            tags: ["🔊 Audio"],
            summary: "Isolate Speech",
            description:
                "Remove music, ambient sound, and other background noise from an audio or video file while preserving spoken audio.",
            requestBody: {
                required: true,
                content: {
                    "multipart/form-data": {
                        schema: {
                            type: "object",
                            required: ["file"],
                            properties: {
                                model: {
                                    type: "string",
                                    default: "elevenlabs/voice-isolator",
                                },
                                file: {
                                    type: "string",
                                    format: "binary",
                                    description:
                                        "Source audio or video, up to 50 MB and at least 4.6 seconds long. `audio` is accepted as an alias.",
                                },
                            },
                        },
                    },
                },
            },
            responses: {
                200: {
                    description:
                        "Success - Returns isolated speech as MP3 audio",
                    headers: mediaResponseHeaders,
                    content: {
                        "audio/mpeg": {
                            schema: { type: "string", format: "binary" },
                        },
                    },
                },
                ...errorResponseDescriptions(400, 401, 402, 403, 429, 500),
            },
        }),
        resolveModel("generate.audio", {
            defaultModel: "elevenlabs/voice-isolator",
            supportedEndpoint: "/v1/audio/voice-isolator",
        }),
        track("generate.audio"),
        prepareGenerationRequest,
        audioCache,
        every(audioUploadCost, generationAccess),
        deduplicateGeneration,
        handleVoiceIsolator,
    )
    .post(
        "/speech",
        describeRoute({
            tags: ["🔊 Audio"],
            summary: "Generate Audio (OpenAI-compatible)",
            description: [
                "Generate speech, music, sound effects, or dialogue from text. Compatible with the OpenAI TTS API for JSON requests.",
                "",
                "Set `model` to `elevenlabs/music-v2`, `elevenlabs/music-v2.5`, `google/lyria-3-clip-preview`, `google/lyria-3.5`, `stability-ai/stable-audio-3-medium`, or `stability-ai/stable-audio-3` to generate music. Lyria Clip returns one fixed 30-second MP3 clip. For `google/lyria-3.5`, describe song structure and approximate length in the prompt; the output is MP3 and the `duration` parameter is not supported. Pass any publicly accessible audio URL as `reference_audio` to run audio-to-audio (style transfer) on `stability-ai/stable-audio-3-medium` or `stability-ai/stable-audio-3` (`strength` 0-1 sets how far the output may depart from it), or reference-audio conditioning on either ElevenLabs Music model; for ElevenLabs inpainting, pass a `composition_plan`.",
                "",
                "To generate music for a video, set `model` to `elevenlabs/music-v2` or `elevenlabs/music-v2.5` and pass a public MP4, MOV, or WebM URL as `reference_video` (up to 300 seconds and 50 MB). Describe the music in `input`, up to 4,100 characters. Returns one MP3 as long as the video, billed per second of video. `duration`, `instrumental`, `reference_audio`, `composition_plan`, `conditioning_ref`, and `store_for_inpainting` cannot be combined with it, and `seed` is not sent to the model: a new value generates and bills again.",
                "",
                `**\`zyphra/zonos3-mini\`** — ${AUDIO_SERVICES["zyphra/zonos3-mini"].description} Pass a public HTTP(S) audio URL in \`reference_audio\`. Accepted formats are WAV, MP3, FLAC, Ogg, AAC, M4A/MP4 audio, and WebM audio. References can be up to 20 MiB. Only the first 60 seconds are used. Start with 5–10 seconds of clear speech from one speaker. Output is mono 24 kHz MP3 or raw signed 16-bit little-endian PCM. Output length follows the text. Reuse the same reference URL with new text for another generation.`,
                "",
                "**`qwen/qwen-audio-3.1-tts-flash`** and **`qwen/qwen-audio-3.1-tts-plus`** — Use a preset voice, or pass a public HTTP(S) audio URL in `reference_audio` to clone a voice; `voice` is then ignored. Send 10–20 seconds of clear speech from one speaker as WAV, MP3, M4A, Ogg, or FLAC, up to 10 MB. The cloned voice is deleted after the request. A cloning request usually takes 20–30 seconds.",
                "",
                "You need the speaker's permission to clone their voice.",
                "",
                "**`elevenlabs/voice-design-v4`** — Creates a new voice from a description and returns one audio file in that voice. Put the voice description in `instructions` (20-1000 characters) and the text to read in `input` (100-1000 characters). Billed per character of `input`. Supports mp3, opus, or pcm output. An identical request returns the same cached audio; change `seed` for another voice. A seed does not reproduce a voice exactly. `voice` is not supported.",
                "",
                "For multi-speaker audio, set `model` to `elevenlabs/eleven-v3:dialogue` and put one turn per line in `input` as `<voice>: <text>`. Voice labels may be preset names or ElevenLabs voice IDs; the top-level `voice` field is ignored for this model. Dialogue supports up to 10 unique voices and 2,000 total text characters.",
                "",
                `**Available voices:** ${AUDIO_VOICES.join(", ")}`,
                "",
                "**Output formats:** mp3 (default), opus, aac, flac, wav, pcm",
            ].join("\n"),
            requestBody: {
                required: true,
                content: {
                    "application/json": {
                        schema: {
                            type: "object",
                            required: ["input"],
                            properties: {
                                model: { type: "string" },
                                input: {
                                    type: "string",
                                    minLength: 1,
                                    maxLength: 10000,
                                    description:
                                        "Text or prompt to generate. The `elevenlabs/eleven-v3:dialogue` model expects one `voice: text` turn per line.",
                                },
                                safe: {
                                    oneOf: [
                                        { type: "string" },
                                        { type: "boolean" },
                                    ],
                                    description:
                                        "Optional safety features; accepts a comma-separated string or boolean shorthand.",
                                },
                                voice: { type: "string", default: "alloy" },
                                response_format: {
                                    type: "string",
                                    enum: [
                                        "mp3",
                                        "opus",
                                        "aac",
                                        "flac",
                                        "wav",
                                        "pcm",
                                    ],
                                    description:
                                        "Defaults to mp3 except Gemini TTS (wav). Gemini TTS supports wav or raw 24 kHz pcm and rejects other explicit formats.",
                                },
                                duration: {
                                    type: "number",
                                    minimum: 0.5,
                                    maximum: 380,
                                },
                                seconds: {
                                    type: "number",
                                    minimum: 0.5,
                                    maximum: 380,
                                },
                                steps: {
                                    type: "integer",
                                    minimum: 1,
                                    maximum: 100,
                                },
                                negative_prompt: { type: "string" },
                                instrumental: { type: "boolean" },
                                store_for_inpainting: { type: "boolean" },
                                reference_audio: {
                                    type: "string",
                                    format: "uri",
                                    description:
                                        "Public HTTP(S) audio URL for voice cloning on zyphra/zonos3-mini, qwen/qwen-audio-3.1-tts-flash, or qwen/qwen-audio-3.1-tts-plus, music conditioning, or audio-to-audio generation.",
                                },
                                reference_video: {
                                    type: "string",
                                    format: "uri",
                                    description:
                                        "Public HTTP(S) URL of the video to create sound effects for (sonilo/sonilo-1.1-sfx) or music for (elevenlabs/music-v2, elevenlabs/music-v2.5).",
                                },
                                strength: {
                                    type: "number",
                                    minimum: 0,
                                    maximum: 1,
                                    description:
                                        "How much the output may depart from reference_audio: 0 keeps the input, 1 ignores it (Stable Audio 3 audio-to-audio only). Omit for the provider default.",
                                },
                                conditioning_ref: { type: "object" },
                                composition_plan: { type: "object" },
                                seed: {
                                    type: "integer",
                                    minimum: -1,
                                    maximum: 4294967295,
                                    description:
                                        "Same seed + params return the same cached result. -1 maps to the stable compatibility seed.",
                                },
                                instructions: {
                                    type: "string",
                                    description:
                                        "Emotion/style instruction for Gemini TTS and Qwen instruct speech, or the voice description for `elevenlabs/voice-design-v4`.",
                                },
                                loop: { type: "boolean" },
                                prompt_influence: {
                                    type: "number",
                                    minimum: 0,
                                    maximum: 1,
                                },
                            },
                        },
                        examples: {
                            referenceVoice: {
                                summary: "Speak new text in a reference voice",
                                value: {
                                    model: "zyphra/zonos3-mini",
                                    input: "Good morning from Berlin.",
                                    reference_audio:
                                        "https://example.com/voice.wav",
                                },
                            },
                            dialogue: {
                                summary: "Multi-speaker dialogue",
                                value: {
                                    model: "elevenlabs/eleven-v3:dialogue",
                                    input: "rachel: Hello!\nadam: Hi!",
                                    voice: "alloy",
                                    response_format: "mp3",
                                },
                            },
                        },
                    },
                },
            },
            responses: {
                200: {
                    description: "Success - Returns audio data",
                    headers: mediaResponseHeaders,
                    content: {
                        "audio/mpeg": {
                            schema: { type: "string", format: "binary" },
                        },
                        "audio/opus": {
                            schema: { type: "string", format: "binary" },
                        },
                        "audio/ogg": {
                            schema: { type: "string", format: "binary" },
                        },
                        "audio/aac": {
                            schema: { type: "string", format: "binary" },
                        },
                        "audio/flac": {
                            schema: { type: "string", format: "binary" },
                        },
                        "audio/wav": {
                            schema: { type: "string", format: "binary" },
                        },
                        "audio/pcm": {
                            schema: { type: "string", format: "binary" },
                        },
                    },
                },
                ...errorResponseDescriptions(400, 401, 402, 403, 429, 500),
            },
        }),
        resolveModel("generate.audio", {
            supportedEndpoint: "/v1/audio/speech",
        }),
        track("generate.audio"),
        prepareGenerationRequest,
        speechAudioCache,
        generationAccess,
        deduplicateGeneration,
        handleSpeech,
    )
    .post(
        "/speech/with-timestamps",
        describeRoute({
            tags: ["🔊 Audio"],
            summary: "Generate Speech with Timestamps",
            description:
                "Generate base64-encoded speech with character-level timing for the original and normalized text. See `/audio/models` for models advertising this endpoint.",
            requestBody: {
                required: true,
                content: {
                    "application/json": {
                        schema: {
                            type: "object",
                            required: ["input"],
                            properties: {
                                model: {
                                    type: "string",
                                    default: "elevenlabs/eleven-v3",
                                    enum: [
                                        "elevenlabs/eleven-v4",
                                        "elevenlabs/eleven-v4-turbo",
                                        "elevenlabs/eleven-v3",
                                        "elevenlabs/eleven-v3-conversational",
                                        "elevenlabs/eleven-flash-v2.5",
                                        "elevenlabs/eleven-flash-v2",
                                        "elevenlabs/eleven-multilingual-v2",
                                    ],
                                },
                                input: {
                                    type: "string",
                                    maxLength: 10000,
                                    description:
                                        "Text to synthesize and align.",
                                },
                                voice: {
                                    type: "string",
                                    default: "alloy",
                                    description:
                                        "Preset voice name or custom ElevenLabs voice ID.",
                                },
                                response_format: {
                                    type: "string",
                                    enum: ["mp3", "opus", "aac", "wav", "pcm"],
                                    default: "mp3",
                                    description:
                                        "Encoding used for audio_base64.",
                                },
                                seed: {
                                    type: "integer",
                                    minimum: -1,
                                    maximum: 4294967295,
                                    description:
                                        "Same seed + params return the same cached result. -1 maps to the stable compatibility seed.",
                                },
                            },
                        },
                    },
                },
            },
            responses: {
                200: {
                    description:
                        "Success - Returns base64 audio and character timings",
                    content: {
                        "application/json": {
                            schema: {
                                type: "object",
                                required: [
                                    "audio_base64",
                                    "alignment",
                                    "normalized_alignment",
                                ],
                                properties: {
                                    audio_base64: { type: "string" },
                                    alignment: {
                                        type: "object",
                                        properties: {
                                            characters: {
                                                type: "array",
                                                items: { type: "string" },
                                            },
                                            character_start_times_seconds: {
                                                type: "array",
                                                items: { type: "number" },
                                            },
                                            character_end_times_seconds: {
                                                type: "array",
                                                items: { type: "number" },
                                            },
                                        },
                                    },
                                    normalized_alignment: {
                                        type: "object",
                                        properties: {
                                            characters: {
                                                type: "array",
                                                items: { type: "string" },
                                            },
                                            character_start_times_seconds: {
                                                type: "array",
                                                items: { type: "number" },
                                            },
                                            character_end_times_seconds: {
                                                type: "array",
                                                items: { type: "number" },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
                ...errorResponseDescriptions(400, 401, 402, 403, 429, 500),
            },
        }),
        resolveModel("generate.audio", {
            defaultModel: "elevenlabs/eleven-v3",
            supportedEndpoint: "/v1/audio/speech/with-timestamps",
        }),
        track("generate.audio"),
        prepareGenerationRequest,
        textCache,
        generationAccess,
        deduplicateGeneration,
        handleSpeechWithTimestamps,
    )
    .post(
        "/transcriptions",
        describeRoute({
            tags: ["🔊 Audio"],
            summary: "Transcribe Audio",
            description: [
                "Transcribe audio files to text. Compatible with the OpenAI Whisper API.",
                "",
                "**Supported audio formats:** mp3, mp4, mpeg, mpga, m4a, wav, webm",
                "",
                "See `/audio/models` for current transcription models, capabilities, and prices.",
                "Optional controls and response formats depend on the model. Unsupported combinations return 400.",
            ].join("\n"),
            requestBody: {
                required: true,
                content: {
                    "multipart/form-data": {
                        schema: {
                            type: "object",
                            required: ["file"],
                            properties: {
                                file: {
                                    type: "string",
                                    format: "binary",
                                    description:
                                        "The audio file to transcribe. Supported formats: mp3, mp4, mpeg, mpga, m4a, wav, webm.",
                                },
                                model: {
                                    type: "string",
                                    default: "openai/whisper-large-v3",
                                    description:
                                        "Transcription model ID. See `/audio/models` for current models advertising `/v1/audio/transcriptions`.",
                                },
                                language: {
                                    type: "string",
                                    description:
                                        "Language of the audio in ISO-639-1 format (e.g. `en`, `fr`). Improves accuracy.",
                                },
                                prompt: {
                                    type: "string",
                                    description:
                                        "Optional text to guide the model's style or continue a previous segment.",
                                },
                                response_format: {
                                    type: "string",
                                    enum: [
                                        "json",
                                        "text",
                                        "srt",
                                        "verbose_json",
                                        "vtt",
                                        "diarized_json",
                                    ],
                                    default: "json",
                                    description:
                                        "The format of the transcript output. Support is model-dependent: `srt` and `vtt` are only supported by the `assemblyai/*` and `whisper` models, and `diarized_json` requires a diarization-capable one. Unsupported combinations return 400 naming the formats that model accepts.",
                                },
                                temperature: {
                                    type: "number",
                                    description:
                                        "Sampling temperature between 0 and 1. Lower is more deterministic.",
                                },
                                speakers_expected: {
                                    type: "integer",
                                    minimum: 1,
                                    description:
                                        "Optional provider hint for the number of speakers. Only honored with `response_format=diarized_json`.",
                                },
                            },
                        },
                    },
                },
            },
            responses: {
                200: {
                    description: "Success - Returns transcription",
                    content: {
                        "application/json": {
                            schema: {
                                type: "object",
                                properties: {
                                    text: { type: "string" },
                                    segments: {
                                        type: "array",
                                        description:
                                            "OpenAI-compatible diarized segments. Present when `response_format=diarized_json`.",
                                        items: {
                                            type: "object",
                                            properties: {
                                                type: {
                                                    type: "string",
                                                    enum: [
                                                        "transcript.text.segment",
                                                    ],
                                                },
                                                id: { type: "string" },
                                                speaker: { type: "string" },
                                                text: { type: "string" },
                                                start: { type: "number" },
                                                end: { type: "number" },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
                ...errorResponseDescriptions(400, 401, 402, 403, 429, 500),
            },
        }),
        resolveModel("generate.audio", {
            defaultModel: "openai/whisper-large-v3",
            supportedEndpoint: "/v1/audio/transcriptions",
        }),
        track("generate.audio"),
        prepareGenerationRequest,
        textCache,
        every(audioUploadCost, generationAccess),
        deduplicateGeneration,
        handleTranscription,
    );

export function parsePositiveInt(
    value: FormDataEntryValue | null,
    field: string,
): number | undefined {
    if (value === null) return undefined;
    if (typeof value !== "string" || value.trim() === "") return undefined;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1) {
        throw new UpstreamError(400 as ContentfulStatusCode, {
            message: `${field} must be a positive integer`,
        });
    }
    return n;
}

interface WhisperVerboseJson {
    text: string;
    language?: string;
    duration?: number;
    usage?: { seconds?: number };
    words?: NormalizedWord[];
    segments?: NormalizedSegment[];
}

function extractWhisperUsage(json: WhisperVerboseJson, log: Logger): number {
    const seconds = json.usage?.seconds;
    if (typeof seconds !== "number" || seconds <= 0) {
        throw new Error(
            `Whisper response missing usage.seconds: ${JSON.stringify(json.usage)}`,
        );
    }
    log.debug("Whisper usage: {seconds}s", { seconds });
    return seconds;
}
