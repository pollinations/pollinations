import { afterEach, describe, expect, it, vi } from "vitest";
import {
    communityEndpointPrices,
    staticFallbackRejection,
} from "../../shared/community-endpoints.ts";
import { modelInfoFromDefinition } from "../../shared/registry/model-info.ts";
import {
    calculateCost,
    calculatePrice,
    calculateUsageBilling,
    getModels,
    getRegistryModelDefinition,
    type ModelDefinition,
    type ModelName,
    totalPromptTokens,
} from "../../shared/registry/registry.ts";
import { responsesUsageToUsage } from "../../shared/registry/usage-headers.ts";

type BillingArgs = Parameters<typeof calculateUsageBilling>[0];

function bill(
    model: ModelName,
    usage: BillingArgs["usage"],
    input?: BillingArgs["input"],
) {
    return calculateUsageBilling({
        model,
        usage,
        servedBy: getRegistryModelDefinition(model),
        input,
    });
}

function fallbackBill(
    model: ModelName,
    servedBy: ModelName,
    usage: BillingArgs["usage"],
    input?: BillingArgs["input"],
) {
    return calculateUsageBilling({
        model,
        usage,
        servedBy: getRegistryModelDefinition(servedBy),
        quotedBy: getRegistryModelDefinition(model),
        input,
    });
}

// Vitest 4 reuses an existing spy, so each test restores its console spies.
afterEach(() => {
    vi.restoreAllMocks();
});

