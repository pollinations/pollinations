import { describe, expect, it } from "vitest";
import { textResult } from "./text-result";

describe("Playground transcript downloads", () => {
    it.each([
        ["नमस्ते\n📼\n100%", "नमस्ते\n📼\n100%"],
        ["First\ud800second", "First\ufffdsecond"],
    ])("exports %j as a readable UTF-8 transcript", async (text, expected) => {
        const result = textResult(text);
        try {
            expect(result.filename).toBe("pollinations-playground.txt");
            const download = await fetch(result.url);
            expect(download.headers.get("content-type")).toBe(
                "text/plain;charset=utf-8",
            );
            expect(await download.text()).toBe(expected);
        } finally {
            URL.revokeObjectURL(result.url);
        }
    });
});
