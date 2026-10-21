import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "black-forest-labs/flux.1-schnell:deepinfra";
export const parent = "black-forest-labs/flux.1-schnell";
export const order = 0;

export default {
            provider: "deepinfra",
            addedDate: new Date("2026-09-01").getTime(),
            // Per 1024² image; the handler records DeepInfra's reported
            // charge, which scales with image area.
            cost: { completionImageTokens: 0.0005 },
        } satisfies FallbackDefinition;