describe("long-context cost variants", () => {
    it.each([
        [198_999, undefined, 0.399698, 0.2997735],
        [199_000, "long_context", 0.7994, 0.59955],
        [199_001, "long_context", 0.799404, 0.599553],
    ] as const)(
        "Grok reprices all billed tokens at %s uncached prompt tokens",
        (prompt, variant, cost, price) => {
            const usage = {
                promptTextTokens: prompt - 100,
                promptImageTokens: 100,
                promptCachedTokens: 1000,
                completionTextTokens: 100,
                completionReasoningTokens: 100,
            };
            const billing = bill("x-ai/grok-4.7", usage);
            expect(billing.costVariant).toBe(variant);
            expect(billing.cost.totalCost).toBeCloseTo(cost, 10);
            expect(billing.price.totalPrice).toBeCloseTo(price, 8);
            const fallback = fallbackBill(
                "x-ai/grok-4.7",
                "x-ai/grok-4.7:xai",
                usage,
            );
            expect(fallback.cost.totalCost).toBeCloseTo(cost, 10);
            expect(fallback.price).toEqual(billing.price);
            expect(fallback.servedPrice).toBeCloseTo(price, 8);
            expect(fallback.priceDefinition).toEqual(billing.priceDefinition);
        },
    );

    it("publishes the same long-context customer rates for Grok's routes", () => {
        const info = modelInfoFromDefinition(
            "x-ai/grok-4.7",
            getRegistryModelDefinition("x-ai/grok-4.7"),
        );
        const direct = modelInfoFromDefinition(
            "x-ai/grok-4.7:xai",
            getRegistryModelDefinition("x-ai/grok-4.7:xai"),
        );
        expect(info.pricing).toEqual(direct.pricing);
        expect(info.pricing_variants?.[0].pricing).toEqual(
            direct.pricing_variants?.[0].pricing,
        );
        expect(info.pricing_variants?.[0].pricing).not.toEqual(info.pricing);
    });

    it.each([
        ["openai/gpt-5.4", 272_000],
        ["openai/gpt-5.5", 272_000],
        ["pollinations/midijourney-large", 272_000],
        ["openai/gpt-5.6-sol", 272_000],
        ["openai/gpt-5.6-terra", 272_000],
        ["openai/gpt-5.6-luna", 272_000],
        ["openai/gpt-6-astra", 272_000],
    ] satisfies [ModelName, number][])(
        "%s uses a strict greater-than boundary",
        (model, threshold) => {
            expect(
                bill(model, { promptTextTokens: threshold - 1 }).costVariant,
            ).toBeUndefined();
            expect(
                bill(model, { promptTextTokens: threshold }).costVariant,
            ).toBeUndefined();
            expect(
                bill(model, { promptTextTokens: threshold + 1 }).costVariant,
            ).toBe("long_context");
        },
    );

    it("Gemini 3.1 Pro uses Vertex's strict 200K boundary", () => {
        expect(
            bill("google/gemini-3.1-pro-preview", {
                promptTextTokens: 200_000,
            }).costVariant,
        ).toBeUndefined();
        expect(
            bill("google/gemini-3.1-pro-preview", {
                promptTextTokens: 200_001,
            }).costVariant,
        ).toBe("long_context");
    });

    it("Gemini 3.1 Pro's OpenRouter fallback keeps the inclusive 200K boundary", () => {
        expect(
            bill("google/gemini-3.1-pro-preview:openrouter:vertex-global", {
                promptTextTokens: 199_999,
            }).costVariant,
        ).toBeUndefined();
        expect(
            bill("google/gemini-3.1-pro-preview:openrouter:vertex-global", {
                promptTextTokens: 200_000,
            }).costVariant,
        ).toBe("long_context");
    });

    it("Qwen3.7 Plus uses Alibaba's exclusive 256K boundary and its fallback OpenRouter's inclusive one", () => {
        expect(
            bill("qwen/qwen3.7-plus", {
                promptTextTokens: 256_000,
            }).costVariant,
        ).toBeUndefined();
        expect(
            bill("qwen/qwen3.7-plus:openrouter:alibaba", {
                promptTextTokens: 256_000,
            }).costVariant,
        ).toBe("long_context");
        expect(
            bill("qwen/qwen3.7-plus", {
                promptTextTokens: 256_001,
            }).costVariant,
        ).toBe("long_context");
    });

    it.each([
        [31_999, undefined],
        [32_000, "context_32k"],
        [32_001, "context_32k"],
        [255_999, "context_32k"],
        [256_000, "context_256k"],
        [256_001, "context_256k"],
    ] as const)(
        "Qwen3.7 Flash OpenRouter fallback selects the expected sheet at %s prompt tokens",
        (promptTextTokens, expectedVariant) => {
            expect(
                bill("qwen/qwen3.7-flash:openrouter:alibaba", {
                    promptTextTokens,
                }).costVariant,
            ).toBe(expectedVariant);
        },
    );

    it("Qwen3.7 Flash OpenRouter fallback counts cached and media tokens toward its tiers", () => {
        expect(
            bill("qwen/qwen3.7-flash:openrouter:alibaba", {
                promptTextTokens: 20_000,
                promptCachedTokens: 5_000,
                promptCacheWriteTokens: 2_000,
                promptImageTokens: 2_000,
                promptVideoTokens: 3_000,
            }).costVariant,
        ).toBe("context_32k");
        expect(
            bill("qwen/qwen3.7-flash:openrouter:alibaba", {
                promptTextTokens: 200_000,
                promptCachedTokens: 20_000,
                promptCacheWriteTokens: 10_000,
                promptImageTokens: 10_000,
                promptVideoTokens: 16_000,
            }).costVariant,
        ).toBe("context_256k");
    });

    it("Qwen3.7 Flash OpenRouter fallback applies every advertised token rate per tier", () => {
        const expectedRates = [
            [
                31_999,
                undefined,
                {
                    promptTextTokens: 0.03,
                    promptCachedTokens: 0.006,
                    promptCacheWriteTokens: 0.038,
                    promptImageTokens: 0.03,
                    promptVideoTokens: 0.03,
                    completionTextTokens: 0.13,
                },
            ],
            [
                32_000,
                "context_32k",
                {
                    promptTextTokens: 0.1,
                    promptCachedTokens: 0.02,
                    promptCacheWriteTokens: 0.125,
                    promptImageTokens: 0.1,
                    promptVideoTokens: 0.1,
                    completionTextTokens: 0.4,
                },
            ],
            [
                256_000,
                "context_256k",
                {
                    promptTextTokens: 0.2,
                    promptCachedTokens: 0.04,
                    promptCacheWriteTokens: 0.25,
                    promptImageTokens: 0.2,
                    promptVideoTokens: 0.2,
                    completionTextTokens: 0.8,
                },
            ],
        ] as const;

        for (const [promptTextTokens, variant, rates] of expectedRates) {
            const billing = bill("qwen/qwen3.7-flash:openrouter:alibaba", {
                promptTextTokens,
            });
            expect(billing.costVariant).toBe(variant);
            for (const [usageType, perMillionTokens] of Object.entries(rates)) {
                expect(
                    billing.priceDefinition[
                        usageType as keyof typeof billing.priceDefinition
                    ],
                ).toBeCloseTo((perMillionTokens / 1e6) * 1.055, 15);
            }
        }
    });

    it.each([
        [32_000, undefined],
        [32_001, "context_32k"],
        [256_000, "context_32k"],
        [256_001, "context_256k"],
    ] as const)(
        "direct Alibaba uses its strict tier boundary at %s prompt tokens",
        (promptTextTokens, expectedVariant) => {
            expect(
                bill("qwen/qwen3.7-flash", { promptTextTokens }).costVariant,
            ).toBe(expectedVariant);
        },
    );

    it.each([
        [256_000, false, undefined, 0.064],
        [256_000, true, "explicit_cache", 0.032],
        [256_001, false, "long_context", 0.192],
        [256_001, true, "long_context_explicit_cache", 0.096],
    ] as const)(
        "Qwen3.7 Plus bills %s cached tokens (explicit: %s) from the %s sheet",
        (promptCachedTokens, hasExplicitCacheHit, variant, rate) => {
            const billing = fallbackBill(
                "qwen/qwen3.7-plus",
                "qwen/qwen3.7-plus",
                { promptCachedTokens },
                { hasExplicitCacheHit },
            );
            expect(billing.costVariant).toBe(variant);
            expect(billing.price.totalPrice).toBeCloseTo(
                (promptCachedTokens * rate) / 1e6,
                7,
            );
        },
    );

    it("records OpenRouter fallback cost while retaining the direct explicit-cache quote", () => {
        const billing = fallbackBill(
            "qwen/qwen3.7-flash",
            "qwen/qwen3.7-flash:openrouter:alibaba",
            { promptCachedTokens: 10_000 },
            { hasExplicitCacheHit: true },
        );

        expect(billing.cost.totalCost).toBeCloseTo(0.00006 * 1.055, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.00003, 12);
        expect(billing.servedPrice).toBeCloseTo(0.00006 * 1.055, 12);
    });

    it("keeps the Llama Scout quote and records direct DeepInfra priority cost", () => {
        const billing = fallbackBill(
            "meta/llama-4-scout",
            "meta/llama-4-scout:deepinfra:priority",
            {
                promptTextTokens: 1_000_000,
                promptImageTokens: 1_000_000,
                completionTextTokens: 1_000_000,
            },
        );

        expect(billing.cost.totalCost).toBeCloseTo(0.75, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.5, 12);
        expect(billing.servedPrice).toBeCloseTo(0.75, 12);
        expect(billing.cost.totalCost - billing.price.totalPrice).toBeCloseTo(
            0.75 - 0.5,
            12,
        );
    });

    it("reprices the whole GPT-5.5 request one token above 272K", () => {
        const billing = bill("openai/gpt-5.5", {
            promptTextTokens: 272_001,
            promptCachedTokens: 10_000,
            completionTextTokens: 1_000,
        });

        expect(billing.costVariant).toBe("long_context");
        expect(billing.cost.totalCost).toBeCloseTo(
            272_001 * (10 / 1e6) + 10_000 * (1 / 1e6) + 1_000 * (45 / 1e6),
            12,
        );
        expect(billing.priceDefinition).toMatchObject({
            promptTextTokens: (10 / 1e6) * 0.75,
            promptCachedTokens: (1 / 1e6) * 0.75,
            completionTextTokens: (45 / 1e6) * 0.75,
        });
    });

    it.each([
        ["openai/gpt-5.6-sol", 10, 1, 12.5, 45, 0.75],
        ["openai/gpt-5.6-terra", 4, 0.4, 5, 18, 0.75],
        ["openai/gpt-5.6-luna", 0.4, 0.04, 0.5, 1.8, 0.75],
        ["openai/gpt-6-astra", 20, 2, 25, 75, 0.75],
    ] satisfies [ModelName, number, number, number, number, number][])(
        "%s applies every Azure long-context meter to the full request",
        (model, input, cached, cacheWrite, output, multiplier) => {
            const billing = bill(model, {
                promptTextTokens: 272_001,
                promptCachedTokens: 1_000,
                promptCacheWriteTokens: 1_000,
                completionTextTokens: 1_000,
            });

            expect(billing.costVariant).toBe("long_context");
            expect(billing.priceDefinition).toMatchObject({
                promptTextTokens: (input / 1e6) * multiplier,
                promptCachedTokens: (cached / 1e6) * multiplier,
                promptCacheWriteTokens: (cacheWrite / 1e6) * multiplier,
                completionTextTokens: (output / 1e6) * multiplier,
            });
            expect(billing.cost.totalCost).toBeCloseTo(
                272_001 * (input / 1e6) +
                    1_000 * (cached / 1e6) +
                    1_000 * (cacheWrite / 1e6) +
                    1_000 * (output / 1e6),
                12,
            );
        },
    );

    it.each([
        ["openai/gpt-6-astra", 10],
        ["openai/gpt-6.2-astra", 8],
        ["openai/gpt-6.3-astra", 8],
        ["openai/gpt-6.2-sol", 2],
    ] as const)(
        "rates reported audio and video once without advertising them on %s",
        (model, base) => {
            const definition = getRegistryModelDefinition(model);
            const info = modelInfoFromDefinition(model, definition);
            expect(info.input_modalities).toEqual(["text", "image"]);
            for (const sheet of [
                info.pricing,
                ...(info.pricing_variants ?? []).map((v) => v.pricing),
            ]) {
                expect(sheet).not.toHaveProperty("promptAudioTokens");
                expect(sheet).not.toHaveProperty("promptVideoTokens");
            }
            for (const input of [272_000, 272_001]) {
                const rate = (input > 272_000 ? 2 * base : base) / 1e6;
                const usage = responsesUsageToUsage({
                    input_tokens: input,
                    input_tokens_details: {
                        audio_tokens: 1_200,
                        video_tokens: 800,
                        image_tokens: 100,
                    },
                    output_tokens: 0,
                    total_tokens: input,
                });
                expect(totalPromptTokens(usage)).toBe(input);
                for (const billing of [
                    bill(model, usage),
                    ...(definition.fallbacks ?? []).map((id) =>
                        fallbackBill(model, id as ModelName, usage),
                    ),
                ]) {
                    expect(billing.cost.promptAudioTokens).toBeCloseTo(
                        1_200 * rate,
                        12,
                    );
                    expect(billing.cost.promptVideoTokens).toBeCloseTo(
                        800 * rate,
                        12,
                    );
                    expect(billing.cost.totalCost).toBeCloseTo(
                        input * rate,
                        12,
                    );
                    expect(billing.price.totalPrice).toBeCloseTo(
                        input * rate * 0.75,
                        12,
                    );
                    expect(
                        billing.priceDefinition.promptAudioTokens,
                    ).toBeCloseTo(rate * 0.75, 12);
                    expect(
                        billing.priceDefinition.promptVideoTokens,
                    ).toBeCloseTo(rate * 0.75, 12);
                }
            }
        },
    );

    it("keeps Astra eligible as a community text fallback without media rates", () => {
        expect(
            staticFallbackRejection(
                {
                    modality: "text",
                    imagePricing: "request",
                    paidOnly: false,
                    prices: communityEndpointPrices({
                        promptTextPrice: 20e-6,
                        promptCachedPrice: 5e-6,
                        promptCacheWritePrice: 30e-6,
                        completionTextPrice: 100e-6,
                    }),
                },
                getRegistryModelDefinition("openai/gpt-6.3-astra"),
            ),
        ).toBeNull();
    });

    it("counts every prompt token modality, but not audio seconds", () => {
        expect(
            totalPromptTokens({
                promptTextTokens: 100_000,
                promptCachedTokens: 50_000,
                promptCacheWriteTokens: 20_000,
                promptAudioTokens: 10_000,
                promptImageTokens: 10_000,
                promptVideoTokens: 10_000,
                promptAudioSeconds: 999_999,
            }),
        ).toBe(200_000);
    });

    it("Gemini applies its complete long-context sheet", () => {
        const usage = {
            promptTextTokens: 100_001,
            promptCachedTokens: 50_000,
            promptCacheWriteTokens: 20_000,
            promptAudioTokens: 10_000,
            promptImageTokens: 10_000,
            promptVideoTokens: 10_000,
            completionTextTokens: 1_000,
        };
        const billing = bill("google/gemini-3.1-pro-preview", usage);

        expect(billing.costVariant).toBe("long_context");
        expect(billing.priceDefinition).toMatchObject({
            promptTextTokens: 4 / 1e6,
            promptCachedTokens: 0.4 / 1e6,
            promptCacheWriteTokens: 4 / 1e6,
            promptAudioTokens: 4 / 1e6,
            promptImageTokens: 4 / 1e6,
            promptVideoTokens: 4 / 1e6,
            completionTextTokens: 18 / 1e6,
        });
    });

    it("Gemini cache writes include input and storage exactly once", () => {
        const baseOutput = {
            usage: {
                prompt_tokens_details: { cache_write_tokens: 100_000 },
            },
        };
        const base = calculateUsageBilling({
            model: "google/gemini-3.1-pro-preview",
            usage: { promptCacheWriteTokens: 100_000 },
            servedBy: getRegistryModelDefinition(
                "google/gemini-3.1-pro-preview",
            ),
            output: baseOutput,
        });
        expect(base.costVariant).toBeUndefined();
        expect(base.cost.totalCost).toBeCloseTo(0.65, 12);
        expect(base.adjustments).toHaveLength(1);
        expect(base.adjustments[0].cost).toBeCloseTo(0.45, 12);

        const long = calculateUsageBilling({
            model: "google/gemini-3.1-pro-preview",
            usage: { promptCacheWriteTokens: 1_000_000 },
            servedBy: getRegistryModelDefinition(
                "google/gemini-3.1-pro-preview",
            ),
            output: {
                usage: {
                    prompt_tokens_details: {
                        cache_write_tokens: 1_000_000,
                    },
                },
            },
        });
        expect(long.costVariant).toBe("long_context");
        expect(long.cost.totalCost).toBeCloseTo(8.5, 12);
        expect(long.adjustments).toHaveLength(1);
        expect(long.adjustments[0].cost).toBeCloseTo(4.5, 12);
    });

    it("keeps Vertex cache-storage pricing when OpenRouter serves the fallback", () => {
        const billing = calculateUsageBilling({
            model: "google/gemini-3.1-pro-preview",
            usage: {},
            servedBy: getRegistryModelDefinition(
                "google/gemini-3.1-pro-preview:openrouter:vertex-global",
            ),
            quotedBy: getRegistryModelDefinition(
                "google/gemini-3.1-pro-preview",
            ),
            output: {
                usage: {
                    prompt_tokens_details: {
                        cache_write_tokens: 1_000_000,
                    },
                },
            },
        });

        expect(billing.cost.totalCost).toBeCloseTo(0.375 * 1.055, 12);
        expect(billing.price.totalPrice).toBeCloseTo(4.5, 12);
    });

    it("Qwen applies its advertised long-context sheet", () => {
        expect(
            bill("qwen/qwen3.7-plus", {
                promptTextTokens: 256_001,
            }).priceDefinition,
        ).toMatchObject({
            promptTextTokens: 0.96 / 1e6,
            promptCachedTokens: 0.192 / 1e6,
            promptCacheWriteTokens: 1.2 / 1e6,
            completionTextTokens: 3.84 / 1e6,
        });
    });

    it("bills reasoning tokens at the selected completion rate", () => {
        const billing = bill("openai/gpt-5.4", {
            promptTextTokens: 300_000,
            completionReasoningTokens: 2_000,
        });

        expect(billing.cost.completionReasoningTokens).toBeCloseTo(
            2_000 * (22.5 / 1e6),
            12,
        );
    });
});

