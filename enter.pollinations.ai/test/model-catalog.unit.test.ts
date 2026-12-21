import {
    fetchModelCatalog,
    getModelPricesFromCatalog,
    parseModelCatalogResponse,
} from "@frontend/components/models/model-catalog.ts";
import { describe, expect, it, vi } from "vitest";

vi.mock("../frontend/src/config.ts", () => ({
    config: {
        genBaseUrl: "https://gen.example",
    },
}));

it("fetches the full catalog for show-all without a separate health request", async () => {
    const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input) => {
            const url = new URL(String(input));
            expect(url.pathname).toBe("/models");
            expect(url.searchParams.get("reliability")).toBe("all");
            return Response.json([
                {
                    name: "example/model",
                    health: { status: "down", success_rate: 0, requests: 1 },
                },
            ]);
        });
    try {
        const catalog = await fetchModelCatalog({ refresh: true });
        expect(fetch).toHaveBeenCalled();
        expect(catalog[0].health).toEqual({
            status: "down",
            success_rate: 0,
            requests: 1,
        });
    } finally {
        fetch.mockRestore();
    }
});

it("keeps catalog health for filtering and status display", () => {
    const health = [
        { status: "healthy" as const, requests: 100, success_rate: 96 },
        { status: "degraded" as const, requests: 100, success_rate: 95 },
        { status: "down" as const, requests: 100, success_rate: 80 },
        { status: "unknown" as const, requests: 0, success_rate: null },
    ];
    const models = getModelPricesFromCatalog(
        health.map((entry, index) => ({
            name: `model-${index}`,
            category: "text" as const,
            health: entry,
        })),
    );
    expect(models.map((model) => model.health)).toEqual(health);
});

it("keeps search aliases but never transfers historical statistics to a new ID", () => {
    const catalog = [
        {
            name: "anthropic/claude-opus-5",
            category: "text" as const,
            aliases: ["claude-large", "claude-opus-4.8"],
        },
    ];
    const oldStats = { avgCost: 4, requestCount: 10, userCount: 3 };
    const [waiting] = getModelPricesFromCatalog(catalog, {
        "claude-large": oldStats,
    });
    expect(waiting.name).toBe(catalog[0].name);
    expect(waiting.aliases).toEqual(catalog[0].aliases);
    expect(waiting.realAvgCost).toBeUndefined();
    expect(waiting.users7d).toBeUndefined();

    const [current] = getModelPricesFromCatalog(catalog, {
        "claude-large": oldStats,
        "anthropic/claude-opus-5": {
            avgCost: 2,
            requestCount: 5,
            userCount: 2,
        },
    });
    expect(current.realAvgCost).toBe(2);
    expect(current.users7d).toBe(2);
});

it("maps only canonical media URLs to community model brand icons", () => {
    const iconUrl =
        "https://media.pollinations.ai/123e4567-e89b-12d3-a456-426614174000";
    const [model] = getModelPricesFromCatalog([
        {
            name: "owner/community-model",
            category: "text",
            community: true,
            brand_icon_url: iconUrl,
        },
    ]);
    const [unsafeModel] = getModelPricesFromCatalog([
        {
            name: "owner/unsafe-model",
            category: "text",
            community: true,
            brand_icon_url: "https://tracker.test/icon.svg",
        },
    ]);

    expect(model.brandIconUrl).toBe(iconUrl);
    expect(unsafeModel.brandIconUrl).toBeUndefined();
});

describe("parseModelCatalogResponse", () => {
    it("returns the array when entries have identifiable models", () => {
        const data = [
            { name: "openai/gpt-5.4-nano" },
            { id: "black-forest-labs/flux.1-schnell" },
        ];

        expect(parseModelCatalogResponse(data)).toEqual(data);
    });

    it("throws on a non-array response", () => {
        expect(() => parseModelCatalogResponse({ models: [] })).toThrow();
        expect(() => parseModelCatalogResponse(null)).toThrow();
    });

    it("throws on an empty array", () => {
        expect(() => parseModelCatalogResponse([])).toThrow();
    });

    it("throws when every entry lacks a name and id", () => {
        expect(() =>
            parseModelCatalogResponse([{ title: "Mystery" }, {}]),
        ).toThrow();
    });
});

