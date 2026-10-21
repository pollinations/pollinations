import { perMillion } from "../../price-helpers";
import { GPT_IMAGE_26_BILLING, GPT_IMAGE_26_GIF } from "../constants.ts";
import type { ModelDefinition } from "../../registry";

export const id = "openai/gpt-image-2.6-sunburst";

export default {
        aliases: [],
        provider: "openai",
        publisher: "OpenAI",
        category: "image",
        addedDate: new Date("2026-11-05").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // https://developers.openai.com/api/docs/models/gpt-image-2.6-sunburst
            promptTextTokens: perMillion(5),
            promptCachedTokens: perMillion(1.25),
            promptImageTokens: perMillion(8),
            completionImageTokens: perMillion(30),
        },
        billing: GPT_IMAGE_26_BILLING,
        outputFormats: {
            jpeg: { mode: "default", input_modalities: ["text", "image"] },
            gif: GPT_IMAGE_26_GIF,
        },
        title: "GPT Image 2.6 Sunburst",
        description:
            "Arrange a detailed scene and refine individual elements while preserving details from your references.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 16,
        supportsTransparency: true,
    } satisfies ModelDefinition;