describe("AssemblyAI transcription cost variants", () => {
    it.each([
        ["assemblyai/universal-2", "json", false, 0.15, undefined],
        ["assemblyai/universal-2", "diarized_json", false, 0.17, "diarization"],
        ["assemblyai/universal-3.5-pro", "json", false, 0.21, undefined],
        ["assemblyai/universal-3.5-pro", "json", true, 0.26, "prompting"],
        [
            "assemblyai/universal-3.5-pro",
            "diarized_json",
            false,
            0.23,
            "diarization",
        ],
        [
            "assemblyai/universal-3.5-pro",
            "diarized_json",
            true,
            0.28,
            "prompting_diarization",
        ],
    ] as const)(
        "%s format=%s prompt=%s bills $%s/hour",
        (model, responseFormat, hasPrompt, hourlyCost, variant) => {
            const billing = bill(
                model,
                { promptAudioSeconds: 3600 },
                {
                    hasDiarization: responseFormat === "diarized_json",
                    hasPrompt,
                },
            );

            expect(billing.cost.totalCost).toBeCloseTo(hourlyCost, 12);
            expect(billing.price.totalPrice).toBeCloseTo(hourlyCost, 12);
            expect(billing.costVariant).toBe(variant);
        },
    );
});

describe("request-mode cost variants", () => {
    it("qwen-image bills text-to-image and edit at their separate rates", () => {
        const textToImage = bill("qwen/qwen-image", {
            completionImageTokens: 1,
        });
        const edit = bill(
            "qwen/qwen-image",
            { completionImageTokens: 1 },
            { hasImage: true },
        );

        expect(textToImage.costVariant).toBeUndefined();
        expect(textToImage.costVariantStatus).toBe("base");
        expect(textToImage.cost.totalCost).toBeCloseTo(0.025, 12);
        expect(edit.costVariant).toBe("edit");
        expect(edit.costVariantStatus).toBe("selected");
        expect(edit.cost.totalCost).toBeCloseTo(0.03, 12);
    });

    it("public calculation helpers forward request pricing input", () => {
        const usage = { completionImageTokens: 1 };

        expect(
            calculateCost("qwen/qwen-image", usage, undefined, {
                hasImage: true,
            }).totalCost,
        ).toBeCloseTo(0.03, 12);
        expect(
            calculatePrice("qwen/qwen-image", usage, undefined, {
                hasImage: true,
            }).totalPrice,
        ).toBeCloseTo(0.03, 12);
    });
});

