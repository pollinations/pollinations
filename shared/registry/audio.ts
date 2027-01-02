import { AUDIO_FALLBACKS } from "./audio-fallbacks";
import { defineCostVariants } from "./cost-variants";
import { mergeFallbacks } from "./merge-fallbacks";
import type { ModelDefinition } from "./registry";

// Voice name to ElevenLabs voice ID mapping
// Retired Default voices use ElevenLabs' suggested Infinity replacements:
// https://elevenlabs.io/docs/help-center/product/voices/my-voices/what-are-default-voices
export const VOICE_MAPPING: Record<string, string> = {
    // OpenAI-compatible voice names
    alloy: "21m00Tcm4TlvDq8ikWAM", // Rachel
    echo: "29vD33N1CtxCmqQRPOHJ", // Drew
    fable: "OZ0L6eISlOejga3XjDFt", // Bella
    onyx: "ErXwobaYiN019PkySvjV", // Antoni
    nova: "MF3mGyEYCl7XYWbV9V6O", // Elli
    shimmer: "ThT5KcBeYPX3keUQqHPh", // Dorothy
    // Additional OpenAI TTS voices
    ash: "dXtC3XhB9GtPusIpNtQx", // Hale
    ballad: "q0IMILNRPxOgtBTS4taI", // Drew
    coral: "gJx1vCzNCD1EQHT212Ls", // Coral
    sage: "wJqPPQ618aTW29mptyoc", // ana rita
    verse: "eXpIbVcVbLo8ZJQDlDnl", // Siren
    // ElevenLabs native voices - Female
    rachel: "21m00Tcm4TlvDq8ikWAM", // Calm, conversational
    domi: "AZnzlk1XvdvUeBnXmlld", // Strong, confident
    bella: "OZ0L6eISlOejga3XjDFt", // Soft, gentle
    elli: "MF3mGyEYCl7XYWbV9V6O", // Young, bright
    charlotte: "XB0fDUnXU5powFXDhCwa", // Sophisticated, seductive
    dorothy: "ThT5KcBeYPX3keUQqHPh", // Pleasant, British
    sarah: "OZ0L6eISlOejga3XjDFt", // Soft, news anchor
    emily: "LcfcDJNUP1GQjkzn1xUU", // Calm, gentle
    lily: "22N9cF8z0o7y23njdyaY", // Warm, British narrator
    matilda: "QtY3JBOUKEB5xzrRfOKc", // Warm, friendly
    // ElevenLabs native voices - Male
    adam: "pNInz6obpgDQGcFmaJgB", // Deep, natural
    antoni: "ErXwobaYiN019PkySvjV", // Well-rounded, calm
    arnold: "VR6AewLTigWG4xSOukaG", // Crisp, deep
    josh: "TxGEqnHWrfWFTfGW9XjX", // Deep, young American
    sam: "yoZ06aMxZJJ28mfd3POQ", // Raspy, young American
    daniel: "fnYMz3F5gMEDGMWcH1ex", // Deep, British
    charlie: "jSuBIjxMKhqIfb0wCK1F", // Casual Australian
    james: "ZQe5CZNOzWyzPSCn5a3c", // Calm, old British
    fin: "D38z5RcWu1voky8WS1ja", // Sailor, Irish
    callum: "5OSluWlAJntR1KG2pWaB", // Intense, transatlantic
    liam: "ktkP7Nsj67dw2zcplQYt", // Articulate, neutral
    george: "6WwXjDDEMyNmFG95zycZ", // Warm, British
    brian: "8dEUmyPMdDdK91vboYih", // Deep, American narrator
    bill: "FrS6cKLB1wg4WYgPa9GW", // Trustworthy, American
};

export const ELEVENLABS_VOICES = Object.keys(VOICE_MAPPING);

export const CSM_VOICES = [
    "conversational_a",
    "conversational_b",
    "read_speech_a",
    "read_speech_b",
    "read_speech_c",
    "read_speech_d",
] as const;

export const KOKORO_VOICES = [
    "af_alloy",
    "af_aoede",
    "af_bella",
    "af_heart",
    "af_jessica",
    "af_kore",
    "af_nicole",
    "af_nova",
    "af_river",
    "af_sarah",
    "af_sky",
    "am_adam",
    "am_echo",
    "am_eric",
    "am_fenrir",
    "am_liam",
    "am_michael",
    "am_onyx",
    "am_puck",
    "am_santa",
    "bf_alice",
    "bf_emma",
    "bf_isabella",
    "bf_lily",
    "bm_daniel",
    "bm_fable",
    "bm_george",
    "bm_lewis",
    "ef_dora",
    "em_alex",
    "em_santa",
    "ff_siwis",
    "hf_alpha",
    "hf_beta",
    "hm_omega",
    "hm_psi",
    "if_sara",
    "im_nicola",
    "jf_alpha",
    "jf_gongitsune",
    "jf_nezumi",
    "jf_tebukuro",
    "jm_kumo",
    "pf_dora",
    "pm_alex",
    "pm_santa",
    "zf_xiaobei",
    "zf_xiaoni",
    "zf_xiaoxiao",
    "zf_xiaoyi",
    "zm_yunjian",
    "zm_yunxi",
    "zm_yunxia",
    "zm_yunyang",
] as const;

export const XAI_TTS_VOICES = [
    "altair",
    "ara",
    "atlas",
    "aurora",
    "carina",
    "castor",
    "celeste",
    "cosmo",
    "eve",
    "helios",
    "helix",
    "iris",
    "kepler",
    "leo",
    "liora",
    "lumen",
    "luna",
    "lux",
    "naksh",
    "orion",
    "perseus",
    "rex",
    "rigel",
    "sal",
    "sirius",
    "ursa",
    "zagan",
    "zenith",
] as const;

export const GEMINI_TTS_VOICES = [
    "Zephyr",
    "Puck",
    "Charon",
    "Kore",
    "Fenrir",
    "Leda",
    "Orus",
    "Aoede",
    "Callirrhoe",
    "Autonoe",
    "Enceladus",
    "Iapetus",
    "Umbriel",
    "Algieba",
    "Despina",
    "Erinome",
    "Algenib",
    "Rasalgethi",
    "Laomedeia",
    "Achernar",
    "Alnilam",
    "Schedar",
    "Gacrux",
    "Pulcherrima",
    "Achird",
    "Zubenelgenubi",
    "Vindemiatrix",
    "Sadachbia",
    "Sadaltager",
    "Sulafat",
] as const;

