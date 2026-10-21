import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";

export const id = "openai/gpt-image-1-mini";

export default {
        aliases: ["gpt-image", "gpt-image-1-mini", "gptimage"],
        provider: "azure",
        publisher: "OpenAI",
        category: "image",
        addedDate: new Date("2025-10-10").getTime(),
        // Provider retires this route on 2027-04-07.
        priceMultiplier: 1,
        // Quest overflow spills onto the cash OpenAI fallback.
        paidOnly: true,
        cost: {
            promptTextTokens: perMillion(2.0), // per 1M tokens
            promptCachedTokens: perMillion(0.2), // per 1M tokens
            promptImageTokens: perMillion(2.5), // per 1M tokens
            completionImageTokens: perMillion(8), // per 1M tokens
        },
        title: "GPT Image 1 Mini",
        description:
            "Draft images or try everyday edits, such as changing the background of a picture.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 16, // GPT Image edit endpoint accepts up to 16 input images.
        supportsTransparency: true,
    } satisfies ModelDefinition;
