import { defineCostVariants, matchResolution } from "../../cost-variants";
import type { ModelDefinition } from "../../registry";

export const id = "heygen/heygen-video-1";

export default {
        aliases: [],
        provider: "fal",
        publisher: "HeyGen",
        category: "video",
        addedDate: new Date("2026-09-30").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // fal heygen/heygen-video: $0.01/s at 480p and 768p until 2026-10-31,
        // then $0.02/s (2026-10-24). Charges use fal's reported units at its
        // live endpoint price, and fal doesn't charge the first frame.
        cost: {
            promptImageTokens: 0,
            completionVideoSeconds: 0.01, // per sec at 480p
        },
        ...defineCostVariants(
            {
                "768p": { completionVideoSeconds: 0.01 },
            },
            matchResolution("768p"),
            {
                "768p": {
                    label: "768p",
                    description:
                        "Applies when the requested video resolution is 768p.",
                },
            },
            "480p",
            [
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "480p",
                        "768p": "768p",
                    },
                },
            ],
        ),
        resolutions: ["480p", "768p"],
        title: "HeyGen Video 1",
        description:
            "Create a video from text or an opening image, complete with dialogue, background sounds, and effects.",
        inputModalities: ["text", "image"],
        outputModalities: ["video", "audio"],
        videoCapabilities: ["start_frame", "audio_output"],
        minDuration: 5,
        maxDuration: 15,
        defaultDuration: 5,
    } satisfies ModelDefinition;