describe("resolution cost variants", () => {
    it("FLUX 3.1 quotes both launch and list prices at the cutoff in the same warm registry", () => {
        const model = "black-forest-labs/flux-3-1-image";
        const definition = getRegistryModelDefinition(model);
        const cutoff = Date.parse("2027-01-01T00:00:00Z");
        const now = vi.spyOn(Date, "now");
        try {
            for (const [time, oneK, twoK] of [
                [cutoff - 1, 0.01125, 0.03],
                [cutoff, 0.015, 0.04],
                [cutoff + 1, 0.015, 0.04],
            ]) {
                now.mockReturnValue(time);
                const info = modelInfoFromDefinition(model, definition);
                expect(Number(info.pricing.completionImageTokens)).toBeCloseTo(
                    oneK,
                    10,
                );
                expect(
                    Number(
                        info.pricing_variants?.find(({ name }) => name === "2k")
                            ?.pricing.completionImageTokens,
                    ),
                ).toBeCloseTo(twoK, 10);
                for (const [resolution, cost] of [
                    ["1k", oneK],
                    ["2k", twoK],
                ] as const) {
                    const billing = bill(
                        model,
                        { completionImageTokens: 1 },
                        { resolution },
                    );
                    expect(billing.cost.totalCost).toBeCloseTo(cost, 10);
                    expect(billing.price.totalPrice).toBeCloseTo(cost, 10);
                    // In-flight requests settle the actual provider receipt,
                    // even when it differs from the catalog's current quote.
                    const receipt = bill(
                        model,
                        { completionImageTokens: 1 },
                        {
                            resolution,
                            providerBilling: { units: 0.012, unitCost: 1 },
                        },
                    );
                    expect(receipt.cost.totalCost).toBeCloseTo(0.012, 10);
                    expect(receipt.price.totalPrice).toBeCloseTo(0.012, 10);
                }
            }
        } finally {
            now.mockRestore();
        }
    });

    it("p-video bills the 720p base and 1080p variant", () => {
        expect(
            bill("prunaai/p-video", { completionVideoSeconds: 10 }).cost
                .totalCost,
        ).toBeCloseTo(0.2, 12);

        const fullHd = bill(
            "prunaai/p-video",
            { completionVideoSeconds: 10 },
            { resolution: "1080p" },
        );
        expect(fullHd.costVariant).toBe("1080p");
        expect(fullHd.cost.totalCost).toBeCloseTo(0.4, 12);
    });

    it("veo reprices 1080p video while inheriting its audio rate", () => {
        const billing = bill(
            "google/veo-3.1-fast",
            { completionVideoSeconds: 8, completionAudioSeconds: 8 },
            { resolution: "1080p" },
        );

        expect(billing.costVariant).toBe("1080p");
        expect(billing.cost.completionVideoSeconds).toBeCloseTo(0.8, 12);
        expect(billing.cost.completionAudioSeconds).toBeCloseTo(0.16, 12);
    });

    it("wan-pro distinguishes 1080p text-to-video and image-to-video", () => {
        const text = bill(
            "alibaba/wan-2.7",
            { completionVideoSeconds: 5 },
            { resolution: "1080p" },
        );
        const image = bill(
            "alibaba/wan-2.7",
            { completionVideoSeconds: 5 },
            { resolution: "1080p", hasImage: true },
        );

        expect(text.costVariant).toBe("1080p");
        expect(text.cost.totalCost).toBeCloseTo(0.5, 12);
        expect(image.costVariant).toBe("1080p_image");
        expect(image.cost.totalCost).toBeCloseTo(0.75, 12);
    });

    it("seedance-pro bills 480p and 1080p around its 720p base", () => {
        const tiers = [
            [undefined, 0.021021],
            ["480p", 0.0099225],
            ["1080p", 0.0486],
        ] as const;

        for (const [resolution, rate] of tiers) {
            const billing = bill(
                "bytedance/seedance-1-pro-fast",
                { completionVideoSeconds: 6 },
                resolution ? { resolution } : undefined,
            );
            expect(billing.cost.totalCost).toBeCloseTo(6 * rate, 12);
        }
    });

    it("uses the Replicate video-in rates for Seedance reference videos", () => {
        expect(
            bill("bytedance/seedance-2.0", { completionVideoSeconds: 4 }).cost
                .totalCost,
        ).toBeCloseTo(4 * 0.18, 12);
        expect(
            bill("bytedance/seedance-2.5", { completionVideoSeconds: 4 }).cost
                .totalCost,
        ).toBeCloseTo(4 * 0.1028, 12);

        const seedance20 = bill(
            "bytedance/seedance-2.0",
            { completionVideoSeconds: 4 },
            { hasReferenceVideo: true },
        );
        expect(seedance20.costVariant).toBe("video_in");
        expect(seedance20.cost.totalCost).toBeCloseTo(4 * 0.22, 12);

        const seedance25_480p = bill(
            "bytedance/seedance-2.5",
            { completionVideoSeconds: 4 },
            { hasReferenceVideo: true },
        );
        expect(seedance25_480p.costVariant).toBe("video_in_480p");
        expect(seedance25_480p.cost.totalCost).toBeCloseTo(4 * 0.4304, 12);

        const seedance25_720p = bill(
            "bytedance/seedance-2.5",
            { completionVideoSeconds: 4 },
            { hasReferenceVideo: true, resolution: "720p" },
        );
        expect(seedance25_720p.costVariant).toBe("video_in_720p");
        expect(seedance25_720p.cost.totalCost).toBeCloseTo(4 * 0.9676, 12);
    });

    it("publishes supported resolutions with effective variant pricing", () => {
        const definition = getRegistryModelDefinition("prunaai/p-video");
        const info = modelInfoFromDefinition("prunaai/p-video", definition);

        expect(info.resolutions).toEqual(["720p", "1080p"]);
        expect(
            info.pricing_variants?.find(({ name }) => name === "1080p")
                ?.pricing,
        ).toMatchObject({
            completionVideoSeconds: "0.04",
            currency: "pollen",
        });
    });
});

