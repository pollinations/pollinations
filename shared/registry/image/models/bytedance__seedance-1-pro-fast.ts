import { defineCostVariants, matchResolution } from "../../cost-variants";
import type { ModelDefinition } from "../../registry";

export const id = "bytedance/seedance-1-pro-fast";

export default {
        aliases: ["seedance-pro"],
        provider: "fal",
        publisher: "ByteDance",
        category: "video",
        addedDate: new Date("2025-12-04").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // fal bills $1 per 1M video tokens (2026-10-24); these are the 16:9
        // per-second equivalents. Charges use fal's reported units at its
        // live endpoint price, and fal doesn't charge input images.
        cost: {
            promptImageTokens: 0,
            completionVideoSeconds: 0.021021, // per sec at 720p
        },
        ...defineCostVariants(
            {
                "480p": {
                    completionVideoSeconds: 0.0099225,
                },
                "1080p": {
                    completionVideoSeconds: 0.0486,
                },
            },
            matchResolution("480p", "1080p"),
            {
                "480p": {
                    label: "480p",
                    description:
                        "Applies when the requested video resolution is 480p.",
                },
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
                        "480p": "480p",
                        "1080p": "1080p",
                    },
                },
            ],
        ),
        resolutions: ["720p", "480p", "1080p"],
        title: "Seedance 1.0 Pro Fast",
        description:
            "Animate a starting image or describe a short video up to 1080p.",
        inputModalities: ["text", "image"],
        outputModalities: ["video"],
        videoCapabilities: ["start_frame"],
        minDuration: 2,
        maxDuration: 10,
        defaultDuration: 5,
    } satisfies ModelDefinition;
