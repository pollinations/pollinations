import { defineCostVariants, matchResolution } from "../../cost-variants";
import type { ModelDefinition } from "../../registry";

export const id = "prunaai/p-video-2-pro-replace";

export default {
        aliases: [],
        provider: "replicate",
        publisher: "Pruna",
        category: "video",
        addedDate: new Date("2026-12-04").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: { completionVideoSeconds: 0.1 },
        ...defineCostVariants(
            {
                "480p": { completionVideoSeconds: 0.05 },
                "1080p": { completionVideoSeconds: 0.12 },
                "2k": { completionVideoSeconds: 0.14 },
                "4k": { completionVideoSeconds: 0.18 },
            },
            matchResolution("480p", "1080p", "2k", "4k"),
            {
                "480p": { label: "480p", description: "480p output." },
                "1080p": { label: "1080p", description: "1080p output." },
                "2k": { label: "2K", description: "2K output." },
                "4k": { label: "4K", description: "4K output." },
            },
            "768p",
            [
                {
                    key: "resolution",
                    label: "Resolution",
                    values: {
                        "": "768p",
                        "480p": "480p",
                        "1080p": "1080p",
                        "2k": "2K",
                        "4k": "4K",
                    },
                },
            ],
        ),
        aspectRatios: [],
        resolutions: ["768p", "480p", "1080p", "2k", "4k"],
        title: "P-Video-2-Pro-Replace",
        description:
            "Use reference photos to replace up to two people in a clip of 10 seconds or less while preserving the scene, motion, and soundtrack.",
        inputModalities: ["text", "image", "video"],
        outputModalities: ["video"],
        videoCapabilities: [
            "reference_images",
            "reference_videos",
            "audio_output",
        ],
        maxReferenceImages: 2,
        maxReferenceVideos: 1,
        minDuration: 1,
        defaultDuration: 5, // Estimate only. The source sets the output length.
        maxDuration: 10,
        billedSecondsFollowReference: true,
    } satisfies ModelDefinition;
