import type { ModelDefinition } from "../../registry";

export const id = "bytedance/seedream-5.0-lite";

export default {
        aliases: ["seedream5"],
        provider: "replicate",
        publisher: "ByteDance",
        category: "image",
        addedDate: new Date("2026-02-27").getTime(),
        priceMultiplier: 1,
        perUserRpm: 60,
        paidOnly: true,
        cost: {
            completionImageTokens: 0.035, // per image
        },
        title: "Seedream 5.0 Lite",
        description:
            "Create or edit 2K and 3K images with built-in visual reasoning for detailed instructions and reference pictures.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 14, // Pollinations route cap from Replicate schema.
    } satisfies ModelDefinition;
