import type { ModelDefinition } from "../../registry";

export const id = "stability-ai/stable-image-core";

export default {
        aliases: ["stable-image-core"],
        provider: "aws",
        publisher: "Stability AI",
        category: "image",
        addedDate: new Date("2026-11-19").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: { completionImageTokens: 0.04 },
        title: "Stable Image Core",
        description:
            "Turn a description into an image of about two megapixels.",
        inputModalities: ["text"],
        outputModalities: ["image"],
        maxReferenceImages: 0,
    } satisfies ModelDefinition;
