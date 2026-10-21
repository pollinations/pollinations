import { defineCostVariants, matchResolution } from "../../cost-variants";
import type { ModelDefinition } from "../../registry";

export const id = "alibaba/happywan";

export default {
        aliases: [],
        provider: "replicate",
        publisher: "Alibaba",
        category: "video",
        addedDate: new Date("2026-12-08").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // Replicate reports billed seconds at the output resolution, including
        // reference video. Audio is included.
        cost: {
            completionVideoSeconds: 0.05, // per sec at 480p
        },
        ...defineCostVariants(
            {
                "720p": {
                    completionVideoSeconds: 0.1,
                },
                "1080p": {
                    completionVideoSeconds: 0.2,
                },
            },
            matchResolution("720p", "1080p"),
            {
                "720p": {
                    label: "720p",
                    description:
                        "Applies when the requested video resolution is 720p.",
                },
                "1080p": {
                    label: "1080p",
                    description:
                        "Applies when the requested video resolution is 1080p.",
                },
            },
            "480p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "480p",
                        "720p": "720p",
                        "1080p": "1080p",
                    },
                },
            ],
        ),
        resolutions: ["480p", "720p", "1080p"],
        title: "HappyWan",
        description:
            "Make sound-synced clips up to 15 seconds from text, frames, or references.",
        inputModalities: ["text", "image", "video", "audio"],
        outputModalities: ["video", "audio"],
        videoCapabilities: [
            "start_frame",
            "end_frame",
            "audio_output",
            "reference_images",
            "reference_videos",
            "reference_audios",
        ],
        frameConflicts: "all",
        minDuration: 2,
        maxDuration: 15,
        defaultDuration: 5,
    } satisfies ModelDefinition;
