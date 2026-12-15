import type { ModelInfo } from "@pollinations/sdk";
import { mediaInputs } from "../../../../shared/registry/media-inputs";
import { playgroundModelOverride } from "../../data/playground-model-overrides";

export type ReferenceMedia = "image" | "video" | "audio";

// Gateway caps on combined guidance references, separate from each media limit.
const TOTAL_REFERENCE_LIMITS: Record<string, number> = {
    "black-forest-labs/flux-3.1-video": 8,
};

export function videoReferenceOptions(
    model?: Partial<
        Pick<
            ModelInfo,
            | "id"
            | "name"
            | "max_reference_images"
            | "max_reference_videos"
            | "max_reference_audios"
            | "frame_conflicts"
        >
    >,
) {
    const limits = {
        image: model?.max_reference_images,
        video: model?.max_reference_videos,
        audio: model?.max_reference_audios,
    };
    return {
        limits,
        maxTotal: TOTAL_REFERENCE_LIMITS[model?.id ?? model?.name ?? ""],
        conflictsWithFrames: (media: keyof typeof limits) =>
            model?.frame_conflicts === "all" ||
            (model?.frame_conflicts === "images" && media === "image"),
    };
}

/** Picker limit for one media type, tightened by the model's combined limit. */
export function videoReferenceFileLimit(
    options: ReturnType<typeof videoReferenceOptions>,
    media: ReferenceMedia,
    counts: Record<ReferenceMedia, number>,
) {
    const typeLimit = options.limits[media] ?? Infinity;
    if (options.maxTotal === undefined) {
        return { maxFiles: typeLimit, limitedByTotal: false };
    }
    const otherCount = (Object.keys(counts) as ReferenceMedia[])
        .filter((key) => key !== media)
        .reduce((sum, key) => sum + counts[key], 0);
    const remaining = Math.max(0, options.maxTotal - otherCount);
    return {
        maxFiles: Math.min(typeLimit, remaining),
        limitedByTotal: remaining <= typeLimit,
    };
}

export function videoReferenceTotalExceeded(
    options: ReturnType<typeof videoReferenceOptions>,
    counts: Record<ReferenceMedia, number>,
) {
    if (options.maxTotal === undefined) return false;
    return (
        (Object.keys(counts) as ReferenceMedia[]).reduce(
            (sum, key) => sum + counts[key],
            0,
        ) > options.maxTotal
    );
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