// Microsoft MAI-Voice-2.1 voice ids without the model suffix; the upstream
// (OpenRouter/Azure) expects `<id>:MAI-Voice-2.1` or `<id>:MAI-Voice-2.1-Flash`.
// Source: OpenRouter models API supported_voices (identical 97 for both
// variants), verified 2026-10-08.
export const MAI_VOICE_21_VOICES = [
    "cs-CZ-Grant",
    "cs-CZ-Harper",
    "da-DK-Grant",
    "da-DK-Harper",
    "de-DE-Grant",
    "de-DE-Harper",
    "de-DE-Klaus",
    "de-DE-Mia",
    "en-AU-Isla",
    "en-GB-Emily",
    "en-GB-Harry",
    "en-IN-Dhruv",
    "en-IN-Priya",
    "en-US-Ethan",
    "en-US-Grant",
    "en-US-Harper",
    "en-US-Iris",
    "en-US-Jasper",
    "en-US-Olivia",
    "en-US-Sage",
    "es-ES-Marta",
    "es-MX-Alejo",
    "es-MX-Grant",
    "es-MX-Harper",
    "es-MX-Valeria",
    "fi-FI-Grant",
    "fi-FI-Harper",
    "fr-FR-Grant",
    "fr-FR-Harper",
    "fr-FR-Marc",
    "fr-FR-Soleil",
    "hi-IN-Arjun",
    "hi-IN-Dhruv",
    "hi-IN-Grant",
    "hi-IN-Harper",
    "hi-IN-Kavya",
    "hi-IN-Priya",
    "hu-HU-Bence",
    "hu-HU-Grant",
    "hu-HU-Harper",
    "hu-HU-Levente",
    "hu-HU-Lilla",
    "hu-HU-Reka",
    "id-ID-Grant",
    "id-ID-Harper",
    "it-IT-Grant",
    "it-IT-Harper",
    "it-IT-Luca",
    "it-IT-Rosa",
    "ko-KR-Grant",
    "ko-KR-Haena",
    "ko-KR-Harper",
    "ko-KR-Junho",
    "nb-NO-Grant",
    "nb-NO-Harper",
    "nl-NL-Grant",
    "nl-NL-Harper",
    "nl-NL-Sander",
    "pl-PL-Grant",
    "pl-PL-Harper",
    "pt-BR-Caio",
    "pt-BR-Grant",
    "pt-BR-Harper",
    "pt-BR-Luana",
    "pt-BR-Pedro",
    "pt-BR-Rafael",
    "pt-PT-Grant",
    "pt-PT-Harper",
    "pt-PT-Rui",
    "ro-RO-Andrei",
    "ro-RO-Elena",
    "ro-RO-Grant",
    "ro-RO-Harper",
    "ro-RO-Ioana",
    "ro-RO-Radu",
    "ru-RU-Grant",
    "ru-RU-Harper",
    "ru-RU-Lev",
    "ru-RU-Masha",
    "sv-SE-Grant",
    "sv-SE-Harper",
    "th-TH-Grant",
    "th-TH-Harper",
    "th-TH-Krit",
    "th-TH-Nattapong",
    "tr-TR-Aydin",
    "tr-TR-Elif",
    "tr-TR-Grant",
    "tr-TR-Harper",
    "vi-VN-Grant",
    "vi-VN-Harper",
    "zh-CN-Bo",
    "zh-CN-Grant",
    "zh-CN-Harper",
    "zh-CN-Lan",
    "zh-CN-Mei",
    "zh-CN-Wei",
] as const;

// DashScope system voices; DashScope also accepts its base voices by name.
export const QWEN_AUDIO_TTS_VOICES = [
    "loongeva_v3.6",
    "loongjohn",
    "loongmary",
    "longanfengyue",
    "longanyuanfei",
    "longanlingxi",
    "longanxiaoxin",
    "longanhuan_v3.6",
    "longjielidou_v3.6",
    "longpaopao_v3.6",
    "longhuohuo_v3.6",
    "longchuanshu_v3.6",
] as const;

// A tested selection; Alibaba lists more for Flash.
export const QWEN_AUDIO_31_FLASH_VOICES = [
    "Abby_v3.1",
    "Andy_v3.1",
    "Ava_v3.1",
    "Beth_v3.1",
    "Brian_v3.1",
    "David_v3.1",
    "Donna_v3.1",
    "Emily_v3.1",
    "Eric_v3.1",
    "Luca_v3.1",
    "Luna_v3.1",
    "longanhuan_v3.1",
] as const;

export const QWEN_AUDIO_31_PLUS_VOICES = [
    "longanhuan_v3.1",
    "longanlingxin_v3.1",
    "longanfengyue_v3.1",
    "xunanchuan_v3.1",
] as const;

export const AUDIO_VOICES = [
    ...ELEVENLABS_VOICES,
    ...CSM_VOICES,
    ...KOKORO_VOICES,
    ...XAI_TTS_VOICES,
    ...GEMINI_TTS_VOICES,
    ...MAI_VOICE_21_VOICES,
    ...QWEN_AUDIO_TTS_VOICES,
    ...new Set([...QWEN_AUDIO_31_FLASH_VOICES, ...QWEN_AUDIO_31_PLUS_VOICES]),
];

// Requests without a model must work on Quest balance, so the default stays
// on a model that is not paid-only.
export const DEFAULT_AUDIO_MODEL = "openai/tts-1" as const;

// /v1/music/upload validates the whole reference track, independently of
// the shorter conditioning segment and the requested output duration.
const ELEVEN_MUSIC_REFERENCE = { min_seconds: 10, max_seconds: 600 };

