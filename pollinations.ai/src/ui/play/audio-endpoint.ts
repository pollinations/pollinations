export const audioTaskGroups = {
    "speech-generation": "Speech",
    transcription: "Transcribe",
    "music-and-sound-effects": "Music",
    "voice-changer": "Tools",
    "voice-isolator": "Tools",
    "stem-separation": "Tools",
} as const;

type AudioTaskId = keyof typeof audioTaskGroups;
export const audioTaskIds = Object.keys(audioTaskGroups) as AudioTaskId[];

// Prefer specialist routes, then OpenAI-compatible speech, then the simplified route.
const audioRoutes = [
    ["/v1/audio/transcriptions", "transcription"],
    ["/alpha/audio/stem-separation", "stem-separation"],
    ["/v1/audio/voice-changer", "voice-changer"],
    ["/v1/audio/voice-isolator", "voice-isolator"],
    ["/v1/audio/speech", "speech-generation"],
    ["/audio/{text}", "speech-generation"],
] as const satisfies readonly (readonly [string, AudioTaskId])[];

export function audioRoute(model: { supportedEndpoints: readonly string[] }) {
    return audioRoutes.find(([endpoint]) =>
        model.supportedEndpoints.includes(endpoint),
    );
}

export function audioEndpoint(model: {
    supportedEndpoints: readonly string[];
}) {
    return audioRoute(model)?.[0];
}

// Gen reads these uploads itself and takes files up to 50 MB.
const directUploadEndpoints: readonly string[] = [
    "/v1/audio/transcriptions",
    "/alpha/audio/stem-separation",
    "/v1/audio/voice-changer",
    "/v1/audio/voice-isolator",
];

export function directUploadLimitMiB(endpoint: string | undefined) {
    return endpoint && directUploadEndpoints.includes(endpoint)
        ? 50
        : undefined;
}
