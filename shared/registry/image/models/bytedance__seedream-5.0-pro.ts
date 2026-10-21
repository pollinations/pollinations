import type { ModelDefinition } from "../../registry";

export const id = "bytedance/seedream-5.0-pro";

export default {
        aliases: ["seedream-5-pro", "seedream-pro-5", "seedream5-pro"],
        provider: "vercel",
        publisher: "ByteDance",
        category: "image",
        addedDate: new Date("2026-07-10").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            completionImageTokens: 0.035, // per 2K image; settle from gateway receipt
        },
        title: "Seedream 5.0 Pro",
        description:
            "Combine details from up to ten reference pictures to create or edit a 2K image.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 10,
    } satisfies ModelDefinition;
