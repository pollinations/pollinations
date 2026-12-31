import type { Logger } from "@logtape/logtape";
import { ensureUpstreamOk, UpstreamError } from "@shared/error.ts";
import {
    billedCharacters,
    getRegistryModelDefinition,
} from "@shared/registry/registry.ts";
import {
    buildUsageHeaders,
    createAudioTokenUsage,
} from "@shared/registry/usage-headers.ts";

export const VOICE_DESIGN_MODEL = "elevenlabs/voice-design-v4";

const OUTPUT_FORMATS: Record<
    string,
    { id: string; mediaType: string; start?: RegExp }
> = {
    mp3: {
        id: "mp3_44100_128",
        mediaType: "audio/mpeg",
        start: /^(ID3|\xff[\xe0-\xff])/,
    },
    opus: { id: "opus_48000_128", mediaType: "audio/opus", start: /^OggS/ },
    pcm: { id: "pcm_44100", mediaType: "audio/pcm" },
};

type VoiceDesignRequest = {
    input: string;
    voice: string;
    instructions?: string;
    duration?: number;
    seconds?: number;
    steps?: number;
    negative_prompt?: string;
    instrumental?: boolean;
    loop?: boolean;
    prompt_influence?: number;
    seed?: number;
};

const badRequest = (message: string) => new UpstreamError(400, { message });

function requireLength(
    field: string,
    value: string,
    min: number,
    max: number,
    when: string,
): void {
    // The provider counts Unicode characters, not UTF-16 units.
    const { length } = [...value];
    if (length < min || length > max) {
        throw badRequest(
            `${field} must be ${min} to ${max} characters for ${VOICE_DESIGN_MODEL}; got ${length}${when}.`,
        );
    }
}

/** Safety redaction can change both lengths, so check again after it. */
export function requireVoiceDesignLengths(
    input: string,
    instructions: string,
    when = "",
): void {
    requireLength("instructions", instructions, 20, 1000, when);
    requireLength("input", input, 100, 1000, when);
}

/** Refuses what the provider would refuse or ignore. Returns the voice description. */
export function requireVoiceDesignRequest(
    request: VoiceDesignRequest,
    responseFormat: string,
): string {
    const { input, instructions } = request;
    if (!instructions) {
        throw badRequest(
            `${VOICE_DESIGN_MODEL} needs instructions: describe the voice in 20 to 1000 characters.`,
        );
    }
    requireVoiceDesignLengths(input, instructions);
    if (!(responseFormat in OUTPUT_FORMATS)) {
        throw badRequest(
            `${VOICE_DESIGN_MODEL} supports mp3, opus, and pcm output.`,
        );
    }
    // OpenAI clients must send a voice, so the default passes.
    if (request.voice !== "alloy") {
        throw badRequest(
            `voice is not supported by ${VOICE_DESIGN_MODEL}; describe the voice in instructions.`,
        );
    }
    if (request.seed !== undefined && request.seed > 2147483647) {
        throw badRequest(
            `seed must be at most 2147483647 for ${VOICE_DESIGN_MODEL}.`,
        );
    }
    for (const field of [
        "duration",
        "seconds",
        "steps",
        "negative_prompt",
        "instrumental",
        "loop",
        "prompt_influence",
    ] as const) {
        // GET always carries instrumental=false.
        if (request[field] !== undefined && request[field] !== false) {
            throw badRequest(
                `${field} is not supported by ${VOICE_DESIGN_MODEL}.`,
            );
        }
    }
    return instructions;
}

/** Decodes a preview, or returns undefined unless it is the audio requested. */
function decodePreview(
    preview: { audio_base_64?: string; media_type?: string } | undefined,
    { mediaType, start }: (typeof OUTPUT_FORMATS)[string],
): Buffer<ArrayBuffer> | undefined {
    const encoded = preview?.audio_base_64;
    if (!encoded || preview?.media_type !== mediaType) return;
    const audio = Buffer.from(encoded, "base64");
    // Buffer skips invalid characters, which leaves fewer bytes than expected.
    if (audio.length !== Buffer.byteLength(encoded, "base64")) return;
    if (start && !start.test(audio.toString("latin1", 0, 4))) return;
    return audio;
}

/** Designs a voice and returns the first of the provider's three previews. */
export async function generateElevenLabsVoiceDesign(opts: {
    description: string;
    text: string;
    responseFormat: string;
    seed?: number;
    apiKey: string;
    log: Logger;
}): Promise<Response> {
    const { description, text, responseFormat, seed, apiKey, log } = opts;
    const format = OUTPUT_FORMATS[responseFormat];
    const endpoint = `https://api.elevenlabs.io/v1/text-to-voice/design?output_format=${format.id}`;
    const response = await ensureUpstreamOk(
        await fetch(endpoint, {
            method: "POST",
            headers: {
                "xi-api-key": apiKey,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                model_id: "eleven_ttv_v4",
                voice_description: description,
                text,
                seed,
            }),
        }),
        endpoint,
    );
    const result = (await response.json()) as {
        text?: string;
        previews?: { audio_base_64?: string; media_type?: string }[];
    };
    const audio = decodePreview(result.previews?.[0], format);
    if (!audio?.length || !result.text) {
        throw new UpstreamError(502, {
            message: "Voice design returned no usable audio.",
        });
    }
    // No cost header is returned. The charge covers the spoken text once for
    // all previews; matched workspace analytics.
    const characters = billedCharacters(
        getRegistryModelDefinition(VOICE_DESIGN_MODEL),
        result.text,
    );
    log.info("Voice design success: {characters} characters", { characters });

    return new Response(audio, {
        headers: {
            "Content-Type": format.mediaType,
            ...buildUsageHeaders(
                VOICE_DESIGN_MODEL,
                createAudioTokenUsage(characters),
            ),
        },
    });
}
