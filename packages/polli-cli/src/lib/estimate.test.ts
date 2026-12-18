import { afterEach, describe, expect, it, vi } from "vitest";
import { createAudioCommand } from "../commands/gen/audio.js";
import { createImageCommand } from "../commands/gen/image.js";
import { createVideoCommand } from "../commands/gen/video.js";
import { estimateMediaCost, type MediaModel } from "./estimate.js";
import { setOutputMode } from "./output.js";

const image = (width = 1024, height = 1024, references = 0) => ({
    kind: "image" as const,
    width,
    height,
    references,
});
const video = (duration?: number, audio = false, references = 0) => ({
    kind: "video" as const,
    width: 1024,
    height: 1024,
    references,
    duration,
    audio,
});
const audio = (text = "hello", duration?: number) => ({
    kind: "audio" as const,
    width: 0,
    height: 0,
    references: 0,
    duration,
    characters: text.length,
    bytes: new TextEncoder().encode(text).byteLength,
});

describe("estimateMediaCost", () => {
    it("prices a flat-rate image per image", () => {
        const model: MediaModel = {
            name: "flux",
            flat_rate: true,
            pricing: { currency: "pollen", completionImageTokens: "0.002" },
        };
        expect(estimateMediaCost(model, image()).total).toBe(0.002);
    });

    it("prices megapixel models by the requested size and reference images", () => {
        const model: MediaModel = {
            name: "flux-2-pro",
            flat_rate: true,
            pricing: {
                currency: "pollen",
                promptImageTokens: "0.01",
                completionImageTokens: "0.01",
            },
            pricing_units: {
                promptImageTokens: { unit: "megapixel" },
                completionImageTokens: { unit: "megapixel" },
            },
        };
        const out = estimateMediaCost(model, image(2000, 1000));
        expect(out.total).toBeCloseTo(0.02);
        // Reference-image megapixels are unknown until the provider reads them.
        const edit = estimateMediaCost(model, image(1000, 1000, 1));
        expect(edit.total).toBeNull();
        expect(edit.unpriced).toEqual(["promptImageTokens"]);
    });

    it("applies the declared quantity of a megapixel rate", () => {
        const model: MediaModel = {
            name: "qwen-image-2.1",
            flat_rate: true,
            pricing: {
                currency: "pollen",
                completionImageTokens: "0.00000002",
            },
            pricing_units: {
                completionImageTokens: { unit: "megapixel", quantity: 1e6 },
            },
        };
        expect(estimateMediaCost(model, image()).total).toBeCloseTo(
            0.02 * 1.048576,
        );
    });

    it("adds per-image reference rates only when references are sent", () => {
        const model: MediaModel = {
            name: "grok-imagine-image",
            flat_rate: true,
            pricing: {
                currency: "pollen",
                promptImageTokens: "0.002",
                completionImageTokens: "0.02",
            },
        };
        expect(estimateMediaCost(model, image()).total).toBeCloseTo(0.02);
        expect(
            estimateMediaCost(model, image(1024, 1024, 2)).total,
        ).toBeCloseTo(0.024);
    });

    it("uses the variant of a resolution that also depends on quality or input", () => {
        const rates = (price: string) => ({ completionVideoSeconds: price });
        const model: MediaModel = {
            name: "tiers",
            pricing: rates("0.1"),
            pricing_variants: [
                { name: "low_2k", label: "Low 2K", pricing: rates("0.2") },
                { name: "medium_2k", label: "2K", pricing: rates("0.3") },
                { name: "1080p", label: "1080p", pricing: rates("0.4") },
                { name: "1080p_image", label: "I2V", pricing: rates("0.5") },
            ],
        };
        const price = (resolution: string, references = 0) =>
            estimateMediaCost(model, {
                ...video(1, false, references),
                resolution,
            }).total;
        expect(price("2k")).toBe(0.3);
        expect(price("1080p")).toBe(0.4);
        expect(price("1080p", 1)).toBe(0.5);
        expect(price("720p")).toBe(0.1);
    });

    it("reports no total for token-billed models", () => {
        const model: MediaModel = {
            name: "gpt-image-2",
            flat_rate: false,
            pricing: {
                currency: "pollen",
                promptTextTokens: "0.00000375",
                completionImageTokens: "0.0000225",
            },
        };
        const out = estimateMediaCost(model, image());
        expect(out.total).toBeNull();
        expect(out.unpriced).toEqual([
            "promptTextTokens",
            "completionImageTokens",
        ]);
    });

    it("prices video seconds with the model's default duration", () => {
        const model: MediaModel = {
            name: "veo",
            default_duration: 4,
            pricing: {
                currency: "pollen",
                completionVideoSeconds: "0.08",
                completionAudioSeconds: "0.02",
            },
        };
        expect(estimateMediaCost(model, video()).total).toBeCloseTo(0.32);
        expect(estimateMediaCost(model, video(8, true)).total).toBeCloseTo(0.8);
    });

    it("prices every reference frame a video request sends", () => {
        const model: MediaModel = {
            name: "x-ai/grok-imagine-video-1.5",
            pricing: {
                currency: "pollen",
                promptImageTokens: "0.01",
                completionVideoSeconds: "0.14",
            },
        };
        const oneFrame = estimateMediaCost(model, video(4, false, 1));
        const twoFrames = estimateMediaCost(model, video(4, false, 2));
        const frameOf = (lines: { unit: string; quantity: number }[]) =>
            lines.find((line) => line.unit === "input image")?.quantity;
        expect(frameOf(oneFrame.lines)).toBe(1);
        expect(frameOf(twoFrames.lines)).toBe(2);
    });

    it("adds per-generation fees and leaves other fees unpriced", () => {
        const model: MediaModel = {
            name: "black-forest-labs/flux.2-max",
            pricing: {
                currency: "pollen",
                promptImageTokens: "0.03",
                completionImageTokens: "0.03",
            },
            pricing_units: {
                promptImageTokens: { unit: "megapixel" },
                completionImageTokens: { unit: "megapixel" },
            },
            pricing_adjustments: [
                {
                    name: "replicate.flux_2_max.run.v1",
                    price: "0.04",
                    quantity: 1,
                    unit: "generation",
                },
            ],
        };
        expect(estimateMediaCost(model, image()).total).toBeCloseTo(0.07145728);
        const providerUnits = estimateMediaCost(
            {
                ...model,
                pricing_adjustments: [
                    { name: "fal.units", price: "1", quantity: 1, unit: "USD" },
                ],
            },
            image(),
        );
        expect(providerUnits.total).toBeNull();
        expect(providerUnits.unpriced).toEqual(["fal.units"]);
    });

    it("prices character-billed speech by input length", () => {
        const model: MediaModel = {
            name: "openai/tts-1",
            pricing: { currency: "pollen", completionAudioTokens: "0.000015" },
        };
        expect(estimateMediaCost(model, audio("hello")).total).toBeCloseTo(
            0.000075,
        );
    });

    it("prices byte-billed speech by UTF-8 input bytes", () => {
        const model: MediaModel = {
            name: "zyphra/zonos3-mini",
            pricing: { currency: "pollen", completionAudioTokens: "0.000005" },
            pricing_units: { completionAudioTokens: { unit: "byte" } },
        };
        expect(estimateMediaCost(model, audio("hé")).total).toBeCloseTo(
            0.000015,
        );
    });

    it("prices flat-rate audio per generation even when it lists audio tokens", () => {
        const model: MediaModel = {
            name: "google/lyria-3-clip-preview",
            flat_rate: true,
            pricing: { currency: "pollen", completionAudioTokens: "0.04" },
        };
        expect(estimateMediaCost(model, audio()).total).toBe(0.04);
    });

    it("prices music seconds and ignores unused reference-audio rates", () => {
        const model: MediaModel = {
            name: "elevenlabs/music-v2",
            pricing: {
                currency: "pollen",
                promptAudioSeconds: "0.0025",
                completionAudioSeconds: "0.0025",
            },
        };
        expect(
            estimateMediaCost(model, audio("lofi beats", 30)).total,
        ).toBeCloseTo(0.075);
        const autoLength = estimateMediaCost(model, audio("lofi beats"));
        expect(autoLength.total).toBeNull();
        expect(autoLength.unpriced).toEqual(["completionAudioSeconds"]);
    });

    it("leaves provider-reported audio tokens unpriced", () => {
        const model: MediaModel = {
            name: "google/gemini-3.8-flash-tts",
            pricing: {
                currency: "pollen",
                promptTextTokens: "0.0000005",
                completionAudioTokens: "0.000009",
            },
            pricing_units: { completionAudioTokens: { unit: "token" } },
        };
        const out = estimateMediaCost(model, audio());
        expect(out.total).toBeNull();
        expect(out.unpriced).toEqual([
            "promptTextTokens",
            "completionAudioTokens",
        ]);
    });

    it("has no total when the model lists no price", () => {
        const out = estimateMediaCost(
            { name: "minimax-h3-max", pricing: { currency: "pollen" } },
            video(5),
        );
        expect(out.total).toBeNull();
    });
});

