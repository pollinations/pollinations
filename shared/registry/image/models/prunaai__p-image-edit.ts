import type { ModelDefinition } from "../../registry";

export const id = "prunaai/p-image-edit";

export default {
    aliases: ["pruna-edit", "pruna-image-edit", "p-image-edit"],
    provider: "deepinfra",
    publisher: "Pruna",
    category: "image",
    addedDate: new Date("2026-03-14").getTime(),
    priceMultiplier: 1,
    paidOnly: true,
    cost: {
        completionImageTokens: 0.01, // per image
    },
    title: "P-Image-Edit",
    description:
        "Provide at least one source image and describe what to change, such as the background or colors.",
    inputModalities: ["text", "image"],
    outputModalities: ["image"],
    maxReferenceImages: 5, // Pollinations route cap.
} satisfies ModelDefinition;