it("carries arbitrary public pricing variants and adjustments into the UI", () => {
    const [model] = getModelPricesFromCatalog([
        {
            name: "any-model",
            category: "text",
            pricing: {
                currency: "pollen",
                promptTextTokens: "0.000001",
            },
            pricing_variants: [
                {
                    name: "alternate",
                    label: "Alternate",
                    description: "Provider-selected alternate pricing",
                    pricing: {
                        currency: "pollen",
                        promptTextTokens: "0.000002",
                    },
                },
            ],
            pricing_default_label: "Standard context",
            pricing_adjustments: [
                {
                    name: "provider.adjustment.v1",
                    label: "Search",
                    kind: "search_request",
                    price: "12",
                    currency: "pollen",
                    quantity: 1_000,
                    unit: "requests",
                    option: {
                        group: "search_context",
                        value: "high",
                        label: "High search context",
                    },
                },
            ],
        },
    ]);

    expect(model).toMatchObject({
        name: "any-model",
        priceDefaultLabel: "Standard context",
        priceVariants: [
            {
                name: "alternate",
                label: "Alternate",
                prices: [{ direction: "input", price: "2.0", unit: "token" }],
            },
        ],
        priceAdjustments: [
            {
                name: "provider.adjustment.v1",
                label: "Search",
                price: "12",
                quantity: 1_000,
                unit: "requests",
            },
        ],
    });
});

it("adds rolling user counts from public model stats", () => {
    const [model] = getModelPricesFromCatalog(
        [{ name: "popular-model", category: "text" }],
        {
            "popular-model": {
                avgCost: 0,
                requestCount: 100,
                userCount: 12,
            },
        },
    );

    expect(model).toMatchObject({
        name: "popular-model",
        users7d: 12,
    });
    expect(model.realAvgCost).toBeUndefined();
});

it("does not label provider-cost-only pricing as free", () => {
    const adjustment = {
        name: "provider.units.v1",
        label: "Provider cost",
        kind: "video",
        price: "1",
        currency: "pollen" as const,
        quantity: 1,
        unit: "USD",
    };
    const [paid, free] = getModelPricesFromCatalog([
        {
            name: "provider-cost-video",
            category: "video",
            pricing: { currency: "pollen" },
            pricing_adjustments: [adjustment],
        },
        {
            name: "free-video",
            category: "video",
            pricing: { currency: "pollen" },
            pricing_adjustments: [{ ...adjustment, price: "0" }],
        },
    ]);
    expect(paid.free).toBe(false);
    expect(paid.prices).toEqual([]);
    expect(paid.priceAdjustments).toEqual([adjustment]);
    expect(free.free).toBe(true);
});

it("preserves a community author's capabilities description when its separator does not follow the title", () => {
    // The community model form accepts title and description independently;
    // descriptions describe capabilities, not a repeated model title.
    const [model] = getModelPricesFromCatalog([
        {
            name: "community/owner/translator",
            title: "Translator",
            community: true,
            category: "text",
            description:
                "Multilingual translation - preserves formatting and tone",
        },
    ]);
    expect(model.description).toBe(
        "Multilingual translation - preserves formatting and tone",
    );
});

