import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";

export const id = "google/gemini-nano-banana-2.1";

export default {
        aliases: [],
        provider: "google",
        publisher: "Google",
        category: "image",
        addedDate: new Date("2026-10-06").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: {
            // Vertex global standard pricing; cached input includes images.
            promptTextTokens: perMillion(1.5),
            promptImageTokens: perMillion(1.5),
            promptCachedTokens: perMillion(0.15),
            completionTextTokens: perMillion(7.5),
            completionImageTokens: perMillion(30),
        },
        title: "Nano Banana 2.1",
        description:
            "Create or edit an image up to 2K using a description and reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 14, // Gemini Nano Banana 2.1 provider limit.
    } satisfies ModelDefinition;
