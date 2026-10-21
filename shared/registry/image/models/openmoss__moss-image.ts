import type { ModelDefinition } from "../../registry";

export const id = "openmoss/moss-image";

export default {
        aliases: [],
        provider: "vast",
        publisher: "OpenMOSS",
        category: "image",
        addedDate: new Date("2026-12-10").getTime(),
        priceMultiplier: 1,
        paidOnly: false,
        perUserRpm: 60,
        cost: {
            completionImageTokens: 0.004, // per image
        },
        title: "MOSS Image",
        description:
            "Generate detailed native-resolution images with strong text rendering from a text prompt.",
        inputModalities: ["text"],
        outputModalities: ["image"],
    } satisfies ModelDefinition;
