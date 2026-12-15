import { describe, expect, it } from "vitest";
import { getImageModelsInfo } from "../../../../shared/registry/model-info";
import {
    videoDurationMode,
    videoOptions,
    videoReferenceFileLimit,
    videoReferenceOptions,
    videoReferenceTotalExceeded,
} from "./video-options";

const ratios = new Map(
    getImageModelsInfo().map((model) => [model.name, model.aspect_ratios]),
);

function catalogOptions(id: string, capabilities: string[]) {
    return videoOptions(id, capabilities, ratios.get(id));
}

describe("video controls", () => {
    it("gets every video model's fixed choices from discovery", () => {
        for (const model of getImageModelsInfo()) {
            if (model.category !== "video") continue;
            expect(model.aspect_ratios, model.name).toBeDefined();
            const { ratios } = catalogOptions(
                model.name,
                model.video_capabilities ?? [],
            );
            expect(ratios.filter(Boolean), model.name).toEqual(
                model.aspect_ratios,
            );
        }
        expect(videoOptions("unknown", []).ratios).toEqual([]);
    });
    it("respects source-controlled ratios and ignores a default outside the catalog", () => {
        const id = "alibaba/wan-3.0";
        expect(videoOptions(id, [], []).ratios).toEqual([]);
        expect(videoOptions(id, [], ["1:1"])).toMatchObject({
            ratios: ["1:1"],
            defaultRatio: "1:1",
        });
    });
    it("retains the gateway-supported square aspect ratio for Kling text-to-video links", () => {
        for (const id of ["kwaivgi/kling-v3.0-std", "kwaivgi/kling-v3.0-pro"]) {
            expect(catalogOptions(id, []).ratios).toContain("1:1");
        }
    });
    it("offers Kling 4.0 Flash text-to-video ratios with fixed sound", () => {
        expect(
            catalogOptions("kwaivgi/kling-v4.0-flash", ["audio_output"]),
        ).toMatchObject({
            ratios: ["", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
            defaultRatio: "16:9",
            sound: "on",
        });
    });
    it("exposes Seedance 2.5 Flash ratios and optional sound", () => {
        expect(
            catalogOptions("bytedance/seedance-2.5-flash", ["audio_output"]),
        ).toEqual({
            ratios: ["", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
            defaultRatio: "",
            sound: "optional",
            defaultSound: true,
        });
    });
    it("requires catalog sound support and only applies defaults to the exact model", () => {
        expect(videoOptions("google/veo-3.1-fast", []).sound).toBe("off");
        expect(videoOptions("google/veo-future", ["audio_output"]).sound).toBe(
            "on",
        );
    });
    it("matches optional sound defaults and fixed sound capabilities", () => {
        expect(
            videoOptions("google/veo-3.1-fast", ["audio_output"]),
        ).toMatchObject({ sound: "optional", defaultSound: false });
        expect(
            videoOptions("bytedance/seedance-2.0", ["audio_output"]),
        ).toMatchObject({ sound: "optional", defaultSound: true });
        // Kling adds audio only for audio=true and bills it extra: off by default.
        expect(
            videoOptions("kwaivgi/kling-v3.0-std", ["audio_output"]),
        ).toMatchObject({ sound: "optional", defaultSound: false });
        for (const id of [
            "black-forest-labs/flux-3-max",
            "kandinskylab/kandinsky-6.0-lite",
        ])
            expect(videoOptions(id, ["audio_output"])).toMatchObject({
                sound: "optional",
                defaultSound: true,
            });
        expect(
            catalogOptions("minimax/minimax-h3", ["audio_output"]),
        ).toMatchObject({ sound: "on", ratios: ["16:9"] });
        expect(videoOptions("x-ai/grok-imagine-video-1.5-lite", []).sound).toBe(
            "off",
        );
    });
    it("offers the fixed shapes each adapter supports", () => {
        expect(catalogOptions("alibaba/wan-2.2-fast", []).ratios).toContain(
            "1:1",
        );
        expect(
            catalogOptions("black-forest-labs/flux-3-max", []).ratios,
        ).toContain("21:9");
        expect(
            catalogOptions("bytedance/seedance-1-pro-fast", []).ratios,
        ).not.toContain("9:21");
        expect(catalogOptions("alibaba/happyhorse-1.1", []).ratios).toContain(
            "9:21",
        );
        // Mirelo adds sound to a source video, so there is no ratio to pick.
        expect(catalogOptions("mirelo/sfx-2.0", []).ratios).toEqual([]);
    });
    it("preselects 16:9 only where an unset ratio would render square", () => {
        for (const id of [
            "x-ai/grok-imagine-video-1.5",
            "kwaivgi/kling-v3.0-std",
            "alibaba/wan-3.0",
            "prunaai/p-video",
        ])
            expect(catalogOptions(id, []).defaultRatio).toBe("16:9");
        // These already render 16:9 without a ratio, so Auto stays the default.
        for (const id of ["google/veo-3.1-fast", "bytedance/seedance-2.5"])
            expect(catalogOptions(id, [])).toMatchObject({
                defaultRatio: "",
                ratios: expect.arrayContaining([""]),
            });
        expect(catalogOptions("minimax/minimax-h3", []).defaultRatio).toBe(
            "16:9",
        );
    });
    it("keeps guidance counts independent of frame slots and disables only conflicting inputs", () => {
        const catalog = getImageModelsInfo();
        const { limits, conflictsWithFrames } = videoReferenceOptions(
            catalog.find((model) => model.name === "bytedance/seedance-2.0"),
        );
        expect(limits).toEqual({ image: 9, video: 3, audio: 3 });
        expect(conflictsWithFrames("image")).toBe(true);
        expect(conflictsWithFrames("video")).toBe(false);
        expect(conflictsWithFrames("audio")).toBe(false);
        const seedance25 = videoReferenceOptions(
            catalog.find((model) => model.name === "bytedance/seedance-2.5"),
        );
        expect(seedance25.limits).toEqual({ image: 30, video: 10, audio: 10 });
        expect(seedance25.conflictsWithFrames("video")).toBe(true);
        expect(seedance25.conflictsWithFrames("audio")).toBe(true);
        expect(videoReferenceOptions().limits.image).toBeUndefined();
        expect(videoReferenceOptions().conflictsWithFrames("image")).toBe(
            false,
        );
    });
    it("caps FLUX 3.1 Video at eight combined references", () => {
        const catalog = getImageModelsInfo();
        const flux = videoReferenceOptions(
            catalog.find(
                (model) => model.name === "black-forest-labs/flux-3.1-video",
            ),
        );
        expect(flux.maxTotal).toBe(8);
        expect(flux.conflictsWithFrames("image")).toBe(true);
        expect(flux.conflictsWithFrames("video")).toBe(true);

        const exactlyEight = { image: 4, video: 3, audio: 1 };
        expect(videoReferenceTotalExceeded(flux, exactlyEight)).toBe(false);
        expect(
            videoReferenceTotalExceeded(flux, { ...exactlyEight, audio: 2 }),
        ).toBe(true);
        expect(videoReferenceFileLimit(flux, "audio", exactlyEight)).toEqual({
            maxFiles: 1,
            limitedByTotal: true,
        });

        const seedance = videoReferenceOptions(
            catalog.find((model) => model.name === "bytedance/seedance-2.0"),
        );
        expect(seedance.maxTotal).toBeUndefined();
        expect(
            videoReferenceTotalExceeded(seedance, {
                image: 20,
                video: 20,
                audio: 20,
            }),
        ).toBe(false);
        expect(
            videoReferenceFileLimit(seedance, "video", {
                image: 0,
                video: 3,
                audio: 0,
            }),
        ).toEqual({ maxFiles: 3, limitedByTotal: false });
    });
    it.each(["alibaba/happywan", "alibaba/happywan-prime"])(
        "disables all reference inputs with frames for %s",
        (name) => {
            const { conflictsWithFrames } = videoReferenceOptions(
                getImageModelsInfo().find((model) => model.name === name),
            );
            expect(conflictsWithFrames("image")).toBe(true);
            expect(conflictsWithFrames("video")).toBe(true);
            expect(conflictsWithFrames("audio")).toBe(true);
        },
    );
    it.each(["bytedance/seedance-2.0", "bytedance/seedance-2.5"])(
        "lets %s choose duration only with a reference video and automatic shape",
        (id) => {
            expect(videoDurationMode(id, false)).toBeUndefined();
            expect(videoDurationMode(id, true, "16:9")).toBeUndefined();
            expect(videoDurationMode(id, true, "")).toBe("auto");
            expect(videoDurationMode(id, true, "adaptive")).toBeDefined();
        },
    );
    it("omits seconds for source-timed clips even before upload, while Mirelo accepts a cutoff", () => {
        for (const id of [
            "prunaai/p-video-2-pro-replace",
            "prunaai/p-video-2-pro-lipsync",
            "prunaai/p-video-upscale",
        ]) {
            expect(videoDurationMode(id, false), id).toBe("input");
            expect(videoDurationMode(id, true), id).toBe("input");
        }
        expect(videoDurationMode("mirelo/sfx-2.0", true)).toBeUndefined();
    });
    it("keeps Seedance ultrawide available", () => {
        expect(catalogOptions("bytedance/seedance-2.5", []).ratios).toContain(
            "21:9",
        );
    });
});
