import type { ModelDefinition } from "../../registry";

export const id = "ideogram-ai/ideogram-v4-turbo";

export default {
        aliases: ["ideogram-v4-turbo"],
        provider: "replicate",
        publisher: "Ideogram",
        category: "image",
        addedDate: new Date("2026-06-15").getTime(),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            completionImageTokens: 0.03, // flat per image — ideogram-ai/ideogram-v4-turbo
        },
        title: "Ideogram 4.0 Turbo",
        description:
            "Quickly turn a headline or slogan into an image with crisp lettering.",
        inputModalities: ["text"],
        outputModalities: ["image"],
    } satisfies ModelDefinition;
