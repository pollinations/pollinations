import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../../lib/config.js";
import { createVideoCommand } from "./video.js";

const originalCwd = process.cwd();

afterEach(() => {
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    process.chdir(originalCwd);
});

describe("gen video request", () => {
    it("describes aspect ratios as model-dependent in help", () => {
        expect(createVideoCommand().helpInformation()).toMatch(
            /--aspect-ratio <ratio>\s+Aspect ratio supported by the model/,
        );
    });

    it("sends guidance media separately from start and end frames", async () => {
        const folder = mkdtempSync(join(tmpdir(), "polli-video-guidance-"));
        setKeyOverride("sk_test");
        const fetch = vi.fn(
            async (_url: string) => new Response(new Uint8Array([1])),
        );
        vi.stubGlobal("fetch", fetch);
        const base = "https://example.com";
        try {
            await createVideoCommand().parseAsync(
                [
                    "waves",
                    "--output",
                    join(folder, "clip.mp4"),
                    "--image",
                    `${base}/start.png`,
                    `${base}/end.png`,
                    "--reference-images",
                    `${base}/guide,1.png`,
                    "--reference-images",
                    `${base}/guide2.png`,
                    "--reference-videos",
                    `${base}/motion.mp4`,
                    "--reference-audios",
                    `${base}/sound.mp3`,
                ],
                { from: "user" },
            );
            expect(fetch).toHaveBeenCalledTimes(1);
            const params = new URL(fetch.mock.calls[0][0]).searchParams;
            expect(params.get("image")).toBe(
                `${base}/start.png|${base}/end.png`,
            );
            expect(params.get("reference_images")).toBe(
                `${base}/guide,1.png|${base}/guide2.png`,
            );
            expect(params.get("reference_videos")).toBe(`${base}/motion.mp4`);
            expect(params.get("reference_audios")).toBe(`${base}/sound.mp3`);
        } finally {
            rmSync(folder, { recursive: true });
        }
    });

    it.each([
        [["--reference-images", "local.png"], "--reference-images requires"],
        [
            ["--reference-videos", "ftp://example.com/clip.mp4"],
            "--reference-videos requires",
        ],
        [
            [
                "--estimate",
                "--reference-audios",
                "https://example.com/sound.mp3",
            ],
            "--estimate does not support",
        ],
    ] as const)(
        "rejects unsupported guidance request %j before fetch",
        async (flags, message) => {
            setKeyOverride("sk_test");
            const fetch = vi.fn();
            vi.stubGlobal("fetch", fetch);
            const errors: string[] = [];
            const stderr = vi
                .spyOn(process.stderr, "write")
                .mockImplementation((value) => {
                    errors.push(String(value));
                    return true;
                });
            try {
                await expect(
                    createVideoCommand().parseAsync(["waves", ...flags], {
                        from: "user",
                    }),
                ).rejects.toThrow();
                expect(errors.join("")).toContain(message);
                expect(fetch).not.toHaveBeenCalled();
            } finally {
                stderr.mockRestore();
            }
        },
    );

    it("rejects an empty --output before fetching", async () => {
        setKeyOverride("sk_test");
        const errors: string[] = [];
        vi.spyOn(process.stderr, "write").mockImplementation((value) => {
            errors.push(String(value));
            return true;
        });
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);

        await expect(
            createVideoCommand().parseAsync(["waves", "--output", ""], {
                from: "user",
            }),
        ).rejects.toThrow();

        expect(fetch).not.toHaveBeenCalled();
        expect(errors.join("")).toContain("empty output path");
    });

    it.each([
        [[], null],
        [["--audio"], "true"],
        [["--no-audio"], "false"],
    ] as const)(
        "preserves the requested audio setting %j",
        async (flags, audio) => {
            const folder = mkdtempSync(join(tmpdir(), "polli-video-audio-"));
            setKeyOverride("sk_test");
            const fetch = vi.fn(
                async (_url: string) => new Response(new Uint8Array([1])),
            );
            vi.stubGlobal("fetch", fetch);
            try {
                await createVideoCommand().parseAsync(
                    ["waves", "--output", join(folder, "clip.mp4"), ...flags],
                    { from: "user" },
                );
                expect(fetch).toHaveBeenCalledTimes(1);
                expect(
                    new URL(fetch.mock.calls[0][0]).searchParams.get("audio"),
                ).toBe(audio);
            } finally {
                rmSync(folder, { recursive: true });
            }
        },
    );

    it.each(["16:9", "21:9"])(
        "sends --aspect-ratio %s without a default size and joins --image frames",
        async (ratio) => {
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
                        ratio,
                        "--resolution",
                        "1080p",
                        "--image",
                        "https://example.com/start.png",
                        "https://example.com/end.png",
                        "--safe",
                    ],
                    { from: "user" },
                );
                const params = new URLSearchParams(requests[0].split("?")[1]);
                expect(params.get("safe")).toBe("true");
                expect(params.get("aspectRatio")).toBe(ratio);
                expect(params.get("resolution")).toBe("1080p");
                expect(params.has("width")).toBe(false);
                expect(params.has("height")).toBe(false);
                expect(params.get("image")).toBe(
                    "https://example.com/start.png|https://example.com/end.png",
                );
            } finally {
                process.chdir(originalCwd);
                rmSync(folder, { recursive: true });
            }
        },
    );
});

