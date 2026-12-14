import type { ModelInfo } from "@pollinations/sdk";
import inventory from "./playground-model-overrides.json";

type PlaygroundModelOverride = {
    reason: string;
    source: string;
    supports4K?: boolean;
    allQuestionTypes?: boolean;
    audioTask?: string;
    audioInputConstraints?: ModelInfo["audio_input_constraints"];
    defaultRatio?: string;
    soundToggleDefault?: boolean;
};

const overrides = new Map<string, PlaygroundModelOverride>(
    Object.entries(inventory),
);

export function playgroundModelOverride(id: string) {
    return overrides.get(id);
}

export function audioInputConstraints(
    id: string,
    catalog: ModelInfo["audio_input_constraints"],
) {
    return catalog ?? playgroundModelOverride(id)?.audioInputConstraints;
}
