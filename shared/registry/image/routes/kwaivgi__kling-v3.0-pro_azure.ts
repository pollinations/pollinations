import type { FallbackDefinition } from "../../merge-fallbacks";

export const id = "kwaivgi/kling-v3.0-pro:azure";
export const parent = "kwaivgi/kling-v3.0-pro";
export const order = 0;

export default {
            provider: "azure",
            cost: {
                completionVideoSeconds: 0.1232,
                completionAudioSeconds: 0.0616,
            },
        } satisfies FallbackDefinition;