const AUDIO_BASE_SERVICES = {
    "microsoft/mai-transcribe-2": {
        aliases: [],
        provider: "azure",
        publisher: "Microsoft",
        category: "audio",
        addedDate: new Date("2026-10-08").getTime(),
        paidOnly: false,
        priceMultiplier: 0.75,
        // Promotional $0.10/hour; standard $0.36/hour, expiry unpublished.
        // https://microsoft.ai/models/mai-transcribe-2/
        cost: { promptAudioSeconds: 0.1 / 3600 },
        title: "MAI Transcribe 2",
        description:
            "Transcribe a recording with timestamps for each passage. The model detects the language.",
        inputModalities: ["audio"],
        transcriptionOptions: [],
        outputModalities: ["text"],
        supportedEndpoints: ["/v1/audio/transcriptions"],
    },
    "microsoft/mai-transcribe-2.5": {
        aliases: [],
        provider: "azure",
        publisher: "Microsoft",
        category: "audio",
        addedDate: new Date("2026-12-07").getTime(),
        paidOnly: false,
        priceMultiplier: 1,
        // Microsoft lists $0.10/hour through the end of 2026.
        // https://microsoft.ai/models/mai-transcribe-2-5/
        cost: { promptAudioSeconds: 0.1 / 3600 },
        title: "MAI Transcribe 2.5",
        description:
            "Transcribe recordings with automatic language detection and segment timestamps.",
        inputModalities: ["audio"],
        outputModalities: ["text"],
        supportedEndpoints: ["/v1/audio/transcriptions"],
    },
    "elevenlabs/eleven-v4": {
        aliases: [],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        addedDate: new Date("2026-10-06").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            // https://elevenlabs.io/pricing/api — regular rate after the launch offer.
            completionAudioTokens: 0.08 / 1000,
        },
        billsUnicodeCharacters: true,
        title: "Eleven v4",
        description:
            "Read a script in over 90 languages, using cues in the text to shape the performance.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
        voices: ELEVENLABS_VOICES as string[],
        supportedEndpoints: [
            "/audio/{text}",
            "/v1/audio/speech",
            "/v1/audio/speech/with-timestamps",
        ],
    },
    "elevenlabs/eleven-v4-turbo": {
        aliases: [],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        addedDate: new Date("2026-10-06").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            // https://elevenlabs.io/pricing/api — regular rate after the launch offer.
            completionAudioTokens: 0.04 / 1000,
        },
        billsUnicodeCharacters: true,
        title: "Eleven v4 Turbo",
        description:
            "Generate speech quickly in over 90 languages, with cues in the script to guide delivery.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
        voices: ELEVENLABS_VOICES as string[],
        supportedEndpoints: [
            "/audio/{text}",
            "/v1/audio/speech",
            "/v1/audio/speech/with-timestamps",
        ],
    },
    "elevenlabs/eleven-v3": {
        aliases: ["text-to-speech", "eleven", "elevenlabs"],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        addedDate: new Date("2026-02-07").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            // https://elevenlabs.io/pricing/api — $0.08 per 1K characters
            // (2026-10-24); a 500-character probe metered 0.482 credits/char.
            completionAudioTokens: 0.08 / 1000,
        },
        title: "Eleven v3",
        description: "Read a script aloud with cues for pauses and emotion.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
        voices: ELEVENLABS_VOICES as string[],
        supportedEndpoints: [
            "/audio/{text}",
            "/v1/audio/speech",
            "/v1/audio/speech/with-timestamps",
        ],
    },
    "elevenlabs/eleven-v3-conversational": {
        aliases: [],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        addedDate: new Date("2026-12-28").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            // https://elevenlabs.io/pricing/api — $0.04 per 1K characters
            // (2026-12-28); a 500-character probe metered 0.24 credits/char.
            completionAudioTokens: 0.04 / 1000,
        },
        billsUnicodeCharacters: true,
        title: "Eleven v3 Conversational",
        description:
            "Give voice agents lively, natural speech in over 70 languages, with cues in the script to guide delivery.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
        voices: ELEVENLABS_VOICES as string[],
        supportedEndpoints: [
            "/audio/{text}",
            "/v1/audio/speech",
            "/v1/audio/speech/with-timestamps",
        ],
    },
    "elevenlabs/eleven-flash-v2.5": {
        aliases: ["tts-flash", "eleven-flash", "flash", "elevenflash"],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        paidOnly: true,
        addedDate: new Date("2026-05-14").getTime(),
        priceMultiplier: 1,
        cost: {
            // https://elevenlabs.io/pricing/api — Flash/Turbo $0.04 per 1K
            // characters (2026-10-24); a 500-character probe metered 0.24
            // credits/char.
            completionAudioTokens: 0.04 / 1000,
        },
        title: "Eleven Flash v2.5",
        description:
            "Read text aloud with little delay in any of 32 languages.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
        voices: ELEVENLABS_VOICES as string[],
        supportedEndpoints: [
            "/audio/{text}",
            "/v1/audio/speech",
            "/v1/audio/speech/with-timestamps",
        ],
    },
    "elevenlabs/eleven-flash-v2": {
        aliases: [],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        paidOnly: true,
        addedDate: new Date("2026-12-28").getTime(),
        priceMultiplier: 1,
        cost: {
            // https://elevenlabs.io/pricing/api — Flash/Turbo $0.04 per 1K
            // characters (2026-12-28); a 500-character probe metered 0.24
            // credits/char.
            completionAudioTokens: 0.04 / 1000,
        },
        billsUnicodeCharacters: true,
        title: "Eleven Flash v2",
        description:
            "Read English text aloud with little delay, and set exact pronunciations with phoneme tags.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
        voices: ELEVENLABS_VOICES as string[],
        supportedEndpoints: [
            "/audio/{text}",
            "/v1/audio/speech",
            "/v1/audio/speech/with-timestamps",
        ],
    },
    "elevenlabs/eleven-multilingual-v2": {
        aliases: [
            "multilingual-v2",
            "eleven-v2",
            "tts-multilingual",
            "eleven-multilingual-v2",
        ],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        paidOnly: true,
        addedDate: new Date("2026-06-22").getTime(),
        priceMultiplier: 1,
        cost: {
            // https://elevenlabs.io/pricing/api — $0.08 per 1K characters
            // (2026-10-24).
            completionAudioTokens: 0.08 / 1000,
        },
        title: "Eleven Multilingual v2",
        description:
            "Narrate text in 29 languages, with timestamps for highlighting the words as you listen.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
        voices: ELEVENLABS_VOICES as string[],
        supportedEndpoints: [
            "/audio/{text}",
            "/v1/audio/speech",
            "/v1/audio/speech/with-timestamps",
        ],
    },
    "elevenlabs/eleven-v3:dialogue": {
        aliases: ["eleven-dialogue", "dialogue", "text-to-dialogue"],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        paidOnly: true,
        addedDate: new Date("2026-07-26").getTime(),
        priceMultiplier: 1,
        cost: {
            // ElevenLabs Text to Dialogue uses the v3 TTS character rate:
            // $0.08 per 1K characters (2026-10-24).
            completionAudioTokens: 0.08 / 1000,
        },
        title: "Text to Dialogue",
        description:
            "Turn a script into a conversation with a different voice for each speaker.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
        voices: ELEVENLABS_VOICES as string[],
    },
    "elevenlabs/eleven-multilingual-sts-v2": {
        aliases: ["voice-changer", "speech-to-speech", "eleven-voice-changer"],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        paidOnly: true,
        addedDate: new Date("2026-07-26").getTime(),
        priceMultiplier: 1,
        cost: {
            // ElevenLabs Voice Changer: $0.12 per input minute.
            promptAudioSeconds: 0.12 / 60,
        },
        title: "Voice Changer",
        description:
            "Change the voice in a recording while keeping the speaker's timing and emotion.",
        inputModalities: ["audio"],
        outputModalities: ["audio"],
        voices: ELEVENLABS_VOICES as string[],
        supportedEndpoints: ["/v1/audio/voice-changer"],
    },
    "elevenlabs/eleven-voice-changer-v2": {
        aliases: [],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        paidOnly: true,
        addedDate: new Date("2026-12-28").getTime(),
        priceMultiplier: 1,
        cost: {
            // ElevenLabs Voice Changer: $0.12 per input minute.
            promptAudioSeconds: 0.12 / 60,
        },
        title: "Voice Changer v2",
        description:
            "Change the voice in a recording while keeping its delivery. For sung vocals, `mode=singing` in the API keeps the melody.",
        inputModalities: ["audio"],
        outputModalities: ["audio"],
        voices: ELEVENLABS_VOICES as string[],
        supportedEndpoints: ["/v1/audio/voice-changer"],
    },
    "elevenlabs/dubbing-v2.5": {
        aliases: [],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        paidOnly: true,
        addedDate: new Date("2026-12-29").getTime(),
        priceMultiplier: 1,
        cost: {
            // ElevenLabs charges our account $1.54 per source minute, measured
            // 2026-12-29. Its list price is $2.20, with no published reason or
            // end date for the lower charge.
            promptAudioSeconds: 1.54 / 60,
        },
        title: "Dubbing v2.5",
        description:
            "Translate the speech in a recording into another language, keeping each speaker's own voice and timing.",
        inputModalities: ["audio"],
        outputModalities: ["audio"],
        supportedEndpoints: ["/v1/audio/voice-changer"],
    },
    "elevenlabs/voice-design-v4": {
        aliases: [],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        paidOnly: true,
        addedDate: new Date("2026-12-28").getTime(),
        priceMultiplier: 1,
        cost: {
            // No price is published. Workspace analytics (2026-12-28): 1 credit
            // per character of spoken text, $0.1661 per 1K credits.
            completionAudioTokens: 0.1661 / 1000,
        },
        title: "Voice Design v4",
        description: "Describe a voice and hear it read your text.",
        requiresInstructions: true,
        billsUnicodeCharacters: true,
        inputModalities: ["text"],
        outputModalities: ["audio"],
        supportedEndpoints: ["/audio/{text}", "/v1/audio/speech"],
    },
    "elevenlabs/voice-isolator": {
        aliases: ["voice-isolator", "audio-cleanup", "eleven-voice-isolator"],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        paidOnly: true,
        addedDate: new Date("2026-07-26").getTime(),
        priceMultiplier: 1,
        cost: {
            // ElevenLabs Voice Isolator: $0.12 per input minute.
            promptAudioSeconds: 0.12 / 60,
        },
        title: "Voice Isolator",
        description:
            "Remove background noise from audio or video so the speaker is easier to hear.",
        inputModalities: ["audio", "video"],
        audioInputConstraints: { min_seconds: 4.6 },
        outputModalities: ["audio"],
        supportedEndpoints: ["/v1/audio/voice-isolator"],
    },
    "elevenlabs/stem-separation": {
        aliases: [],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        paidOnly: true,
        addedDate: new Date("2026-09-26").getTime(),
        priceMultiplier: 1,
        // Workspace analytics: 20s input costs $0.10 (six) or $0.05 (two).
        cost: { promptAudioSeconds: 0.3 / 60 },
        ...defineCostVariants(
            { two_stems_v1: { promptAudioSeconds: 0.15 / 60 } },
            ({ input }) =>
                input?.stemVariation === "two_stems_v1"
                    ? "two_stems_v1"
                    : undefined,
            {
                two_stems_v1: {
                    label: "Two stems",
                    description:
                        "Vocals and instrumental; stem_variation_id=two_stems_v1.",
                },
            },
            "Six stems",
            [
                {
                    key: "stem_variation_id",
                    label: "Stems",
                    values: { "": "Six", two_stems_v1: "Two" },
                },
            ],
        ),
        title: "Stem Separation",
        description:
            "Separate vocals from the accompaniment, or split a recording into six tracks for mixing.",
        inputModalities: ["audio"],
        outputModalities: ["audio"],
        supportedEndpoints: ["/alpha/audio/stem-separation"],
    },
    "elevenlabs/music-v2": {
        aliases: ["music", "elevenmusic"],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        addedDate: new Date("2026-02-08").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            // ElevenLabs Music v2: reference ingestion and generated output
            // are each billed at $0.15/minute.
            promptAudioSeconds: 0.0025,
            // Measured empirically (ffprobe-verified, 10s & 30s clips): 15.05 credits/sec.
            // Scale plan $0.166/1k credits => 15.05 * 0.166/1000 ≈ $0.0025/sec ($0.15/min).
            completionAudioSeconds: 0.0025,
        },
        title: "Eleven Music",
        description:
            "Compose music from a description, optionally using a reference track to guide the sound.",
        inputModalities: ["text", "audio"],
        maxReferenceAudios: 1, // One reference_audio URL.
        audioInputConstraints: ELEVEN_MUSIC_REFERENCE,
        outputModalities: ["audio"],
        minDuration: 3,
        maxDuration: 300,
    },
    "elevenlabs/music-v2.5": {
        aliases: [],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        addedDate: new Date("2026-09-11").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            // ElevenLabs Music v2.5: reference ingestion and generated output
            // are each billed at $0.15/minute.
            promptAudioSeconds: 0.0025,
            completionAudioSeconds: 0.0025,
        },
        title: "Eleven Music v2.5",
        description:
            "Compose music from a detailed prompt or guide the result with a reference track.",
        inputModalities: ["text", "audio"],
        maxReferenceAudios: 1, // One reference_audio URL.
        audioInputConstraints: ELEVEN_MUSIC_REFERENCE,
        outputModalities: ["audio"],
        minDuration: 3,
        maxDuration: 300,
    },
    "google/lyria-3.5": {
        aliases: [],
        provider: "google",
        publisher: "Google",
        category: "audio",
        addedDate: new Date("2026-09-26").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        flatRate: true,
        cost: {
            // Gemini Developer API bills $0.08 per generated song, including input.
            completionAudioTokens: 0.08,
        },
        title: "Lyria 3.5",
        description:
            "Compose a song with vocals or instruments. Describe the approximate length and how each section should sound in the prompt.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
    },
    "google/lyria-3-clip-preview": {
        aliases: ["lyria", "lyria-3", "lyria-3-clip"],
        provider: "google",
        publisher: "Google",
        category: "audio",
        addedDate: new Date("2026-07-24").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            // Vertex bills a fixed $0.04 for each 30-second generated clip.
            completionAudioTokens: 0.04,
        },
        flatRate: true,
        title: "Lyria 3 Clip Preview",
        description:
            "Turn an idea into a 30-second music clip, with vocals or instruments alone.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
        allowedDurations: [30],
    },
    "elevenlabs/eleven-text-to-sound-v3": {
        aliases: [],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        paidOnly: true,
        addedDate: new Date("2026-11-10").getTime(),
        priceMultiplier: 1,
        // Workspace analytics: $0.002/submitted second; auto-duration costs $0.01.
        cost: { completionAudioSeconds: 0.002 },
        title: "Eleven Text to Sound v3",
        description:
            "Describe a sound effect or vocal sound and turn it into a clip or repeating loop.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
    },
    "elevenlabs/eleven-text-to-sound-v2": {
        aliases: ["sfx", "sound-effects", "eleven-sound-effects", "eleven-sfx"],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        paidOnly: true,
        addedDate: new Date("2026-06-22").getTime(),
        priceMultiplier: 1,
        cost: {
            // ElevenLabs Sound Effects: $0.12/minute, billed from the
            // character-cost meter (12 credits per second; 60 credits when
            // no duration is set).
            completionAudioSeconds: 0.002,
        },
        title: "Eleven Text to Sound v2",
        description:
            "Turn a short description, such as footsteps on gravel, into a sound effect.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
    },
    "sonilo/sonilo-1.1-sfx": {
        aliases: [],
        provider: "fal",
        publisher: "Sonilo",
        category: "audio",
        paidOnly: true,
        addedDate: new Date("2026-10-15").getTime(),
        priceMultiplier: 1,
        cost: {
            // fal's price per second of video. Charges use fal's reported
            // seconds at its live endpoint price.
            completionAudioSeconds: 0.009,
        },
        title: "Sonilo 1.1 SFX",
        description:
            "Generate a separate sound effects track that follows the action and matches the length of the input video.",
        inputModalities: ["text", "video"],
        outputModalities: ["audio"],
    },
    "openai/whisper-large-v3": {
        aliases: ["whisper-1", "whisper-large-v3", "whisper"],
        provider: "ovhcloud",
        publisher: "OpenAI",
        category: "audio",
        addedDate: new Date("2026-02-08").getTime(),
        priceMultiplier: 1,
        paidOnly: false,
        cost: {
            // OVHcloud USD list price: $0.163/hour.
            promptAudioSeconds: 0.163 / 3600,
        },
        title: "Whisper Large V3",
        description:
            "Turn recorded speech into a transcript or a timed subtitle file.",
        inputModalities: ["audio"],
        transcriptionOptions: ["language", "prompt"],
        outputModalities: ["text"],
        supportedEndpoints: ["/v1/audio/transcriptions"],
    },
    "openai/whisper-large-v3-turbo": {
        aliases: [],
        provider: "deepinfra",
        publisher: "OpenAI",
        category: "audio",
        addedDate: new Date("2026-11-27").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            // DeepInfra model metadata: $0.00000333/input second ($0.012/hour).
            promptAudioSeconds: 0.012 / 3600,
        },
        title: "Whisper Large V3 Turbo",
        description:
            "Transcribe speech quickly and cheaply, with word timestamps and subtitle files.",
        inputModalities: ["audio"],
        transcriptionOptions: ["language", "prompt"],
        outputModalities: ["text"],
        supportedEndpoints: ["/v1/audio/transcriptions"],
    },
    "openai/gpt-transcribe": {
        // gpt-4o-transcribe is the name OpenAI clients send by default.
        aliases: ["gpt-transcribe", "gpt-4o-transcribe"],
        provider: "azure",
        publisher: "OpenAI",
        category: "audio",
        addedDate: new Date("2026-08-19").getTime(),
        // Provider retires this route on 2028-02-01.
        paidOnly: false,
        priceMultiplier: 0.75,
        cost: {
            // Provisional OpenAI list price: $0.0045 per input minute. Azure's
            // exact meter was not yet visible when this route launched.
            promptAudioSeconds: 0.0045 / 60,
        },
        title: "GPT Transcribe",
        description:
            "Transcribe speech in multiple languages and supply context for names or specialized terms.",
        inputModalities: ["audio"],
        transcriptionOptions: ["language", "prompt"],
        outputModalities: ["text"],
        supportedEndpoints: ["/v1/audio/transcriptions"],
    },
    "elevenlabs/scribe-v3": {
        aliases: [],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        addedDate: new Date("2026-11-10").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        // https://elevenlabs.io/pricing/api — base transcription, no paid extras.
        cost: { promptAudioSeconds: 0.2 / 3600 },
        title: "Scribe v3",
        description:
            "Transcribe a conversation with speaker labels and a timestamp for each word.",
        inputModalities: ["audio"],
        transcriptionOptions: ["language"],
        outputModalities: ["text"],
        supportedEndpoints: ["/v1/audio/transcriptions"],
    },
    "elevenlabs/scribe-v2": {
        aliases: ["scribe_v2", "scribe-v2", "scribe"],
        provider: "elevenlabs",
        publisher: "ElevenLabs",
        category: "audio",
        addedDate: new Date("2026-02-13").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // ElevenLabs Scale API plan: Scribe batch $0.20/hour (2026-11-10)
            promptAudioSeconds: 0.2 / 3600,
        },
        title: "Scribe v2",
        description:
            "Transcribe interviews in over 90 languages and label who said what.",
        inputModalities: ["audio"],
        transcriptionOptions: ["language"],
        outputModalities: ["text"],
        supportedEndpoints: ["/v1/audio/transcriptions"],
    },
    "x-ai/grok-transcribe": {
        aliases: ["grok-transcribe"],
        provider: "xai",
        publisher: "xAI",
        category: "audio",
        addedDate: new Date("2026-08-07").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // xAI REST speech-to-text: $0.10/hour.
            promptAudioSeconds: 0.1 / 3600,
        },
        title: "Grok Transcribe",
        description:
            "Turn speech into formatted text with speaker labels and word timestamps.",
        inputModalities: ["audio"],
        transcriptionOptions: ["language"],
        outputModalities: ["text"],
        supportedEndpoints: ["/v1/audio/transcriptions"],
    },
    "google/gemini-3.5-transcribe": {
        aliases: [],
        provider: "google",
        publisher: "Google",
        category: "audio",
        addedDate: new Date("2026-09-26").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Vertex global: published audio-input and text-output rates.
            promptAudioTokens: 2 / 1_000_000,
            completionTextTokens: 12 / 1_000_000,
            // Vertex reports extra text usage with timestamps; no input-text
            // rate is published. Preserve this usage separately from audio.
            promptTextTokens: 0,
        },
        title: "Gemini 3.5 Transcribe",
        description:
            "Transcribe a discussion and label the voices of up to eight speakers.",
        inputModalities: ["audio"],
        transcriptionOptions: ["language"],
        outputModalities: ["text"],
        supportedEndpoints: ["/v1/audio/transcriptions"],
    },
    "x-ai/grok-tts": {
        aliases: ["grok-tts"],
        provider: "xai",
        publisher: "xAI",
        category: "audio",
        addedDate: new Date("2026-08-19").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // xAI REST text-to-speech: $15 per 1M input characters.
            completionAudioTokens: 15 / 1_000_000,
        },
        billsUnicodeCharacters: true,
        title: "Grok TTS",
        description:
            "Read text in one of 28 voices, with cues in the script for how each line should sound.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
        voices: [...XAI_TTS_VOICES],
        supportedEndpoints: ["/audio/{text}", "/v1/audio/speech"],
    },
    "openai/tts-1": {
        // The bare "tts" alias points at the free default speech model.
        aliases: ["tts-1", "tts"],
        provider: "azure",
        publisher: "OpenAI",
        category: "audio",
        addedDate: new Date("2026-09-29").getTime(),
        paidOnly: false,
        priceMultiplier: 0.75,
        cost: { completionAudioTokens: 15 / 1_000_000 },
        billsUnicodeCharacters: true,
        title: "TTS-1",
        description: "Turn text into speech quickly using one of six voices.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
        voices: ["alloy", "echo", "fable", "onyx", "nova", "shimmer"],
        supportedEndpoints: ["/audio/{text}", "/v1/audio/speech"],
    },
    "openai/tts-1-hd": {
        aliases: ["tts-1-hd"],
        provider: "azure",
        publisher: "OpenAI",
        category: "audio",
        addedDate: new Date("2026-09-29").getTime(),
        paidOnly: false,
        priceMultiplier: 0.75,
        cost: { completionAudioTokens: 36.3 / 1_000_000 },
        billsUnicodeCharacters: true,
        title: "TTS-1 HD",
        description: "Generate high-quality narration in one of six voices.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
        voices: ["alloy", "echo", "fable", "onyx", "nova", "shimmer"],
        supportedEndpoints: ["/audio/{text}", "/v1/audio/speech"],
    },
    "google/gemini-3.8-flash-tts": {
        aliases: [],
        provider: "google",
        publisher: "Google",
        category: "audio",
        addedDate: new Date("2026-09-24").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Gemini Developer API standard pricing from 2027-01-01, after
            // the introductory pricing ended on 2026-12-31.
            // https://ai.google.dev/gemini-api/docs/pricing
            promptTextTokens: 1 / 1_000_000,
            completionAudioTokens: 18 / 1_000_000,
        },
        priceUnits: { completionAudioTokens: { unit: "token" } },
        title: "Gemini 3.8 Flash TTS",
        description:
            "Narrate a passage in one of 30 voices and describe the delivery you want.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
        voices: [...GEMINI_TTS_VOICES],
    },
    "google/gemini-3.8-flash-lite-tts": {
        aliases: [],
        provider: "google",
        publisher: "Google",
        category: "audio",
        addedDate: new Date("2026-09-24").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Gemini Developer API standard pricing from 2027-01-01, after
            // the introductory pricing ended on 2026-12-31.
            // https://ai.google.dev/gemini-api/docs/pricing
            promptTextTokens: 1 / 1_000_000,
            completionAudioTokens: 12 / 1_000_000,
        },
        priceUnits: { completionAudioTokens: { unit: "token" } },
        title: "Gemini 3.8 Flash Lite TTS",
        description: "Generate spoken clips quickly in a choice of 30 voices.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
        voices: [...GEMINI_TTS_VOICES],
    },
    "assemblyai/universal-2": {
        aliases: ["assemblyai-universal-2", "assemblyai-u2", "universal-2"],
        provider: "assemblyai",
        publisher: "AssemblyAI",
        category: "audio",
        addedDate: new Date("2026-05-02").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            // AssemblyAI Universal-2: $0.15/hour
            promptAudioSeconds: 0.15 / 3600,
        },
        ...defineCostVariants(
            {
                diarization: {
                    promptAudioSeconds: 0.17 / 3600,
                },
            },
            ({ input }) => (input?.hasDiarization ? "diarization" : undefined),
            {
                diarization: {
                    label: "Speaker diarization",
                    description:
                        "Applies when response_format is diarized_json.",
                },
            },
            "Standard transcription",
            [
                {
                    "key": "diarization",
                    "label": "Speakers",
                    "values": {
                        "": "Standard",
                        "diarization": "Identify",
                    },
                },
            ],
        ),
        title: "Universal-2",
        description:
            "Turn speech in 99 languages into transcripts or timed subtitles.",
        inputModalities: ["audio"],
        transcriptionOptions: ["language"],
        outputModalities: ["text"],
        supportedEndpoints: ["/v1/audio/transcriptions"],
    },
    "assemblyai/universal-3.5-pro": {
        aliases: [
            "universal-3-pro",
            "universal-3-5-pro",
            "assemblyai-universal-3.5-pro",
            "assemblyai-universal-3-5-pro",
            "assemblyai-u3.5-pro",
            "assemblyai-universal-3-pro",
            "assemblyai-u3-pro",
            "assemblyai-pro",
            "universal-3.5-pro",
        ],
        provider: "assemblyai",
        publisher: "AssemblyAI",
        category: "audio",
        addedDate: new Date("2026-05-02").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            // AssemblyAI Universal-3.5 Pro async: $0.21/hour
            promptAudioSeconds: 0.21 / 3600,
        },
        ...defineCostVariants(
            {
                prompting: {
                    promptAudioSeconds: 0.26 / 3600,
                },
                diarization: {
                    promptAudioSeconds: 0.23 / 3600,
                },
                prompting_diarization: {
                    promptAudioSeconds: 0.28 / 3600,
                },
            },
            ({ input }) => {
                if (input?.hasPrompt) {
                    return input.hasDiarization
                        ? "prompting_diarization"
                        : "prompting";
                }
                return input?.hasDiarization ? "diarization" : undefined;
            },
            {
                prompting: {
                    label: "Prompting",
                    description: "Applies when a prompt is provided.",
                },
                diarization: {
                    label: "Speaker diarization",
                    description:
                        "Applies when response_format is diarized_json.",
                },
                prompting_diarization: {
                    label: "Prompting and speaker diarization",
                    description:
                        "Applies when a prompt is provided and response_format is diarized_json.",
                },
            },
            "Standard transcription",
            [
                {
                    "key": "prompting",
                    "label": "Prompting",
                    "values": {
                        "": "Off",
                        "prompting": "On",
                        "diarization": "Off",
                        "prompting_diarization": "On",
                    },
                },
                {
                    "key": "diarization",
                    "label": "Speakers",
                    "values": {
                        "": "Standard",
                        "prompting": "Standard",
                        "diarization": "Identify",
                        "prompting_diarization": "Identify",
                    },
                },
            ],
        ),
        title: "Universal-3.5 Pro",
        description:
            "Transcribe conversations even when speakers switch languages. Supply context for unfamiliar words.",
        inputModalities: ["audio"],
        transcriptionOptions: ["language", "prompt"],
        outputModalities: ["text"],
        supportedEndpoints: ["/v1/audio/transcriptions"],
    },
    "stability-ai/stable-audio-3-medium": {
        aliases: [
            "stable-audio",
            "stability-audio",
            "stable-audio-2.5",
            "stable-audio-3-medium",
            "fal-ai/stable-audio-3/medium",
        ],
        provider: "fal",
        publisher: "Stability AI",
        category: "audio",
        addedDate: new Date("2026-06-23").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        flatRate: true,
        cost: {
            // Flat per-generation fee (fal model pages 2026-06-23):
            //   text-to-audio  $0.0376  (output audio)
            //   audio-to-audio $0.0417  (+$0.0041 for the reference-clip input)
            // The handler bills whole units: 1 completion audio unit always, plus
            // 1 prompt audio unit for audio-to-audio (see gen audio.ts).
            promptAudioTokens: 0.0417 - 0.0376,
            completionAudioTokens: 0.0376,
        },
        title: "Stable Audio 3 Medium",
        description:
            "Create stereo music or soundscapes that run for over six minutes.",
        inputModalities: ["text", "audio"],
        maxReferenceAudios: 1, // One reference_audio URL.
        outputModalities: ["audio"],
        minDuration: 1,
        maxDuration: 380,
    },
    "stability-ai/stable-audio-3": {
        // Distinct from stable-audio-3-medium (fal): this is the larger
        // API-only model served by Stability's direct API. Keep aliases
        // non-overlapping with the medium entry.
        aliases: [
            "stable-audio-large",
            "stable-audio-3-large",
            "stable-audio-3",
        ],
        provider: "stability",
        publisher: "Stability AI",
        category: "audio",
        addedDate: new Date("2026-06-23").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        flatRate: true,
        cost: {
            // Stability Stable Audio 3.0 via the direct API: flat 8 credits/
            // generation (verified 2026-12-23); credits are $0.01 each → $0.08.
            // Same fee for text-to-audio and audio-to-audio, so no audio-input
            // surcharge — the handler bills one flat completion audio unit.
            completionAudioTokens: 0.08,
        },
        // Audio-to-audio used to omit `duration` and returned 190 s files.
        cacheVersion: "2026-10-21-a2a-duration",
        title: "Stable Audio 3 Large",
        description:
            "Create long stereo music tracks or restyle a recording for a fixed price per generation.",
        inputModalities: ["text", "audio"],
        maxReferenceAudios: 1, // One reference_audio URL.
        outputModalities: ["audio"],
        minDuration: 1,
        maxDuration: 380,
    },
    "zyphra/zonos3-mini": {
        aliases: [],
        provider: "cloudflare",
        publisher: "Zyphra",
        category: "audio",
        addedDate: new Date("2026-11-17").getTime(),
        paidOnly: false,
        priceMultiplier: 31.25,
        // Keep the existing per-byte billing basis. Container time is billed separately.
        cost: { completionAudioTokens: 0.16 / 1_000_000 },
        priceUnits: { completionAudioTokens: { unit: "byte" } },
        title: "ZONOS3-Mini",
        description:
            "Read text aloud in the Alloy voice or clone a voice from a reference recording.",
        inputModalities: ["text", "audio"],
        maxReferenceAudios: 1, // One reference_audio URL.
        outputModalities: ["audio"],
        voices: ["alloy"],
        supportedEndpoints: ["/v1/audio/speech"],
    },
    "fish-audio/s2.1-pro": {
        aliases: ["fish-audio-s2.1-pro"],
        provider: "openrouter",
        publisher: "Fish Audio",
        category: "audio",
        addedDate: new Date("2026-08-19").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // OpenRouter, verified 2026-08-19: $15 per 1M UTF-8 input bytes.
            completionAudioTokens: (15 / 1_000_000) * 1.055,
        },
        priceUnits: { completionAudioTokens: { unit: "byte" } },
        title: "Fish Audio S2.1 Pro",
        description:
            "Read a passage aloud in multiple languages and describe the emotion you want the voice to convey.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
    },
    "microsoft/mai-voice-2.1": {
        aliases: [],
        provider: "azure",
        publisher: "Microsoft",
        category: "audio",
        addedDate: new Date("2026-10-08").getTime(),
        paidOnly: false,
        priceMultiplier: 0.75,
        // Direct Azure Speech list rate; Vercel matches it.
        cost: { completionAudioTokens: 22 / 1_000_000 },
        title: "MAI-Voice-2.1",
        description:
            "Narrate long passages in a consistent voice across 23 languages.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
        voices: [...MAI_VOICE_21_VOICES],
    },
    "microsoft/mai-voice-2.1-flash": {
        aliases: [],
        provider: "azure",
        publisher: "Microsoft",
        category: "audio",
        addedDate: new Date("2026-10-08").getTime(),
        paidOnly: false,
        priceMultiplier: 0.75,
        // Direct Azure Speech list rate; Vercel matches it.
        cost: { completionAudioTokens: 15 / 1_000_000 },
        title: "MAI-Voice-2.1 Flash",
        description:
            "Turn written replies into speech with little delay in any of 23 languages.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
        voices: [...MAI_VOICE_21_VOICES],
    },
    "qwen/qwen3-tts-flash": {
        aliases: ["qwen3-tts", "qwen3-tts-flash", "qwen-tts"],
        provider: "alibaba",
        publisher: "Qwen",
        category: "audio",
        addedDate: new Date("2026-04-22").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        perUserRpm: 60,
        cost: {
            // DashScope Qwen3-TTS-Flash: $0.10 per 10K characters
            completionAudioTokens: 0.01 / 1000,
        },
        title: "Qwen3-TTS Flash",
        description: "Read text aloud quickly in multiple languages.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
    },
    "qwen/qwen-audio-3.0-tts-flash": {
        // Replaces Qwen3-TTS Instruct Flash, which Alibaba retires on 2026-10-10 (notice 2009).
        aliases: [
            "qwen/qwen3-tts-instruct-flash",
            "qwen3-tts-instruct",
            "qwen3-tts-instruct-flash",
            "qwen-tts-instruct",
        ],
        provider: "alibaba",
        publisher: "Qwen",
        category: "audio",
        addedDate: new Date("2026-10-08").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // DashScope Singapore: $0.15 per 10K characters
            completionAudioTokens: 0.015 / 1000,
        },
        title: "Qwen-Audio 3.0 TTS Flash",
        description:
            "Turn text into speech and describe the tone, emotion or dialect you want.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
        voices: [...QWEN_AUDIO_TTS_VOICES],
    },
    "qwen/qwen-audio-3.1-tts-flash": {
        aliases: [],
        provider: "alibaba",
        publisher: "Qwen",
        category: "audio",
        addedDate: new Date("2026-12-23").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // DashScope Singapore, verified 2026-12-23: $0.23 per 1M input and $1.87 per 1M output tokens.
            promptTextTokens: 0.23 / 1_000_000,
            completionAudioTokens: 1.87 / 1_000_000,
        },
        priceUnits: { completionAudioTokens: { unit: "token" } },
        title: "Qwen-Audio 3.1 TTS Flash",
        description:
            "Read text aloud in a preset voice or clone one from a short recording, at low cost.",
        inputModalities: ["text", "audio"],
        maxReferenceAudios: 1, // One reference_audio URL.
        outputModalities: ["audio"],
        voices: [...QWEN_AUDIO_31_FLASH_VOICES],
    },
    "qwen/qwen-audio-3.1-tts-plus": {
        aliases: [],
        provider: "alibaba",
        publisher: "Qwen",
        category: "audio",
        addedDate: new Date("2026-12-23").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // DashScope Singapore, verified 2026-12-23: $0.30 per 10K characters.
            completionAudioTokens: 0.03 / 1000,
        },
        title: "Qwen-Audio 3.1 TTS Plus",
        description:
            "Clone a voice from a short recording and direct its tone and emotion with instructions.",
        inputModalities: ["text", "audio"],
        maxReferenceAudios: 1, // One reference_audio URL.
        outputModalities: ["audio"],
        voices: [...QWEN_AUDIO_31_PLUS_VOICES],
    },
    "sesame/csm-1b": {
        aliases: ["csm", "sesame-csm", "sesame-csm-1b", "csm-1b"],
        provider: "deepinfra",
        publisher: "Sesame",
        category: "audio",
        addedDate: new Date("2026-07-23").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // DeepInfra bills CSM by input character: $7 per 1M characters.
            completionAudioTokens: 7 / 1_000_000,
        },
        billsUnicodeCharacters: true,
        title: "CSM 1B",
        description:
            "Read English dialogue or narration in one of six conversational voices.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
        voices: [...CSM_VOICES],
    },
    "hexgrad/kokoro-82m": {
        aliases: ["kokoro-82m", "kokoro-tts", "hexgrad-kokoro-82m", "kokoro"],
        provider: "deepinfra",
        publisher: "Hexgrad",
        category: "audio",
        addedDate: new Date("2026-07-31").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // DeepInfra bills hexgrad/Kokoro-82M at $0.99 per 1M input characters.
            completionAudioTokens: 0.99 / 1_000_000,
        },
        billsUnicodeCharacters: true,
        title: "Kokoro 82M",
        description:
            "Read text aloud with a choice of 54 voices across eight languages.",
        inputModalities: ["text"],
        outputModalities: ["audio"],
        voices: [...KOKORO_VOICES],
    },
} satisfies Record<string, ModelDefinition>;

export const AUDIO_SERVICES = mergeFallbacks(
    AUDIO_BASE_SERVICES,
    AUDIO_FALLBACKS,
);
export type AudioModelName = keyof typeof AUDIO_SERVICES;

export function resolveElevenLabsVoiceId(voice: string): string {
    return VOICE_MAPPING[voice] ?? voice;
}
