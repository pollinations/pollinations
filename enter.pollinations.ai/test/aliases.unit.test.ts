import { AUDIO_SERVICES, DEFAULT_AUDIO_MODEL } from "@shared/registry/audio";
import { EMBEDDING_SERVICES } from "@shared/registry/embeddings";
import { IMAGE_SERVICES } from "@shared/registry/image";
import { keyAllowsModel } from "@shared/registry/model-permissions";
import { MODEL3D_SERVICES } from "@shared/registry/model3d";
import { REALTIME_SERVICES } from "@shared/registry/realtime";
import type { ModelDefinition } from "@shared/registry/registry.js";
import {
    calculateCost,
    calculatePrice,
    getCostDefinition,
    getModels,
    getPriceDefinition,
    getRegistryModelDefinition,
    type ModelName,
    resolveModelName,
    type UsageType,
} from "@shared/registry/registry.js";
import { TEXT_SERVICES } from "@shared/registry/text";
import { expect, test } from "vitest";

function serviceAliasTestCases(
    services: Record<string, ModelDefinition>,
): string[][] {
    return Object.entries(services).flatMap(([serviceId, serviceDefinition]) =>
        serviceDefinition.aliases.map((alias) => [alias, serviceId]),
    );
}

test("OpenAI speech model names resolve to the OpenAI TTS models", () => {
    expect(resolveModelName("tts-1")).toBe("openai/tts-1");
    expect(resolveModelName("tts")).toBe("openai/tts-1");
    expect(resolveModelName("tts-1-hd")).toBe("openai/tts-1-hd");
});

test("OpenAI transcription model name resolves to GPT Transcribe", () => {
    expect(resolveModelName("gpt-4o-transcribe")).toBe("openai/gpt-transcribe");
});

function requiredCostRate(model: ModelName, field: UsageType): number {
    const rate = getCostDefinition(model)?.[field];

    expect(rate, `${model}.${field} must have a configured cost`).toEqual(
        expect.any(Number),
    );
    expect(rate).toBeGreaterThan(0);

    return rate as number;
}

test.for(serviceAliasTestCases(TEXT_SERVICES))(
    "Text service alias %s is resolved to %s",
    ([alias, shouldResolveTo]) => {
        const resolved = resolveModelName(alias);
        expect(resolved).toBe(shouldResolveTo);
    },
);

test.for(serviceAliasTestCases(IMAGE_SERVICES))(
    "Image service alias %s is resolved to %s",
    ([alias, shouldResolveTo]) => {
        const resolved = resolveModelName(alias);
        expect(resolved).toBe(shouldResolveTo);
    },
);

test.for(serviceAliasTestCases(AUDIO_SERVICES))(
    "Audio service alias %s is resolved to %s",
    ([alias, shouldResolveTo]) => {
        const resolved = resolveModelName(alias);
        expect(resolved).toBe(shouldResolveTo);
    },
);

test.for(serviceAliasTestCases(EMBEDDING_SERVICES))(
    "Embedding service alias %s is resolved to %s",
    ([alias, shouldResolveTo]) => {
        const resolved = resolveModelName(alias);
        expect(resolved).toBe(shouldResolveTo);
    },
);

test.for(serviceAliasTestCases(REALTIME_SERVICES))(
    "Realtime service alias %s is resolved to %s",
    ([alias, shouldResolveTo]) => {
        const resolved = resolveModelName(alias);
        expect(resolved).toBe(shouldResolveTo);
    },
);

test.for(serviceAliasTestCases(MODEL3D_SERVICES))(
    "3D service alias %s is resolved to %s",
    ([alias, shouldResolveTo]) => {
        const resolved = resolveModelName(alias);
        expect(resolved).toBe(shouldResolveTo);
    },
);

test("every public model has a publisher-qualified canonical ID", () => {
    for (const model of getModels()) {
        const definition = getRegistryModelDefinition(model);
        if (definition.hidden) continue;

        expect(model, model).toContain("/");
    }
});

