import { expect, test } from "vitest";
import { formatModelDuration } from "../frontend/src/components/models/formatters.ts";

test("lists discrete durations instead of implying skipped values are valid", () => {
    const veo = { allowedDurations: [8, 4, 6], minDuration: 4, maxDuration: 8 };
    expect(formatModelDuration(veo)).toBe("4s, 6s, 8s");
    expect(veo.allowedDurations).toEqual([8, 4, 6]);
});

test("preserves fixed durations, actual ranges, partial limits, and absent data", () => {
    expect(formatModelDuration({ allowedDurations: [30] })).toBe("30s");
    expect(formatModelDuration({ minDuration: 4, maxDuration: 8 })).toBe(
        "4–8s",
    );
    expect(formatModelDuration({ minDuration: 4 })).toBe("4s+");
    expect(formatModelDuration({ maxDuration: 8 })).toBe("≤8s");
    expect(formatModelDuration({})).toBeNull();
});
