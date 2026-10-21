import { defineCostVariants, matchResolution } from "../../cost-variants";
import { LTX_ASPECT_RATIOS } from "../constants.ts";
import type { ModelDefinition } from "../../registry";

export const id = "lightricks/ltx-2.5-pro";

export default {
        aliases: [],
        provider: "fal",
        publisher: "Lightricks",
        category: "video",
        addedDate: new Date("2026-11-13").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: { completionVideoSeconds: 0.12 },
        ...defineCostVariants(
            { "1080p": { completionVideoSeconds: 0.17 } },
            matchResolution("1080p"),
            { "1080p": { label: "1080p", description: "Output at 1080p." } },
            "720p",
            [
                {
                    key: "resolution",
                    label: "Resolution",
                    values: { "": "720p", "1080p": "1080p" },
                },
            ],
        ),
        resolutions: ["720p", "1080p"],
        aspectRatios: LTX_ASPECT_RATIOS,
        title: "LTX 2.5 Pro",
        description:
            "High-fidelity video at 720p or 1080p with synchronized audio and optional start and end frames",
        inputModalities: ["text", "image"],
        outputModalities: ["video", "audio"],
        videoCapabilities: ["start_frame", "end_frame", "audio_output"],
        minDuration: 6,
        maxDuration: 10,
        defaultDuration: 6,
        allowedDurations: [6, 8, 10],
    } satisfies ModelDefinition;
