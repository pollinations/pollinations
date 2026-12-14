import type { ModelDefinition } from "../../registry";

export const id = "tripo3d/p2";

export default {
    aliases: [],
    provider: "fal",
    publisher: "Tripo",
    category: "3d",
    addedDate: new Date("2026-09-26").getTime(),
    priceMultiplier: 1,
    paidOnly: true,
    alpha: true,
    flatRate: true,
    cost: { completionImageTokens: 1.1 },
    title: "Tripo P2",
    description:
        "Describe an object to create a 3D mesh with materials that catch and reflect light.",
    inputModalities: ["text"],
    outputModalities: ["3d"],
} satisfies ModelDefinition;
