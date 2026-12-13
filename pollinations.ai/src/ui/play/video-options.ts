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

export function videoReferenceCountError(
    id: string,
    referenceCounts: readonly number[],
): string | null {
    const max = playgroundModelOverride(id)?.maxVideoReferences;
    if (max === undefined) return null;
    const count = referenceCounts.reduce((total, value) => total + value, 0);
    return count > max
        ? `Use at most ${max} reference images, videos and audio clips in total.`
        : null;
}
