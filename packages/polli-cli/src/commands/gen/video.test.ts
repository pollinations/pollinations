import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../../lib/config.js";
import { setOutputMode } from "../../lib/output.js";
import { createVideoCommand } from "./video.js";

const originalCwd = process.cwd();

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
    process.chdir(originalCwd);
});

describe("gen video request", () => {
    it("sends --aspect-ratio without a default size and joins --image frames", async () => {
        const folder = mkdtempSync(join(tmpdir(), "polli-video-test-"));
        process.chdir(folder);
        setKeyOverride("sk_test");
        const requests: string[] = [];
        vi.stubGlobal("fetch", async (url: string) => {
            requests.push(url);
            return new Response(new Uint8Array([1, 2, 3]));
        });
        try {
            await createVideoCommand().parseAsync(
                [
                    "waves",
                    "--aspect-ratio",
                    "16:9",
                    "--image",
                    "https://example.com/start.png",
                    "https://example.com/end.png",
                ],
                { from: "user" },
            );
            const params = new URLSearchParams(requests[0].split("?")[1]);
            expect(params.get("aspectRatio")).toBe("16:9");
            expect(params.has("width")).toBe(false);
            expect(params.has("height")).toBe(false);
            expect(params.get("image")).toBe(
                "https://example.com/start.png|https://example.com/end.png",
            );
        } finally {
            process.chdir(originalCwd);
            rmSync(folder, { recursive: true });
        }
    });
});

describe("gen video estimate", () => {
    it("prices every --image frame, not just one", async () => {
        const folder = mkdtempSync(join(tmpdir(), "polli-video-estimate-"));
        process.chdir(folder);
        setKeyOverride("sk_test");
        setOutputMode("json");
        const output: string[] = [];
        vi.spyOn(process.stdout, "write").mockImplementation((value) => {
            output.push(String(value));
            return true;
        });
        vi.stubGlobal("fetch", async () =>
            Response.json([
                {
                    // x-ai/grok-imagine-video-1.5 shape: a per-frame input price
                    // plus a per-second output price.
                    name: "x-ai/grok-imagine-video-1.5",
                    category: "video",
                    pricing: {
                        promptImageTokens: "0.01",
                        completionVideoSeconds: "0.14",
                    },
                    default_duration: 5,
                },
            ]),
        );
        try {
            await createVideoCommand().parseAsync(
                [
                    "waves",
                    "--model",
                    "x-ai/grok-imagine-video-1.5",
                    "--image",
                    "https://example.com/start.png",
                    "https://example.com/end.png",
                    "--estimate",
                ],
                { from: "user" },
            );
            const estimate = JSON.parse(output.join(""));
            // Both frames were sent, so both are priced.
            expect(estimate.lines).toContainEqual({
                field: "promptImageTokens",
                rate: 0.01,
                quantity: 2,
                unit: "input image",
                cost: 0.02,
            });
            expect(estimate.pollen).toBeCloseTo(0.02 + 0.14 * 5);
        } finally {
            process.chdir(originalCwd);
            rmSync(folder, { recursive: true });
        }
    });
});
