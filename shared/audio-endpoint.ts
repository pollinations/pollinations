import { modelUiOverride } from "./model-ui-overrides";
export const audioFilters = {
    speech: "Speech",
    transcribe: "Transcribe",
    music: "Music",
    tools: "Tools",
} as const;

const audioTaskGroups = {
    "speech-generation": audioFilters.speech,
    transcription: audioFilters.transcribe,
    "music-and-sound-effects": audioFilters.music,
    "voice-changer": audioFilters.tools,
    "voice-isolator": audioFilters.tools,
    "stem-separation": audioFilters.tools,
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

type AudioListing = { id: string; supportedEndpoints: readonly string[] };

export function audioTaskForModel(model: AudioListing) {
    const task = audioRoute(model)?.[1];
    // Music and effects share the speech endpoint. Specialist routes take priority.
    if (task === "speech-generation" && modelUiOverride(model.id)?.audioTask)
        return "music-and-sound-effects";
    return task;
}

export function audioGroupForModel(model: AudioListing) {
    const task = audioTaskForModel(model);
    if (!task) return undefined;
    if (
        task === "music-and-sound-effects" &&
        modelUiOverride(model.id)?.audioTask === "sound-effects"
    )
        return audioFilters.tools;
    return audioTaskGroups[task];
}

// Gen reads these uploads itself and takes files up to 50 MB.
const directUploadEndpoints: readonly string[] = [
    "/alpha/audio/stem-separation",
    "/v1/audio/voice-changer",
    "/v1/audio/voice-isolator",
];

export function directUploadLimitMiB(endpoint: string | undefined) {
    return endpoint && directUploadEndpoints.includes(endpoint)
        ? 50
        : undefined;
}
