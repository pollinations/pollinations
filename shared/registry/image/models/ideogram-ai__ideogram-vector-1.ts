import type { ModelDefinition } from "../../registry";

export const id = "ideogram-ai/ideogram-vector-1";

export default {
        aliases: [],
        provider: "fal",
        publisher: "Ideogram",
        category: "image",
        addedDate: Date.parse("2026-11-19"),
        priceMultiplier: 1,
        paidOnly: true,
        cost: { completionImageTokens: 0.01 }, // fal reports integer cents as billable units.
        outputFormats: {
            svg: { mode: "native", input_modalities: ["text", "image"] },
        },
        title: "Ideogram Vector 1",
        description:
            "Create editable SVG artwork from a prompt and up to five reference images.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 5,
    } satisfies ModelDefinition;
