import { defineCostVariants, matchResolution } from "../../cost-variants";
import { MINIMAX_H3_MAX_ASPECT_RATIOS } from "../constants.ts";
import type { ModelDefinition } from "../../registry";

export const id = "minimax/minimax-h3-max";

export default {
        aliases: [],
        provider: "fal",
        publisher: "MiniMax",
        category: "video",
        addedDate: new Date("2026-09-24").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // fal reports resolution-weighted units including reference-media charges.
        // Keep output duration separate; charge the current endpoint price below.
        cost: { completionVideoSeconds: 0 },
        // Retain resolution selection for the catalog and analytics. All
        // resolutions are billed by provider units, not output duration.
        ...defineCostVariants(
            {
                "768p": { completionVideoSeconds: 0 },
                "1080p": { completionVideoSeconds: 0 },
            },
            matchResolution("768p", "1080p"),
            {
                "768p": {
                    label: "768p",
                    description:
                        "768p video billed from provider-reported units.",
                },
                "1080p": {
                    label: "1080p",
                    description:
                        "1080p video billed from provider-reported units.",
                },
            },
            "480p",
            [
                {
                    key: "resolution",
                    label: "Resolution",
                    values: { "": "480p", "768p": "768p", "1080p": "1080p" },
                },
            ],
        ),
        billing: {
            adjustments: [
                {
                    id: "fal.minimax_h3_max.provider_units.v1",
                    description:
                        "Provider cost including resolution and reference media",
                    kind: "video",
                    unit: "provider unit",
                    unitCost: 1,
                    publicPricing: {
                        label: "Provider cost",
                        quantity: 1,
                        unit: "USD",
                    },
                    countUnits: (_output, input) =>
                        input?.providerBilling?.units ?? 0,
                    resolveUnitCost: (_output, _model, input) =>
                        input?.providerBilling?.unitCost ?? 0,
                },
            ],
        },
        resolutions: ["480p", "768p", "1080p"],
        aspectRatios: MINIMAX_H3_MAX_ASPECT_RATIOS,
        title: "MiniMax H3 Max",
        description:
            "Guide a video with images, clips, or audio references to create a scene with synchronized sound.",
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
        maxReferenceAudios: 3,
        // fal reference-to-video: 2-15 s per clip, 15 s total.
        audioInputConstraints: {
            min_seconds: 2,
            max_seconds: 15,
            max_total_seconds: 15,
        },
        minDuration: 5,
        maxDuration: 15,
        defaultDuration: 5,
        allowedDurations: [5, 10, 15],
    } satisfies ModelDefinition;
