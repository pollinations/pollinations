import type { PreviewFormats } from "../ui/play/image-output";
import inventory from "./playground-model-overrides.json";

type PlaygroundModelOverride = {
    reason: string;
    source: string;
    supports4K?: boolean;
    imageFormats?: PreviewFormats;
    decisionQuestionTypes?: string[];
    audioTask?: string;
    audioGroup?: string;
    defaultRatio?: string;
    soundToggleDefault?: boolean;
};

const overrides = new Map<string, PlaygroundModelOverride>(
    Object.entries(inventory),
);

export function playgroundModelOverride(id: string) {
    return overrides.get(id);
}
