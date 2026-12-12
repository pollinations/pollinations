import { expect, test } from "vitest";
import { MAX_OUTPUT_BYTES, truncate } from "./truncate.ts";

test("short output is unchanged", () => {
    expect(truncate("hello")).toBe("hello");
});

test("output is capped by UTF-8 bytes, not code units", () => {
    const text = "😀".repeat(20_000); // 80,000 bytes, 40,000 code units
    const result = truncate(text);
    expect(new TextEncoder().encode(result).byteLength).toBeLessThanOrEqual(
        MAX_OUTPUT_BYTES,
    );
    expect(result.isWellFormed()).toBe(true);
    expect(result.endsWith("\n[output truncated]")).toBe(true);
});

test("a multi-byte character at the boundary is not split", () => {
    const text = `${"a".repeat(MAX_OUTPUT_BYTES - 1)}é`;
    const result = truncate(text);
    expect(result.isWellFormed()).toBe(true);
    expect(result.endsWith("\n[output truncated]")).toBe(true);
    expect(new TextEncoder().encode(result).byteLength).toBeLessThanOrEqual(
        MAX_OUTPUT_BYTES,
    );
});
