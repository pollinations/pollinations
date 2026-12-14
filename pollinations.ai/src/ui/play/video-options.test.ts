import { describe, expect, it } from "vitest";
import { videoKeyframesForRequest, videoOptions } from "./video-options";

describe("video controls", () => {
    it("retains the gateway-supported square aspect ratio for Kling text-to-video links", () => {
        expect(videoOptions("kwaivgi/kling-v3.0-std", []).ratios).toContain(
            "1:1",
        );
    });
    it("offers Kling 4.0 Flash text-to-video ratios with fixed sound", () => {
        expect(
            videoOptions("kwaivgi/kling-v4.0-flash", ["audio_output"]),
        ).toMatchObject({
            ratios: ["", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
            defaultRatio: "16:9",
            sound: "on",
        });
    });
    it("exposes Seedance 2.5 Flash ratios and optional sound", () => {
        expect(
            videoOptions("bytedance/seedance-2.5-flash", ["audio_output"]),
        ).toEqual({
            ratios: ["", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
            defaultRatio: "",
            sound: "optional",
            defaultSound: true,
            exclusiveReferences: true,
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
            videoOptions("minimax/minimax-h3", ["audio_output"]),
        ).toMatchObject({ sound: "on", ratios: ["16:9"] });
        expect(videoOptions("x-ai/grok-imagine-video-1.5-lite", []).sound).toBe(
            "off",
        );
    });
    it("offers only the ratios each handler accepts", () => {
        expect(videoOptions("alibaba/wan-2.2-fast", []).ratios).toContain(
            "1:1",
        );
        expect(
            videoOptions("black-forest-labs/flux-3-max", []).ratios,
        ).toContain("21:9");
        expect(
            videoOptions("bytedance/seedance-1-pro-fast", []).ratios,
        ).not.toContain("9:21");
        expect(videoOptions("alibaba/happyhorse-1.1", []).ratios).toContain(
            "9:21",
        );
        // Mirelo adds sound to a source video, so there is no ratio to pick.
        expect(videoOptions("mirelo/sfx-2.0", []).ratios).toEqual([]);
    });
    it("preselects 16:9 only where an unset ratio would render square", () => {
        for (const id of [
            "x-ai/grok-imagine-video-1.5",
            "kwaivgi/kling-v3.0-std",
            "alibaba/wan-3.0",
            "prunaai/p-video",
        ])
            expect(videoOptions(id, []).defaultRatio).toBe("16:9");
        // These already render 16:9 without a ratio, so Auto stays the default.
        for (const id of ["google/veo-3.1-fast", "bytedance/seedance-2.5"])
            expect(videoOptions(id, [])).toMatchObject({
                defaultRatio: "",
                ratios: expect.arrayContaining([""]),
            });
        expect(videoOptions("minimax/minimax-h3", []).defaultRatio).toBe(
            "16:9",
        );
    });
    it("separates references from frames when the route or provider rejects combining them", () => {
        for (const id of [
            "bytedance/seedance-2.0",
            "bytedance/seedance-2.5",
            "alibaba/wan-2.7",
            "alibaba/wan-3.0",
            "minimax/minimax-h3-max",
        ])
            expect(videoOptions(id, []).exclusiveReferences).toBe(true);
        expect(
            videoOptions("bytedance/seedance-1-pro-fast", [])
                .exclusiveReferences,
        ).toBe(false);
        expect(videoOptions("bytedance/seedance-2.5", []).ratios).toContain(
            "21:9",
        );
    });
});

describe("Playground video keyframes", () => {
    const start = new File(["start"], "start.png");
    const end = new File(["end"], "end.png");

    it("uses only the visible first frame after switching to a start-only model", () => {
        expect(videoKeyframesForRequest([start, end], true, false)).toEqual([
            start,
        ]);
    });

    it("keeps both frames for a model with both slots", () => {
        expect(videoKeyframesForRequest([start, end], true, true)).toEqual([
            start,
            end,
        ]);
    });

    it("drops frames when the chosen model has no first-frame slot", () => {
        expect(videoKeyframesForRequest([start, end], false, false)).toEqual(
            [],
        );
    });
});
