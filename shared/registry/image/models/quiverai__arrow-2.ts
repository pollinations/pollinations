import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";

export const id = "quiverai/arrow-2";

export default {
        aliases: [],
        provider: "quiverai",
        publisher: "QuiverAI",
        category: "image",
        addedDate: Date.parse("2026-11-19"),
        priceMultiplier: 1,
        paidOnly: true,
        cost: {
            promptTextTokens: perMillion(4),
            completionTextTokens: perMillion(20),
        },
        outputFormats: {
            svg: { mode: "native", input_modalities: ["text", "image"] },
        },
        title: "Arrow 2",
        description:
            "Generate editable SVG illustrations, icons, and diagrams from text and reference images.",
        inputModalities: ["text", "image"],
        outputModalities: ["image"],
        maxReferenceImages: 14,
    } satisfies ModelDefinition;