describe("selection safety and composition", () => {
    const fakeModel = (
        overrides: Partial<ModelDefinition>,
    ): ModelDefinition => ({
        aliases: [],
        provider: "test",
        publisher: "Test",
        category: "text",
        cost: { promptTextTokens: 1e-6, completionTextTokens: 2e-6 },
        priceMultiplier: 1,
        addedDate: 0,
        title: "Test",
        ...overrides,
    });

    it("unknown variant name warns and bills base rates", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const billing = calculateUsageBilling({
            model: "test-model",
            usage: { promptTextTokens: 1_000 },
            servedBy: fakeModel({
                costVariants: { real: { promptTextTokens: 9e-6 } },
                selectCostVariant: () => "typo",
            }),
        });

        expect(billing.costVariant).toBeUndefined();
        expect(billing.costVariantStatus).toBe("unknown");
        expect(billing.cost.totalCost).toBeCloseTo(1_000 * 1e-6, 12);
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('Unknown cost variant "typo"'),
        );
    });

    it("throwing selector warns and bills base rates", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const billing = calculateUsageBilling({
            model: "test-model",
            usage: { promptTextTokens: 1_000 },
            servedBy: fakeModel({
                costVariants: { real: { promptTextTokens: 9e-6 } },
                selectCostVariant: () => {
                    throw new Error("boom");
                },
            }),
        });

        expect(billing.costVariant).toBeUndefined();
        expect(billing.costVariantStatus).toBe("selector_error");
        expect(billing.cost.totalCost).toBeCloseTo(1_000 * 1e-6, 12);
        expect(warn).toHaveBeenCalled();
    });

    it("preserves an explicit zero-rate override", () => {
        const billing = calculateUsageBilling({
            model: "test-model",
            usage: { promptTextTokens: 1_000 },
            servedBy: fakeModel({
                costVariants: { free_input: { promptTextTokens: 0 } },
                selectCostVariant: () => "free_input",
            }),
        });

        expect(billing.costVariant).toBe("free_input");
        expect(billing.costVariantStatus).toBe("selected");
        expect(billing.cost.totalCost).toBe(0);
        expect(billing.priceDefinition.promptTextTokens).toBe(0);
    });

    it("applies variants before multipliers and keeps adjustments independent", () => {
        const billing = calculateUsageBilling({
            model: "test-model",
            usage: { promptTextTokens: 1_000 },
            servedBy: fakeModel({
                priceMultiplier: 0.75,
                costVariants: { premium: { promptTextTokens: 3e-6 } },
                selectCostVariant: () => "premium",
                billing: {
                    adjustments: [
                        {
                            id: "test.adjustment.v1",
                            description: "test",
                            kind: "test",
                            unit: "request",
                            unitCost: 0.1,
                            publicPricing: {
                                label: "Test",
                                quantity: 1,
                                unit: "request",
                            },
                            countUnits: () => 1,
                        },
                    ],
                },
            }),
        });

        expect(billing.cost.totalCost).toBeCloseTo(0.103, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.07725, 12);
        expect(billing.priceDefinition.promptTextTokens).toBeCloseTo(
            2.25e-6,
            15,
        );
        expect(billing.adjustments).toHaveLength(1);
        expect(billing.adjustments[0]).toMatchObject({
            ruleId: "test.adjustment.v1",
            cost: 0.1,
        });
        expect(billing.adjustments[0].price).toBeCloseTo(0.075, 12);
    });

    it("keeps fallback cost on the served model and price on the quoted model", () => {
        const billing = calculateUsageBilling({
            model: "quoted-model",
            usage: { promptTextTokens: 1_000 },
            servedBy: fakeModel({
                cost: { promptTextTokens: 2e-6 },
                priceMultiplier: 3,
            }),
            quotedBy: fakeModel({
                cost: { promptTextTokens: 5e-6 },
                priceMultiplier: 2,
            }),
        });

        expect(billing.cost.totalCost).toBeCloseTo(0.002, 12);
        expect(billing.servedPrice).toBeCloseTo(0.006, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.01, 12);
        expect(billing.priceDefinition.promptTextTokens).toBeCloseTo(1e-5, 15);
    });

    it.each([0, 2])(
        "applies a variant multiplier of %s to provider-reported totals",
        (multiplier) => {
            const servedBy = fakeModel({
                priceMultiplier: 1,
                costVariants: { tier: {} },
                priceMultiplierVariants: { tier: multiplier },
                selectCostVariant: () => "tier",
                billing: { resolveTotalCost: () => 0.1 },
            });
            const args = {
                model: "test-model",
                usage: { promptTextTokens: 1000 },
                servedBy,
            };
            const reported = calculateUsageBilling(args);
            expect(reported.cost.totalCost).toBe(0.1);
            expect(reported.price.totalPrice).toBe(0.1 * multiplier);
            const receipt = calculateUsageBilling({
                ...args,
                input: { providerBilling: { units: 2, unitCost: 0.1 } },
            });
            expect(receipt.cost.totalCost).toBe(0.2);
            expect(receipt.price.totalPrice).toBe(0.2 * multiplier);
        },
    );

    it("includes variant markups when allowing a community fallback", () => {
        const primary = {
            modality: "text" as const,
            imagePricing: "request" as const,
            paidOnly: false,
            prices: communityEndpointPrices({
                promptTextPrice: 1e-6,
                promptCachedPrice: 1e-6,
                promptCacheWritePrice: 1e-6,
                completionTextPrice: 2e-6,
            }),
        };
        const target = fakeModel({
            inputModalities: ["text"],
            outputModalities: ["text"],
            paidOnly: false,
        });
        expect(staticFallbackRejection(primary, target)).toBeNull();
        expect(
            staticFallbackRejection(primary, {
                ...target,
                costVariants: { long: {} },
                priceMultiplierVariants: { long: 2 },
            }),
        ).toBe("costs more than this model");
    });

    it("counts a fallback's unrated cached and cache-write tokens at its text rate", () => {
        const primary = {
            modality: "text" as const,
            imagePricing: "request" as const,
            paidOnly: false,
            // Cached and cache-write prices default to an explicit 0.
            prices: communityEndpointPrices({
                promptTextPrice: 1e-6,
                completionTextPrice: 2e-6,
            }),
        };
        const target = fakeModel({
            inputModalities: ["text"],
            outputModalities: ["text"],
            paidOnly: false,
        });
        expect(staticFallbackRejection(primary, target)).toBe(
            "costs more than this model",
        );
        expect(
            staticFallbackRejection(primary, {
                ...target,
                cost: { ...target.cost, promptCachedTokens: 0 },
            }),
        ).toBe("costs more than this model");
        expect(
            staticFallbackRejection(primary, {
                ...target,
                cost: {
                    ...target.cost,
                    promptCachedTokens: 0,
                    promptCacheWriteTokens: 0,
                },
            }),
        ).toBeNull();
        // A primary that prices them at input covers the target's defaults.
        expect(
            staticFallbackRejection(
                {
                    ...primary,
                    prices: communityEndpointPrices({
                        promptTextPrice: 1e-6,
                        promptCachedPrice: 1e-6,
                        promptCacheWritePrice: 1e-6,
                        completionTextPrice: 2e-6,
                    }),
                },
                target,
            ),
        ).toBeNull();
    });

    it("counts a vision fallback's unrated image tokens at its text rate", () => {
        const primary = {
            modality: "text" as const,
            imagePricing: "request" as const,
            paidOnly: false,
            // promptImagePrice defaults to an explicit 0.
            prices: communityEndpointPrices({
                promptTextPrice: 1e-6,
                promptCachedPrice: 1e-6,
                promptCacheWritePrice: 1e-6,
                completionTextPrice: 2e-6,
            }),
        };
        const target = fakeModel({
            inputModalities: ["text", "image"],
            outputModalities: ["text"],
            paidOnly: false,
        });
        // A text-only primary never forwards image tokens to the target.
        expect(staticFallbackRejection(primary, target)).toBeNull();
        const visionPrimary = {
            ...primary,
            inputModalities: ["text", "image"] as const,
        };
        expect(staticFallbackRejection(visionPrimary, target)).toBe(
            "costs more than this model",
        );
        expect(
            staticFallbackRejection(visionPrimary, {
                ...target,
                cost: { ...target.cost, promptImageTokens: 0 },
            }),
        ).toBeNull();
    });

    it("matches a speech fallback's billing unit to the primary's", () => {
        const primary = (speechPricing?: "character" | "byte") => ({
            modality: "speech" as const,
            imagePricing: "request" as const,
            speechPricing,
            paidOnly: false,
            prices: communityEndpointPrices({ completionAudioPrice: 2e-6 }),
        });
        const perCharacter = fakeModel({
            category: "audio",
            cost: { completionAudioTokens: 1e-6 },
            inputModalities: ["text"],
            outputModalities: ["audio"],
            supportedEndpoints: ["/v1/audio/speech"],
            paidOnly: false,
        });
        const perByte: ModelDefinition = {
            ...perCharacter,
            priceUnits: { completionAudioTokens: { unit: "byte" } },
        };
        const mismatch =
            "counts usage in units this model's prices do not cover";

        expect(staticFallbackRejection(primary("byte"), perByte)).toBeNull();
        expect(staticFallbackRejection(primary("byte"), perCharacter)).toBe(
            mismatch,
        );
        // A listing stored before the unit existed bills per character.
        for (const characters of [primary("character"), primary()]) {
            expect(
                staticFallbackRejection(characters, perCharacter),
            ).toBeNull();
            expect(staticFallbackRejection(characters, perByte)).toBe(mismatch);
        }
    });

    it("applies the serving multiplier to provider cost while preserving the fallback quote", () => {
        const billing = calculateUsageBilling({
            model: "quoted-model",
            usage: { completionVideoSeconds: 5 },
            servedBy: fakeModel({
                cost: { completionVideoSeconds: 0.025 },
                priceMultiplier: 2,
            }),
            quotedBy: fakeModel({
                cost: { completionVideoSeconds: 0.08 },
                priceMultiplier: 2,
            }),
            input: { providerBilling: { units: 8, unitCost: 0.0125 } },
        });
        expect(billing.cost).toEqual({ totalCost: 0.1 });
        expect(billing.servedPrice).toBe(0.2);
        expect(billing.price.totalPrice).toBe(0.8);
        expect(billing.priceDefinition.completionVideoSeconds).toBe(0.16);
    });

    it("reports a served-side selector failure while preserving the quoted price variant", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const billing = calculateUsageBilling({
            model: "quoted-model",
            usage: { promptTextTokens: 1_000 },
            servedBy: fakeModel({
                costVariants: { served_premium: { promptTextTokens: 9e-6 } },
                selectCostVariant: () => {
                    throw new Error("boom");
                },
            }),
            quotedBy: fakeModel({
                costVariants: { quoted_premium: { promptTextTokens: 7e-6 } },
                selectCostVariant: () => "quoted_premium",
            }),
        });

        expect(billing.cost.totalCost).toBeCloseTo(0.001, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.007, 12);
        expect(billing.priceDefinition.promptTextTokens).toBeCloseTo(7e-6, 15);
        expect(billing.costVariant).toBe("quoted_premium");
        expect(billing.costVariantStatus).toBe("selector_error");
        expect(warn).toHaveBeenCalledOnce();
    });

    it("continues reporting a quoted-side selector failure across a fallback", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const billing = calculateUsageBilling({
            model: "quoted-model",
            usage: { promptTextTokens: 1_000 },
            servedBy: fakeModel({}),
            quotedBy: fakeModel({
                cost: { promptTextTokens: 5e-6 },
                costVariants: { quoted_premium: { promptTextTokens: 9e-6 } },
                selectCostVariant: () => {
                    throw new Error("boom");
                },
            }),
        });

        expect(billing.cost.totalCost).toBeCloseTo(0.001, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.005, 12);
        expect(billing.priceDefinition.promptTextTokens).toBeCloseTo(5e-6, 15);
        expect(billing.costVariant).toBeUndefined();
        expect(billing.costVariantStatus).toBe("selector_error");
        expect(warn).toHaveBeenCalledOnce();
    });
});

