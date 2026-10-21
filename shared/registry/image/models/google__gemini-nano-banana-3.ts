import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";

export const id = "google/gemini-nano-banana-3";

export default {
        aliases: [],
        provider: "google",
        publisher: "Google",
        category: "image",
        addedDate: new Date("2026-12-08").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Gemini API standard SKUs, Cloud Billing service AEFD-7695-64FA.
            promptTextTokens: perMillion(1.5),
            promptImageTokens: perMillion(1.5),
            promptCachedTokens: perMillion(0.15),
            completionTextTokens: perMillion(7.5),
            completionImageTokens: perMillion(30),
        },
        title: "Nano Banana 3",
        description: "Generate and edit images at up to 4K resolution",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 14, // Gemini Nano Banana family provider limit.
    } satisfies ModelDefinition;
