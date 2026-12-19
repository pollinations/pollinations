import { afterEach, expect, it, vi } from "vitest";
import { recordRefusalRow } from "../src/utils/refusal-telemetry.ts";

afterEach(() => vi.restoreAllMocks());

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

it("records the refusal when the cache fails", async () => {
    vi.spyOn(caches, "open").mockRejectedValue(new Error("cache down"));
    expect(
        await recordRefusalRow(
            "https://gen.pollinations.ai/",
            `key-${crypto.randomUUID()}/flux/INSUFFICIENT_BALANCE`,
        ),
    ).toBe(0);
});
