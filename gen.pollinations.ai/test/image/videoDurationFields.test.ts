import {
    IMAGE_SERVICES,
    type ImageModelName,
} from "@shared/registry/image/index.ts";
import { getImageModelIds, getVideoModelIds } from "@shared/registry/image.ts";
import { modelInfoFromDefinition } from "@shared/registry/model-info.ts";
import { describe, expect, it } from "vitest";

const videoModelIds = getVideoModelIds() as ImageModelName[];
const nonVideoModelIds = getImageModelIds() as ImageModelName[];

const audioDrivenModels = [
    "heygen/heygen-avatar-6",
    "heygen/heygen-avatar-6:openrouter",
    "heygen/heygen-avatar-6-turbo",
    "heygen/heygen-avatar-6-turbo:openrouter",
] as const satisfies readonly ImageModelName[];
const configurableDurationModels = videoModelIds.filter(
    (model) => !audioDrivenModels.some((id) => id === model),
);

describe("video duration registry fields", () => {
    it.each(configurableDurationModels)(
        "%s has min_duration, max_duration, and default_duration",
        (name) => {
            const info = modelInfoFromDefinition(name, IMAGE_SERVICES[name]);
            expect(info.min_duration).toBeGreaterThan(0);
            expect(info.max_duration).toBeGreaterThan(0);
            expect(info.default_duration).toBeGreaterThan(0);
        },
    );

    it.each(configurableDurationModels)(
        "%s satisfies min ≤ default ≤ max",
        (name) => {
            const info = modelInfoFromDefinition(name, IMAGE_SERVICES[name]);
            const min = info.min_duration ?? 0;
            const def = info.default_duration ?? 0;
            const max = info.max_duration ?? 0;
            expect(min).toBeLessThanOrEqual(def);
            expect(def).toBeLessThanOrEqual(max);
        },
    );

    it.each(videoModelIds)("%s declares its output resolutions", (name) => {
        const info = modelInfoFromDefinition(name, IMAGE_SERVICES[name]);
        expect(info.resolutions?.length).toBeGreaterThan(0);
    });

    it.each([...nonVideoModelIds, ...audioDrivenModels])(
        "%s omits duration fields",
        (name) => {
            const info = modelInfoFromDefinition(name, IMAGE_SERVICES[name]);
            expect(info.min_duration).toBeUndefined();
            expect(info.max_duration).toBeUndefined();
            expect(info.default_duration).toBeUndefined();
        },
    );

    it("veo exposes allowed_durations", () => {
        const info = modelInfoFromDefinition(
            "google/veo-3.1-fast",
            IMAGE_SERVICES["google/veo-3.1-fast"],
        );
        expect(info.allowed_durations).toEqual([4, 6, 8]);
    });

    it("wan exposes allowed_durations", () => {
        const info = modelInfoFromDefinition(
            "alibaba/wan-2.6",
            IMAGE_SERVICES["alibaba/wan-2.6"],
        );
        expect(info.allowed_durations).toEqual([5, 10, 15]);
    });

    it("MiniMax H3 Max exposes allowed_durations", () => {
        const info = modelInfoFromDefinition(
            "minimax/minimax-h3-max",
            IMAGE_SERVICES["minimax/minimax-h3-max"],
        );
        expect(info.allowed_durations).toEqual([5, 10, 15]);
    });

    it("MiniMax H3 Max Turbo exposes provider-cost pricing and video options", () => {
        const info = modelInfoFromDefinition(
            "minimax/minimax-h3-max-turbo",
            IMAGE_SERVICES["minimax/minimax-h3-max-turbo"],
        );
        expect(info.pricing_adjustments).toEqual([
            expect.objectContaining({
                label: "Provider cost",
                price: "1",
                currency: "pollen",
                quantity: 1,
                unit: "USD",
            }),
        ]);
        expect(info.resolutions).toEqual(["480p", "768p", "1080p"]);
        expect(info.output_modalities).toEqual(["video", "audio"]);
        expect(info.allowed_durations).toEqual([5, 10, 15]);
    });
});
