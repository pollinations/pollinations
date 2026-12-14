import { describe, expect, it } from "vitest";
// @ts-expect-error -- Vite raw text import
import audioSrc from "../src/routes/audio.ts?raw";
// @ts-expect-error -- Vite raw text import
import proxySrc from "../src/routes/proxy.ts?raw";
// @ts-expect-error -- Vite raw text import
import stemSeparationSrc from "../src/routes/stem-separation.ts?raw";

const SOURCES: Record<string, string> = {
    "src/routes/audio.ts": audioSrc,
    "src/routes/proxy.ts": proxySrc,
    "src/routes/stem-separation.ts": stemSeparationSrc,
};

function assertBodyLimitPrecedesResolveModel(relPath: string, marker: string) {
    const src = SOURCES[relPath];
    expect(src).toBeDefined();
    const markerIdx = src.indexOf(marker);
    expect(markerIdx).toBeGreaterThan(-1);
    const bodyLimitIdx = src.lastIndexOf("bodyLimit({", markerIdx);
    expect(bodyLimitIdx).toBeGreaterThan(-1);
    const windowBetween = src.slice(bodyLimitIdx, markerIdx);
    expect(windowBetween).toContain("51 * 1024 * 1024");
}

describe("pre-parse bodyLimit precedes resolveModel on multipart routes", () => {
    it("protects /v1/audio/voice-changer", () => {
        assertBodyLimitPrecedesResolveModel(
            "src/routes/audio.ts",
            'supportedEndpoint: "/v1/audio/voice-changer"',
        );
    });

    it("protects /v1/audio/voice-isolator", () => {
        assertBodyLimitPrecedesResolveModel(
            "src/routes/audio.ts",
            'supportedEndpoint: "/v1/audio/voice-isolator"',
        );
    });

    it("protects /alpha/audio/stem-separation", () => {
        assertBodyLimitPrecedesResolveModel(
            "src/routes/stem-separation.ts",
            'supportedEndpoint: "/alpha/audio/stem-separation"',
        );
    });

    it("protects /v1/images/edits", () => {
        assertBodyLimitPrecedesResolveModel(
            "src/routes/proxy.ts",
            'defaultModel: "openai/gpt-image-1-mini"',
        );
    });
});
