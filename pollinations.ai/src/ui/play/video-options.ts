import type { ModelInfo } from "@pollinations/sdk";
import { playgroundModelOverride } from "../../data/playground-model-overrides";

export const REFERENCE_CAPABILITY = {
    image: "reference_images",
    video: "reference_videos",
    audio: "reference_audios",
} as const;

export function videoReferenceOptions(
    model?: Pick<
        ModelInfo,
        | "max_video_reference_images"
        | "max_reference_videos"
        | "max_reference_audios"
        | "frame_conflicts"
    >,
    audioLimit = model?.max_reference_audios,
) {
    const limits = {
        image: model?.max_video_reference_images,
        video: model?.max_reference_videos,
        audio: audioLimit,
    };
    return {
        limits,
        conflictsWithFrames: (media: keyof typeof limits) =>
            model?.frame_conflicts?.includes(REFERENCE_CAPABILITY[media]) ??
            false,
    };
}

// Suggestions for Play when a model has no catalog list. Auto is a UI choice.
const basic = ["16:9", "9:16", "1:1"];
const standard = [...basic, "4:3", "3:4"];
const ultrawide = [...standard, "21:9"];
export const videoRatioPresets: Record<string, readonly string[]> = {
    default: ["16:9", "9:16"],
    source: [],
    basic,
    standard,
    ultrawide,
    "ultrawide-and-tall": [...ultrawide, "9:21"],
};

export function videoOptions(
    id: string,
    capabilities: readonly string[],
    aspectRatios?: readonly string[],
) {
    const rules = playgroundModelOverride(id);
    const choices =
        aspectRatios ?? videoRatioPresets[rules?.ratioPreset ?? "default"];
    // Source-controlled and fixed ratios need no choice.
    const ratios = choices.length > 1 ? ["", ...choices] : choices;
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
    } as const;
}
