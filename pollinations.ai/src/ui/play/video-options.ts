import { playgroundModelOverride } from "../../data/playground-model-overrides";

const videoDefaultRatios = ["", "16:9", "9:16"];

export function videoOptions(id: string, capabilities: readonly string[]) {
    const rules = playgroundModelOverride(id);
    const ratios = rules?.ratios ?? videoDefaultRatios;
    const soundToggle = rules?.soundToggleDefault;
    return {
        ratios,
        defaultRatio: rules?.defaultRatio ?? ratios[0] ?? "",
        sound: !capabilities.includes("audio_output")
            ? "off"
            : soundToggle === undefined
              ? "on"
              : "optional",
        defaultSound: soundToggle ?? true,
        exclusiveReferences: rules?.exclusiveReferences ?? false,
    } as const;
}

/** Only frames that have a visible slot may be included in the video request. */
export function videoKeyframesForRequest<T>(
    frames: T[],
    supportsStartFrame: boolean,
    supportsEndFrame: boolean,
): T[] {
    return supportsStartFrame ? frames.slice(0, supportsEndFrame ? 2 : 1) : [];
}
