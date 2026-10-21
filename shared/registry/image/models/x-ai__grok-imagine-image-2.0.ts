import { defineCostVariants } from "../../cost-variants";
import type { ModelDefinition } from "../../registry";

export const id = "x-ai/grok-imagine-image-2.0";

export default {
        aliases: ["grok-imagine-image-2.0"],
        provider: "xai",
        publisher: "xAI",
        category: "image",
        addedDate: new Date("2026-08-14").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        // xAI direct API rates; a low 1K probe cost $0.04 (2026-10-24).
        cost: {
            promptImageTokens: 0.01,
            completionImageTokens: 0.06, // medium, 1K
        },
        ...defineCostVariants(
            {
                low_1k: {
                    promptImageTokens: 0.01,
                    completionImageTokens: 0.04,
                },
                low_2k: {
                    promptImageTokens: 0.01,
                    completionImageTokens: 0.06,
                },
                medium_2k: {
                    promptImageTokens: 0.01,
                    completionImageTokens: 0.08,
                },
            },
            ({ input }) => {
                if (input?.quality === "low") {
                    return input.resolution === "2k" ? "low_2k" : "low_1k";
                }
                return input?.resolution === "2k" ? "medium_2k" : undefined;
            },
            {
                low_1k: {
                    label: "Low · 1K",
                    description: "Applies to low-quality 1K requests.",
                },
                low_2k: {
                    label: "Low · 2K",
                    description: "Applies to low-quality 2K requests.",
                },
                medium_2k: {
                    label: "Medium · 2K",
                    description: "Applies to medium-quality 2K requests.",
                },
            },
            "Medium · 1K",
            [
                {
                    "key": "quality",
                    "label": "Quality",
                    "values": {
                        "": "Medium",
                        "low_1k": "Low",
                        "low_2k": "Low",
                        "medium_2k": "Medium",
                    },
                },
                {
                    "key": "resolution",
                    "label": "Resolution",
                    "values": {
                        "": "1K",
                        "low_1k": "1K",
                        "low_2k": "2K",
                        "medium_2k": "2K",
                    },
                },
            ],
        ),
        resolutions: ["1k", "2k"],
        title: "Grok Imagine Image 2.0",
        description:
            "Create or edit a detailed 1K or 2K image with up to three reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 3,
    } satisfies ModelDefinition;