test("gemini-search resolves to the dedicated search variant", () => {
    const usage = {
        promptTextTokens: 1_000_000,
        completionTextTokens: 1_000_000,
    };
    const geminiFastCost = calculateCost("google/gemini-2.5-flash-lite", usage);
    const canonicalSearchModel = resolveModelName("gemini-search");
    expect(canonicalSearchModel).toBe("google/gemini-2.5-flash-lite:search");
    const geminiSearchCost = calculateCost(canonicalSearchModel, usage, {
        choices: [
            {
                groundingMetadata: {
                    webSearchQueries: ["current news"],
                },
            },
        ],
    });

    expect(geminiSearchCost.totalCost).toBeGreaterThan(
        geminiFastCost.totalCost,
    );
});

test("public prices follow provider costs and multipliers except fixed tariffs", () => {
    const fixedTariffs: Record<string, object> = {
        "z-ai/glm-5.2": {
            promptTextTokens: 1.477 / 1e6,
            promptCachedTokens: 0.2743 / 1e6,
            completionTextTokens: 4.642 / 1e6,
        },
        // Free upstream alpha, priced so Quest use stays bounded.
        "recursive/flint-v1.1": {
            promptTextTokens: 0.003 / 1e6,
            completionTextTokens: 0.013 / 1e6,
        },
    };
    for (const model of getModels()) {
        const cost = getCostDefinition(model);
        const price = getPriceDefinition(model);
        if (!cost || !price) continue; // no cost block → nothing billed
        if (fixedTariffs[model]) {
            expect(price).toEqual(fixedTariffs[model]);
            continue;
        }
        const { priceMultiplier } = getRegistryModelDefinition(model);
        for (const [field, rate] of Object.entries(cost)) {
            const priceRate = price[field as keyof typeof price] as number;
            expect(priceRate).toBeCloseTo(
                (rate as number) * priceMultiplier,
                15,
            );
        }
    }
});

test("calculatePrice derives the total from cost via priceMultiplier", () => {
    // This single-field model uses its provider rate and published multiplier.
    const usage = { completionImageTokens: 1 };
    const model = "black-forest-labs/flux.1-schnell";
    const { priceMultiplier } = getRegistryModelDefinition(model);
    const cost = calculateCost(model, usage);
    const price = calculatePrice(model, usage);

    expect(price.totalPrice).toBeCloseTo(cost.totalCost * priceMultiplier, 8);
});

test("The default audio model works without paid balance", () => {
    expect(getRegistryModelDefinition(DEFAULT_AUDIO_MODEL).paidOnly).not.toBe(
        true,
    );
});

test("GPT-5.5 is available without paid-only gating", () => {
    const definition = getRegistryModelDefinition("openai/gpt-5.5");

    expect(definition.paidOnly).toBe(false);
});

test("Azure models use the approved public-price multipliers", () => {
    const azureMultiplierOverrides = new Map<string, number>([
        ["openai/gpt-5-nano", 1],
        ["openai/tts-1", 1],
        ["openai/tts-1-hd", 1],
        // Keep the approved $0.10/hour quote with Vercel fallback.
        ["microsoft/mai-transcribe-2.5", 1],
        // Kling keeps its paid fal quote when Azure serves the fallback.
        ["kwaivgi/kling-v3.0-pro:azure", 1],
        // Azure marks these fal meters ineligible for subscription credits.
        ["lightricks/ltx-2.5-pro:azure", 1],
        // Azure quota covers less than twice Kimi's peak, so overflow reaches
        // the cash-paid DeepInfra fallback.
        ["moonshotai/kimi-k2.6", 1],
        // Azure overflow reaches the cash-paid OpenAI fallback.
        ["openai/gpt-image-1-mini", 1],
        ["openai/gpt-image-1.5", 1],
        ["openai/gpt-image-2", 1],
        // Hidden route for the free Classic API, billed to Classic's account.
        ["openai/gpt-6-luna:classic", 1],
        ["deepseek/deepseek-v4.1-flash-1017", 0.5],
    ]);

    for (const model of getModels()) {
        const definition = getRegistryModelDefinition(model);
        if (definition.provider !== "azure") continue;

        expect(definition.priceMultiplier, model).toBe(
            azureMultiplierOverrides.get(model) ?? 0.75,
        );
    }
});