it("derives Play options from the catalog, including native formats and paired frames", () => {
    const [image, video, audio] = getModelPricesFromCatalog([
        {
            name: "sample/image",
            category: "image",
            input_modalities: ["image"],
            max_reference_images: 1,
            resolutions: ["4K"],
            output_formats: {
                gif: { mode: "selectable", input_modalities: ["text"] },
                svg: { mode: "selectable", input_modalities: ["text"] },
            },
        },
        {
            name: "sample/video",
            category: "video",
            video_capabilities: [
                "end_frame",
                "audio_output",
                "reference_videos",
            ],
        },
        {
            name: "sample/audio",
            category: "audio",
            supported_endpoints: [
                "/v1/audio/speech",
                "/v1/audio/transcriptions",
            ],
        },
    ]);
    expect(image.shortcuts).toEqual(["edit", "gif", "4k"]);
    expect(video.shortcuts).toEqual(["reference_videos", "audio_output"]);
    expect(audio.shortcuts).toEqual(["transcribe"]);
});

it("ranks measured peers in the same category and source for Fast", () => {
    const models = getModelPricesFromCatalog(
        [0, 1, 2, 3, 4, 5].map((i) => ({
            name: String(i),
            category: i === 4 ? "video" : "image",
            community: i === 5,
        })),
        Object.fromEntries(
            [100, 300, 400, 600, 10, 20].map((avgResponseMs, i) => [
                String(i),
                { avgResponseMs, avgCost: 0, requestCount: 1 },
            ]),
        ),
    );
    expect(
        models
            .filter((model) => model.shortcuts?.includes("fast"))
            .map((model) => model.name),
    ).toEqual(["0"]);
});

it("allows edits with unspecified image limits but respects explicit zero and text-only models", () => {
    const [unspecified, zero, textOnly] = getModelPricesFromCatalog([
        {
            name: "community/editor",
            community: true,
            category: "image",
            input_modalities: ["image"],
        },
        {
            name: "community/disabled",
            community: true,
            category: "image",
            input_modalities: ["image"],
            max_reference_images: 0,
        },
        {
            name: "community/generator",
            community: true,
            category: "image",
            input_modalities: ["text"],
            max_reference_images: 1,
        },
    ]);
    expect(unspecified.shortcuts).toContain("edit");
    expect(zero.shortcuts).not.toContain("edit");
    expect(textOnly.shortcuts).not.toContain("edit");
});

it("derives additional filters only from explicitly declared metadata", () => {
    const [image, video, speech, threeD, text, unknown] =
        getModelPricesFromCatalog([
            {
                name: "studio/image",
                category: "image",
                input_modalities: ["image"],
                max_reference_images: 3,
                resolutions: ["2K"],
            },
            {
                name: "studio/video",
                category: "video",
                video_tasks: ["edit", "extend"],
                resolutions: ["1080p"],
                video_capabilities: [
                    "start_frame",
                    "reference_images",
                    "reference_audios",
                ],
            },
            {
                name: "studio/audio",
                category: "audio",
                supported_endpoints: [
                    "/v1/audio/speech",
                    "/v1/audio/speech/with-timestamps",
                ],
                voices: ["a", "b"],
            },
            {
                name: "studio/3d",
                category: "3d",
                input_modalities: ["image"],
                max_reference_images: 2,
            },
            {
                name: "studio/text",
                category: "text",
                supported_parameters: [
                    "structured_outputs",
                    "parallel_tool_calls",
                ],
            },
            {
                name: "studio/4k",
                category: "video",
                description: "Edit and extend at 1080p",
                input_modalities: ["image"],
            },
        ]);
    expect(image.shortcuts).toEqual(
        expect.arrayContaining(["multiple_images", "2k"]),
    );
    expect(video.shortcuts).toEqual(
        expect.arrayContaining([
            "reference_images",
            "reference_audios",
            "start_frame",
            "1080p",
            "video_edit",
            "extend",
        ]),
    );
    expect(video.shortcuts).not.toContain("end_frame");
    expect(speech.shortcuts).toEqual(
        expect.arrayContaining(["timestamps", "multiple_voices"]),
    );
    expect(threeD.shortcuts).toContain("multiple_images");
    expect(text.shortcuts).toEqual(
        expect.arrayContaining(["structured_output", "parallel_tool_calls"]),
    );
    expect(unknown.shortcuts).toEqual([]);
});
