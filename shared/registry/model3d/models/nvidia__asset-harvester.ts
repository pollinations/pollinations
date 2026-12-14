import type { ModelDefinition } from "../../registry";

export const id = "nvidia/asset-harvester";

export default {
    aliases: [],
    publisher: "NVIDIA",
    provider: "inferenceport",
    category: "3d",
    addedDate: new Date("2026-09-07").getTime(),
    priceMultiplier: 1,
    paidOnly: true,
    flatRate: true,
    cost: {
        // Account config and completed-job charge verified 2026-10-24.
        completionImageTokens: 0.07,
    },
    title: "Asset Harvester",
    description:
        "Turn one image into a 3D Gaussian splat, a scene made of soft, overlapping points.",
    inputModalities: ["image"],
    outputModalities: ["3d"],
    maxReferenceImages: 1,
} satisfies ModelDefinition;
