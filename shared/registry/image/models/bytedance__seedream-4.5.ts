import type { ModelDefinition } from "../../registry";

export const id = "bytedance/seedream-4.5";

export default {
        aliases: ["seedream-pro"],
        provider: "openrouter",
        publisher: "ByteDance",
        category: "image",
        addedDate: new Date("2025-12-04").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            completionImageTokens: 0.04 * 1.055, // per image
        },
        aspectRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "21:9", "adaptive"],
        title: "Seedream 4.5",
        description:
            "Create lifelike scenes and portraits with up to fourteen reference pictures to guide the details.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 14, // Pollinations route cap from OpenRouter schema.
    } satisfies ModelDefinition;