describe("FLUX.2 image billing", () => {
    it("bills Pro's initial premium plus rounded input and output megapixels", () => {
        const billing = bill("black-forest-labs/flux.2-pro", {
            promptImageTokens: 2,
            completionImageTokens: 4,
        });

        expect(billing.cost.totalCost).toBeCloseTo(0.105, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.07875, 12);
        expect(billing.adjustments).toMatchObject([
            {
                ruleId: "azure.flux_2_pro.initial_output_megapixel.v1",
                units: 1,
                cost: 0.015,
                price: 0.01125,
            },
        ]);
    });

    it("attributes the Replicate fallback execution fee to Replicate", () => {
        const billing = calculateUsageBilling({
            model: "black-forest-labs/flux.2-pro",
            usage: {
                promptImageTokens: 2,
                completionImageTokens: 4,
            },
            servedBy: getRegistryModelDefinition(
                "black-forest-labs/flux.2-pro:replicate",
            ),
            quotedBy: getRegistryModelDefinition(
                "black-forest-labs/flux.2-pro",
            ),
        });

        expect(billing.cost.totalCost).toBeCloseTo(0.105, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.07875, 12);
        expect(billing.adjustments).toMatchObject([
            {
                ruleId: "replicate.flux_2_pro.run.v1",
                units: 1,
                cost: 0.015,
                price: 0.01125,
            },
        ]);
    });

    it("bills Flex input and output megapixels at the same rate", () => {
        const billing = bill("black-forest-labs/flux.2-flex", {
            promptImageTokens: 2,
            completionImageTokens: 4,
        });

        expect(billing.cost.totalCost).toBeCloseTo(0.3, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.225, 12);
        expect(billing.adjustments).toEqual([]);
    });
});

