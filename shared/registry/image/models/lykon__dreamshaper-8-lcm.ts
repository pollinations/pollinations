import type { ModelDefinition } from "../../registry";

export const id = "lykon/dreamshaper-8-lcm";

export default {
        // Classic API (image.pollinations.ai) only: it calls this model as
        // "sana". Reserved for its key's account so other callers cannot skip
        // the Classic per-IP free limit and fill the same GPU pool.
        aliases: ["sana", "dreamshaper"],
        hidden: true,
        // polli@pollinations.ai, which owns the Classic API's key
        ownerUserId: "LJVtOPiUl0C4uRku8kL8prpp95m8jLnt",
        provider: "vast",
        publisher: "Lykon",
        category: "image",
        addedDate: new Date("2026-07-30").getTime(),
        priceMultiplier: 1,
        paidOnly: false,
        perUserRpm: 300,
        cost: {
            completionImageTokens: 0.0001, // per image
        },
        title: "DreamShaper 8 LCM",
        description:
            "Sketch out a visual idea quickly before spending time on finer details.",
        inputModalities: ["text"],
        outputModalities: ["image"],
    } satisfies ModelDefinition;