describe("--estimate", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        setOutputMode("human");
    });

    const models: MediaModel[] = [
        {
            name: "tongyi-mai/z-image-turbo",
            aliases: ["zimage"],
            flat_rate: true,
            pricing: { currency: "pollen", completionImageTokens: "0.004" },
        },
        {
            name: "bytedance-seed/seedream-5-5",
            flat_rate: true,
            resolutions: ["1k", "2k"],
            pricing: { currency: "pollen", completionImageTokens: "0.02" },
            pricing_variants: [
                {
                    name: "2k",
                    label: "2K",
                    pricing: {
                        currency: "pollen",
                        completionImageTokens: "0.035",
                    },
                },
            ],
        },
        {
            name: "google/veo-3.1-fast",
            aliases: ["veo"],
            default_duration: 4,
            pricing: { currency: "pollen", completionVideoSeconds: "0.08" },
        },
        {
            name: "x-ai/grok-imagine-video-1.5",
            aliases: ["grok-video"],
            default_duration: 4,
            pricing: {
                currency: "pollen",
                promptImageTokens: "0.01",
                completionVideoSeconds: "0.08",
            },
        },
        {
            name: "openai/tts-1",
            aliases: ["tts-1", "tts"],
            pricing: { currency: "pollen", completionAudioTokens: "0.000015" },
        },
        {
            name: "elevenlabs/music-v2",
            aliases: ["music", "elevenmusic"],
            min_duration: 3,
            max_duration: 300,
            pricing: {
                currency: "pollen",
                promptAudioSeconds: "0.0025",
                completionAudioSeconds: "0.0025",
            },
        },
    ];

    const run = async (
        command: ReturnType<typeof createImageCommand>,
        args: string[],
        privateModels: MediaModel[] = [],
    ) => {
        const urls: string[] = [];
        const headers: Headers[] = [];
        vi.stubGlobal(
            "fetch",
            vi.fn(async (url: string, init?: RequestInit) => {
                urls.push(String(url));
                const requestHeaders = new Headers(init?.headers);
                headers.push(requestHeaders);
                const catalog = requestHeaders.has("authorization")
                    ? [...models, ...privateModels]
                    : models;
                return Response.json(catalog);
            }),
        );
        const out: string[] = [];
        vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
            out.push(String(chunk));
            return true;
        });
        setOutputMode("json");
        await command.parseAsync(args, { from: "user" });
        return { urls, headers, result: JSON.parse(out.join("")) };
    };

    it("only reads the model list for gen image", async () => {
        const { urls, result } = await run(createImageCommand(), [
            "a cat",
            "--estimate",
        ]);
        expect(urls.map((u) => new URL(u).pathname)).toEqual(["/image/models"]);
        expect(result.model).toBe("tongyi-mai/z-image-turbo");
        expect(result.pollen).toBe(0.004);
    });

    it("prices the requested resolution at its own rate", async () => {
        const args = ["a cat", "--model", "bytedance-seed/seedream-5-5"];
        for (const [resolution, price] of [
            ["1k", 0.02],
            ["2k", 0.035],
        ]) {
            const { result } = await run(createImageCommand(), [
                ...args,
                "--resolution",
                String(resolution),
                "--estimate",
            ]);
            expect(result.pollen).toBe(price);
        }
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        await expect(
            run(createImageCommand(), [
                ...args,
                "--resolution",
                "4k",
                "--estimate",
            ]),
        ).rejects.toThrow("exit 1");
    });

    it("uses the API default video model and the requested duration", async () => {
        const { urls, result } = await run(createVideoCommand(), [
            "a waterfall",
            "--duration",
            "6",
            "--estimate",
        ]);
        expect(urls.map((u) => new URL(u).pathname)).toEqual(["/image/models"]);
        expect(result.model).toBe("google/veo-3.1-fast");
        expect(result.pollen).toBeCloseTo(0.48);
    });

    it("estimates every reference frame of gen video --image", async () => {
        const { result } = await run(createVideoCommand(), [
            "--model",
            "x-ai/grok-imagine-video-1.5",
            "--image",
            "https://example.com/start.png",
            "https://example.com/end.png",
            "--estimate",
            "a waterfall",
        ]);
        // 4s × 0.08 + 2 frames × 0.01 = 0.34; the old code charged one frame.
        expect(result.pollen).toBeCloseTo(0.34);
    });

    it("reads public pricing even when a key is configured", async () => {
        vi.stubEnv("POLLINATIONS_API_KEY", "sk_test");
        const { headers, result } = await run(createVideoCommand(), [
            "--model",
            "google/veo-3.1-fast",
            "--estimate",
            "a waterfall",
        ]);
        expect(headers.map((h) => h.get("authorization"))).toEqual([null]);
        expect(result.model).toBe("google/veo-3.1-fast");
    });

    it("estimates an owner's private model using the authenticated catalog", async () => {
        vi.stubEnv("POLLINATIONS_API_KEY", "sk_test");
        const name = "community/lab/private-video";
        const { urls, headers, result } = await run(
            createVideoCommand(),
            ["--model", name, "--duration", "3", "--estimate", "a waterfall"],
            [{ name, pricing: { completionVideoSeconds: "0.08" } }],
        );
        expect(urls.map((u) => new URL(u).pathname)).toEqual([
            "/image/models",
            "/image/models",
        ]);
        expect(headers.map((h) => h.get("authorization"))).toEqual([
            null,
            "Bearer sk_test",
        ]);
        expect(result).toMatchObject({ model: name, pollen: 0.24 });
    });

    it("uses the API default audio model and character count", async () => {
        const { urls, result } = await run(createAudioCommand(), [
            "hello",
            "--estimate",
        ]);
        expect(urls.map((u) => new URL(u).pathname)).toEqual(["/audio/models"]);
        expect(result.model).toBe("openai/tts-1");
        expect(result.pollen).toBeCloseTo(0.000075);
    });

    it("prices music audio with the requested duration", async () => {
        const { result } = await run(createAudioCommand(), [
            "lofi beats",
            "--model",
            "elevenmusic",
            "--duration",
            "30",
            "--estimate",
        ]);
        expect(result.model).toBe("elevenlabs/music-v2");
        expect(result.pollen).toBeCloseTo(0.075);
    });

    it("refuses an audio duration outside the model's accepted range", async () => {
        vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        await expect(
            run(createAudioCommand(), [
                "lofi beats",
                "--model",
                "elevenmusic",
                "--duration",
                "2",
                "--estimate",
            ]),
        ).rejects.toThrow("exit 1");
    });
});
