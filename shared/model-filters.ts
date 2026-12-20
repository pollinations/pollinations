import { audioFilters, audioGroupForModel } from "./audio-endpoint";
import { modelUiOverride } from "./model-ui-overrides";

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

const imageFilters = {
    edit: "Edit",
    gif: "GIF",
    svg: "SVG",
    "4k": "4K",
};
const videoFilters = {
    end_frame: "First + last frames",
    reference_videos: "Reference video",
    audio_output: "With sound",
    "4k": "4K",
};

const categoryFilters: Record<string, string[]> = {
    image: Object.keys(imageFilters),
    video: Object.keys(videoFilters),
    audio: Object.keys(audioFilters),
};

export const modelFilterLabels: Record<string, string> = {
    all: "All",
    fast: "Fast",
    ...imageFilters,
    ...videoFilters,
    ...audioFilters,
};

export function modelFilterOption(value: string) {
    return {
        value,
        label: modelFilterLabels[value] ?? value,
        title:
            value === "fast"
                ? "Fastest quarter by measured response time"
                : undefined,
    };
}

export function modelFiltersForCategory(category: string) {
    return categoryFilters[category] ?? [];
}

// An omitted limit means unspecified. Offer one input when the model accepts images.
export function imageReferenceLimit(
    modalities: readonly string[],
    maximum?: number,
) {
    return modalities.includes("image") ? (maximum ?? 1) : 0;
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
    if (filter === "all") return true;
    if (model.category === "audio")
        return (
            categoryFilters.audio.includes(filter) &&
            audioGroupForModel(model) === modelFilterLabels[filter]
        );
    if (model.category === "video") {
        if (filter === "end_frame") return acceptsFramePair(model);
        if (filter === "4k")
            return model.resolutions.some(
                (size) => size.toLowerCase() === "4k",
            );
        if (filter === "reference_videos")
            return model.videoCapabilities.includes("reference_videos");
        if (filter === "audio_output")
            return model.videoCapabilities.includes("audio_output");
        return false;
    }
    if (model.category !== "image") return false;
    switch (filter) {
        case "edit":
            return (
                imageReferenceLimit(
                    model.inputModalities,
                    model.maxReferenceImages,
                ) > 0
            );
        case "gif":
            return !!model.outputFormats?.gif;
        case "svg":
            return model.outputFormats?.svg?.mode === "native";
        case "4k":
            return model.resolutions.length
                ? model.resolutions.some((size) => size.toLowerCase() === "4k")
                : !!modelUiOverride(model.id)?.supports4K;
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
