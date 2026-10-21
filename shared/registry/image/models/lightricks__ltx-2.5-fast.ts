import { defineCostVariants, matchResolution } from "../../cost-variants";
import { LTX_ASPECT_RATIOS } from "../constants.ts";
import type { ModelDefinition } from "../../registry";

export const id = "lightricks/ltx-2.5-fast";

export default {
        aliases: [],
        provider: "replicate",
        publisher: "Lightricks",
        category: "video",
        addedDate: new Date("2026-11-13").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: { completionVideoSeconds: 0.03 },
        ...defineCostVariants(
            {
                "1080p": { completionVideoSeconds: 0.06 },
                "2k": { completionVideoSeconds: 0.12 },
                "4k": { completionVideoSeconds: 0.24 },
            },
            matchResolution("1080p", "2k", "4k"),
            {
                "1080p": { label: "1080p", description: "Output at 1080p." },
                "2k": { label: "2k", description: "Output at 2k." },
                "4k": { label: "4k", description: "Output at 4k." },
            },
            "720p",
            [
                {
                    key: "resolution",
                    label: "Resolution",
                    values: {
                        "": "720p",
                        "1080p": "1080p",
                        "2k": "2k",
                        "4k": "4k",
                    },
                },
            ],
        ),
        resolutions: ["720p", "1080p", "2k", "4k"],
        aspectRatios: LTX_ASPECT_RATIOS,
        title: "LTX 2.5 Fast",
        description:
            "Fast video up to 4K with synchronized audio and optional start and end frames",
        inputModalities: ["text", "image"],
        outputModalities: ["video", "audio"],
        videoCapabilities: ["start_frame", "end_frame", "audio_output"],
        minDuration: 6,
        maxDuration: 20,
        defaultDuration: 6,
        allowedDurations: [6, 8, 10, 12, 14, 16, 18, 20],
    } satisfies ModelDefinition;