describe("registry-wide variant invariants", () => {
    it("variant sheets only contain valid finite rates from the base sheet", () => {
        for (const model of getModels()) {
            const def = getRegistryModelDefinition(model);
            for (const [name, sheet] of Object.entries(
                def.costVariants ?? {},
            )) {
                for (const [key, rate] of Object.entries(sheet)) {
                    expect(
                        Object.keys(def.cost),
                        `${model} variant "${name}" key "${key}"`,
                    ).toContain(key);
                    expect(key).not.toBe("completionReasoningTokens");
                    expect(
                        Number.isFinite(rate) && rate >= 0,
                        `${model} variant "${name}" rate "${key}"`,
                    ).toBe(true);
                }
            }
        }
    });

    it("models with costVariants have a selector, and vice versa", () => {
        for (const model of getModels()) {
            const def = getRegistryModelDefinition(model);
            expect(
                Boolean(def.costVariants),
                `${model}: costVariants and selectCostVariant must pair`,
            ).toBe(Boolean(def.selectCostVariant));
        }
    });

    it("every advertised non-default resolution selects a variant", () => {
        for (const model of getModels()) {
            const definition = getRegistryModelDefinition(model);
            // Token-metered video routes keep one per-token rate; resolution
            // changes the provider-reported output-token quantity instead.
            if (
                definition.cost.completionVideoTokens !== undefined &&
                !definition.costVariants
            ) {
                continue;
            }
            for (const resolution of definition.resolutions?.slice(1) ?? []) {
                const variant = definition.selectCostVariant?.({
                    usage: {},
                    input: { resolution },
                });
                expect(
                    variant && definition.costVariants?.[variant],
                    `${model} must select a cost variant for ${resolution}`,
                ).toBeTruthy();
            }
        }
    });

    it("every variant has public metadata and effective /models pricing", () => {
        for (const model of getModels()) {
            const def = getRegistryModelDefinition(model);
            const variantNames = Object.keys(def.costVariants ?? {}).sort();
            const metadataNames = Object.keys(
                def.costVariantMetadata ?? {},
            ).sort();

            expect(
                metadataNames,
                `${model}: public variant metadata must match rate sheets`,
            ).toEqual(variantNames);

            if (variantNames.length === 0) continue;

            const info = modelInfoFromDefinition(model, def);
            expect(def.defaultCostVariantLabel?.trim()).not.toBe("");
            expect(info.pricing_default_label).toBe(
                def.defaultCostVariantLabel,
            );
            expect(
                info.pricing_variants?.map((variant) => variant.name).sort(),
            ).toEqual(variantNames);
            for (const variant of info.pricing_variants ?? []) {
                expect(variant.label.trim()).not.toBe("");
                expect(variant.description.trim()).not.toBe("");
                expect(variant.pricing.currency).toBe("pollen");
            }
        }
    });
});
