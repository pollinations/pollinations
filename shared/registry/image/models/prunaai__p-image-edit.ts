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
            "Quickly edit a photo by describing what to change, such as a color or background.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 5, // Pollinations route cap.
    } satisfies ModelDefinition;