describe("gen video duration", () => {
    const veo = {
        name: "google/veo-3.1-fast",
        min_duration: 4,
        max_duration: 8,
        allowed_durations: [4, 6, 8],
        pricing: { currency: "pollen" },
    };
    const happywan = {
        name: "alibaba/happywan",
        min_duration: 2,
        max_duration: 15,
        pricing: { currency: "pollen" },
    };

    const captureErrors = () => {
        const lines: string[] = [];
        vi.spyOn(process.stderr, "write").mockImplementation((value) => {
            lines.push(String(value));
            return true;
        });
        return lines;
    };

    // The catalog comes back first, anything else is the generation request.
    const stubCatalog = (models: unknown[]) => {
        const requests: string[] = [];
        vi.stubGlobal("fetch", async (url: string) => {
            requests.push(url);
            if (url.includes("/image/models"))
                return new Response(JSON.stringify(models));
            return new Response(new Uint8Array([1, 2, 3]));
        });
        return requests;
    };

    it("rejects a duration outside the API schema before any request", async () => {
        setKeyOverride("sk_test");
        const errors = captureErrors();
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);

        await expect(
            createVideoCommand().parseAsync(["waves", "--duration", "999"], {
                from: "user",
            }),
        ).rejects.toThrow();

        expect(fetch).not.toHaveBeenCalled();
        expect(errors.join("")).toContain(
            "--duration must be an integer between 1 and 120",
        );
    });

    it("rejects a fractional duration before any request", async () => {
        setKeyOverride("sk_test");
        const errors = captureErrors();
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);

        await expect(
            createVideoCommand().parseAsync(["waves", "--duration", "3.5"], {
                from: "user",
            }),
        ).rejects.toThrow();

        expect(fetch).not.toHaveBeenCalled();
        expect(errors.join("")).toContain(
            "--duration must be an integer between 1 and 120",
        );
    });

    it("--estimate refuses a duration outside the model's allowed values", async () => {
        setKeyOverride("sk_test");
        const errors = captureErrors();
        const requests = stubCatalog([veo]);

        await expect(
            createVideoCommand().parseAsync(
                ["waves", "--duration", "5", "--estimate"],
                { from: "user" },
            ),
        ).rejects.toThrow();

        expect(requests).toHaveLength(1);
        expect(requests[0]).toContain("/image/models");
        expect(errors.join("")).toContain(
            "--duration 5 is not one of google/veo-3.1-fast's allowed values: 4, 6, 8",
        );
    });

    it("--estimate refuses a duration below the model's minimum", async () => {
        setKeyOverride("sk_test");
        const errors = captureErrors();
        stubCatalog([happywan]);

        await expect(
            createVideoCommand().parseAsync(
                [
                    "waves",
                    "--model",
                    "alibaba/happywan",
                    "--duration",
                    "1",
                    "--estimate",
                ],
                { from: "user" },
            ),
        ).rejects.toThrow();

        expect(errors.join("")).toContain(
            "--duration 1 is below alibaba/happywan's minimum of 2",
        );
    });

    it("--estimate refuses a duration above the model's maximum", async () => {
        setKeyOverride("sk_test");
        const errors = captureErrors();
        const requests = stubCatalog([happywan]);

        await expect(
            createVideoCommand().parseAsync(
                [
                    "waves",
                    "--model",
                    "alibaba/happywan",
                    "--duration",
                    "99",
                    "--estimate",
                ],
                { from: "user" },
            ),
        ).rejects.toThrow();

        // Only the catalog was read: no price is printed for a doomed request.
        expect(requests).toHaveLength(1);
        expect(errors.join("")).toContain(
            "--duration 99 is above alibaba/happywan's maximum of 15",
        );
    });

    it("sends a duration the model accepts without a catalog lookup", async () => {
        const folder = mkdtempSync(join(tmpdir(), "polli-video-duration-"));
        process.chdir(folder);
        setKeyOverride("sk_test");
        const requests = stubCatalog([veo]);
        try {
            await createVideoCommand().parseAsync(
                ["waves", "--duration", "6"],
                { from: "user" },
            );
            // One request, straight to generation: no per-model check in CLI.
            expect(requests).toHaveLength(1);
            expect(requests[0]).toContain("/video/");
            expect(
                new URLSearchParams(requests[0].split("?")[1]).get("duration"),
            ).toBe("6");
        } finally {
            process.chdir(originalCwd);
            rmSync(folder, { recursive: true });
        }
    });

    it("leaves per-model duration validation to the API on generation", async () => {
        const folder = mkdtempSync(join(tmpdir(), "polli-video-duration-"));
        process.chdir(folder);
        setKeyOverride("sk_test");
        const requests = stubCatalog([veo]);
        try {
            // 5 s is outside veo's allowed set; the CLI sends it unchanged.
            await createVideoCommand().parseAsync(
                ["waves", "--duration", "5"],
                { from: "user" },
            );
            expect(requests).toHaveLength(1);
            expect(requests[0]).toContain("/video/");
            expect(
                new URLSearchParams(requests[0].split("?")[1]).get("duration"),
            ).toBe("5");
        } finally {
            process.chdir(originalCwd);
            rmSync(folder, { recursive: true });
        }
    });
});
