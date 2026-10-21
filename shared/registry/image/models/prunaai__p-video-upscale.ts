import { defineCostVariants, matchResolution } from "../../cost-variants";
import type { ModelDefinition } from "../../registry";

export const id = "prunaai/p-video-upscale";

export default {
        aliases: [],
        provider: "replicate",
        publisher: "Pruna",
        category: "video",
        addedDate: new Date("2026-12-04").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: { completionVideoSeconds: 0.007 },
        ...defineCostVariants(
            {
                "720p": { completionVideoSeconds: 0.0035 },
                "2k": { completionVideoSeconds: 0.014 },
                "4k": { completionVideoSeconds: 0.028 },
            },
            matchResolution("720p", "2k", "4k"),
            {
                "720p": { label: "720p", description: "Billed at 720p." },
                "2k": { label: "2K", description: "Billed at 2K." },
                "4k": { label: "4K", description: "Billed at 4K." },
            },
            "1080p",
            [
                {
                    key: "resolution",
                    label: "Returned resolution",
                    values: {
                        "": "1080p",
                        "720p": "720p",
                        "2k": "2K",
                        "4k": "4K",
                    },
                },
            ],
        ),
        aspectRatios: [],
        resolutions: ["1080p", "720p", "2k", "4k"],
        title: "P-Video Upscale Turbo",
        description:
            "Upscale a clip to 4K, preserve its aspect ratio and audio, and optionally interpolate to 60 fps.",
        inputModalities: ["video"],
        outputModalities: ["video", "audio"],
        videoCapabilities: ["reference_videos", "audio_output"],
        maxReferenceVideos: 1,
        minDuration: 1,
        maxDuration: 100,
        defaultDuration: 5, // Estimate only. The source sets the output length.
        billedSecondsFollowReference: true,
    } satisfies ModelDefinition;
