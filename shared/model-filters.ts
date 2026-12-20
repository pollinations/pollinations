import { audioGroupForModel, audioTaskGroups } from "./audio-endpoint";
import { playgroundModelOverride } from "./playground-model-overrides";

type FilterModel = {
    id: string;
    category: string;
    inputModalities: readonly string[];
    maxReferenceImages?: number;
    supportedEndpoints: readonly string[];
    outputFormats?: Record<string, { mode: string }>;
    resolutions: readonly string[];
    videoCapabilities: readonly string[];
};

export const imageFilters = {
    edit: "Edit",
    gif: "GIF",
    svg: "SVG",
    "4k": "4K",
};
export const videoFilters = {
    end_frame: "First + last frames",
    reference_videos: "Reference video",
    audio_output: "With sound",
    "4k": "4K",
};

const categoryFilters: Record<string, string[]> = {
    image: Object.values(imageFilters),
    video: Object.values(videoFilters),
    audio: [...new Set(Object.values(audioTaskGroups))],
};

export function modelFiltersForCategory(category: string) {
    return categoryFilters[category] ?? [];
}

export function acceptsFramePair(
    model: Pick<FilterModel, "videoCapabilities">,
) {
    return (
        model.videoCapabilities.includes("start_frame") &&
        model.videoCapabilities.includes("end_frame")
    );
}

export function matchesModelFilter(
    model: FilterModel,
    filter: string,
): boolean {
    if (filter === "All") return true;
    if (model.category === "audio") return audioGroupForModel(model) === filter;
    if (model.category === "video") {
        if (filter === videoFilters.end_frame) return acceptsFramePair(model);
        if (filter === videoFilters["4k"])
            return model.resolutions.some(
                (size) => size.toLowerCase() === "4k",
            );
        if (filter === videoFilters.reference_videos)
            return model.videoCapabilities.includes("reference_videos");
        if (filter === videoFilters.audio_output)
            return model.videoCapabilities.includes("audio_output");
        return false;
    }
    if (model.category !== "image") return false;
    switch (filter) {
        case imageFilters.edit:
            return (
                model.inputModalities.includes("image") &&
                (model.maxReferenceImages ?? 0) > 0
            );
        case imageFilters.gif:
            return !!model.outputFormats?.gif;
        case imageFilters.svg:
            return model.outputFormats?.svg?.mode === "native";
        case imageFilters["4k"]:
            return model.resolutions.length
                ? model.resolutions.some((size) => size.toLowerCase() === "4k")
                : !!playgroundModelOverride(model.id)?.supports4K;
    }
    return false;
}

export type ModelRunStat = {
    model: string;
    avg_cost_usd?: number | null;
    avg_response_ms?: number | null;
};

export function fastModelsByTime(stats: ModelRunStat[]) {
    const measured = stats
        .flatMap((stat) => {
            const value = stat.avg_response_ms;
            return typeof value === "number" &&
                Number.isFinite(value) &&
                value > 0
                ? [{ id: stat.model, value }]
                : [];
        })
        .sort((a, b) => a.value - b.value);
    const minimumModels = 4;
    const fraction = 0.25;
    const maximumMedianRatio = 0.75;
    if (measured.length < minimumModels) return new Set<string>();
    const cutoff = measured[Math.ceil(measured.length * fraction) - 1].value;
    const middle = (measured.length - 1) / 2;
    const median =
        (measured[Math.floor(middle)].value +
            measured[Math.ceil(middle)].value) /
        2;
    return new Set(
        cutoff <= median * maximumMedianRatio
            ? measured
                  .filter((item) => item.value <= cutoff)
                  .map((item) => item.id)
            : [],
    );
}
