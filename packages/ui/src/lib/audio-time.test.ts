import { describe, expect, it } from "vitest";
import { audioTime } from "./audio-time.ts";

describe("audioTime", () => {
    it("formats whole and fractional seconds", () => {
        expect(audioTime(0)).toBe("0:00");
        expect(audioTime(5.9)).toBe("0:05");
        expect(audioTime(65)).toBe("1:05");
        expect(audioTime(3600)).toBe("60:00");
    });

    it("clamps negative and non-finite values to 0:00", () => {
        expect(audioTime(-5)).toBe("0:00");
        expect(audioTime(Number.NaN)).toBe("0:00");
        expect(audioTime(Number.POSITIVE_INFINITY)).toBe("0:00");
    });
});
