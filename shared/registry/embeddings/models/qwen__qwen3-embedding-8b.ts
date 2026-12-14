import { perMillion } from "../../price-helpers";
import type { ModelDefinition } from "../../registry";

export const id = "qwen/qwen3-embedding-8b";

export default {
    aliases: ["qwen3-embedding", "qwen3-embedding-8b"],
    provider: "deepinfra",
    publisher: "Qwen",
    category: "embedding",
    addedDate: new Date("2026-05-26").getTime(),
    priceMultiplier: 1,
    paidOnly: true,
    cost: {
        promptTextTokens: perMillion(0.01),
    },
    title: "Qwen3 Embedding 8B",
    description:
        "Search long documents across languages using text embeddings of up to 4,096 dimensions.",
    inputModalities: ["text"],
    outputModalities: ["embedding"],
    // Verified on the live DeepInfra route; its catalog still lists 32K.
    contextLength: 40960,
} satisfies ModelDefinition;
