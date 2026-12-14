import type { ModelInfo } from "@pollinations/sdk";
import { mediaInputs } from "../../../../shared/registry/media-inputs";
import { playgroundModelOverride } from "../../data/playground-model-overrides";

export function videoReferenceOptions(
    model?: Pick<
        ModelInfo,
        | "max_reference_images"
        | "max_reference_videos"
        | "max_reference_audios"
        | "frame_conflicts"
    >,
    audioLimit = model?.max_reference_audios,
) {
    const limits = {
        image: model?.max_reference_images,
        video: model?.max_reference_videos,
        audio: audioLimit,
    };
    return {
        limits,
        conflictsWithFrames: (media: keyof typeof limits) =>
            model?.frame_conflicts === "all" ||
            (model?.frame_conflicts === "images" && media === "image"),
    };
}

/** When the source or model sets the length, omit duration from the request. */
export function videoDurationMode(
    id: string,
    hasVideo: boolean,
    ratio?: string,
) {
    const rule = mediaInputs(id)?.duration;
    if (rule === "input") return "input";
    if (
        rule === "auto-with-video" &&
        hasVideo &&
        (!ratio || ratio === "adaptive")
    )
        return "auto";
}

export function videoOptions(
    id: string,
    capabilities: readonly string[],
    aspectRatios?: readonly string[],
) {
    const rules = playgroundModelOverride(id);
    const choices = aspectRatios ?? [];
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
