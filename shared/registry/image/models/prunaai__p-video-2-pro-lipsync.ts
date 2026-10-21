import type { ModelDefinition } from "../../registry";

export const id = "prunaai/p-video-2-pro-lipsync";

export default {
        aliases: [],
        provider: "replicate",
        publisher: "Pruna",
        category: "video",
        addedDate: new Date("2026-12-04").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: { completionVideoSeconds: 0.025 },
        aspectRatios: [],
        resolutions: ["source"],
        title: "P-Video-2-Pro-Lipsync",
        description:
            "Dub an existing talking video with supplied speech while preserving the original framing and background.",
        inputModalities: ["video", "audio"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "reference_videos",
            "reference_audios",
            "audio_output",
        ],
        maxReferenceVideos: 1,
        maxReferenceAudios: 1,
        audioInputConstraints: { requires_reference_visual: true },
        minDuration: 1,
        maxDuration: 60,
        defaultDuration: 5, // Estimate only. The shorter input sets the output length.
        billedSecondsFollowReference: true,
    } satisfies ModelDefinition;
