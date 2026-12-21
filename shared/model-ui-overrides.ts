import inventory from "./model-ui-overrides.json";

type ModelUiOverride = {
    reason: string;
    source: string;
    supports4K?: boolean;
    decisionQuestionTypes?: string[];
    audioTask?: string;
    defaultRatio?: string;
    soundToggleDefault?: boolean;
};

const overrides = new Map<string, ModelUiOverride>(Object.entries(inventory));

export function modelUiOverride(id: string) {
    return overrides.get(id);
}
