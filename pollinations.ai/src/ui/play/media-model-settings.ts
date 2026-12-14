import type { ModelInfo } from "@pollinations/sdk";
import type { PlaySearch } from "../../routes/-play-search";

export type MediaModelMetadata = {
    resolutions: string[];
    minDuration?: number;
    maxDuration?: number;
    defaultDuration?: number;
    allowedDurations: number[];
    durationStep?: number;
    maxReferenceImages?: number;
    videoCapabilities: string[];
};

/** A resolution tier takes precedence. Custom dimensions are only enabled without tiers. */
export function fourKSelection(
    model: Pick<ModelInfo, "resolutions" | "size_presets">,
): PlaySearch | undefined {
    if (model.resolutions?.length) {
        const size = model.resolutions.find(
            (value) => value.toLowerCase() === "4k",
        );
        return size ? { size } : undefined;
    }
    const preset = model.size_presets?.["4k"];
    if (preset)
        return { width: String(preset.width), height: String(preset.height) };
}

/** Missing metadata is unknown, never a guessed fixed value or size preset. */
export function mediaModelSettings(
    model: MediaModelMetadata | undefined,
    selected: {
        resolution?: string;
        duration?: number;
        durationLimit?: number;
    } = {},
) {
    // "source" describes preserved input dimensions, not a request tier.
    const resolutions = (model?.resolutions ?? []).filter(
        (value) => value !== "source",
    );
    const resolution =
        resolutions.find((value) => value === selected.resolution) ??
        resolutions[0];
    const durationLimit = selected.durationLimit ?? Infinity;
    const declared = model?.allowedDurations ?? [];
    const options = declared
        .filter((value) => value <= durationLimit)
        .sort((a, b) => a - b);
    if (declared.length && !options.length)
        return { resolution, duration: undefined };
    const min = options.length ? options[0] : model?.minDuration;
    const max = options.length
        ? options[options.length - 1]
        : model?.maxDuration === undefined
          ? undefined
          : Math.min(model.maxDuration, durationLimit);
    // The API accepts integer seconds; a model may declare a coarser step.
    const step = model?.durationStep ?? 1;
    if (min === undefined || max === undefined || max < min)
        return { resolution, duration: undefined };

    const allowed = (value: number | undefined): value is number =>
        value !== undefined &&
        (options.length
            ? options.includes(value)
            : value >= min && value <= max && (value - min) % step === 0);
    const fallback = allowed(model?.defaultDuration)
        ? model.defaultDuration
        : min;
    const value = allowed(selected.duration) ? selected.duration : fallback;
    return { resolution, duration: { min, max, options, step, value } };
}

/** Blank uses the automatic seed; numeric zero is an explicit API seed. */
export function resolveVisualSeed(input: string, automatic: number): number {
    const value = input.trim() ? Number(input) : NaN;
    return Number.isNaN(value) ? automatic : value;
}
