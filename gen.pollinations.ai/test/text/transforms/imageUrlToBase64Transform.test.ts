import { getRegistryModelDefinition } from "@shared/registry/registry.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBedrockNativeConfig } from "../../../src/text/configs/providerConfigs.js";
import { imageUrlToBase64Transform } from "../../../src/text/transforms/imageUrlToBase64Transform.js";
import { resolveModelConfig } from "../../../src/text/utils/modelResolver.js";

const transform = imageUrlToBase64Transform;
const bedrockOptions = { modelConfig: createBedrockNativeConfig() };
const vertexOptions = { modelConfig: { provider: "vertex-ai" } };

/** PNG signature — enough for the media type to be read off the bytes. */
const PNG_BYTES = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

afterEach(() => {
    vi.restoreAllMocks();
});

function imageMessage(urls: string[]) {
    return [
        {
            role: "user",
            content: urls.map((url) => ({
                type: "image_url",
                image_url: { url },
            })),
        },
    ];
}

describe("imageUrlToBase64Transform", () => {
    it("uses the declared flag rather than the provider name", async () => {
        const input = imageMessage(["not-a-url"]);
        const result = await transform(input, {
            modelConfig: { provider: "bedrock" },
        });
        expect(result.messages).toBe(input);
        await expect(
            transform(input, {
                modelConfig: {
                    provider: "custom-provider",
                    requiresBase64ImageUrls: true,
                },
            }),
        ).rejects.toMatchObject({
            status: 400,
            errorCode: "invalid_image_url",
        });
    });

    it("leaves remote image URLs unchanged for Vertex", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        const input = imageMessage(["https://example.com/image.png"]);

        const result = await transform(input, vertexOptions);

        expect(result.messages).toBe(input);
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("rejects malformed image URLs before they reach the provider", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");

        await expect(
            transform(imageMessage(["not-a-url"]), bedrockOptions),
        ).rejects.toMatchObject({
            status: 400,
            errorCode: "invalid_image_url",
        });

        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("rejects localhost and literal IP image URLs before fetch", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");

        await expect(
            transform(
                imageMessage(["http://127.0.0.1/image.png"]),
                bedrockOptions,
            ),
        ).rejects.toMatchObject({
            status: 400,
            errorCode: "invalid_image_url",
        });
        await expect(
            transform(
                imageMessage(["http://93.184.216.34/image.png"]),
                bedrockOptions,
            ),
        ).rejects.toMatchObject({
            status: 400,
            errorCode: "invalid_image_url",
        });
        await expect(
            transform(
                imageMessage([
                    "http://[2606:2800:220:1:248:1893:25c8:1946]/image.png",
                ]),
                bedrockOptions,
            ),
        ).rejects.toMatchObject({
            status: 400,
            errorCode: "invalid_image_url",
        });
        await expect(
            transform(
                imageMessage(["http://localhost/image.png"]),
                bedrockOptions,
            ),
        ).rejects.toMatchObject({
            status: 400,
            errorCode: "invalid_image_url",
        });
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("does not follow redirects when fetching images", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            new Response(null, {
                status: 302,
                headers: { location: "http://127.0.0.1/image.png" },
            }),
        );

        await expect(
            transform(
                imageMessage(["https://example.com/redirect.png"]),
                bedrockOptions,
            ),
        ).rejects.toMatchObject({
            status: 400,
            errorCode: "invalid_image_url",
        });

        expect(fetchSpy).toHaveBeenCalledWith(
            new URL("https://example.com/redirect.png"),
            expect.objectContaining({ redirect: "manual" }),
        );
    });

    it("caps converted image URLs per request", async () => {
        // A fresh Response per call: a single shared one has its body consumed
        // by the first read, and the media type is now taken from the bytes, so
        // later images would fail as unreadable before reaching the count cap
        // this test is about.
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async () =>
                new Response(PNG_BYTES, {
                    headers: { "content-type": "image/png" },
                }),
        );

        await expect(
            transform(
                imageMessage(
                    Array.from(
                        { length: 9 },
                        (_, index) => `https://example.com/${index}.png`,
                    ),
                ),
                bedrockOptions,
            ),
        ).rejects.toMatchObject({
            status: 400,
            errorCode: "image_too_large",
        });
    });

    it.each([
        "x-ai/grok-4.3",
        "x-ai/grok-4.6",
        "x-ai/grok-4.20",
        "mistralai/mistral-large-3",
        "moonshotai/kimi-k3.1-pro",
    ] as const)(
        "inlines remote image URLs for %s, which cannot fetch them",
        async (model) => {
            vi.spyOn(globalThis, "fetch").mockResolvedValue(
                new Response(PNG_BYTES, {
                    headers: { "content-type": "image/png" },
                }),
            );
            const { options } = resolveModelConfig([], { model });

            const result = await transform(
                imageMessage(["https://example.com/image.png"]),
                options,
            );

            const content = result.messages[0].content as {
                image_url: { url: string };
            }[];
            expect(content[0].image_url.url).toMatch(
                /^data:image\/png;base64,/,
            );
        },
    );

    it("inlines remote images on the reasoning Grok 4.20 deployment too", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(PNG_BYTES, {
                headers: { "content-type": "image/png" },
            }),
        );
        const { options } = resolveModelConfig([], {
            model: "x-ai/grok-4.20",
            reasoning_effort: "low",
        });
        const result = await transform(
            imageMessage(["https://example.com/image.png"]),
            options,
        );
        expect(JSON.stringify(result.messages)).toContain(
            "data:image/png;base64,",
        );
    });

    it("converts as many image URLs as Kimi K2.6 advertises, and no more", async () => {
        const model = "moonshotai/kimi-k2.6";
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async () =>
                new Response(PNG_BYTES, {
                    headers: { "content-type": "image/png" },
                }),
        );
        const { options } = resolveModelConfig([], { model });
        const limit = getRegistryModelDefinition(model).maxReferenceImages;
        if (!limit) throw new Error(`${model} declares no image limit`);
        const urls = (count: number) =>
            imageMessage(
                Array.from(
                    { length: count },
                    (_, index) => `https://example.com/${index}.png`,
                ),
            );

        const result = await transform(urls(limit), options);
        const content = result.messages[0].content as {
            image_url: { url: string };
        }[];
        expect(content).toHaveLength(limit);
        for (const part of content) {
            expect(part.image_url.url).toMatch(/^data:image\/png;base64,/);
        }

        await expect(transform(urls(limit + 1), options)).rejects.toMatchObject(
            {
                status: 400,
                errorCode: "image_too_large",
            },
        );
    });

    it("caps Amazon Nova 2 at the provider's documented 5 inline images", async () => {
        // AWS Nova 2 Developer Guide, multimodal-input limits table: images
        // embedded in the request are capped at 25 MB total and 5 objects.
        // The registry copied Claude-on-Bedrock's 20, so every 6-20 image
        // request downloads all sources and then deterministically 400s at AWS.
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(
                async () =>
                    new Response(PNG_BYTES, {
                        headers: { "content-type": "image/png" },
                    }),
            );
        const model = "amazon/nova-2-lite-v1";
        const { options } = resolveModelConfig([], { model });
        const urls = (count: number) =>
            imageMessage(
                Array.from(
                    { length: count },
                    (_, index) => `https://example.com/${index}.png`,
                ),
            );

        const result = await transform(urls(5), options);
        const content = result.messages[0].content as {
            image_url: { url: string };
        }[];
        expect(content).toHaveLength(5);
        for (const part of content) {
            expect(part.image_url.url).toMatch(/^data:image\/png;base64,/);
        }

        fetchMock.mockClear();
        await expect(transform(urls(6), options)).rejects.toMatchObject({
            status: 400,
            errorCode: "image_too_large",
        });
        expect(fetchMock).toHaveBeenCalledTimes(5);
    });

    it.each([401, 403, 404, 429, 500])(
        "returns 400 failed_to_download_image when the image host answers %i",
        async (upstreamStatus) => {
            vi.spyOn(globalThis, "fetch").mockResolvedValue(
                new Response("nope", { status: upstreamStatus }),
            );

            await expect(
                transform(
                    imageMessage(["https://example.com/image.png"]),
                    bedrockOptions,
                ),
            ).rejects.toMatchObject({
                status: 400,
                errorCode: "failed_to_download_image",
                upstreamStatus,
            });
        },
    );

    it("rejects non-image content before calling the provider", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response("<html></html>", {
                headers: { "content-type": "text/html" },
            }),
        );

        await expect(
            transform(
                imageMessage(["https://example.com/page.html"]),
                bedrockOptions,
            ),
        ).rejects.toMatchObject({
            status: 400,
            errorCode: "unsupported_image_media_type",
        });
    });

    it("rejects an image larger than the request budget", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(new Uint8Array([1, 2, 3]), {
                headers: {
                    "content-type": "image/png",
                    "content-length": String(21 * 1024 * 1024),
                },
            }),
        );

        await expect(
            transform(
                imageMessage(["https://example.com/huge.png"]),
                bedrockOptions,
            ),
        ).rejects.toMatchObject({
            status: 400,
            errorCode: "image_too_large",
        });
    });
});
