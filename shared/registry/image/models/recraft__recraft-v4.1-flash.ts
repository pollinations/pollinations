import { RECRAFT_FAL_ASPECT_RATIOS } from "../constants.ts";
import type { ModelDefinition } from "../../registry";

export const id = "recraft/recraft-v4.1-flash";

export default {
        aliases: [],
        provider: "fal",
        publisher: "Recraft",
        category: "image",
        addedDate: new Date("2026-09-23").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            // fal recraft/v4.1/flash/text-to-image: $0.007 per image, one
            // billable unit per image (probe, 2026-10-24).
            completionImageTokens: 0.007,
        },
        aspectRatios: RECRAFT_FAL_ASPECT_RATIOS,
        title: "Recraft V4.1 Flash",
        description:
            "Turn a written brief into a quick illustration for a design draft.",
        inputModalities: ["text"],
        outputModalities: ["image"],
    } satisfies ModelDefinition;
