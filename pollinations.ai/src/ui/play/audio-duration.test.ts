import { describe, expect, it } from "vitest";
import { audioDurationSettings } from "./audio-duration";

describe("audio duration in Play", () => {
    const music = { minDuration: 3, maxDuration: 300, allowedDurations: [] };
    it("keeps Auto and valid fractional seconds", () => {
        expect(audioDurationSettings(" ", music)).toMatchObject({
            value: undefined,
            error: null,
        });
        expect(audioDurationSettings("3.5", music)).toMatchObject({
            value: 3.5,
            error: null,
        });
    });

    it.each(["0", "2.5", "300.1", "nope", "Infinity"])(
        "rejects %s before uploading or generating",
        (input) => {
            expect(audioDurationSettings(input, music)).toMatchObject({
                value: undefined,
                error: "Choose a duration from 3 to 300 seconds.",
            });
        },
    );

    it("preserves exact model choices instead of accepting intermediate durations", () => {
        const model = { allowedDurations: [5, 10] };
        expect(audioDurationSettings("7", model).error).toBe(
            "Choose one of these durations: 5, 10 seconds.",
        );
        expect(audioDurationSettings("10", model).value).toBe(10);
    });
});