test("GPT-5.6 models remain available without paid-only gating", () => {
    for (const model of [
        "openai/gpt-5.6-sol",
        "openai/gpt-5.6-terra",
        "openai/gpt-5.6-luna",
    ] as const) {
        expect(getRegistryModelDefinition(model).paidOnly, model).toBe(false);
    }
});

test("Grok 4.6 uses the public Azure route contract", () => {
    const definition = getRegistryModelDefinition("x-ai/grok-4.6");

    expect(definition.provider).toBe("azure");
    expect(definition.paidOnly).toBe(false);
    expect(definition.priceMultiplier).toBe(0.75);
    expect(definition.contextLength).toBe(200000);
    expect(definition.cost).toMatchObject({
        promptTextTokens: 2 / 1e6,
        promptCachedTokens: 0.5 / 1e6,
        promptImageTokens: 2 / 1e6,
        completionTextTokens: 6 / 1e6,
    });
});

test("GPT Audio 1.5 uses the exact Azure Global meter sheet", () => {
    expect(getCostDefinition("openai/gpt-audio-1.5")).toEqual({
        promptTextTokens: 2.5 / 1e6,
        completionTextTokens: 10 / 1e6,
        promptAudioTokens: 32 / 1e6,
        completionAudioTokens: 64 / 1e6,
    });
});

test("Seedream 5 Pro uses Vercel and requires paid balance at provider cost", () => {
    const definition = getRegistryModelDefinition("bytedance/seedream-5.0-pro");

    expect(definition.provider).toBe("vercel");
    expect(definition.paidOnly).toBe(true);
    expect(definition.priceMultiplier).toBe(1);
});

test("DeepSeek V4 models are billed at their route's multiplier", () => {
    const usage = {
        promptTextTokens: 1_000_000,
        promptCachedTokens: 1_000_000,
        completionTextTokens: 1_000_000,
    };

    const expectedProviders = {
        "deepseek/deepseek-v4.1-flash-1017": "azure",
        "deepseek/deepseek-v4-pro": "openrouter",
    } as const;
    const expectedPaidOnly = {
        "deepseek/deepseek-v4.1-flash-1017": false,
        "deepseek/deepseek-v4-pro": true,
    } as const;
    const expectedMultipliers = {
        "deepseek/deepseek-v4.1-flash-1017": 0.5,
        "deepseek/deepseek-v4-pro": 1,
    } as const;

    for (const model of [
        "deepseek/deepseek-v4.1-flash-1017",
        "deepseek/deepseek-v4-pro",
    ] as const) {
        const definition = getRegistryModelDefinition(model);
        const cost = calculateCost(model, usage);
        const price = calculatePrice(model, usage);
        const expectedCost =
            requiredCostRate(model, "promptTextTokens") *
                usage.promptTextTokens +
            requiredCostRate(model, "promptCachedTokens") *
                usage.promptCachedTokens +
            requiredCostRate(model, "completionTextTokens") *
                usage.completionTextTokens;

        expect(definition.provider).toBe(expectedProviders[model]);
        expect(definition.paidOnly).toBe(expectedPaidOnly[model]);
        expect(cost.totalCost).toBeCloseTo(expectedCost, 8);
        expect(price.totalPrice).toBeCloseTo(
            cost.totalCost * expectedMultipliers[model],
            8,
        );
    }
});

test("retired DeepSeek Flash IDs and aliases resolve to V4.1 Flash 1017", () => {
    for (const name of [
        "deepseek/deepseek-v4-flash",
        "deepseek/deepseek-v4.1-flash",
        "deepseek-v4",
        "deepseek-v4-flash",
        "deepseek-v4-lite",
        "deepseek-lite",
        "deepseek-flash",
        "deepseek",
    ]) {
        expect(resolveModelName(name)).toBe(
            "deepseek/deepseek-v4.1-flash-1017",
        );
    }
});

test("keys storing a retired DeepSeek Flash ID can still call V4.1 Flash 1017", () => {
    const model = "deepseek/deepseek-v4.1-flash-1017";
    for (const stored of [
        "deepseek/deepseek-v4-flash",
        "deepseek/deepseek-v4.1-flash",
    ]) {
        expect(
            keyAllowsModel([stored], model, getRegistryModelDefinition(model)),
        ).toBe(true);
    }
});
