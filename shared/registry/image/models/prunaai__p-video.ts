import { defineCostVariants, matchResolution } from "../../cost-variants";
import type { ModelDefinition } from "../../registry";

export const id = "prunaai/p-video";

export default {
        aliases: [
            "pruna-video",
            "p-video-720p",
            "p-video-1080p",
            "pruna-video-1080p",
            "p-video",
        ],
        provider: "deepinfra",
        publisher: "Pruna",
        category: "video",
        addedDate: new Date("2026-03-14").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            completionVideoSeconds: 0.02, // 720p per second
        },
        ...defineCostVariants(
            {
                "1080p": {
                    completionVideoSeconds: 0.04,
                },
            },
            matchResolution("1080p"),
            {
                "1080p": {
                    label: "1080p",
                    description:
                        "Applies when the requested video resolution is 1080p.",
                },
            },
            "720p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "720p",
                        "1080p": "1080p",
                    },
                },
            ],
        ),
        resolutions: ["720p", "1080p"],
        title: "P-Video",
        description:
            "Turn a description or opening image into a short 720p or 1080p video.",
        inputModalities: ["text", "image"],
        outputModalities: ["video"],
        videoCapabilities: ["start_frame"],
        minDuration: 1,
        maxDuration: 10,
        defaultDuration: 5,
    } satisfies ModelDefinition;
