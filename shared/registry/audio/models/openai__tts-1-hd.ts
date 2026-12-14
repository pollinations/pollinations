import type { ModelDefinition } from "../../registry";

export const id = "openai/tts-1-hd";

export default {
    aliases: ["tts-1-hd"],
    provider: "azure",
    publisher: "OpenAI",
    category: "audio",
    addedDate: new Date("2026-09-29").getTime(),
    paidOnly: false,
    priceMultiplier: 1,
    cost: { completionAudioTokens: 36.3 / 1_000_000 },
    title: "TTS-1 HD",
    description: "Generate high-quality narration in one of six voices.",
    inputModalities: ["text"],
    outputModalities: ["audio"],
    voices: ["alloy", "echo", "fable", "onyx", "nova", "shimmer"],
    supportedEndpoints: ["/audio/{text}", "/v1/audio/speech"],
} satisfies ModelDefinition;
