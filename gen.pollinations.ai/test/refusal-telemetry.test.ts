import { expect, it } from "vitest";
import { recordRefusalRow } from "../src/utils/refusal-telemetry.ts";

it("records a looping refusal once a minute and counts the skipped repeats", async () => {
    const origin = "https://gen.pollinations.ai/v1/chat/completions";
    const id = `key-${crypto.randomUUID()}/flux/INSUFFICIENT_BALANCE`;
    const start = Date.now();

    expect(await recordRefusalRow(origin, id, start)).toBe(0);
    expect(await recordRefusalRow(origin, id, start + 1_000)).toBeUndefined();
    expect(await recordRefusalRow(origin, id, start + 59_000)).toBeUndefined();
    // Another model or code is recorded on its own.
    expect(await recordRefusalRow(origin, `${id}-other`, start + 1_000)).toBe(
        0,
    );
    // The next minute's first row carries the two it stood in for.
    expect(await recordRefusalRow(origin, id, start + 61_000)).toBe(2);
    expect(await recordRefusalRow(origin, id, start + 62_000)).toBeUndefined();
});
