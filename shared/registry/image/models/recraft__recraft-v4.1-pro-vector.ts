import { RECRAFT_FAL_ASPECT_RATIOS } from "../constants.ts";
import type { ModelDefinition } from "../../registry";

export const id = "recraft/recraft-v4.1-pro-vector";

export default {
        aliases: ["recraft-v4.1-pro-vector"],
        provider: "fal",
        publisher: "Recraft",
        category: "image",
        addedDate: Date.parse("2026-11-20"),
        priceMultiplier: 1,
        paidOnly: true,
        // Native, editable SVG; fal bills $0.30 per output vector.
        cost: { completionImageTokens: 0.3 },
        outputFormats: { svg: { mode: "native", input_modalities: ["text"] } },
        aspectRatios: RECRAFT_FAL_ASPECT_RATIOS,
        title: "Recraft V4.1 Pro Vector",
        description:
            "Create detailed, high-resolution, editable SVG illustrations from a text prompt.",
        inputModalities: ["text"],
        outputModalities: ["image"],
        maxReferenceImages: 0,
    } satisfies ModelDefinition;
