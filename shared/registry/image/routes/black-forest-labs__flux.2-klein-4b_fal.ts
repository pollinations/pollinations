import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "black-forest-labs/flux.2-klein-4b:fal";
export const parent = "black-forest-labs/flux.2-klein-4b";
export const order = 0;

export default {
            provider: "fal",
            addedDate: new Date("2026-12-05").getTime(),
            // fal bills $0.005/MP (edit $0.01/MP); larger and edited images
            // cost more than the caller's $0.005 and are absorbed.
            maxReferenceImages: 4,
        } satisfies FallbackDefinition;
