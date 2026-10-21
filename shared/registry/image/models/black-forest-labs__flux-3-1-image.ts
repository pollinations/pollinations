import { defineCostVariants, matchResolution } from "../../cost-variants";
import { flux31OpenRouterCost } from "../constants.ts";
import type { ModelDefinition } from "../../registry";

export const id = "black-forest-labs/flux-3-1-image";

export default {
        aliases: [],
        provider: "openrouter",
        publisher: "Black Forest Labs",
        category: "image",
        addedDate: new Date("2026-12-03").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: flux31OpenRouterCost(0.015),
        ...defineCostVariants(
            {
                "2k": flux31OpenRouterCost(0.04),
                "4k": flux31OpenRouterCost(0.11),
            },
            matchResolution("2k", "4k"),
            {
                "2k": {
                    label: "2K",
                    description:
                        "Applies when the requested image resolution is 2K.",
                },
                "4k": {
                    label: "4K",
                    description:
                        "Applies when the requested image resolution is 4K.",
                },
            },
            "1K",
            [
                {
                    key: "resolution",
                    label: "Resolution",
                    values: {
                        "": "1K",
                        "2k": "2K",
                        "4k": "4K",
                    },
                },
            ],
        ),
        resolutions: ["1k", "2k", "4k"],
        title: "FLUX.3.1 Image",
        description:
            "Create or edit a 1K, 2K, or 4K image using up to ten reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 10,
    } satisfies ModelDefinition;
