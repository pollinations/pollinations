import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthResult } from "../../src/image/createAndReturnImages.ts";
import { syncImageEnv } from "../../src/image/env.ts";
import {
    callAzureFlux2,
    callAzureFlux11Pro,
    callAzureFluxKontext,
} from "../../src/image/models/azureFluxKontextModel.ts";
import type { ImageParams } from "../../src/image/params.ts";

import { mockImageProviderFetch } from "./mockImageProviderFetch.ts";

const ENDPOINT =
    "https://myceli-prod-eastus.cognitiveservices.azure.com/providers/blackforestlabs/v1/flux-kontext-pro?api-version=preview";
const INPUT_IMAGE_URL = "https://example.com/reference.jpg";
const INPUT_IMAGE = Buffer.from([0xff, 0xd8, 0xff, 0xdb]);
const OUTPUT_IMAGE = Buffer.from("kontext-output");
const USER_INFO = {} as AuthResult;

const baseParams: ImageParams = {
    model: "black-forest-labs/flux.1-kontext-pro",
    width: 1024,
    height: 1024,
    dimensionsExplicit: false,
    seed: 42,
    safe: false,
    quality: "medium",
    image: [],
    transparent: false,
    reasoning: "balanced",
    audio: false,
    duration: 0,
};

beforeEach(() => {
    syncImageEnv(
        {
            AZURE_MYCELI_PROD_API_KEY: "test-azure-key",
            AZURE_MYCELI_PROD_SWEDEN_API_KEY: "test-sweden-key",
        } as CloudflareBindings,
        ["AZURE_MYCELI_PROD_API_KEY", "AZURE_MYCELI_PROD_SWEDEN_API_KEY"],
    );
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe("callAzureFluxKontext", () => {
    it("generates through the Azure BFL route with the requested aspect ratio", async () => {
        let requestBody: Record<string, unknown> | undefined;
        const fetchSpy = mockImageProviderFetch().mockImplementation(
            async (url, init) => {
                expect(url.toString()).toBe(ENDPOINT);
                expect(init?.headers).toMatchObject({
                    Authorization: "Bearer test-azure-key",
                    "Content-Type": "application/json",
                });
                requestBody = JSON.parse(init?.body as string);
                return Response.json({
                    data: [{ b64_json: OUTPUT_IMAGE.toString("base64") }],
                });
            },
        );

        const result = await callAzureFluxKontext(
            "wide landscape",
            { ...baseParams, width: 1792, height: 1024 },
            USER_INFO,
        );

        expect(fetchSpy).toHaveBeenCalledOnce();
        expect(requestBody).toEqual({
            prompt: "wide landscape",
            model: "FLUX.1-Kontext-pro",
            output_format: "png",
            num_images: 1,
            aspect_ratio: "7:4",
        });
        expect(result.buffer.equals(OUTPUT_IMAGE)).toBe(true);
        expect(result.trackingData).toMatchObject({
            actualModel: "black-forest-labs/flux.1-kontext-pro",
            usage: { completionImageTokens: 1 },
        });
    });

    it("edits through the same route with the safety-checked image as base64", async () => {
        let requestBody: Record<string, unknown> | undefined;
        mockImageProviderFetch().mockImplementation(async (url, init) => {
            if (url.toString() === INPUT_IMAGE_URL) {
                return new Response(INPUT_IMAGE, {
                    headers: { "Content-Type": "image/jpeg" },
                });
            }
            expect(url.toString()).toBe(ENDPOINT);
            requestBody = JSON.parse(init?.body as string);
            return Response.json({
                data: [{ b64_json: OUTPUT_IMAGE.toString("base64") }],
            });
        });

        await callAzureFluxKontext(
            "make it red",
            { ...baseParams, image: [INPUT_IMAGE_URL] },
            USER_INFO,
        );

        expect(requestBody).toEqual({
            prompt: "make it red",
            model: "FLUX.1-Kontext-pro",
            output_format: "png",
            num_images: 1,
            input_image: INPUT_IMAGE.toString("base64"),
        });
    });

    it("preserves upstream client errors", async () => {
        mockImageProviderFetch().mockResolvedValue(
            Response.json(
                { error: { message: "aspect ratio is out of range" } },
                {
                    status: 400,
                    headers: { "x-ms-request-id": "azure-request-400" },
                },
            ),
        );

        await expect(
            callAzureFluxKontext("bad ratio", baseParams, USER_INFO),
        ).rejects.toMatchObject({
            status: 400,
            upstreamStatus: 400,
            requestUrl: new URL(ENDPOINT),
            upstreamHeaders: { "x-ms-request-id": "azure-request-400" },
        });
    });

    it("maps moderation-worded upstream client errors to content policy", async () => {
        mockImageProviderFetch().mockResolvedValue(
            Response.json(
                { error: { message: "Request blocked by content filter" } },
                {
                    status: 400,
                    headers: {
                        "x-ms-request-id": "azure-request-filtered-400",
                    },
                },
            ),
        );

        await expect(
            callAzureFluxKontext("blocked output", baseParams, USER_INFO),
        ).rejects.toMatchObject({
            status: 422,
            upstreamStatus: 400,
            errorCode: "content_policy_violation",
            requestUrl: new URL(ENDPOINT),
            upstreamHeaders: {
                "x-ms-request-id": "azure-request-filtered-400",
            },
        });
    });

    it("maps a filtered successful response without removing provider diagnostics", async () => {
        mockImageProviderFetch().mockResolvedValue(
            Response.json(
                {
                    prompt: "private prompt must not be logged",
                    data: [
                        {
                            finish_reason: "content_filter",
                            content_filter_results: {
                                sexual: { filtered: true, severity: "high" },
                            },
                            revised_prompt: "private rewritten prompt",
                        },
                    ],
                },
                { headers: { "x-ms-request-id": "azure-request-filtered" } },
            ),
        );

        const error = await callAzureFluxKontext(
            "filtered request",
            baseParams,
            USER_INFO,
        ).catch((caught) => caught);

        expect(error).toMatchObject({
            status: 422,
            upstreamStatus: 200,
            errorCode: "content_policy_violation",
            requestUrl: new URL(ENDPOINT),
            upstreamHeaders: {
                "x-ms-request-id": "azure-request-filtered",
            },
        });
        expect(JSON.parse(error.responseBody)).toMatchObject({
            data: [
                {
                    finish_reason: "content_filter",
                    content_filter_results: {
                        sexual: { filtered: true, severity: "high" },
                    },
                    revised_prompt: "private rewritten prompt",
                },
            ],
            prompt: "private prompt must not be logged",
        });
    });

    it("preserves the complete response when Azure returns no image", async () => {
        mockImageProviderFetch().mockResolvedValue(
            Response.json(
                {
                    data: [
                        {
                            source_url: "https://private.example/source.png",
                            unexpected: "metadata only",
                        },
                    ],
                    message: "generation completed without an image",
                },
                { headers: { "x-ms-request-id": "azure-request-empty" } },
            ),
        );

        const error = await callAzureFluxKontext(
            "unexpected response",
            baseParams,
            USER_INFO,
        ).catch((caught) => caught);

        expect(error).toMatchObject({
            status: 502,
            message: "Azure Flux Kontext returned no image",
            upstreamStatus: 200,
            requestUrl: new URL(ENDPOINT),
            upstreamHeaders: { "x-ms-request-id": "azure-request-empty" },
        });
        expect(JSON.parse(error.responseBody)).toMatchObject({
            data: [
                {
                    source_url: "https://private.example/source.png",
                    unexpected: "metadata only",
                },
            ],
            message: "generation completed without an image",
        });
    });
});

describe("callAzureFlux11Pro", () => {
    it.each([
        [
            "black-forest-labs/flux.1.1-pro",
            "myceli-prod-eastus",
            "test-azure-key",
        ],
        [
            "black-forest-labs/flux.1.1-pro:azure:sweden",
            "myceli-prod-swedencentral",
            "test-sweden-key",
        ],
    ] as const)(
        "routes %s with exact dimensions, seed, and flat image usage",
        async (model, resource, apiKey) => {
            const fetchSpy = mockImageProviderFetch().mockImplementation(
                async (url, init) => {
                    expect(url.toString()).toBe(
                        `https://${resource}.cognitiveservices.azure.com/providers/blackforestlabs/v1/flux-pro-1.1?api-version=preview`,
                    );
                    expect(init?.headers).toMatchObject({
                        Authorization: `Bearer ${apiKey}`,
                    });
                    expect(JSON.parse(init?.body as string)).toEqual({
                        model: "FLUX-1.1-pro",
                        prompt: "blue ceramic teapot",
                        width: 768,
                        height: 1024,
                        seed: 42,
                        output_format: "png",
                        num_images: 1,
                    });
                    return Response.json({
                        data: [{ b64_json: OUTPUT_IMAGE.toString("base64") }],
                    });
                },
            );

            const result = await callAzureFlux11Pro(
                "blue ceramic teapot",
                { ...baseParams, model, width: 768 },
                USER_INFO,
            );

            expect(fetchSpy).toHaveBeenCalledOnce();
            expect(result.buffer.equals(OUTPUT_IMAGE)).toBe(true);
            expect(result.trackingData).toMatchObject({
                actualModel: model,
                usage: { completionImageTokens: 1 },
            });
        },
    );

    it.each([
        [{ width: 257 }, "multiples of 32"],
        [{ image: [INPUT_IMAGE_URL] as string[] }, "text-to-image"],
        [{ guidance_scale: 4.5 }, "guidance_scale"],
    ] as const)(
        "rejects unsupported parameters with a useful 400",
        async (overrides, message) => {
            const fetchSpy = mockImageProviderFetch();
            await expect(
                callAzureFlux11Pro(
                    "blue ceramic teapot",
                    {
                        ...baseParams,
                        model: "black-forest-labs/flux.1.1-pro",
                        ...overrides,
                    },
                    USER_INFO,
                ),
            ).rejects.toMatchObject({
                status: 400,
                message: expect.stringContaining(message),
            });
            expect(fetchSpy).not.toHaveBeenCalled();
        },
    );

    it("preserves provider content-filter errors", async () => {
        mockImageProviderFetch().mockResolvedValue(
            Response.json(
                { error: { message: "Request blocked by content filter" } },
                { status: 400 },
            ),
        );

        await expect(
            callAzureFlux11Pro(
                "unsafe request",
                { ...baseParams, model: "black-forest-labs/flux.1.1-pro" },
                USER_INFO,
            ),
        ).rejects.toMatchObject({
            status: 422,
            errorCode: "content_policy_violation",
        });
    });

    it("maps an explicit refusal to a content policy error", async () => {
        mockImageProviderFetch().mockResolvedValue(
            Response.json({ data: [], stop_reason: "refusal" }),
        );

        await expect(
            callAzureFlux11Pro(
                "refused request",
                { ...baseParams, model: "black-forest-labs/flux.1.1-pro" },
                USER_INFO,
            ),
        ).rejects.toMatchObject({
            status: 422,
            upstreamStatus: 200,
            errorCode: "content_policy_violation",
        });
    });
});

describe("callAzureFlux2", () => {
    it.each([
        ["black-forest-labs/flux.2-pro", "FLUX.2-pro", "flux-2-pro"],
        ["black-forest-labs/flux.2-flex", "FLUX.2-flex", "flux-2-flex"],
    ] as const)(
        "routes %s with exact dimensions and provider-reported megapixels",
        async (model, upstreamModel, modelPath) => {
            let requestBody: Record<string, unknown> | undefined;
            mockImageProviderFetch().mockImplementation(async (url, init) => {
                expect(url.toString()).toBe(
                    `https://myceli-prod-eastus.cognitiveservices.azure.com/providers/blackforestlabs/v1/${modelPath}?api-version=preview`,
                );
                requestBody = JSON.parse(init?.body as string);
                return Response.json({
                    data: [{ b64_json: OUTPUT_IMAGE.toString("base64") }],
                    request_meta: {
                        cost:
                            model === "black-forest-labs/flux.2-pro" ? 4.5 : 10,
                        input_mp: 0,
                        output_mp: 1.5,
                    },
                });
            });

            const result = await callAzureFlux2(
                "wide landscape",
                {
                    ...baseParams,
                    model,
                    width: 1008,
                    height: 752,
                    guidance_scale: 4.5,
                },
                USER_INFO,
            );

            expect(requestBody).toEqual({
                prompt: "wide landscape",
                model: upstreamModel,
                width: 1008,
                height: 752,
                seed: 42,
                guidance: 4.5,
                output_format: "png",
                num_images: 1,
            });
            expect(result.buffer.equals(OUTPUT_IMAGE)).toBe(true);
            expect(result.trackingData).toEqual({
                actualModel: model,
                usage: { completionImageTokens: 2 },
            });
        },
    );

    it("forwards multiple references and bills Azure's rounded input units", async () => {
        const secondInputUrl = "https://example.com/reference-2.jpg";
        let requestBody: Record<string, unknown> | undefined;
        mockImageProviderFetch().mockImplementation(async (url, init) => {
            if ([INPUT_IMAGE_URL, secondInputUrl].includes(url.toString())) {
                return new Response(INPUT_IMAGE, {
                    headers: { "Content-Type": "image/jpeg" },
                });
            }
            requestBody = JSON.parse(init?.body as string);
            return Response.json({
                data: [{ b64_json: OUTPUT_IMAGE.toString("base64") }],
                request_meta: { cost: 6, input_mp: 2, output_mp: 1 },
            });
        });

        const result = await callAzureFlux2(
            "combine them",
            {
                ...baseParams,
                model: "black-forest-labs/flux.2-pro",
                image: [INPUT_IMAGE_URL, secondInputUrl],
            },
            USER_INFO,
        );

        expect(requestBody).toMatchObject({
            input_image: INPUT_IMAGE.toString("base64"),
            input_image_2: INPUT_IMAGE.toString("base64"),
        });
        expect(result.trackingData.usage).toEqual({
            promptImageTokens: 2,
            completionImageTokens: 1,
        });
    });

    it.each([[{ width: 1000, height: 750 }, "multiples of 16px"]])(
        "rejects unsupported dimensions",
        async (dimensions, message) => {
            await expect(
                callAzureFlux2(
                    "invalid size",
                    {
                        ...baseParams,
                        ...dimensions,
                        model: "black-forest-labs/flux.2-pro",
                    },
                    USER_INFO,
                ),
            ).rejects.toMatchObject({
                status: 400,
                message: expect.stringContaining(message),
            });
        },
    );

    it("fails safely when Azure omits billing metadata", async () => {
        mockImageProviderFetch().mockResolvedValue(
            Response.json({
                data: [{ b64_json: OUTPUT_IMAGE.toString("base64") }],
            }),
        );

        await expect(
            callAzureFlux2(
                "missing usage",
                { ...baseParams, model: "black-forest-labs/flux.2-flex" },
                USER_INFO,
            ),
        ).rejects.toMatchObject({
            status: 502,
            message: "Azure FLUX.2 Flex returned no billing metadata",
        });
    });

    it("maps a filtered response to a content policy error", async () => {
        mockImageProviderFetch().mockResolvedValue(
            Response.json({
                data: [
                    {
                        finish_reason: "content_filter",
                        content_filter_results: {
                            violence: { filtered: true, severity: "high" },
                        },
                    },
                ],
            }),
        );

        await expect(
            callAzureFlux2(
                "filtered request",
                { ...baseParams, model: "black-forest-labs/flux.2-pro" },
                USER_INFO,
            ),
        ).rejects.toMatchObject({
            status: 422,
            upstreamStatus: 200,
            errorCode: "content_policy_violation",
        });
    });
});

describe("Azure Flux malformed success bodies", () => {
    it.each([
        ["Kontext", () => callAzureFluxKontext("x", baseParams, USER_INFO)],
        [
            "FLUX 1.1 Pro",
            () =>
                callAzureFlux11Pro(
                    "x",
                    {
                        ...baseParams,
                        model: "black-forest-labs/flux.1.1-pro",
                    },
                    USER_INFO,
                ),
        ],
        [
            "FLUX.2",
            () =>
                callAzureFlux2(
                    "x",
                    {
                        ...baseParams,
                        model: "black-forest-labs/flux.2-pro",
                    },
                    USER_INFO,
                ),
        ],
    ])("rejects a null %s body as a typed 502", async (_name, run) => {
        mockImageProviderFetch().mockResolvedValue(Response.json(null));

        await expect(run()).rejects.toMatchObject({
            status: 502,
            upstreamStatus: 200,
        });
    });

    it("rejects an unsafe input image as typed 422 content_policy_violation before calling Azure", async () => {
        const providerCall = vi.fn(() => {
            throw new Error("provider should not be called");
        });
        vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0]) => {
            const url = new URL(input instanceof Request ? input.url : input);
            if (url.toString() === INPUT_IMAGE_URL) {
                return Promise.resolve(
                    new Response(INPUT_IMAGE, {
                        headers: { "Content-Type": "image/jpeg" },
                    }),
                );
            }
            if (url.pathname === "/contentsafety/text:analyze") {
                return Promise.resolve(
                    Response.json({ categoriesAnalysis: [] }),
                );
            }
            if (url.pathname === "/contentsafety/image:analyze") {
                return Promise.resolve(
                    Response.json({
                        categoriesAnalysis: [
                            { category: "Sexual", severity: 6 },
                        ],
                    }),
                );
            }
            return providerCall();
        });

        await expect(
            callAzureFlux2(
                "edit",
                {
                    ...baseParams,
                    model: "black-forest-labs/flux.2-pro",
                    image: [INPUT_IMAGE_URL],
                },
                USER_INFO,
            ),
        ).rejects.toMatchObject({
            status: 422,
            errorCode: "content_policy_violation",
            upstreamStatus: undefined,
        });
        expect(providerCall).not.toHaveBeenCalled();
    });
});
