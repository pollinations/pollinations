import inventory from "./playground-model-overrides.json";

type PlaygroundModelOverride = {
    reason: string;
    source: string;
    supports4K?: boolean;
    decisionQuestionTypes?: string[];
    audioTask?: string;
    voiceDescription?: boolean;
    defaultRatio?: string;
    soundToggleDefault?: boolean;
    hidden?: boolean;
};

const overrides = new Map<string, PlaygroundModelOverride>(
    Object.entries(inventory),
);

export function playgroundModelOverride(id: string) {
    return overrides.get(id);
}
