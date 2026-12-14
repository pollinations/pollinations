import type { ModelDefinition } from "../../registry";

export const id = "stability-ai/triposr";

export default {
    aliases: [],
    publisher: "Stability AI",
    provider: "inferenceport",
    category: "3d",
    addedDate: new Date("2026-12-10").getTime(),
    priceMultiplier: 1,
    paidOnly: true,
    flatRate: true,
    cost: {
        // InferencePort /v1/models list price (2026-11-01): $0.07 per
        // completed generation.
        completionImageTokens: 0.07,
    },
    title: "TripoSR",
    description: "Reconstruct a GLB mesh with vertex colors from one image.",
    inputModalities: ["image"],
    outputModalities: ["3d"],
    maxReferenceImages: 1,
} satisfies ModelDefinition;
