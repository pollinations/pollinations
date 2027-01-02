import { describe, expect, it } from "vitest";
import { directUploadLimitMiB } from "./audio-endpoint";

describe("directUploadLimitMiB", () => {
    it("matches Gen's 50 MB limit for files it reads directly", () => {
        for (const endpoint of [
            "/v1/audio/transcriptions",
            "/alpha/audio/stem-separation",
            "/v1/audio/voice-changer",
            "/v1/audio/voice-isolator",
        ]) {
            expect(directUploadLimitMiB(endpoint)).toBe(50);
        }
    });

    it("keeps the per-media limit elsewhere", () => {
        expect(directUploadLimitMiB("/v1/audio/speech")).toBeUndefined();
        expect(directUploadLimitMiB(undefined)).toBeUndefined();
    });
});
