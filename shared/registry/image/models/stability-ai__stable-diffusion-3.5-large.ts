import type { ModelDefinition } from "../../registry";

export const id = "stability-ai/stable-diffusion-3.5-large";

export default {
        aliases: ["sd3.5-large"],
        provider: "aws",
        publisher: "Stability AI",
        category: "image",
        addedDate: new Date("2026-11-19").getTime(),
        paidOnly: true,
        priceMultiplier: 1,
        cost: { completionImageTokens: 0.08 },
        title: "Stable Diffusion 3.5 Large",
        description:
            "Create an image from a description, or give an existing picture a new style.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 1,
    } satisfies ModelDefinition;
