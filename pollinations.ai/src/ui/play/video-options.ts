import { playgroundModelOverride } from "../../data/playground-model-overrides";

const videoDefaultRatios = ["", "16:9", "9:16"];

export function videoOptions(
    id: string,
    capabilities: readonly string[],
    aspectRatios?: readonly string[],
) {
    const rules = playgroundModelOverride(id);
    // Auto omits the parameter. Source-controlled and fixed ratios need no choice.
    const ratios =
        aspectRatios === undefined
            ? (rules?.ratios ?? videoDefaultRatios)
            : aspectRatios.length > 1
              ? ["", ...aspectRatios]
              : aspectRatios;
    const preferred = rules?.defaultRatio;
    const soundToggle = rules?.soundToggleDefault;
    return {
        ratios,
        defaultRatio:
            preferred && ratios.includes(preferred)
                ? preferred
                : (ratios[0] ?? ""),
        sound: !capabilities.includes("audio_output")
            ? "off"
            : soundToggle === undefined
              ? "on"
              : "optional",
        defaultSound: soundToggle ?? true,
        exclusiveReferences: rules?.exclusiveReferences ?? false,
    } as const;
}
