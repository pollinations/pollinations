import { env } from "cloudflare:test";
import { AUDIO_SERVICES } from "@shared/registry/audio.ts";
import { AUDIO_FALLBACKS } from "@shared/registry/audio-fallbacks.ts";
import { IMAGE_SERVICES } from "@shared/registry/image.ts";
import { IMAGE_FALLBACKS } from "@shared/registry/image-fallbacks.ts";
import { mergeFallbacks } from "@shared/registry/merge-fallbacks.ts";
import { MODEL3D_SERVICES } from "@shared/registry/model3d.ts";
import {
    calculateUsageBilling,
    effectiveRates,
    getVisibleAudioModels,
    getVisibleImageModels,
    getVisibleTextModels,
    type ModelDefinition,
} from "@shared/registry/registry.ts";
import { TEXT_SERVICES } from "@shared/registry/text.ts";
import { TEXT_FALLBACKS } from "@shared/registry/text-fallbacks.ts";
import { describe, expect, it, vi } from "vitest";
import { skipsModel, withModelFallback } from "../src/fallback.ts";
import { resolveModelDefinition } from "../src/middleware/model.ts";
import { findModelByName } from "../src/text/availableModels.ts";
import { createBedrockNativeConfig } from "../src/text/configs/providerConfigs.ts";
import { syncTextEnvironment } from "../src/text/environment.ts";
import {
    supportsTextFallbackRequest,
    supportsTextRouteRequest,
    textCapabilityError,
    textRouteCandidates,
} from "../src/text/fallbackCompatibility.ts";
import { resolveDirectResponsesTarget } from "../src/text/responses/client.ts";

it("keeps Kimi K3.1 Pro on Azure and uses Fireworks credits before Vercel", () => {
    const model = "moonshotai/kimi-k3.1-pro";
    const route = "moonshotai/kimi-k3.1-pro:fireworks";
    const quotedBy = TEXT_SERVICES[model];
    const servedBy = TEXT_SERVICES[route];
    expect(quotedBy.provider).toBe("azure");
    expect(quotedBy.fallbacks).toEqual([route, `${model}:vercel`]);
    expect(servedBy.paidOnly).toBe(false);
    expect(findModelByName(route)?.config()).toMatchObject({
        model: "accounts/fireworks/models/kimi-k3p1-pro",
        "custom-host": "https://api.fireworks.ai/inference/v1",
    });
    const request = {
        messages: [
            {
                role: "user",
                content: "Hi",
                cache_control: { type: "ephemeral" },
            },
        ],
    };
    expect(supportsTextFallbackRequest(servedBy, request)).toBe(false);
    expect(
        supportsTextFallbackRequest(TEXT_SERVICES[`${model}:vercel`], request),
    ).toBe(true);
    const { cost, price } = calculateUsageBilling({
        model,
        servedBy,
        quotedBy,
        usage: {
            promptTextTokens: 1000,
            promptCachedTokens: 1000,
            completionTextTokens: 100,
        },
    });
    expect(cost.totalCost).toBeCloseTo(0.0032, 10);
    expect(price.totalPrice).toBeCloseTo(0.00276, 10);
});

describe("Jev 1.16 pricing", () => {
    it.each([
        ["2026-12-31T23:59:59Z", 0.021],
        ["2027-01-01T00:00:00Z", 0.042],
    ] as const)(
        "keeps the same customer rate on either route at %s",
        (date, rate) => {
            const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(date));
            const model = "typesafe/jev-1.16";
            const primary = TEXT_SERVICES[model];
            const fallback =
                TEXT_SERVICES["typesafe/jev-1.16:openrouter:typesafe"];
            const usage = {
                promptTextTokens: 1_000_000,
                completionTextTokens: 34,
            };
            try {
                const direct = calculateUsageBilling({
                    model,
                    usage,
                    servedBy: primary,
                });
                const failover = calculateUsageBilling({
                    model,
                    usage,
                    servedBy: fallback,
                    quotedBy: primary,
                    output: { usage: { cost: rate } },
                });
                expect(direct.cost.totalCost).toBeCloseTo(rate, 12);
                expect(direct.price.totalPrice).toBe(rate);
                expect(failover.cost.totalCost).toBeCloseTo(rate * 1.055, 12);
                expect(failover.price.totalPrice).toBe(rate);

                // The OpenRouter receipt wins if its discount expires on a different day.
                const discountedFailover = calculateUsageBilling({
                    model,
                    usage,
                    servedBy: fallback,
                    quotedBy: primary,
                    output: { usage: { cost: 0.021 } },
                });
                expect(discountedFailover.cost.totalCost).toBeCloseTo(
                    0.022155,
                    12,
                );
                expect(discountedFailover.price.totalPrice).toBe(rate);
            } finally {
                now.mockRestore();
            }
        },
    );
});

describe("Cloudflare Clef 2 decision route", () => {
    it("registers a paid OpenRouter decision model without aliases", () => {
        const model = TEXT_SERVICES["cloudflare/clef-2"];
        expect(model).toMatchObject({
            aliases: [],
            category: "decision",
            provider: "openrouter",
            paidOnly: true,
            contextLength: 65536,
            inputModalities: ["text", "image"],
        });
        expect(model.supportedEndpoints).toContain("/alpha/decisions");
        const route = findModelByName("cloudflare/clef-2");
        expect(route?.useSystemOneApi).toBe(true);
        expect(route?.config()).toMatchObject({
            model: "cloudflare/clef-2",
            provider: "openrouter",
            directEndpoint: "https://openrouter.ai/api/alpha/decisions",
            defaultOptions: {
                provider: {
                    only: ["cloudflare"],
                    allow_fallbacks: false,
                },
            },
        });
    });
});

describe("Drex Max v2 decision routes", () => {
    it("keeps Vercel primary, adds pinned OpenRouter fallback, and registers no aliases", () => {
        const model = TEXT_SERVICES["nace-ai/drex-max-v2"];
        const fallback =
            TEXT_SERVICES["nace-ai/drex-max-v2:openrouter:deepinfra"];
        expect(model).toMatchObject({
            aliases: [],
            category: "decision",
            provider: "vercel",
            paidOnly: true,
            contextLength: 262144,
            inputModalities: ["text", "image"],
            fallbacks: ["nace-ai/drex-max-v2:openrouter:deepinfra"],
        });
        expect(model.supportedEndpoints).toContain("/alpha/decisions");
        expect(fallback).toMatchObject({
            provider: "openrouter",
            hidden: true,
            fallbackOnly: true,
            paidOnly: true,
            aliases: [],
        });
        const primaryRoute = findModelByName("nace-ai/drex-max-v2");
        const fallbackRoute = findModelByName(
            "nace-ai/drex-max-v2:openrouter:deepinfra",
        );
        expect(primaryRoute?.useSystemOneApi).toBe(true);
        expect(fallbackRoute?.useSystemOneApi).toBe(true);
        expect(primaryRoute?.config()).toMatchObject({
            model: "nace-ai/drex-max-v2",
            directEndpoint:
                "https://ai-gateway.vercel.sh/typesafe/v1/systemone",
            defaultOptions: {
                providerOptions: { gateway: { only: ["nace-ai"] } },
            },
        });
        expect(fallbackRoute?.config()).toMatchObject({
            model: "nace-ai/drex-max-v2",
            provider: "openrouter",
            directEndpoint: "https://openrouter.ai/api/alpha/decisions",
            defaultOptions: {
                provider: {
                    only: ["deepinfra"],
                    allow_fallbacks: false,
                },
            },
        });
        const billed = calculateUsageBilling({
            model: "nace-ai/drex-max-v2",
            usage: { promptTextTokens: 1000, completionTextTokens: 0 },
            servedBy: fallback,
            quotedBy: model,
        });
        expect(billed.cost.totalCost).toBeCloseTo(0.0000633, 12);
        expect(billed.price.totalPrice).toBeCloseTo(0.00004, 12);
    });
});

describe("Liquid d1.3 Ultra decision routes", () => {
    it("keeps Vercel primary, adds pinned OpenRouter fallback, and registers no aliases", () => {
        const model = TEXT_SERVICES["liquid/d1.3-ultra"];
        const fallback = TEXT_SERVICES["liquid/d1.3-ultra:openrouter"];
        expect(model).toMatchObject({
            aliases: [],
            category: "decision",
            provider: "vercel",
            paidOnly: true,
            contextLength: 65536,
            inputModalities: ["text", "image"],
            fallbacks: ["liquid/d1.3-ultra:openrouter"],
        });
        expect(model.supportedEndpoints).toContain("/alpha/decisions");
        expect(fallback).toMatchObject({
            provider: "openrouter",
            hidden: true,
            fallbackOnly: true,
            paidOnly: true,
            aliases: [],
        });
        const primaryRoute = findModelByName("liquid/d1.3-ultra");
        const fallbackRoute = findModelByName("liquid/d1.3-ultra:openrouter");
        expect(primaryRoute?.useSystemOneApi).toBe(true);
        expect(fallbackRoute?.useSystemOneApi).toBe(true);
        expect(primaryRoute?.config()).toMatchObject({
            model: "liquid/d1.3-ultra",
            directEndpoint:
                "https://ai-gateway.vercel.sh/typesafe/v1/systemone",
            defaultOptions: {
                providerOptions: { gateway: { only: ["liquid"] } },
            },
        });
        expect(fallbackRoute?.config()).toMatchObject({
            model: "liquid/d1.3-ultra",
            provider: "openrouter",
            directEndpoint: "https://openrouter.ai/api/alpha/decisions",
            defaultOptions: {
                provider: {
                    only: ["liquid"],
                    ignore: ["cloudflare"],
                    allow_fallbacks: false,
                },
            },
        });
        const billed = calculateUsageBilling({
            model: "liquid/d1.3-ultra",
            usage: { promptTextTokens: 1000, completionTextTokens: 0 },
            servedBy: fallback,
            quotedBy: model,
        });
        expect(billed.cost.totalCost).toBeCloseTo(0.00004431, 12);
        expect(billed.price.totalPrice).toBeCloseTo(0.000042, 12);
    });
});

describe.each([
    { id: "baseten/bison-1", contextLength: 32768 },
    { id: "baseten/groundhog-1", contextLength: 16384 },
] as const)("$id decision routes", ({ id, contextLength }) => {
    it("registers a paid-only canonical model and an OpenRouter fallback", () => {
        const model = TEXT_SERVICES[id];
        expect(model).toMatchObject({
            provider: "vercel",
            category: "decision",
            paidOnly: true,
            aliases: [],
            inputModalities: ["text", "image"],
            contextLength,
            fallbacks: [`${id}:openrouter:baseten`],
        });
        expect(model.supportedEndpoints).toContain("/alpha/decisions");
        const primary = findModelByName(id);
        expect(primary?.useSystemOneApi).toBe(true);
        expect(primary?.config()).toMatchObject({
            model: id,
            directEndpoint: "https://ai-gateway.vercel.sh/v1/decisions",
            decisionsProtocol: "openai",
            requiresBase64ImageUrls: true,
            defaultOptions: {
                providerOptions: { gateway: { only: ["baseten"] } },
            },
        });
        const fallback = findModelByName(`${id}:openrouter:baseten`);
        expect(fallback?.useSystemOneApi).toBe(true);
        expect(fallback?.config()).toMatchObject({
            model: id,
            directEndpoint: "https://openrouter.ai/api/alpha/decisions",
            defaultOptions: {
                provider: { only: ["baseten"], allow_fallbacks: false },
            },
        });
    });
});

describe("HeyGen Decision 1 routes", () => {
    it("routes the paid multimodal model through its pinned OpenRouter endpoint", () => {
        const primary = TEXT_SERVICES["heygen/heygen-decision-1"];
        expect(primary).toMatchObject({
            category: "decision",
            provider: "openrouter",
            paidOnly: true,
            aliases: [],
            inputModalities: ["text", "image", "audio", "video"],
        });
        expect(primary).not.toHaveProperty("fallbacks");
        expect(primary.supportedEndpoints).toContain("/alpha/decisions");
        const route = findModelByName("heygen/heygen-decision-1");
        expect(route?.useSystemOneApi).toBe(true);
        expect(route?.config()).toMatchObject({
            directEndpoint: "https://openrouter.ai/api/alpha/decisions",
            defaultOptions: {
                provider: { only: ["heygen"], allow_fallbacks: false },
            },
        });
    });
});

describe("Solar Mini 4.5 OpenRouter route", () => {
    it("registers the canonical model with no aliases, tools, and receipt billing", () => {
        const model = TEXT_SERVICES["upstage/solar-mini-4-5"];
        expect(model).toMatchObject({
            provider: "openrouter",
            category: "text",
            publisher: "Upstage",
            paidOnly: true,
            aliases: [],
            inputModalities: ["text"],
            outputModalities: ["text"],
            contextLength: 524288,
            maxCompletionTokens: 131072,
            tools: true,
            reasoning: true,
        });
        expect(model.supportedParameters).toEqual(
            expect.arrayContaining([
                "tools",
                "tool_choice",
                "response_format",
                "reasoning_effort",
            ]),
        );
        expect(typeof model.billing?.resolveTotalCost).toBe("function");
        expect(
            findModelByName("upstage/solar-mini-4-5")?.config(),
        ).toMatchObject({
            provider: "openrouter",
            model: "upstage/solar-mini-4-5",
            defaultOptions: {
                provider: {
                    only: ["upstage/zdr"],
                    allow_fallbacks: false,
                },
            },
        });
    });
    it.each([0.00003999, 0.0003999])(
        "settles the provider receipt at %s plus the credit fee",
        (providerCost) => {
            const model = "upstage/solar-mini-4-5";
            const result = calculateUsageBilling({
                model,
                servedBy: TEXT_SERVICES[model],
                usage: { promptTextTokens: 3991, completionTextTokens: 2 },
                output: { usage: { cost: providerCost } },
            });
            const expected = providerCost * 1.055;
            expect(result.cost.totalCost).toBeCloseTo(expected, 12);
            expect(result.price.totalPrice).toBeCloseTo(expected, 8);
        },
    );
});

describe("Inkling 2 Mini OpenRouter route", () => {
    it("registers image inputs, tools and reasoning with canonical no-alias routing", () => {
        const model = TEXT_SERVICES["thinkingmachines/inkling-2-mini"];
        expect(model).toMatchObject({
            provider: "openrouter",
            paidOnly: true,
            aliases: [],
            category: "text",
            inputModalities: ["text", "image"],
            contextLength: 1048576,
            tools: true,
            reasoning: true,
        });
        expect(model.supportedParameters).toEqual(
            expect.arrayContaining([
                "tools",
                "response_format",
                "reasoning",
                "include_reasoning",
            ]),
        );
        expect(typeof model.billing?.resolveTotalCost).toBe("function");
        expect(
            findModelByName("thinkingmachines/inkling-2-mini")?.config(),
        ).toMatchObject({
            provider: "openrouter",
            model: "thinkingmachines/inkling-2-mini",
            defaultOptions: { provider: { sort: "price" } },
        });
    });
});

const OPENROUTER_ROUTES = [
    ["mistralai/mistral-5-flash", "mistralai/mistral-5-flash", "mistral/zdr"],
    ["mistralai/mistral-5-nano", "mistralai/mistral-5-nano", "mistral/zdr"],
    [
        "particle-ai/particle-1:openrouter",
        "particle-ai/particle-1",
        "particle-ai/fp8",
    ],
    ["x-ai/grok-4.20:openrouter:xai-zdr", "x-ai/grok-4.20", "xai/zdr"],
    ["x-ai/grok-4.3:openrouter:xai-zdr", "x-ai/grok-4.3", "xai/zdr"],
    [
        "anthropic/claude-fable-5:openrouter:vertex-global",
        "anthropic/claude-fable-5",
        "google-vertex/global",
    ],
    [
        "meta/muse-glimmer-30b:openrouter:together",
        "meta/muse-glimmer-30b",
        "together",
    ],
    [
        "moonshotai/kimi-k2.7-code:openrouter:coreweave-int4",
        "moonshotai/kimi-k2.7-code",
        "coreweave/int4",
    ],
    [
        "nvidia/nemotron-3.5-super-vl:openrouter:together",
        "nvidia/nemotron-3.5-super-vl",
        "together",
    ],
    [
        "google/gemini-3-flash-preview:openrouter:vertex-global",
        "google/gemini-3-flash-preview",
        "google-vertex/global",
    ],
    [
        "google/gemini-3.7-flash:openrouter:vertex-global",
        "google/gemini-3.7-flash",
        "google-vertex/global",
    ],
    [
        "google/gemini-3.8-flash:openrouter:vertex-global",
        "google/gemini-3.8-flash",
        "google-vertex/global",
    ],
    [
        "google/gemini-4-hydrogen:openrouter:vertex-global",
        "google/gemini-4-hydrogen",
        "google-vertex/global",
    ],
    [
        "google/gemini-4-neon:openrouter:vertex-global",
        "google/gemini-4-neon",
        "google-vertex/global",
    ],
    [
        "google/gemini-helium:openrouter:vertex-global",
        "google/gemini-helium",
        "google-vertex/global",
    ],
    [
        "google/gemini-4-argon:openrouter:ai-studio",
        "google/gemini-4-argon",
        "google-ai-studio",
    ],
    [
        "google/gemini-2.5-flash-lite:openrouter:ai-studio",
        "google/gemini-2.5-flash-lite",
        "google-ai-studio",
    ],
    [
        "google/gemini-3.5-flash-lite:openrouter:vertex-global",
        "google/gemini-3.5-flash-lite",
        "google-vertex/global",
    ],
    [
        "google/gemini-3.1-pro-preview:openrouter:vertex-global",
        "google/gemini-3.1-pro-preview",
        "google-vertex/global",
    ],
] as const;

function fallbackRoutes(fallbacks: Record<string, Record<string, unknown>>) {
    return Object.fromEntries(
        Object.entries(fallbacks).map(([parent, routes]) => [
            parent,
            Object.keys(routes),
        ]),
    );
}

function expectInheritedRoute(
    services: Record<string, ModelDefinition>,
    parentId: string,
    routeId: string,
) {
    const parent = services[parentId];
    const route = services[routeId];
    expect(routeId).toBe(routeId.toLowerCase());
    const routePrefix = `${parentId}:${route.provider}`;
    expect(
        routeId === routePrefix || routeId.startsWith(`${routePrefix}:`),
    ).toBe(true);
    const sameProviderRoutes = (parent.fallbacks ?? []).filter(
        (id) => services[id]?.provider === route.provider,
    ).length;
    if (parent.provider === route.provider || sameProviderRoutes > 1) {
        expect(routeId.startsWith(`${routePrefix}:`)).toBe(true);
        expect(routeId.length).toBeGreaterThan(routePrefix.length + 1);
    }
    expect(parent.fallbacks).toContain(routeId);
    expect(route).toMatchObject({
        aliases: [],
        hidden: true,
        fallbackOnly: true,
        publisher: parent.publisher,
        category: parent.category,
        title: parent.title,
        inputModalities: parent.inputModalities,
        outputModalities: parent.outputModalities,
    });
    // A backup may require paid credit behind a Quest model, never the reverse.
    if (parent.paidOnly) expect(route.paidOnly).toBe(true);
    expect(route.fallbacks).toBeUndefined();
    // Cached and cache-write tokens are quoted at input when unrated.
    const quoted = effectiveRates(parent.cost ?? {});
    for (const usageType of Object.keys(route.cost ?? {})) {
        expect(
            quoted,
            `${routeId}.${usageType} needs a quoted ${parentId} rate`,
        ).toHaveProperty(usageType);
    }
}

describe("Qwen 4 Max route compatibility", () => {
    const model = "qwen/qwen4-max";
    const alibaba = "qwen/qwen4-max:alibaba";
    const vercel = "qwen/qwen4-max:vercel";

    it("keeps a listed Qwen eligible after the first named model is unavailable", async () => {
        const listed = await resolveModelDefinition(
            `openai,${model}`,
            "generate.text",
            env,
        );
        const routes = textRouteCandidates(listed, {
            presence_penalty: 0.1,
            repetition_penalty: 1.1,
        });
        const { candidate } = await withModelFallback(
            routes,
            async (route) => route.id,
            undefined,
            async (route) => {
                if (route.originalIndex === 0)
                    throw skipsModel(new Error("rate limited"));
            },
        );
        expect(candidate.id).toBe(alibaba);
    });

    it("keeps Fireworks first for either penalty on its own", async () => {
        const resolved = await resolveModelDefinition(
            model,
            "generate.text",
            env,
        );
        for (const request of [
            { presence_penalty: 1 },
            { repetition_penalty: 1.1 },
        ]) {
            expect(
                textRouteCandidates(resolved, request).map((route) => route.id),
            ).toEqual([model, alibaba, vercel]);
        }
    });

    it.each([
        { presence_penalty: 0.1, repetition_penalty: 1.1 },
        { prompt_cache_options: { mode: "explicit" } },
        {
            input: [
                {
                    content: [
                        { prompt_cache_breakpoint: { mode: "explicit" } },
                    ],
                },
            ],
        },
        { messages: [{ content: [{ cache_control: { type: "ephemeral" } }] }] },
    ])("preserves Alibaba-only options for %j", async (request) => {
        const resolved = await resolveModelDefinition(
            model,
            "generate.text",
            env,
        );
        const routes = textRouteCandidates(resolved, request);
        expect(routes.map((route) => route.id)).toEqual([alibaba, vercel]);
        expect(routes[0].originalIndex).toBe(1);
        const listed = await resolveModelDefinition(
            `${model},openai`,
            "generate.text",
            env,
        );
        expect(
            textRouteCandidates(listed, request).map((route) => route.id),
        ).toEqual([alibaba, "openai/gpt-5.4-nano"]);
    });
});

describe("Qwen Image 3 backup pricing", () => {
    it.each([
        [2.25, 0.04],
        [2.250001, 0.075],
    ])(
        "adds the OpenRouter fee once at %s megapixels",
        (megapixels, outputRate) => {
            const model = "qwen/qwen-image-3";
            const billing = calculateUsageBilling({
                model,
                usage: { promptImageTokens: 2, completionImageTokens: 1 },
                servedBy: IMAGE_SERVICES[`${model}:openrouter`],
                quotedBy: IMAGE_SERVICES[model],
                input: { megapixels },
            });
            expect(billing.cost.totalCost).toBeCloseTo(
                (0.006 + outputRate) * 1.055,
                12,
            );
            expect(billing.price.totalPrice).toBeCloseTo(
                0.006 + outputRate,
                12,
            );
        },
    );
});

describe("static provider fallbacks", () => {
    it("keeps HY3 on its primary without a same-gateway fallback", () => {
        expect(TEXT_SERVICES["tencent/hy3"]).not.toHaveProperty("fallbacks");
        expect(TEXT_SERVICES).not.toHaveProperty(
            "tencent/hy3:openrouter:phala",
        );
    });

    it("uses current Worker bindings for AWS and DeepInfra fallback credentials", () => {
        try {
            syncTextEnvironment({
                ...env,
                AWS_ACCESS_KEY_ID: "local-binding-id",
                AWS_SECRET_ACCESS_KEY: "not-a-secret-test-only",
                AWS_REGION: "eu-west-1",
                DEEPINFRA_API_KEY: "not-a-secret-local-deepinfra-binding",
            });
            expect(createBedrockNativeConfig()).toMatchObject({
                "aws-access-key-id": "local-binding-id",
                "aws-secret-access-key": "not-a-secret-test-only",
                "aws-region": "eu-west-1",
            });
            expect(
                findModelByName("xiaomi/mimo-v2.6-flash:deepinfra")?.config(),
            ).toMatchObject({
                authKey: "not-a-secret-local-deepinfra-binding",
            });
        } finally {
            syncTextEnvironment(env);
        }
    });

    it.each([
        [
            "anthropic/claude-haiku-4.5",
            "claude-haiku-4-5-20251001",
            "-v1:0",
            64000,
        ],
        ["anthropic/claude-opus-4.6", "claude-opus-4-6", "-v1"],
        ["anthropic/claude-opus-4.7", "claude-opus-4-7"],
        ["anthropic/claude-haiku-5.5", "claude-haiku-5-5"],
        ["anthropic/claude-sonnet-5.5", "claude-sonnet-5-5"],
        ["anthropic/claude-opus-5.5", "claude-opus-5-5"],
        ["anthropic/claude-opus-5.6", "claude-opus-5-6"],
        ["anthropic/claude-sonnet-5.6", "claude-sonnet-5-6"],
        ["anthropic/claude-fable-5.1", "claude-fable-5-1"],
        ["anthropic/claude-fable-5.2", "claude-fable-5-2"],
    ] as const)(
        "tries direct Anthropic before AWS for %s",
        (model, upstream, suffix: string = "", maxTokens: number = 128000) => {
            const fallbackName = `${model}:aws`;
            const primary: ModelDefinition = TEXT_SERVICES[model];
            const fallback: ModelDefinition =
                TEXT_SERVICES[fallbackName as keyof typeof TEXT_SERVICES];
            expect(primary.provider).toBe("anthropic");
            expect(primary.fallbacks).toEqual([fallbackName]);
            expect(fallback).toMatchObject({
                provider: "aws",
                hidden: true,
                fallbackOnly: true,
                aliases: [],
            });
            expect(fallback.cost).toEqual(primary.cost);
            expect(fallback.costVariants).toEqual(primary.costVariants);
            for (const servedBy of [primary, fallback]) {
                const billing = calculateUsageBilling({
                    model,
                    usage: {
                        promptTextTokens: 1000,
                        promptCachedTokens: 500,
                        promptCacheWriteTokens: 200,
                        completionTextTokens: 100,
                    },
                    servedBy,
                    quotedBy: primary,
                });
                expect(billing.price.totalPrice).toBeCloseTo(
                    billing.cost.totalCost * primary.priceMultiplier,
                    12,
                );
            }
            expect(findModelByName(model)?.config()).toMatchObject({
                provider: "anthropic",
                model: upstream,
                defaultOptions: { max_tokens: maxTokens },
            });
            expect(findModelByName(fallbackName)?.config()).toMatchObject({
                provider: "bedrock",
                model: `global.anthropic.${upstream}${suffix}`,
                defaultOptions: { max_tokens: maxTokens },
            });
            expect(getVisibleTextModels()).not.toContain(fallbackName);
        },
    );

    it("tries direct Anthropic before Bedrock for Claude Sonnet 5", () => {
        const model = "anthropic/claude-sonnet-5";
        const primary: ModelDefinition = TEXT_SERVICES[model];
        const fallback: ModelDefinition = TEXT_SERVICES[`${model}:aws`];
        expect(primary.provider).toBe("anthropic");
        expect(primary.fallbacks).toEqual([`${model}:aws`]);
        expect(fallback).toMatchObject({
            provider: "aws",
            hidden: true,
            fallbackOnly: true,
            aliases: [],
        });
        expect(fallback.cost).toEqual(primary.cost);
        expect(findModelByName(`${model}:aws`)?.config()).toMatchObject({
            provider: "bedrock",
            model: "global.anthropic.claude-sonnet-5",
            defaultOptions: { max_tokens: 64000 },
        });
        expect(getVisibleTextModels()).not.toContain(`${model}:aws`);
    });

    it.each([
        ["z-ai/glm-5.3", "b10-glm-5.3-pilot", "FW-GLM-5.3"],
        ["z-ai/glm-5.3-flash", "b10-glm-5.3-flash-pilot", "FW-GLM-5.3-Flash"],
        ["moonshotai/kimi-k3", "b10-kimi-k3-pilot", "FW-Kimi-K3"],
    ] as const)(
        "serves %s from Baseten on Azure with a Fireworks-on-Azure fallback",
        (model, primaryDeployment, fallbackDeployment) => {
            const route = `${model}:azure:fireworks` as const;
            expect(TEXT_SERVICES[model]).toMatchObject({
                provider: "azure",
                paidOnly: false,
                priceMultiplier: 0.75,
                fallbacks: [route],
            });
            expect(TEXT_SERVICES[route]).toMatchObject({
                provider: "azure",
                hidden: true,
                fallbackOnly: true,
                paidOnly: false,
            });
            expect(JSON.stringify(findModelByName(model)?.config())).toContain(
                `"${primaryDeployment}"`,
            );
            expect(JSON.stringify(findModelByName(route)?.config())).toContain(
                `"${fallbackDeployment}"`,
            );
            expect(getVisibleTextModels()).not.toContain(route);
            const service: ModelDefinition = TEXT_SERVICES[model];
            const routeService: ModelDefinition = TEXT_SERVICES[route];
            if (service.inputModalities?.includes("image")) {
                expect(service.cost.promptImageTokens).toBeDefined();
                expect(routeService.cost.promptImageTokens).toBeDefined();
            }
        },
    );

    it("bills GLM 5.3's Fireworks fallback at its Azure cost and the primary's price", () => {
        const model = "z-ai/glm-5.3";
        const billing = calculateUsageBilling({
            model,
            usage: {
                promptTextTokens: 1000,
                promptCachedTokens: 2000,
                completionTextTokens: 100,
            },
            servedBy: TEXT_SERVICES[`${model}:azure:fireworks`],
            quotedBy: TEXT_SERVICES[model],
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.00295, 10);
        expect(billing.price.totalPrice).toBeCloseTo(0.00159, 10);
    });

    it("bills Kimi K3's image input tokens at the input rate on both Azure routes", () => {
        const model = "moonshotai/kimi-k3";
        const usage = {
            promptTextTokens: 400,
            promptImageTokens: 600,
            completionTextTokens: 100,
        };
        for (const servedModel of [
            model,
            `${model}:azure:fireworks`,
        ] as const) {
            const billing = calculateUsageBilling({
                model,
                usage,
                servedBy: TEXT_SERVICES[servedModel],
                quotedBy: TEXT_SERVICES[model],
            });
            expect(billing.cost.totalCost).toBeCloseTo(0.0045, 10);
            expect(billing.price.totalPrice).toBeCloseTo(0.003375, 10);
        }
    });

    it("records MiMo V2.6 Flash's standard backup cost and keeps the Novita quote", () => {
        const model = "xiaomi/mimo-v2.6-flash";
        const billed = calculateUsageBilling({
            model,
            usage: {
                promptTextTokens: 1000,
                promptCachedTokens: 200,
                completionTextTokens: 100,
            },
            servedBy: TEXT_SERVICES[`${model}:deepinfra`],
            quotedBy: TEXT_SERVICES[model],
        });
        expect(billed.cost.totalCost).toBeCloseTo(0.00016856, 12);
        expect(billed.price.totalPrice).toBe(0.00016856);
    });

    it("keeps MiniMax M2.7 on its primary without a same-gateway fallback", () => {
        expect(TEXT_SERVICES["minimax/minimax-m2.7"]).not.toHaveProperty(
            "fallbacks",
        );
        expect(TEXT_SERVICES).not.toHaveProperty(
            "minimax/minimax-m2.7:openrouter:minimax",
        );
    });

    it.each(["qwen/qwen3.8-flash", "qwen/qwen3.8-max"])(
        "preserves direct Responses support for %s",
        (model) => {
            const request = {
                model,
                input: "Hello",
                stream: false,
                store: false as const,
                safe: undefined,
            };
            expect(resolveDirectResponsesTarget(model, request)).toMatchObject({
                endpoint:
                    "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/responses",
                model: model.slice("qwen/".length),
            });
            expect(
                resolveDirectResponsesTarget(
                    `${model}:openrouter:alibaba`,
                    request,
                ),
            ).toMatchObject({
                endpoint: "https://openrouter.ai/api/v1/responses",
                model,
            });
        },
    );

    it("keeps the Azure Kimi K2.6 quote on direct DeepInfra recovery", () => {
        const model = "moonshotai/kimi-k2.6";
        const primary = TEXT_SERVICES[model];
        const fallback = TEXT_SERVICES["moonshotai/kimi-k2.6:deepinfra"];
        expect(primary.fallbacks).toEqual(["moonshotai/kimi-k2.6:deepinfra"]);
        expect(primary.priceMultiplier).toBe(0.75);
        const billed = calculateUsageBilling({
            model,
            usage: {
                promptTextTokens: 100,
                promptCachedTokens: 20,
                promptImageTokens: 10,
                completionTextTokens: 30,
            },
            servedBy: fallback,
            quotedBy: primary,
        });
        expect(billed.cost.totalCost).toBeCloseTo(0.0001905, 12);
        expect(billed.price.totalPrice).toBe(0.00017078);
    });

    it("keeps Mistral Large on Azure and bills its Bedrock fallback at the public quote", () => {
        const model = "mistralai/mistral-large-3";
        const primary = TEXT_SERVICES[model];
        const fallback = TEXT_SERVICES[`${model}:aws`];
        expect(primary.provider).toBe("azure");
        expect(primary.fallbacks).toEqual([`${model}:aws`]);
        expect(fallback.provider).toBe("aws");
        expect(fallback.paidOnly).toBe(true);
        expect(findModelByName(model)?.config()).toMatchObject({
            "azure-resource-name": "myceli-prod-eastus",
            "azure-deployment-id": "Mistral-Large-3",
        });
        expect(findModelByName(`${model}:aws`)?.config()).toMatchObject({
            provider: "bedrock",
            model: "mistral.mistral-large-3-675b-instruct",
            "aws-region": "us-east-1",
            directEndpoint:
                "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/chat/completions",
        });
        const billed = calculateUsageBilling({
            model,
            usage: {
                promptTextTokens: 1_000,
                completionTextTokens: 100,
            },
            servedBy: fallback,
            quotedBy: primary,
        });
        const cost = 0.001 * 0.5 + 0.0001 * 1.5;
        expect(billed.cost.totalCost).toBeCloseTo(cost, 12);
        expect(billed.price.totalPrice).toBeCloseTo(cost * 0.75, 8);
    });

    it("tries direct Anthropic before Bedrock for Claude Opus 5", () => {
        const model = "anthropic/claude-opus-5";
        const primary: ModelDefinition = TEXT_SERVICES[model];
        const fallback: ModelDefinition = TEXT_SERVICES[`${model}:aws`];
        expect(primary.provider).toBe("anthropic");
        expect(primary.fallbacks).toEqual([`${model}:aws`]);
        expect(fallback).toMatchObject({
            provider: "aws",
            hidden: true,
            fallbackOnly: true,
            aliases: [],
        });
        expect(fallback.cost).toEqual(primary.cost);
        expect(findModelByName(`${model}:aws`)?.config()).toMatchObject({
            provider: "bedrock",
            model: "global.anthropic.claude-opus-5",
            defaultOptions: { max_tokens: 128000 },
        });
        expect(getVisibleTextModels()).not.toContain(`${model}:aws`);
    });

    it("preserves seeded requests on the Bedrock Mistral fallback", async () => {
        const route = findModelByName("mistralai/mistral-large-3:aws");
        const options = { seed: 0, reasoning_effort: "high", temperature: 0.2 };
        const result = await route?.transform?.([], options);
        expect(result?.options).toEqual({ seed: 0, temperature: 0.2 });
        expect(options.seed).toBe(0);
        const unseeded = await route?.transform?.([], { temperature: 0.2 });
        expect(unseeded?.options).toEqual({ temperature: 0.2 });
    });

    it("tries direct Anthropic before Bedrock for Claude Sonnet 4.6", () => {
        const model = "anthropic/claude-sonnet-4.6";
        const primary: ModelDefinition = TEXT_SERVICES[model];
        const fallback: ModelDefinition = TEXT_SERVICES[`${model}:aws`];
        expect(primary.provider).toBe("anthropic");
        expect(primary.fallbacks).toEqual([`${model}:aws`]);
        expect(fallback).toMatchObject({
            provider: "aws",
            hidden: true,
            fallbackOnly: true,
            aliases: [],
        });
        expect(fallback.cost).toEqual(primary.cost);
        expect(findModelByName(`${model}:aws`)?.config()).toMatchObject({
            provider: "bedrock",
            model: "global.anthropic.claude-sonnet-4-6",
            defaultOptions: { max_tokens: 64000 },
        });
        expect(getVisibleTextModels()).not.toContain(`${model}:aws`);
    });

    it("keeps the Gemini quote while recording direct and OpenRouter costs", () => {
        const primary = TEXT_SERVICES["google/gemini-3.1-pro-preview"];
        const fallback =
            TEXT_SERVICES[
                "google/gemini-3.1-pro-preview:openrouter:vertex-global"
            ];
        expect(primary.priceMultiplier).toBe(1);
        expect(fallback.priceMultiplier).toBe(1);
        for (const definition of [primary, fallback]) {
            const billed = calculateUsageBilling({
                model: "google/gemini-3.1-pro-preview",
                usage: {
                    promptTextTokens: 250_000,
                    completionTextTokens: 1_000,
                },
                servedBy: definition,
                quotedBy: primary,
                output:
                    definition.provider === "openrouter"
                        ? {
                              usage: {
                                  server_tool_use_details: {
                                      web_search_requests: 1,
                                  },
                              },
                          }
                        : {
                              choices: [
                                  {
                                      groundingMetadata: {
                                          webSearchQueries: ["latest"],
                                      },
                                  },
                              ],
                          },
            });
            const directCost = 0.25 * 4 + 0.001 * 18 + 0.014;
            const expectedCost =
                definition.provider === "openrouter"
                    ? directCost * 1.055
                    : directCost;
            expect(billed.cost.totalCost).toBeCloseTo(expectedCost, 12);
            expect(billed.price.totalPrice).toBeCloseTo(directCost, 8);
            expect(billed.priceDefinition.promptTextTokens).toBe(4 / 1_000_000);
        }
    });

    it("uses the independent OpenAI checkpoint as the GPT-5.3 Codex fallback", () => {
        const primary = TEXT_SERVICES["openai/gpt-5.3-codex"];
        const fallback = TEXT_SERVICES["openai/gpt-5.3-codex:openai"];
        expect(primary).toMatchObject({
            provider: "azure",
            aliases: [],
            fallbacks: ["openai/gpt-5.3-codex:openai"],
            priceMultiplier: 0.75,
            maxCompletionTokens: 128000,
        });
        expect(fallback).toMatchObject({
            provider: "openai",
            priceMultiplier: 1,
            fallbackOnly: true,
            hidden: true,
            aliases: [],
        });
        expect(primary).not.toHaveProperty("paidOnly", true);
        expect(fallback.paidOnly).toBe(true);
        expect(fallback.cost).toEqual({
            promptTextTokens: 1.75 / 1_000_000,
            promptCachedTokens: 0.175 / 1_000_000,
            completionTextTokens: 14 / 1_000_000,
        });

        const billing = calculateUsageBilling({
            model: "openai/gpt-5.3-codex",
            usage: {
                promptTextTokens: 10,
                promptCachedTokens: 4,
                completionTextTokens: 5,
            },
            servedBy: fallback,
            quotedBy: primary,
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.0000882, 12);
        expect(billing.price.totalPrice).toBe(0.00006615);
        expect(billing.servedPrice).toBe(0.0000882);
    });

    it("preserves the Astra quote while recording AWS costs", () => {
        const primary = TEXT_SERVICES["openai/gpt-6-astra"];
        const fallback = TEXT_SERVICES["openai/gpt-6-astra:aws"];
        expect(primary.cost).toEqual({
            promptTextTokens: 10 / 1_000_000,
            promptCachedTokens: 1 / 1_000_000,
            promptCacheWriteTokens: 12.5 / 1_000_000,
            completionTextTokens: 50 / 1_000_000,
        });
        expect(fallback.cost).toEqual({
            promptTextTokens: 10 / 1_000_000,
            promptCachedTokens: 1 / 1_000_000,
            promptCacheWriteTokens: 12.5 / 1_000_000,
            completionTextTokens: 50 / 1_000_000,
        });
        expect(fallback.costVariants?.long_context).toEqual({
            promptTextTokens: 20 / 1_000_000,
            promptCachedTokens: 2 / 1_000_000,
            promptCacheWriteTokens: 25 / 1_000_000,
            completionTextTokens: 75 / 1_000_000,
        });
        expect(fallback.selectCostVariant).toBe(primary.selectCostVariant);
        expect(
            fallback.selectCostVariant?.({
                usage: { promptTextTokens: 272_000 },
            }),
        ).toBeUndefined();
        expect(
            fallback.selectCostVariant?.({
                usage: { promptTextTokens: 272_000, promptCachedTokens: 1 },
            }),
        ).toBe("long_context");
        expect(fallback.priceMultiplier).toBe(1);
        expect(primary.paidOnly).toBe(false);
        expect(fallback.paidOnly).toBe(true);
        const billing = calculateUsageBilling({
            model: "openai/gpt-6-astra",
            usage: { promptTextTokens: 11, completionTextTokens: 5 },
            servedBy: fallback,
            quotedBy: primary,
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.00036, 12);
        expect(billing.price.totalPrice).toBe(0.00027);
        const model = findModelByName("openai/gpt-6-astra:aws");
        expect(model?.useResponsesApi).toBe(true);
        expect(model?.config()).toMatchObject({
            provider: "bedrock",
            model: "global.openai.gpt-6-astra",
            serviceTier: "default",
            responsesEndpoint:
                "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses",
        });
    });

    it.each([
        "openai/gpt-6-astra",
        "openai/gpt-6.2-astra",
        "openai/gpt-6.3-astra",
        "openai/gpt-6.2-sol",
    ] as const)(
        "keeps audio and video input disabled across %s routes",
        (model) => {
            const primary = TEXT_SERVICES[model];
            for (const id of [model, ...(primary.fallbacks ?? [])]) {
                for (const type of [
                    "input_audio",
                    "audio_url",
                    "input_video",
                    "video_url",
                ]) {
                    expect(
                        textCapabilityError(
                            TEXT_SERVICES[id as keyof typeof TEXT_SERVICES],
                            {
                                input: [{ role: "user", content: [{ type }] }],
                            },
                        ),
                    ).toMatch(/does not support (audio|video) input/);
                }
            }
        },
    );

    it("keeps the Azure GPT-6.3 Astra quote on Bedrock Global", () => {
        const model = "openai/gpt-6.3-astra";
        const primary = TEXT_SERVICES[model];
        const fallback = TEXT_SERVICES["openai/gpt-6.3-astra:aws"];
        expect(primary.fallbacks).toEqual([`${model}:aws`]);
        expect(primary.paidOnly).toBe(false);
        expect(fallback.paidOnly).toBe(true);
        expect(findModelByName(model)?.config().responsesEndpoint).toBe(
            "https://myceli-prod-eastus-b.openai.azure.com/openai/v1/responses",
        );
        expect(findModelByName(`${model}:aws`)?.config()).toMatchObject({
            provider: "bedrock",
            model: "global.openai.gpt-6.3-astra",
        });
        const billing = calculateUsageBilling({
            model,
            usage: { promptTextTokens: 1000, completionTextTokens: 100 },
            servedBy: fallback,
            quotedBy: primary,
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.012, 10);
        expect(billing.price.totalPrice).toBeCloseTo(0.009, 10);
    });

    it.each([
        "openai/gpt-5.5",
        "openai/gpt-6.1-terra",
        "openai/gpt-6-luna",
        "openai/gpt-6.2-astra",
        "openai/gpt-6.2-sol",
        "openai/gpt-6.1-sol",
        "openai/gpt-6-sol",
    ] as const)(
        "keeps the original price but requires paid credit when %s falls back to AWS",
        (model) => {
            const primary = TEXT_SERVICES[model];
            const fallback = TEXT_SERVICES[`${model}:aws`];
            expect(primary.provider).toBe("azure");
            expect(primary.priceMultiplier).toBe(0.75);
            expect(primary.fallbacks?.[0]).toBe(`${model}:aws`);
            expect(primary.paidOnly).toBe(false);
            expect(fallback.provider).toBe("aws");
            expect(fallback.paidOnly).toBe(true);
            expect(fallback.cost).toEqual(primary.cost);
            expect(fallback.costVariants).toEqual(primary.costVariants);
            expect(fallback.priceMultiplier).toBe(1);
            expect(findModelByName(`${model}:aws`)?.config()).toMatchObject({
                serviceTier: "default",
                responsesEndpoint:
                    "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses",
            });
        },
    );

    it.each([
        ["openai/gpt-audio-mini", 0.00584],
        ["openai/gpt-audio-1.5", 0.0195],
    ] as const)(
        "keeps the discounted audio quote on %s recovery",
        (model, cost) => {
            const primary = TEXT_SERVICES[model];
            const fallback = TEXT_SERVICES[`${model}:openai`];
            const billed = calculateUsageBilling({
                model,
                usage: {
                    promptTextTokens: 1000,
                    completionTextTokens: 100,
                    promptAudioTokens: 100,
                    completionAudioTokens: 200,
                },
                servedBy: fallback,
                quotedBy: primary,
            });
            expect(billed.cost.totalCost).toBeCloseTo(cost, 12);
            expect(billed.price.totalPrice).toBeCloseTo(cost * 0.75, 12);
            expect(primary.fallbacks).toEqual([`${model}:openai`]);
            expect(fallback).toMatchObject({
                provider: "openai",
                hidden: true,
                aliases: [],
            });
        },
    );

    it.each(["openai/gpt-audio-mini", "openai/gpt-audio-1.5"] as const)(
        "preserves Azure-only voices instead of substituting them on %s fallback",
        (model) => {
            for (const voice of ["amuch", "dan"]) {
                const request = { audio: { voice, format: "wav" } };
                expect(
                    textCapabilityError(TEXT_SERVICES[model], request),
                ).toBeUndefined();
                expect(
                    supportsTextFallbackRequest(
                        TEXT_SERVICES[`${model}:openai`],
                        request,
                    ),
                ).toBe(false);
                expect(
                    supportsTextFallbackRequest(
                        TEXT_SERVICES[`${model}:openai`],
                        { voice },
                    ),
                ).toBe(false);
            }
            for (const request of [
                {},
                { audio: { voice: "alloy", format: "wav" } },
            ]) {
                expect(
                    supportsTextFallbackRequest(
                        TEXT_SERVICES[`${model}:openai`],
                        request,
                    ),
                ).toBe(true);
            }
        },
    );

    it("uses Replicate's 720p rate for Grok Video Pro with independent Fal backup", () => {
        const primary = IMAGE_SERVICES["x-ai/grok-imagine-video"];
        const fallback = IMAGE_SERVICES["x-ai/grok-imagine-video:fal"];
        expect(primary).toMatchObject({
            provider: "replicate",
            paidOnly: true,
            priceMultiplier: 1,
            aliases: ["grok-imagine-video", "grok-video-pro"],
            fallbacks: ["x-ai/grok-imagine-video:fal"],
            cost: { promptImageTokens: 0, completionVideoSeconds: 0.07 },
        });
        expect(fallback.provider).toBe("fal");
        expect(fallback.cost).toEqual({
            promptImageTokens: 0.002,
            completionVideoSeconds: 0.07,
        });
        expect(IMAGE_SERVICES).not.toHaveProperty(
            "x-ai/grok-imagine-video:openrouter",
        );
        expect(IMAGE_SERVICES["x-ai/grok-imagine-video-1.5"]).toMatchObject({
            provider: "xai",
            fallbacks: ["x-ai/grok-imagine-video-1.5:fal"],
        });
        const lite = IMAGE_SERVICES["x-ai/grok-imagine-video-1.5-lite"];
        const liteFallback =
            IMAGE_SERVICES["x-ai/grok-imagine-video-1.5-lite:openrouter"];
        expect(lite).toMatchObject({
            provider: "xai",
            aliases: [],
            fallbacks: ["x-ai/grok-imagine-video-1.5-lite:openrouter"],
        });
        expect(liteFallback.provider).toBe("openrouter");
        expect(liteFallback.cost).toEqual({
            promptImageTokens: 0.01 * 1.055,
            completionVideoSeconds: 0.03 * 1.055,
        });
    });

    it("keeps anthropic/claude-haiku-5.5's public quote when its backup multiplier is 1", () => {
        const model = "anthropic/claude-haiku-5.5";
        const primary = TEXT_SERVICES[model];
        const fallback = TEXT_SERVICES["anthropic/claude-haiku-5.5:aws"];
        const billed = calculateUsageBilling({
            model,
            usage: {
                promptTextTokens: 100,
                promptCachedTokens: 20,
                promptCacheWriteTokens: 10,
                completionTextTokens: 30,
            },
            servedBy: fallback,
            quotedBy: primary,
        });
        expect(fallback.priceMultiplier).toBe(1);
        expect(primary.priceMultiplier).toBe(0.75);
        expect(billed.cost.totalCost).toBeCloseTo(2.645e-5, 12);
        expect(billed.price.totalPrice).toBe(1.984e-5);
    });

    it("keeps same-provider routes distinct and ordered under a suffixed public ID", () => {
        const parentId = "google/gemini-2.5-flash-lite:search";
        const parent: ModelDefinition = {
            ...TEXT_SERVICES[parentId],
            // Isolate the synthetic pair from this model's live fallback list.
            fallbacks: undefined,
        };
        const studioId = `${parentId}:openrouter:ai-studio`;
        const vertexId = `${parentId}:openrouter:vertex`;
        const services = mergeFallbacks(
            { [parentId]: parent },
            {
                [parentId]: {
                    [studioId]: {
                        provider: "openrouter",
                        paidOnly: parent.paidOnly,
                    },
                    [vertexId]: {
                        provider: "openrouter",
                        paidOnly: parent.paidOnly,
                    },
                },
            },
        );

        expect(Object.keys(services)).toEqual([parentId, studioId, vertexId]);
        expect(services[parentId]).toEqual({
            ...parent,
            fallbacks: [studioId, vertexId],
        });
        for (const routeId of [studioId, vertexId] as const) {
            expectInheritedRoute(services, parentId, routeId);
            expect(services[routeId].provider).toBe("openrouter");
            expect(services[routeId].cost).toEqual(parent.cost);
        }
        expect(parent.fallbacks).toBeUndefined();
    });

    it("keeps anthropic/claude-sonnet-5.5's public quote when its backup multiplier is 1", () => {
        const model = "anthropic/claude-sonnet-5.5";
        const primary = TEXT_SERVICES[model];
        const fallback = TEXT_SERVICES["anthropic/claude-sonnet-5.5:aws"];
        const billed = calculateUsageBilling({
            model,
            usage: {
                promptTextTokens: 100,
                promptCachedTokens: 20,
                promptCacheWriteTokens: 10,
                completionTextTokens: 30,
            },
            servedBy: fallback,
            quotedBy: primary,
        });
        expect(fallback.priceMultiplier).toBe(1);
        expect(primary.priceMultiplier).toBe(0.75);
        expect(billed.cost.totalCost).toBeCloseTo(0.000527, 12);
        expect(billed.price.totalPrice).toBe(0.00039525);
    });

    it("keeps d1.2 paid-only and charges its public quote on OpenRouter fallback", () => {
        const primary = TEXT_SERVICES["liquid/d1.2"];
        const fallback = TEXT_SERVICES["liquid/d1.2:openrouter"];
        expect(primary.fallbacks).toEqual(["liquid/d1.2:openrouter"]);
        expect(fallback).toMatchObject({
            provider: "openrouter",
            paidOnly: true,
            hidden: true,
            fallbackOnly: true,
            aliases: [],
        });
        expect(
            findModelByName("liquid/d1.2:openrouter")?.config(),
        ).toMatchObject({
            model: "liquid/d1.2",
            provider: "openrouter",
            directEndpoint: "https://openrouter.ai/api/alpha/decisions",
        });
        const billing = calculateUsageBilling({
            model: "liquid/d1.2",
            usage: {
                promptTextTokens: 600,
                promptCachedTokens: 400,
                completionTextTokens: 0,
            },
            servedBy: fallback,
            quotedBy: primary,
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.0000211, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.00002, 12);
    });

    it("charges Decider's Vercel price on its direct Perplexity fallback", () => {
        const primary = TEXT_SERVICES["perplexity/pplx-decider-v1.3"];
        const fallback =
            TEXT_SERVICES["perplexity/pplx-decider-v1.3:perplexity"];
        expect(primary.fallbacks).toEqual([
            "perplexity/pplx-decider-v1.3:perplexity",
        ]);
        expect(fallback).toMatchObject({
            provider: "perplexity",
            paidOnly: true,
            hidden: true,
            fallbackOnly: true,
            aliases: [],
        });
        expect(
            findModelByName("perplexity/pplx-decider-v1.3")?.config(),
        ).toMatchObject({
            model: "perplexity/pplx-decider-v1.3",
            directEndpoint:
                "https://ai-gateway.vercel.sh/typesafe/v1/systemone",
        });
        expect(
            findModelByName(
                "perplexity/pplx-decider-v1.3:perplexity",
            )?.config(),
        ).toMatchObject({
            model: "pplx-decider-v1.3",
            provider: "openai",
            directEndpoint: "https://api.perplexity.ai/v1/decisions",
        });
        const billing = calculateUsageBilling({
            model: "perplexity/pplx-decider-v1.3",
            usage: { promptTextTokens: 1000, completionTextTokens: 0 },
            servedBy: fallback,
            quotedBy: primary,
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.00002, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.00002, 12);
    });

    it("charges Microsoft Decision-1's Azure rate on its Vercel and OpenRouter fallbacks", () => {
        const primary = TEXT_SERVICES["microsoft/microsoft-decision-1"];
        const fallback =
            TEXT_SERVICES["microsoft/microsoft-decision-1:openrouter"];
        expect(primary.fallbacks).toEqual([
            "microsoft/microsoft-decision-1:vercel",
            "microsoft/microsoft-decision-1:openrouter",
        ]);
        expect(fallback).toMatchObject({
            provider: "openrouter",
            paidOnly: true,
            hidden: true,
            fallbackOnly: true,
            aliases: [],
        });
        expect(
            findModelByName("microsoft/microsoft-decision-1")?.config(),
        ).toMatchObject({
            model: "decision-1",
            directEndpoint:
                "https://myceli-prod-eastus.cognitiveservices.azure.com/providers/microsoft/v1/systemone",
            directAuthHeader: "api-key",
        });
        expect(
            findModelByName("microsoft/microsoft-decision-1:vercel")?.config(),
        ).toMatchObject({
            model: "microsoft/microsoft-decision-1",
            directEndpoint:
                "https://ai-gateway.vercel.sh/typesafe/v1/systemone",
        });
        expect(
            findModelByName(
                "microsoft/microsoft-decision-1:openrouter",
            )?.config(),
        ).toMatchObject({
            model: "microsoft/microsoft-decision-1",
            provider: "openrouter",
            directEndpoint: "https://openrouter.ai/api/alpha/decisions",
        });
        const billing = calculateUsageBilling({
            model: "microsoft/microsoft-decision-1",
            usage: { promptTextTokens: 1000, completionTextTokens: 0 },
            servedBy: fallback,
            quotedBy: primary,
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.00004431, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.0000315, 12);
    });

    it("keeps anthropic/claude-opus-5.5's public quote when its backup multiplier is 1", () => {
        const model = "anthropic/claude-opus-5.5";
        const primary = TEXT_SERVICES[model];
        const fallback = TEXT_SERVICES["anthropic/claude-opus-5.5:aws"];
        const billed = calculateUsageBilling({
            model,
            usage: {
                promptTextTokens: 100,
                promptCachedTokens: 20,
                promptCacheWriteTokens: 10,
                completionTextTokens: 30,
            },
            servedBy: fallback,
            quotedBy: primary,
        });
        expect(fallback.priceMultiplier).toBe(1);
        expect(primary.priceMultiplier).toBe(1);
        expect(billed.cost.totalCost).toBeCloseTo(0.001054, 12);
        expect(billed.price.totalPrice).toBe(0.001054);
    });

    it("quotes Foundry's context tiers while accounting for each Luna Decisions fallback", () => {
        const primary = TEXT_SERVICES["openai/gpt-6-luna-decisions"];
        const fallback =
            TEXT_SERVICES["openai/gpt-6-luna-decisions:openrouter"];
        expect(primary).toMatchObject({
            provider: "azure",
            paidOnly: false,
            aliases: [],
            fallbacks: [
                "openai/gpt-6-luna-decisions:openai",
                "openai/gpt-6-luna-decisions:openrouter",
            ],
        });
        expect(fallback).toMatchObject({
            provider: "openrouter",
            paidOnly: true,
            hidden: true,
            fallbackOnly: true,
            aliases: [],
        });
        expect(
            findModelByName("openai/gpt-6-luna-decisions")?.config(),
        ).toMatchObject({
            model: "gpt-6-luna",
            directEndpoint:
                "https://myceli-prod-eastus-b.openai.azure.com/openai/v1/decisions",
            directAuthHeader: "api-key",
            decisionsProtocol: "openai",
        });
        expect(
            findModelByName("openai/gpt-6-luna-decisions:openai")?.config(),
        ).toMatchObject({
            model: "gpt-6-luna",
            directEndpoint: "https://api.openai.com/v1/decisions",
            decisionsProtocol: "openai",
        });
        expect(
            findModelByName("openai/gpt-6-luna-decisions:openrouter")?.config(),
        ).toMatchObject({
            model: "openai/gpt-6-luna-decisions",
            directEndpoint: "https://openrouter.ai/api/alpha/decisions",
        });
        for (const promptTextTokens of [
            1000, 272_000, 272_001, 900_000, 900_001,
        ]) {
            const usage = { promptTextTokens, completionTextTokens: 0 };
            const primaryCost =
                (promptTextTokens * (promptTextTokens > 272_000 ? 0.2 : 0.1)) /
                1_000_000;
            const quote = primaryCost * 0.75;
            const direct = calculateUsageBilling({
                model: "openai/gpt-6-luna-decisions",
                usage,
                servedBy: primary,
                quotedBy: primary,
            });
            const viaOpenRouter = calculateUsageBilling({
                model: "openai/gpt-6-luna-decisions",
                usage,
                servedBy: fallback,
                quotedBy: primary,
            });
            expect(direct.cost.totalCost).toBeCloseTo(primaryCost, 12);
            expect(direct.price.totalPrice).toBeCloseTo(quote, 8);
            const viaOpenAI = calculateUsageBilling({
                model: "openai/gpt-6-luna-decisions",
                usage,
                servedBy: TEXT_SERVICES["openai/gpt-6-luna-decisions:openai"],
                quotedBy: primary,
            });
            expect(viaOpenAI.cost.totalCost).toBeCloseTo(primaryCost, 12);
            expect(viaOpenAI.price.totalPrice).toBeCloseTo(quote, 8);
            expect(viaOpenRouter.cost.totalCost).toBeCloseTo(
                (promptTextTokens * 0.1055) / 1_000_000,
                12,
            );
            expect(viaOpenRouter.price.totalPrice).toBeCloseTo(quote, 8);
        }
    });

    it("keeps the Fireworks quote when Vercel serves MiniMax M3.1 Flash", () => {
        const model = "minimax/minimax-m3.1-flash";
        const fallbackId = `${model}:vercel:inference-net` as const;
        const primary = TEXT_SERVICES[model];
        const fallback = TEXT_SERVICES[fallbackId];

        expect(primary).toMatchObject({
            provider: "fireworks",
            paidOnly: true,
            fallbacks: [fallbackId],
        });
        expect(fallback).toMatchObject({
            provider: "vercel",
            fallbackOnly: true,
            fallbackOnStatuses: [429],
        });
        expect(findModelByName(fallbackId)?.config()).toMatchObject({
            model,
            defaultOptions: {
                providerOptions: { gateway: { only: ["inference-net"] } },
            },
        });

        const billed = calculateUsageBilling({
            model,
            usage: {
                promptTextTokens: 1000,
                promptCachedTokens: 200,
                completionTextTokens: 100,
            },
            servedBy: fallback,
            quotedBy: primary,
        });
        expect(billed.cost.totalCost).toBeCloseTo(0.000151, 12);
        expect(billed.price.totalPrice).toBeCloseTo(0.000213, 12);
    });

    it("keeps the paid Azure GPT-5 Nano quote when OpenRouter serves it", () => {
        const model = "openai/gpt-5-nano";
        const route = `${model}:openrouter:azure`;
        const primary = TEXT_SERVICES[model];
        const fallback = TEXT_SERVICES[route];
        expect(primary).toMatchObject({
            paidOnly: true,
            priceMultiplier: 0.75,
            fallbacks: [route],
        });
        expect(fallback).toMatchObject({
            provider: "openrouter",
            paidOnly: true,
            priceMultiplier: 0.75,
            hidden: true,
            fallbackOnly: true,
        });
        const billed = calculateUsageBilling({
            model,
            usage: {
                promptTextTokens: 1000,
                promptCachedTokens: 200,
                completionTextTokens: 100,
            },
            servedBy: fallback,
            quotedBy: primary,
        });
        expect(billed.cost.totalCost).toBeCloseTo(0.00009706, 12);
        expect(billed.price.totalPrice).toBe(0.00006825);
    });

    it("prices Claude Haiku 5.5 on AWS exactly as on Anthropic, including the long-context tier", () => {
        const primary = TEXT_SERVICES["anthropic/claude-haiku-5.5"];
        const fallback = TEXT_SERVICES["anthropic/claude-haiku-5.5:aws"];
        expect(primary).toMatchObject({
            provider: "anthropic",
            paidOnly: true,
            aliases: [],
            fallbacks: ["anthropic/claude-haiku-5.5:aws"],
        });
        expect(fallback).toMatchObject({
            provider: "aws",
            paidOnly: true,
            hidden: true,
            fallbackOnly: true,
            aliases: [],
        });
        for (const [promptTextTokens, expected] of [
            [1000, (1000 * 0.1 + 1000 * 0.5) / 1e6],
            [100_001, (100_001 * 0.5 + 1000 * 2.5) / 1e6],
        ] as const) {
            const billing = calculateUsageBilling({
                model: "anthropic/claude-haiku-5.5",
                usage: { promptTextTokens, completionTextTokens: 1000 },
                servedBy: fallback,
                quotedBy: primary,
            });
            expect(billing.cost.totalCost).toBeCloseTo(expected, 9);
        }
    });

    it("keeps the Azure gpt-5.4-nano quote when OpenAI serves it", () => {
        const model = "openai/gpt-5.4-nano";
        expect(TEXT_SERVICES[model].fallbacks).toEqual([
            "openai/gpt-5.4-nano:openai",
        ]);
        expect(TEXT_SERVICES["openai/gpt-5.4-nano:openai"]).toMatchObject({
            provider: "openai",
            priceMultiplier: 1,
            hidden: true,
        });
        const billed = calculateUsageBilling({
            model,
            usage: {
                "promptTextTokens": 1000,
                "promptCachedTokens": 200,
                "completionTextTokens": 100,
            },
            servedBy: TEXT_SERVICES["openai/gpt-5.4-nano:openai"],
            quotedBy: TEXT_SERVICES[model],
        });
        expect(billed.cost.totalCost).toBeCloseTo(0.000329, 12);
        expect(billed.price.totalPrice).toBe(0.00024675);
    });

    it("keeps Jev's lower Vercel quote when OpenRouter serves it", () => {
        const model = "typesafe/jev-1.14";
        expect(TEXT_SERVICES[model].fallbacks).toEqual([
            `${model}:openrouter:typesafe`,
        ]);
        const billed = calculateUsageBilling({
            model,
            usage: { promptTextTokens: 10000, completionTextTokens: 100 },
            servedBy: TEXT_SERVICES[`${model}:openrouter:typesafe`],
            quotedBy: TEXT_SERVICES[model],
        });
        expect(billed.cost.totalCost).toBeCloseTo(0.0004431, 12);
        expect(billed.price.totalPrice).toBe(0.00042);
    });

    it("keeps the Azure gpt-5.6-sol quote when AWS serves it", () => {
        const model = "openai/gpt-5.6-sol";
        expect(TEXT_SERVICES[model].fallbacks).toEqual([
            "openai/gpt-5.6-sol:aws",
        ]);
        expect(TEXT_SERVICES["openai/gpt-5.6-sol:aws"]).toMatchObject({
            provider: "aws",
            priceMultiplier: 1,
            hidden: true,
        });
        const billed = calculateUsageBilling({
            model,
            usage: {
                "promptTextTokens": 1000,
                "promptCachedTokens": 200,
                "completionTextTokens": 100,
                "promptCacheWriteTokens": 50,
            },
            servedBy: TEXT_SERVICES["openai/gpt-5.6-sol:aws"],
            quotedBy: TEXT_SERVICES[model],
        });
        expect(billed.cost.totalCost).toBeCloseTo(0.0084125, 12);
        expect(billed.price.totalPrice).toBe(0.00630938);
    });

    it("prices GPT-5.6 Sol at the long-context rate above 272,000 prompt tokens", () => {
        const model = "openai/gpt-5.6-sol";
        const primary = TEXT_SERVICES[model];
        const awsFallback = TEXT_SERVICES["openai/gpt-5.6-sol:aws"];
        for (const servedBy of [primary, awsFallback]) {
            const bill = (promptTextTokens: number) =>
                calculateUsageBilling({
                    model,
                    usage: {
                        promptTextTokens,
                        promptCachedTokens: 100,
                        promptCacheWriteTokens: 100,
                        completionTextTokens: 10,
                    },
                    servedBy,
                    quotedBy: primary,
                });
            expect(bill(271_800).costVariant).toBeUndefined();
            const long = bill(271_801);
            expect(long.costVariant).toBe("long_context");
            expect(long.price.totalPrice).toBeCloseTo(2.0398575, 8);
            expect(long.cost.totalCost).toBeCloseTo(2.71981, 8);
        }
    });

    it("quotes Muse Wonder at Vercel base rates and absorbs the OpenRouter fee on fallback", () => {
        const primary = TEXT_SERVICES["meta/muse-wonder-1.0"];
        const fallback = TEXT_SERVICES["meta/muse-wonder-1.0:openrouter:meta"];
        expect(primary).toMatchObject({
            provider: "vercel",
            paidOnly: true,
            aliases: [],
            fallbacks: ["meta/muse-wonder-1.0:openrouter:meta"],
        });
        expect(fallback).toMatchObject({
            provider: "openrouter",
            paidOnly: true,
            hidden: true,
            fallbackOnly: true,
            aliases: [],
            tools: true,
        });
        expect(findModelByName("meta/muse-wonder-1.0")?.config()).toMatchObject(
            {
                "custom-host": "https://ai-gateway.vercel.sh/v1",
                model: "meta/muse-wonder-1.0",
            },
        );
        expect(
            findModelByName("meta/muse-wonder-1.0:openrouter:meta")?.config(),
        ).toMatchObject({ provider: "openrouter", model: "meta/muse-wonder" });
        const billing = calculateUsageBilling({
            model: "meta/muse-wonder-1.0",
            usage: { promptTextTokens: 1000, completionTextTokens: 1000 },
            servedBy: fallback,
            quotedBy: primary,
        });
        // OpenRouter ($4.22 in, $21.10 out per 1M) sets the cost; the Vercel
        // quote ($4 in, $20 out) sets the price.
        expect(billing.cost.totalCost).toBeCloseTo(0.02532, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.024, 12);
        expect(
            supportsTextFallbackRequest(fallback, {
                messages: [{ role: "user", content: "hi" }],
                tools: [{ type: "function", function: { name: "lookup" } }],
            }),
        ).toBe(true);
    });

    it("quotes Muse Ember 1.1 at Vercel list rates and absorbs the OpenRouter fee on fallback", () => {
        const primary = TEXT_SERVICES["meta/muse-ember-1.1"];
        const fallback = TEXT_SERVICES["meta/muse-ember-1.1:openrouter"];
        expect(primary).toMatchObject({
            provider: "vercel",
            paidOnly: true,
            priceMultiplier: 1,
            aliases: [],
            fallbacks: ["meta/muse-ember-1.1:openrouter"],
        });
        expect(fallback).toMatchObject({
            provider: "openrouter",
            hidden: true,
            fallbackOnly: true,
            aliases: [],
            tools: true,
        });
        expect(findModelByName("meta/muse-ember-1.1")?.config()).toMatchObject({
            model: "meta/muse-ember-1.1",
        });
        expect(
            findModelByName("meta/muse-ember-1.1:openrouter")?.config(),
        ).toMatchObject({
            provider: "openrouter",
            model: "meta/muse-ember-1.1",
        });
        const billing = calculateUsageBilling({
            model: "meta/muse-ember-1.1",
            usage: { promptTextTokens: 1000, completionTextTokens: 1000 },
            servedBy: fallback,
            quotedBy: primary,
        });
        // OpenRouter list rates plus its 5.5% credit fee ($0.07385 in,
        // $0.36925 out per 1M) set the cost; the Vercel quote ($0.07 in,
        // $0.35 out) sets the price.
        expect(billing.cost.totalCost).toBeCloseTo(0.0004431, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.00042, 12);
    });

    it("keeps the Azure gpt-5.6-luna quote when AWS serves it", () => {
        const model = "openai/gpt-5.6-luna";
        expect(TEXT_SERVICES[model].fallbacks).toEqual([
            "openai/gpt-5.6-luna:aws",
            "openai/gpt-5.6-luna:openai",
        ]);
        expect(TEXT_SERVICES["openai/gpt-5.6-luna:aws"]).toMatchObject({
            provider: "aws",
            priceMultiplier: 1,
            hidden: true,
        });
        const billed = calculateUsageBilling({
            model,
            usage: {
                "promptTextTokens": 1000,
                "promptCachedTokens": 200,
                "completionTextTokens": 100,
                "promptCacheWriteTokens": 50,
            },
            servedBy: TEXT_SERVICES["openai/gpt-5.6-luna:aws"],
            quotedBy: TEXT_SERVICES[model],
        });
        expect(billed.cost.totalCost).toBeCloseTo(0.0003365, 12);
        expect(billed.price.totalPrice).toBe(0.00025238);
    });

    it("serves the Step 5 Preview ID as an alias of Step 5", () => {
        expect(TEXT_SERVICES["stepfun/step-5"]).toMatchObject({
            provider: "vercel",
            aliases: ["stepfun/step-5-preview"],
            fallbacks: ["stepfun/step-5:openrouter"],
            tools: true,
        });
        expect(Object.hasOwn(TEXT_SERVICES, "stepfun/step-5-preview")).toBe(
            false,
        );
        expect(
            Object.hasOwn(TEXT_SERVICES, "stepfun/step-5-preview:vercel"),
        ).toBe(false);
    });

    it("keeps the Azure gpt-5.4 quote when global AWS serves it", () => {
        const model = "openai/gpt-5.4";
        expect(TEXT_SERVICES[model].fallbacks).toEqual([
            "openai/gpt-5.4:aws",
            "openai/gpt-5.4:openai",
        ]);
        expect(TEXT_SERVICES["openai/gpt-5.4:aws"]).toMatchObject({
            provider: "aws",
            priceMultiplier: 1,
            hidden: true,
        });
        const billed = calculateUsageBilling({
            model,
            usage: {
                "promptTextTokens": 1000,
                "promptCachedTokens": 200,
                "completionTextTokens": 100,
            },
            servedBy: TEXT_SERVICES["openai/gpt-5.4:aws"],
            quotedBy: TEXT_SERVICES[model],
        });
        expect(billed.cost.totalCost).toBeCloseTo(0.00405, 12);
        expect(billed.price.totalPrice).toBe(0.0030375);
    });

    it.each([
        ["openai/gpt-5.4", "gpt-5.4-2026-03-05", 0.00405],
        ["openai/gpt-6-sol", "gpt-6-sol", 0.00304],
    ] as const)("uses direct OpenAI last for %s", (model, upstream, cost) => {
        const fallbackId = `${model}:openai` as const;
        const quotedBy = TEXT_SERVICES[model];
        const servedBy = TEXT_SERVICES[fallbackId];
        expect(quotedBy.fallbacks).toEqual([`${model}:aws`, fallbackId]);
        expect(servedBy).toMatchObject({
            provider: "openai",
            priceMultiplier: 1,
            paidOnly: true,
            hidden: true,
            fallbackOnly: true,
        });
        expect(findModelByName(fallbackId)?.useResponsesApi).toBe(true);
        expect(
            resolveDirectResponsesTarget(fallbackId, {
                model,
                input: "Hi",
                stream: false,
                store: false,
                safe: undefined,
            }),
        ).toMatchObject({
            endpoint: "https://api.openai.com/v1/responses",
            model: upstream,
            serviceTier: "default",
        });
        expect(
            supportsTextFallbackRequest(servedBy, { max_tokens: 128_000 }),
        ).toBe(true);
        expect(
            supportsTextFallbackRequest(servedBy, { max_tokens: 900_000 }),
        ).toBe(false);
        const billed = calculateUsageBilling({
            model,
            usage: {
                promptTextTokens: 1000,
                promptCachedTokens: 200,
                completionTextTokens: 100,
            },
            servedBy,
            quotedBy,
        });
        expect(billed.cost.totalCost).toBeCloseTo(cost, 12);
        expect(billed.price.totalPrice).toBeCloseTo(cost * 0.75, 12);
    });

    it.each([
        { logprobs: true },
        { top_logprobs: 3 },
        { include: ["message.output_text.logprobs"] },
        { verbosity: "high" },
        { prompt_cache_options: { mode: "explicit" } },
        {
            input: [
                {
                    content: [
                        { prompt_cache_breakpoint: { mode: "explicit" } },
                    ],
                },
            ],
        },
        { messages: [{ content: [{ cache_control: { type: "ephemeral" } }] }] },
    ])("preserves GPT-5.4 provider eligibility for %j", (request) => {
        for (const model of ["openai/gpt-5.4", "openai/gpt-5.4:aws"] as const) {
            expect(
                supportsTextFallbackRequest(TEXT_SERVICES[model], request),
            ).toBe(true);
        }
        expect(
            supportsTextFallbackRequest(
                TEXT_SERVICES["openai/gpt-5.4:openai"],
                request,
            ),
        ).toBe(false);
    });

    it("falls back from Step 3.7 Flash on Novita to StepFun on Vercel at the same rates", () => {
        const primary = TEXT_SERVICES["stepfun/step-3.7-flash"];
        const fallback = TEXT_SERVICES["stepfun/step-3.7-flash:vercel"];
        expect(primary).toMatchObject({
            provider: "novita",
            fallbacks: ["stepfun/step-3.7-flash:vercel"],
        });
        expect(fallback).toMatchObject({
            provider: "vercel",
            hidden: true,
            fallbackOnly: true,
        });
        expect(
            findModelByName("stepfun/step-3.7-flash:vercel")?.config(),
        ).toMatchObject({
            model: "stepfun/step-3.7-flash",
            responsesEndpoint: undefined,
            defaultOptions: {
                providerOptions: { gateway: { only: ["stepfun"] } },
            },
        });
        const usage = {
            promptTextTokens: 1000,
            promptCachedTokens: 1000,
            completionTextTokens: 1000,
        };
        const served = calculateUsageBilling({
            model: "stepfun/step-3.7-flash",
            usage,
            servedBy: fallback,
            quotedBy: primary,
        });
        expect(served.cost.totalCost).toBeCloseTo(0.00139, 12);
        expect(served.price.totalPrice).toBeCloseTo(0.00139, 12);
        expect(
            supportsTextFallbackRequest(fallback, {
                messages: [
                    {
                        role: "user",
                        content: [
                            {
                                type: "image_url",
                                image_url: { url: "https://example.com/a.png" },
                            },
                        ],
                    },
                ],
                tools: [{ type: "function", function: { name: "lookup" } }],
            }),
        ).toBe(true);
    });

    it("bills Azure DeepSeek Flash 1017 image tokens at its input rate", () => {
        const model = "deepseek/deepseek-v4.1-flash-1017";
        const billing = calculateUsageBilling({
            model,
            servedBy: TEXT_SERVICES[model],
            quotedBy: TEXT_SERVICES[model],
            usage: {
                promptTextTokens: 63,
                promptImageTokens: 184,
                completionTextTokens: 2,
                completionReasoningTokens: 79,
            },
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.0001713, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.00012848, 12);
    });

    it("records DeepSeek Flash 1017's Fireworks fallback at its Fireworks cost and the unchanged primary quote", () => {
        const model = "deepseek/deepseek-v4.1-flash-1017";
        const billing = calculateUsageBilling({
            model,
            servedBy: TEXT_SERVICES[`${model}:fireworks`],
            quotedBy: TEXT_SERVICES[model],
            usage: {
                promptTextTokens: 1000,
                promptCachedTokens: 1000,
                completionTextTokens: 100,
                completionReasoningTokens: 100,
            },
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.000546, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.0004095, 12);
    });

    it("keeps the Azure gpt-5.4-mini quote when OpenAI serves it", () => {
        const model = "openai/gpt-5.4-mini";
        expect(TEXT_SERVICES[model].fallbacks).toEqual([
            "openai/gpt-5.4-mini:openai",
        ]);
        expect(TEXT_SERVICES["openai/gpt-5.4-mini:openai"]).toMatchObject({
            provider: "openai",
            priceMultiplier: 1,
            hidden: true,
        });
        const billed = calculateUsageBilling({
            model,
            usage: {
                "promptTextTokens": 1000,
                "promptCachedTokens": 200,
                "completionTextTokens": 100,
            },
            servedBy: TEXT_SERVICES["openai/gpt-5.4-mini:openai"],
            quotedBy: TEXT_SERVICES[model],
        });
        expect(billed.cost.totalCost).toBeCloseTo(0.001215, 12);
        expect(billed.price.totalPrice).toBe(0.00091125);
    });

    it("keeps the Azure gpt-5.6-terra quote when AWS serves it", () => {
        const model = "openai/gpt-5.6-terra";
        expect(TEXT_SERVICES[model].fallbacks).toEqual([
            "openai/gpt-5.6-terra:aws",
            "openai/gpt-5.6-terra:openai",
        ]);
        expect(TEXT_SERVICES["openai/gpt-5.6-terra:aws"]).toMatchObject({
            provider: "aws",
            priceMultiplier: 1,
            hidden: true,
        });
        const billed = calculateUsageBilling({
            model,
            usage: {
                "promptTextTokens": 1000,
                "promptCachedTokens": 200,
                "completionTextTokens": 100,
                "promptCacheWriteTokens": 50,
            },
            servedBy: TEXT_SERVICES["openai/gpt-5.6-terra:aws"],
            quotedBy: TEXT_SERVICES[model],
        });
        expect(billed.cost.totalCost).toBeCloseTo(0.003365, 12);
        expect(billed.price.totalPrice).toBe(0.00252375);
    });

    it("keeps the MiniMax M3 quote when DeepInfra serves cached and reasoning tokens", () => {
        const primary = TEXT_SERVICES["minimax/minimax-m3"];
        const fallback = TEXT_SERVICES["minimax/minimax-m3:deepinfra"];
        const billing = calculateUsageBilling({
            model: "minimax/minimax-m3",
            usage: {
                promptTextTokens: 1000,
                promptCachedTokens: 1000,
                completionTextTokens: 100,
                completionReasoningTokens: 100,
            },
            servedBy: fallback,
            quotedBy: primary,
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.000556, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.0006, 8);
        expect(
            findModelByName("minimax/minimax-m3:deepinfra")?.config(),
        ).toMatchObject({
            "custom-host": "https://api.deepinfra.com/v1/openai",
            model: "MiniMaxAI/MiniMax-M3",
        });
    });

    it.each([
        [{ usage: { payg_credits_charged: 0.0001 } }, 0.0001],
        [{ usage: { payg_credits_charged: 0 } }, 0],
        [
            {
                streamEvents: [
                    { usage: { payg_credits_charged: 0.00005 } },
                    { payg_usage: { payg_credits_charged: 0.0001 } },
                    { payg_credits_charged: 0.0001 },
                ],
            },
            0.0001,
        ],
        [{}, 0.001365],
        [{ usage: { payg_credits_charged: -1 } }, 0.001365],
        [{ usage: { payg_credits_charged: "0.0001" } }, 0.001365],
        [{ usage: { payg_credits_charged: Number.NaN } }, 0.001365],
        [
            { usage: { payg_credits_charged: Number.POSITIVE_INFINITY } },
            0.001365,
        ],
    ])(
        "settles Lightning v2.1 from a valid final receipt: %j",
        (output, expected) => {
            const model = "inferenceport-ai/lightning-text-v2.1";
            const billed = calculateUsageBilling({
                model,
                output,
                usage: { promptTextTokens: 1819, completionTextTokens: 1 },
                servedBy: TEXT_SERVICES[model],
            });
            expect(billed.cost.totalCost).toBeCloseTo(expected, 12);
            expect(billed.price.totalPrice).toBe(expected);
        },
    );

    it("registers exact text routes as fallback-only inherited models", () => {
        for (const [parent, routes] of Object.entries(
            fallbackRoutes(TEXT_FALLBACKS),
        )) {
            expect(
                (TEXT_SERVICES as Record<string, ModelDefinition>)[parent]
                    .fallbacks,
            ).toEqual(routes);
            for (const route of routes) {
                expectInheritedRoute(TEXT_SERVICES, parent, route);
                expect(findModelByName(route)).not.toBeNull();
            }
        }
    });

    it("registers image and 3D routes without public aliases", () => {
        for (const [parent, routes] of Object.entries(
            fallbackRoutes(IMAGE_FALLBACKS),
        )) {
            for (const route of routes) {
                expectInheritedRoute(IMAGE_SERVICES, parent, route);
            }
        }
        for (const [parent, routes] of Object.entries(
            fallbackRoutes(AUDIO_FALLBACKS),
        )) {
            for (const route of routes) {
                expectInheritedRoute(AUDIO_SERVICES, parent, route);
            }
        }
        expectInheritedRoute(
            MODEL3D_SERVICES,
            "microsoft/trellis-2",
            "microsoft/trellis-2:fal",
        );
    });

    it("keeps provider routes out of public model lists", () => {
        const publicText = new Set<string>(getVisibleTextModels());
        const publicImage = new Set<string>(getVisibleImageModels());
        const publicAudio = new Set<string>(getVisibleAudioModels());
        for (const routes of Object.values(fallbackRoutes(TEXT_FALLBACKS))) {
            for (const route of routes)
                expect(publicText.has(route)).toBe(false);
        }
        for (const routes of Object.values(fallbackRoutes(IMAGE_FALLBACKS))) {
            for (const route of routes)
                expect(publicImage.has(route)).toBe(false);
        }
        for (const routes of Object.values(fallbackRoutes(AUDIO_FALLBACKS))) {
            for (const route of routes)
                expect(publicAudio.has(route)).toBe(false);
        }
    });

    it("records MiMo V2.6 Pro's discounted backup cost and keeps the Novita quote", () => {
        const model = "xiaomi/mimo-v2.6-pro";
        const billed = calculateUsageBilling({
            model,
            usage: {
                promptTextTokens: 1000,
                promptCachedTokens: 200,
                completionTextTokens: 100,
            },
            servedBy: TEXT_SERVICES[`${model}:deepinfra`],
            quotedBy: TEXT_SERVICES[model],
        });
        expect(billed.cost.totalCost).toBeCloseTo(0.000465948, 12);
        expect(billed.price.totalPrice).toBe(0.00052272);
    });

    it("charges SiliconFlow's reported cache hits at its full input rate", () => {
        const model = "qwen/qwen3-coder-30b-a3b-instruct";
        const billed = calculateUsageBilling({
            model,
            usage: {
                promptTextTokens: 252,
                promptCachedTokens: 32,
                completionTextTokens: 6,
            },
            servedBy: TEXT_SERVICES[model],
            quotedBy: TEXT_SERVICES[model],
        });
        expect(billed.cost.totalCost).toBeCloseTo(0.00002156 * 1.055, 12);
        expect(billed.price.totalPrice).toBe(0.00002275);
    });

    it("keeps the cheaper coder quote when Bedrock serves it", () => {
        const model = "qwen/qwen3-coder-30b-a3b-instruct";
        const billed = calculateUsageBilling({
            model,
            usage: { promptTextTokens: 1000, completionTextTokens: 100 },
            servedBy: TEXT_SERVICES[`${model}:aws`],
            quotedBy: TEXT_SERVICES[model],
        });
        expect(billed.cost.totalCost).toBeCloseTo(0.00021, 12);
        expect(billed.price.totalPrice).toBeCloseTo(0.00010339, 12);
    });

    it("keeps exact provider route costs", () => {
        expect(TEXT_SERVICES["openai/gpt-4o-mini"].cost).toMatchObject({
            promptTextTokens: 0.15 / 1_000_000,
            promptCachedTokens: 0.075 / 1_000_000,
            completionTextTokens: 0.6 / 1_000_000,
        });
        expect(TEXT_SERVICES["openai/gpt-4o-mini"].fallbacks).toEqual([
            "openai/gpt-4o-mini:openrouter:openai",
        ]);
        expect(
            TEXT_SERVICES["openai/gpt-4o-mini:openrouter:openai"].cost,
        ).toMatchObject({
            promptTextTokens: (0.15 / 1_000_000) * 1.055,
            promptCachedTokens: (0.075 / 1_000_000) * 1.055,
            completionTextTokens: (0.6 / 1_000_000) * 1.055,
        });
        expect(TEXT_SERVICES["x-ai/grok-4.6"].fallbacks).toEqual([
            "x-ai/grok-4.6:aws",
        ]);
        expect(TEXT_SERVICES["x-ai/grok-4.6:aws"].priceMultiplier).toBe(1);

        expect(TEXT_SERVICES["qwen/qwen3.8-27b"].cost).toMatchObject({
            promptTextTokens: (0.075 / 1_000_000) * 1.055,
            promptCachedTokens: (0.0204 / 1_000_000) * 1.055,
            promptImageTokens: (0.075 / 1_000_000) * 1.055,
            promptVideoTokens: (0.075 / 1_000_000) * 1.055,
            completionTextTokens: (1.56 / 1_000_000) * 1.055,
        });
        expect(TEXT_SERVICES["qwen/qwen3.8-27b"]).not.toHaveProperty(
            "fallbacks",
        );
        expect(TEXT_SERVICES).not.toHaveProperty(
            "qwen/qwen3.8-27b:openrouter:reka-fp8",
        );
        expect(TEXT_SERVICES["meta/muse-spark-open"].cost).toMatchObject({
            promptTextTokens: 1.25 / 1_000_000,
            promptCachedTokens: 0.15 / 1_000_000,
            completionTextTokens: 4.25 / 1_000_000,
        });
        expect(
            TEXT_SERVICES["meta/muse-spark-open:vercel:baseten"].cost,
        ).toMatchObject({
            promptTextTokens: 1.25 / 1_000_000,
            promptCachedTokens: 0.15 / 1_000_000,
            completionTextTokens: 4.25 / 1_000_000,
        });
        expect(
            TEXT_SERVICES["nvidia/nemotron-3.5-super-vl"].cost,
        ).toMatchObject({
            promptTextTokens: 0.15 / 1_000_000,
            promptCachedTokens: 0.02 / 1_000_000,
            completionTextTokens: 0.5 / 1_000_000,
        });
        expect(
            TEXT_SERVICES["nvidia/nemotron-3.5-super-vl:openrouter:together"]
                .cost,
        ).toMatchObject({
            promptTextTokens: (0.15 / 1_000_000) * 1.055,
            promptCachedTokens: (0.02 / 1_000_000) * 1.055,
            completionTextTokens: (0.5 / 1_000_000) * 1.055,
        });
        expect(
            TEXT_SERVICES["meta/llama-4-scout:deepinfra:priority"].cost,
        ).toMatchObject({
            promptTextTokens: 0.15 / 1_000_000,
            promptImageTokens: 0.15 / 1_000_000,
            completionTextTokens: 0.45 / 1_000_000,
        });
        expect(
            TEXT_SERVICES["google/gemini-3.7-flash:openrouter:vertex-global"]
                .cost,
        ).toMatchObject({
            promptCacheWriteTokens: (1.5 / 1_000_000) * 1.055,
        });
        expect(
            TEXT_SERVICES[
                "google/gemini-3.5-flash-lite:openrouter:vertex-global"
            ].cost,
        ).toMatchObject({
            promptCacheWriteTokens: (0.3 / 1_000_000) * 1.055,
        });
        expect(
            TEXT_SERVICES["moonshotai/kimi-k2.7-code:openrouter:coreweave-int4"]
                .cost,
        ).toMatchObject({
            promptCacheWriteTokens: (0.6 / 1_000_000) * 1.055,
        });
        expect(MODEL3D_SERVICES["microsoft/trellis-2:fal"].cost).toEqual({
            completionImageTokens: 0.25,
        });
    });

    it("keeps the Carbon quote and records the OpenRouter receipt including Exa", () => {
        const model = "google/gemini-4-carbon";
        const route = "google/gemini-4-carbon:openrouter:ai-studio";
        const primary = TEXT_SERVICES[model];
        const fallback = TEXT_SERVICES[route];
        expect(primary).toMatchObject({
            provider: "google",
            paidOnly: true,
            priceMultiplier: 1,
            aliases: [],
            fallbacks: [route],
        });
        expect(fallback).toMatchObject({
            provider: "openrouter",
            fallbackOnly: true,
        });
        const billing = calculateUsageBilling({
            model,
            usage: { promptTextTokens: 1000, completionTextTokens: 1000 },
            servedBy: fallback,
            quotedBy: primary,
            output: {
                usage: {
                    cost: 0.019,
                    server_tool_use_details: { web_search_requests: 1 },
                },
            },
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.019 * 1.055, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.038, 12);
    });

    it("skips the Gemini Helium Vercel primary for Search", () => {
        const vertex = "google/gemini-helium:google";
        const openRouter = "google/gemini-helium:openrouter:vertex-global";
        expect(TEXT_SERVICES["google/gemini-helium"].fallbacks).toEqual([
            vertex,
            openRouter,
        ]);
        const search = {
            model: "google/gemini-helium",
            messages: [{ role: "user", content: "news" }],
            tools: [{ type: "google_search" }],
        };
        expect(
            supportsTextRouteRequest(
                TEXT_SERVICES["google/gemini-helium"],
                search,
                true,
            ),
        ).toBe(false);
        expect(supportsTextFallbackRequest(TEXT_SERVICES[vertex], search)).toBe(
            true,
        );
        expect(
            supportsTextFallbackRequest(TEXT_SERVICES[openRouter], search),
        ).toBe(true);
    });

    it("keeps the Gemini Helium Vertex quote when OpenRouter Vertex serves the fallback", () => {
        const model = "google/gemini-helium";
        const route = "google/gemini-helium:openrouter:vertex-global";
        const primary = TEXT_SERVICES[model];
        const fallback = TEXT_SERVICES[route];

        expect(primary).toMatchObject({
            provider: "vercel",
            paidOnly: true,
            priceMultiplier: 1,
            aliases: [],
        });
        expect(fallback).toMatchObject({
            provider: "openrouter",
            fallbackOnly: true,
        });
        expect(fallback.cost).toMatchObject({
            promptTextTokens: (1.5 / 1_000_000) * 1.055,
            completionTextTokens: (7.5 / 1_000_000) * 1.055,
        });
        const billing = calculateUsageBilling({
            model,
            usage: { promptTextTokens: 1000, completionTextTokens: 1000 },
            servedBy: fallback,
            quotedBy: primary,
            output: { usage: { cost: 0.009 } },
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.009 * 1.055, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.009, 12);
    });

    it("keeps the Gemini 4 Hydrogen Vertex quote when OpenRouter Vertex global serves the fallback", () => {
        const model = "google/gemini-4-hydrogen";
        const route = "google/gemini-4-hydrogen:openrouter:vertex-global";
        const primary = TEXT_SERVICES[model];
        const fallback = TEXT_SERVICES[route];

        expect(primary).toMatchObject({
            provider: "google",
            paidOnly: true,
            priceMultiplier: 1,
            fallbacks: [route],
        });
        expect(fallback).toMatchObject({
            provider: "openrouter",
            hidden: true,
            fallbackOnly: true,
        });
        expect(fallback.cost).toMatchObject({
            promptTextTokens: (1.5 / 1_000_000) * 1.055,
            promptCachedTokens: (0.075 / 1_000_000) * 1.055,
            completionTextTokens: (7.5 / 1_000_000) * 1.055,
        });
        const billing = calculateUsageBilling({
            model,
            usage: { promptTextTokens: 1000, completionTextTokens: 1000 },
            servedBy: fallback,
            quotedBy: primary,
            output: { usage: { cost: 0.009 } },
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.009 * 1.055, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.009, 12);
    });

    it("keeps the Gemini 4 Neon Vertex quote when OpenRouter Vertex global serves the fallback", () => {
        const model = "google/gemini-4-neon";
        const route = "google/gemini-4-neon:openrouter:vertex-global";
        const primary = TEXT_SERVICES[model];
        const fallback = TEXT_SERVICES[route];

        expect(primary).toMatchObject({
            provider: "google",
            paidOnly: true,
            priceMultiplier: 1,
            fallbacks: [route],
        });
        expect(fallback).toMatchObject({
            provider: "openrouter",
            hidden: true,
            fallbackOnly: true,
        });
        expect(fallback.cost).toMatchObject({
            promptTextTokens: (3 / 1_000_000) * 1.055,
            promptCachedTokens: (0.15 / 1_000_000) * 1.055,
            completionTextTokens: (15 / 1_000_000) * 1.055,
        });
        const billing = calculateUsageBilling({
            model,
            usage: { promptTextTokens: 1000, completionTextTokens: 1000 },
            servedBy: fallback,
            quotedBy: primary,
            output: { usage: { cost: 0.018 } },
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.018 * 1.055, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.018, 12);
    });

    it("keeps the Vertex quote while recording Gemini 4 Argon backup promotional costs", () => {
        const primary = TEXT_SERVICES["google/gemini-4-argon"];
        const fallback =
            TEXT_SERVICES["google/gemini-4-argon:openrouter:ai-studio"];
        expect(primary).toMatchObject({
            provider: "google",
            paidOnly: true,
            priceMultiplier: 1,
            aliases: [],
            fallbacks: ["google/gemini-4-argon:openrouter:ai-studio"],
        });
        expect(fallback.cost).toMatchObject({
            promptTextTokens: (2 / 1_000_000) * 1.055,
            promptCachedTokens: (0.1 / 1_000_000) * 1.055,
            completionTextTokens: (10 / 1_000_000) * 1.055,
        });
        const billing = calculateUsageBilling({
            model: "google/gemini-4-argon",
            usage: { promptTextTokens: 1000, completionTextTokens: 1000 },
            servedBy: fallback,
            quotedBy: primary,
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.01266, 12);
        expect(billing.price.totalPrice).toBeCloseTo(0.024, 12);
        const cacheWrite = calculateUsageBilling({
            model: "google/gemini-4-argon",
            usage: { promptCacheWriteTokens: 1000 },
            servedBy: fallback,
            quotedBy: primary,
            output: {
                usage: { prompt_tokens_details: { cache_write_tokens: 1000 } },
            },
        });
        expect(cacheWrite.cost.totalCost).toBeCloseTo(
            (0.002 + 0.0001875) * 1.055,
            12,
        );
        expect(cacheWrite.price.totalPrice).toBeCloseTo(0.004, 12);
        expect(
            findModelByName(
                "google/gemini-4-argon:openrouter:ai-studio",
            )?.config(),
        ).toMatchObject({
            defaultOptions: {
                provider: {
                    ignore: [
                        "google-ai-studio/priority",
                        "google-ai-studio/flex",
                    ],
                },
            },
        });
    });

    it.each(["meta/llama-4-scout:deepinfra:priority"] as const)(
        "preserves Scout capabilities through %s",
        (fallback) => {
            const primary = TEXT_SERVICES["meta/llama-4-scout"];
            const route = TEXT_SERVICES[fallback];
            expect(primary).toMatchObject({
                tools: false,
                contextLength: 131072,
                paidOnly: true,
                priceMultiplier: 1,
            });
            expect(primary.cost.promptTextTokens).toBe(0.1 / 1_000_000);
            expect(
                supportsTextFallbackRequest(route, {
                    messages: [{ role: "user", content: "Hello" }],
                    stream: true,
                    max_tokens: 128,
                }),
            ).toBe(true);
            expect(
                supportsTextFallbackRequest(route, { max_tokens: 16384 }),
            ).toBe(true);
            for (const field of [
                "max_tokens",
                "max_completion_tokens",
                "max_output_tokens",
            ]) {
                expect(
                    supportsTextFallbackRequest(route, { [field]: 16385 }),
                ).toBe(false);
            }
            const images = (count: number) => ({
                messages: [
                    {
                        role: "user",
                        content: Array.from({ length: count }, () => ({
                            type: "image_url",
                            image_url: { url: "https://example.com/image.png" },
                        })),
                    },
                ],
            });
            expect(supportsTextFallbackRequest(route, images(10))).toBe(true);
            expect(supportsTextFallbackRequest(route, images(11))).toBe(false);
        },
    );

    it.each([
        { tools: [{ type: "function", function: { name: "weather" } }] },
        { tool_choice: "required" },
        { functions: [{ name: "weather" }] },
        { function_call: { name: "weather" } },
        { response_format: { type: "json_object" } },
        {
            response_format: {
                type: "json_schema",
                json_schema: { name: "answer" },
            },
        },
        { text: { format: { type: "json_object" } } },
        {
            messages: [
                {
                    role: "assistant",
                    tool_calls: [
                        {
                            type: "function",
                            function: { name: "weather", arguments: "{}" },
                        },
                    ],
                },
            ],
        },
        {
            messages: [
                { role: "tool", content: "sunny", tool_call_id: "call_1" },
            ],
        },
        { messages: [{ role: "function", name: "weather", content: "sunny" }] },
        {
            input: [
                {
                    type: "function_call",
                    name: "weather",
                    arguments: "{}",
                    call_id: "call_1",
                },
            ],
        },
        {
            input: [
                {
                    type: "function_call_output",
                    call_id: "call_1",
                    output: "sunny",
                },
            ],
        },
    ])(
        "rejects unsupported Scout capabilities on both routes: %j",
        (request) => {
            const before = JSON.stringify(request);
            expect(
                textCapabilityError(
                    TEXT_SERVICES["meta/llama-4-scout"],
                    request,
                ),
            ).toMatch(/does not support/);
            expect(
                supportsTextFallbackRequest(
                    TEXT_SERVICES["meta/llama-4-scout:deepinfra:priority"],
                    request,
                ),
            ).toBe(false);
            expect(JSON.stringify(request)).toBe(before);
            expect(
                supportsTextFallbackRequest(
                    TEXT_SERVICES["meta/llama-4-scout"],
                    request,
                ),
            ).toBe(false);
        },
    );

    it.each([
        { tool_choice: "auto" },
        { tool_choice: "none" },
        { function_call: "auto", functions: [] },
        { tools: [], parallel_tool_calls: false },
        { tools: [], parallel_tool_calls: true },
        { parallel_tool_calls: true },
        { logit_bias: {} },
        { response_format: { type: "text" } },
        { text: { format: { type: "text" } } },
        { messages: [{ role: "user", content: "hello ".repeat(60000) }] },
        {
            input: [
                {
                    role: "user",
                    content: [
                        {
                            type: "input_image",
                            image_url: `data:image/png;base64,${"a".repeat(100000)}`,
                        },
                    ],
                },
            ],
        },
        {
            messages: [
                {
                    role: "user",
                    content: [
                        { type: "text", text: '{"type":"function_call"}' },
                    ],
                },
            ],
        },
    ])(
        "allows defaults and large payloads through DeepInfra priority (case %#)",
        (request) => {
            expect(
                supportsTextFallbackRequest(
                    TEXT_SERVICES["meta/llama-4-scout:deepinfra:priority"],
                    request,
                ),
            ).toBe(true);
        },
    );

    it("rejects JSON mode on Sonar before generation but keeps JSON schema", () => {
        const sonar = TEXT_SERVICES["perplexity/sonar"];
        for (const request of [
            { response_format: { type: "json_object" } },
            { text: { format: { type: "json_object" } } },
        ]) {
            expect(textCapabilityError(sonar, request)).toMatch(
                /does not support JSON mode/,
            );
        }
        for (const request of [
            {
                response_format: {
                    type: "json_schema",
                    json_schema: {
                        name: "answer",
                        schema: {
                            type: "object",
                            properties: { capital: { type: "string" } },
                        },
                    },
                },
            },
            { response_format: { type: "text" } },
            {},
        ]) {
            expect(textCapabilityError(sonar, request)).toBeUndefined();
        }
    });

    it("rejects audio output on text-only models but allows audio models", () => {
        const text = TEXT_SERVICES["openai/gpt-5.4-nano"];
        expect(
            textCapabilityError(text, { modalities: ["text"] }),
        ).toBeUndefined();
        expect(
            textCapabilityError(text, { modalities: ["text", "audio"] }),
        ).toMatch(/does not support audio output/);
        expect(
            textCapabilityError(text, { audio: { voice: "alloy" } }),
        ).toMatch(/does not support audio output/);
        expect(
            textCapabilityError(TEXT_SERVICES["openai/gpt-audio-mini"], {
                modalities: ["text", "audio"],
            }),
        ).toBeUndefined();
    });

    it.each([
        [{ usage: { payg_credits_charged: 0.0001 } }, 0.0001],
        [{ usage: { payg_credits_charged: 0 } }, 0],
        [
            {
                streamEvents: [
                    { usage: { payg_credits_charged: 0.00005 } },
                    { payg_usage: { payg_credits_charged: 0.0001 } },
                    { payg_credits_charged: 0.0001 },
                ],
            },
            0.0001,
        ],
        [{}, 0.001365],
        [{ usage: { payg_credits_charged: -1 } }, 0.001365],
        [{ usage: { payg_credits_charged: "0.0001" } }, 0.001365],
        [{ usage: { payg_credits_charged: Number.NaN } }, 0.001365],
        [
            { usage: { payg_credits_charged: Number.POSITIVE_INFINITY } },
            0.001365,
        ],
    ])(
        "settles Lightning v2 from a valid final receipt: %j",
        (output, expected) => {
            const model = "inferenceport-ai/lightning-text-v2";
            const billed = calculateUsageBilling({
                model,
                output,
                usage: { promptTextTokens: 1819, completionTextTokens: 1 },
                servedBy: TEXT_SERVICES[model],
            });
            expect(billed.cost.totalCost).toBeCloseTo(expected, 12);
            expect(billed.price.totalPrice).toBe(expected);
        },
    );

    it("rejects image input only for models without image input", () => {
        const chat = {
            messages: [
                {
                    role: "user",
                    content: [
                        { type: "text", text: "What color is this?" },
                        {
                            type: "image_url",
                            image_url: { url: "https://example.com/a.png" },
                        },
                    ],
                },
            ],
        };
        const responses = {
            input: [
                {
                    role: "user",
                    content: [
                        {
                            type: "input_image",
                            image_url: "https://example.com/a.png",
                        },
                    ],
                },
            ],
        };
        for (const request of [chat, responses]) {
            expect(
                textCapabilityError(
                    TEXT_SERVICES["openai/gpt-oss-20b"],
                    request,
                ),
            ).toBe("This model does not support image input");
            expect(
                textCapabilityError(
                    TEXT_SERVICES["openai/gpt-5.4-nano"],
                    request,
                ),
            ).toBeUndefined();
        }
        expect(
            textCapabilityError(TEXT_SERVICES["openai/gpt-oss-20b"], {
                messages: [{ role: "user", content: "Hello" }],
            }),
        ).toBeUndefined();
    });

    it("ignores image-shaped tool schemas when checking input modality", () => {
        const request = {
            messages: [{ role: "user", content: "Draft a reply" }],
            tools: [
                {
                    type: "function",
                    function: {
                        name: "draft_reply",
                        parameters: {
                            type: "object",
                            properties: {
                                parts: { type: "array" },
                            },
                            examples: [
                                {
                                    parts: [
                                        {
                                            type: "image_url",
                                            image_url:
                                                "https://example.com/a.png",
                                        },
                                    ],
                                },
                            ],
                        },
                    },
                },
            ],
            response_format: {
                type: "json_schema",
                json_schema: {
                    name: "reply",
                    schema: {
                        type: "object",
                        examples: [
                            {
                                type: "input_file",
                                file_data: "data:application/pdf;base64,AA==",
                            },
                        ],
                    },
                },
            },
        };
        expect(
            textCapabilityError(TEXT_SERVICES["openai/gpt-oss-20b"], request),
        ).toBeUndefined();
    });

    it("still rejects images returned by a Responses tool call", () => {
        expect(
            textCapabilityError(TEXT_SERVICES["openai/gpt-oss-20b"], {
                input: [
                    {
                        type: "function_call",
                        call_id: "call_1",
                        name: "lookup",
                        arguments: "{}",
                    },
                    {
                        type: "function_call_output",
                        call_id: "call_1",
                        output: [
                            {
                                type: "input_image",
                                image_url: "https://example.com/a.png",
                            },
                        ],
                    },
                ],
            }),
        ).toBe("This model does not support image input");
    });

    it("rejects PDF file parts only for models without image input", () => {
        const pdf = "data:application/pdf;base64,JVBERi0x";
        const chat = {
            messages: [
                {
                    role: "user",
                    content: [{ type: "file", file: { file_data: pdf } }],
                },
            ],
        };
        const responses = {
            input: [
                {
                    role: "user",
                    content: [{ type: "input_file", file_data: pdf }],
                },
            ],
        };
        for (const request of [chat, responses]) {
            expect(
                textCapabilityError(
                    TEXT_SERVICES["openai/gpt-oss-20b"],
                    request,
                ),
            ).toBe(
                "This model does not support PDF or file input; choose a model with image input",
            );
            const definitions: Record<string, ModelDefinition> = TEXT_SERVICES;
            const openRouterTextModel = Object.keys(definitions).find(
                (name) =>
                    definitions[name].provider === "openrouter" &&
                    !definitions[name].inputModalities?.includes("image"),
            );
            for (const model of [
                "openai/gpt-5.4-nano",
                "anthropic/claude-sonnet-4.6",
                // OpenRouter parses PDFs to text for any model.
                openRouterTextModel ?? "",
            ]) {
                expect(definitions[model]).toBeDefined();
                expect(
                    textCapabilityError(definitions[model], request),
                ).toBeUndefined();
            }
        }
    });

    it("rejects video input only for models without video input", () => {
        const chat = {
            messages: [
                {
                    role: "user",
                    content: [
                        { type: "text", text: "What happens in this clip?" },
                        {
                            type: "video_url",
                            video_url: {
                                url: "https://example.com/clip.mp4",
                            },
                        },
                    ],
                },
            ],
        };
        const responses = {
            input: [
                {
                    role: "user",
                    content: [
                        {
                            type: "input_video",
                            video_url: "https://example.com/clip.mp4",
                        },
                    ],
                },
            ],
        };
        for (const request of [chat, responses]) {
            expect(
                textCapabilityError(
                    TEXT_SERVICES["openai/gpt-oss-20b"],
                    request,
                ),
            ).toBe("This model does not support video input");
            expect(
                textCapabilityError(
                    TEXT_SERVICES["inclusionai/ling-3.0-flash-vl"],
                    request,
                ),
            ).toBeUndefined();
            expect(
                supportsTextFallbackRequest(
                    TEXT_SERVICES["openai/gpt-oss-20b"],
                    request,
                ),
            ).toBe(false);
            expect(
                supportsTextFallbackRequest(
                    TEXT_SERVICES["inclusionai/ling-3.0-flash-vl"],
                    request,
                ),
            ).toBe(true);
        }
    });

    it("rejects audio input only for models without audio input", () => {
        const chat = {
            messages: [
                {
                    role: "user",
                    content: [
                        {
                            type: "input_audio",
                            input_audio: { data: "AQID", format: "mp3" },
                        },
                    ],
                },
            ],
        };
        const responses = {
            input: [
                {
                    role: "user",
                    content: [
                        {
                            type: "input_audio",
                            input_audio: { data: "AQID", format: "mp3" },
                        },
                    ],
                },
            ],
        };
        const audioUrl = {
            messages: [
                {
                    role: "user",
                    content: [
                        {
                            type: "audio_url",
                            audio_url: { url: "https://example.com/a.mp3" },
                        },
                    ],
                },
            ],
        };
        const definitions: Record<string, ModelDefinition> = TEXT_SERVICES;
        for (const request of [chat, responses, audioUrl]) {
            for (const model of [
                "openai/gpt-oss-20b",
                "inclusionai/ling-3.0-flash-vl",
            ]) {
                expect(textCapabilityError(definitions[model], request)).toBe(
                    "This model does not support audio input",
                );
                expect(
                    supportsTextFallbackRequest(definitions[model], request),
                ).toBe(false);
            }
            expect(
                textCapabilityError(
                    definitions["openai/gpt-audio-mini"],
                    request,
                ),
            ).toBeUndefined();
            expect(
                supportsTextFallbackRequest(
                    definitions["openai/gpt-audio-mini"],
                    request,
                ),
            ).toBe(true);
        }
    });

    it("ignores media part names inside tool schemas", () => {
        const request = {
            messages: [{ role: "user", content: "Describe the clip tool." }],
            tools: [
                {
                    type: "function",
                    function: {
                        name: "describe",
                        parameters: {
                            type: "object",
                            examples: [
                                { type: "video_url" },
                                { type: "input_audio" },
                            ],
                        },
                    },
                },
            ],
        };
        expect(
            textCapabilityError(TEXT_SERVICES["openai/gpt-oss-20b"], request),
        ).toBeUndefined();
    });

    it("enforces the declared reference-video limit", () => {
        const request = (count: number) => ({
            messages: [
                {
                    role: "user",
                    content: Array.from({ length: count }, (_, index) => ({
                        type: "video_url",
                        video_url: {
                            url: `https://example.com/clip-${index}.mp4`,
                        },
                    })),
                },
            ],
        });
        const model = TEXT_SERVICES["google/gemini-3.8-flash"];
        expect(model.maxReferenceVideos).toBe(10);
        expect(textCapabilityError(model, request(10))).toBeUndefined();
        expect(textCapabilityError(model, request(11))).toBe(
            "This model supports at most 10 reference videos",
        );
    });

    it("keeps Qwen VL's direct quote when OpenRouter serves it", () => {
        const model = "qwen/qwen3-vl-30b-a3b-instruct";
        const billed = calculateUsageBilling({
            model,
            usage: { promptTextTokens: 226, completionTextTokens: 7 },
            servedBy: TEXT_SERVICES[`${model}:openrouter:deepinfra`],
            quotedBy: TEXT_SERVICES[model],
        });
        expect(billed.cost.totalCost).toBeCloseTo(0.0000381 * 1.055, 12);
        expect(billed.price.totalPrice).toBe(0.0000381);
    });

    it("falls back from direct Novita to Novita through Vercel at the same cost", () => {
        const primary = "inclusionai/ling-3.1-flash";
        const route = `${primary}:vercel:novita`;
        expect(TEXT_SERVICES[primary].fallbacks).toEqual([route]);
        expect(TEXT_SERVICES[route]).toMatchObject({
            provider: "vercel",
            hidden: true,
            fallbackOnly: true,
            aliases: [],
            cost: TEXT_SERVICES[primary].cost,
        });
        expect(findModelByName(route)?.config()).toMatchObject({
            model: primary,
            directEndpoint: "https://ai-gateway.vercel.sh/v1/chat/completions",
            defaultOptions: {
                providerOptions: { gateway: { only: ["novita"] } },
            },
        });
        expect(getVisibleTextModels()).not.toContain(route);
        const billed = calculateUsageBilling({
            model: primary,
            usage: { promptTextTokens: 1000, completionTextTokens: 100 },
            servedBy: TEXT_SERVICES[route],
            quotedBy: TEXT_SERVICES[primary],
        });
        const { promptTextTokens, completionTextTokens } =
            TEXT_SERVICES[primary].cost;
        const quoted = 1000 * promptTextTokens + 100 * completionTextTokens;
        expect(billed.cost.totalCost).toBeCloseTo(quoted, 12);
        expect(billed.price.totalPrice).toBeCloseTo(quoted, 12);
    });

    it("uses direct Scout priority recovery with adapted Responses", () => {
        const primary = "meta/llama-4-scout";
        const priority = `${primary}:deepinfra:priority`;
        expect(TEXT_SERVICES[primary].fallbacks).toEqual([priority]);
        expect(findModelByName(primary)?.config()).toMatchObject({
            model: "meta/llama-4-scout",
            directEndpoint: "https://ai-gateway.vercel.sh/v1/chat/completions",
            defaultOptions: {
                providerOptions: { gateway: { only: ["deepinfra"] } },
            },
        });
        const request = {
            model: primary,
            input: "Hello",
            stream: false,
            store: false as const,
            safe: undefined,
        };
        expect(resolveDirectResponsesTarget(primary, request)).toMatchObject({
            endpoint: "https://ai-gateway.vercel.sh/v1/responses",
            defaults: { providerOptions: { gateway: { only: ["deepinfra"] } } },
        });
        expect(resolveDirectResponsesTarget(priority, request)).toBeNull();
        expect(findModelByName(priority)?.config()).toMatchObject({
            directEndpoint:
                "https://api.deepinfra.com/v1/openai/chat/completions",
            defaultOptions: { service_tier: "priority", max_tokens: 16384 },
        });
    });

    it("binds fallback-only text ids to their exact provider routes", () => {
        expect(findModelByName("x-ai/grok-4.6:aws")?.config()).toMatchObject({
            provider: "bedrock",
            directEndpoint:
                "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/chat/completions",
            model: "global.xai.grok-4.6",
        });
        expect(
            findModelByName("xiaomi/mimo-v2.6-flash:deepinfra")?.config(),
        ).toMatchObject({
            "custom-host": "https://api.deepinfra.com/v1/openai",
            model: "XiaomiMiMo/MiMo-V2.6-Flash",
        });
        expect(
            findModelByName("xiaomi/mimo-v2.6-pro:deepinfra")?.config(),
        ).toMatchObject({
            "custom-host": "https://api.deepinfra.com/v1/openai",
            model: "XiaomiMiMo/MiMo-V2.6-Pro",
        });
        expect(findModelByName("qwen/qwen3.7-flash")?.config()).toMatchObject({
            directEndpoint:
                "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
            model: "qwen3.7-flash",
            defaultOptions: { max_tokens: 64000 },
        });
        expect(findModelByName("qwen/qwen3.8-flash")?.config()).toMatchObject({
            directEndpoint:
                "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
            model: "qwen3.8-flash",
            defaultOptions: { max_tokens: 64000 },
        });
        for (const [unit, cost] of Object.entries(
            TEXT_SERVICES["qwen/qwen3.8-flash"].cost,
        )) {
            expect(
                TEXT_SERVICES["qwen/qwen3.8-flash:openrouter:alibaba"].cost[
                    unit as keyof (typeof TEXT_SERVICES)["qwen/qwen3.8-flash"]["cost"]
                ],
            ).toBeCloseTo(cost * 1.055, 15);
        }
        expect(
            findModelByName("mistralai/mistral-small-3.2:deepinfra")?.config(),
        ).toMatchObject({
            "custom-host": "https://api.deepinfra.com/v1/openai",
            model: "mistralai/Mistral-Small-3.2-24B-Instruct-2506",
        });
        expect(
            findModelByName("mistralai/mistral-small-4")?.config(),
        ).toMatchObject({
            "custom-host": "https://api.mistral.ai/v1",
            model: "mistral-small-2603",
            defaultOptions: { max_tokens: 64000 },
        });
        expect(
            findModelByName("mistralai/mistral-small-4:openrouter")?.config(),
        ).toMatchObject({
            provider: "openrouter",
            model: "mistralai/mistral-small-2603",
            defaultOptions: { max_tokens: 64000 },
        });
        expect(
            findModelByName("mistralai/mistral-large-4")?.config(),
        ).toMatchObject({
            provider: "azure-openai",
            "azure-deployment-id": "mistral-large-4-latest",
        });
        expect(
            findModelByName("mistralai/mistral-large-4:mistral")?.config(),
        ).toMatchObject({
            model: "mistral-large-4",
            directEndpoint: "https://api.mistral.ai/v1/chat/completions",
            useMistralChatFormat: true,
        });
        expect(TEXT_SERVICES["mistralai/mistral-large-4"]).toMatchObject({
            paidOnly: false,
            priceMultiplier: 0.75,
            fallbacks: ["mistralai/mistral-large-4:mistral"],
        });
        expect(
            TEXT_SERVICES["mistralai/mistral-large-4:mistral"],
        ).toMatchObject({ provider: "mistral", fallbackOnly: true });
        for (const [unit, cost] of Object.entries(
            TEXT_SERVICES["mistralai/mistral-small-4"].cost,
        )) {
            expect(
                TEXT_SERVICES["mistralai/mistral-small-4:openrouter"].cost[
                    unit as keyof (typeof TEXT_SERVICES)["mistralai/mistral-small-4"]["cost"]
                ],
            ).toBeCloseTo(cost * 1.055, 15);
        }
        for (const [route, model, provider] of OPENROUTER_ROUTES) {
            expect(findModelByName(route)?.config()).toMatchObject({
                model,
                defaultOptions: {
                    provider: {
                        only: [provider],
                        allow_fallbacks: false,
                    },
                },
            });
        }
    });
});

it.each([199999, 200000, 200001])(
    "records Grok 4.3 backup's inclusive long-context cost at %s tokens, retaining the primary quote",
    (total) => {
        const model = "x-ai/grok-4.3";
        const servedBy = TEXT_SERVICES[`${model}:openrouter:xai-zdr`];
        expect(servedBy.priceMultiplier).toBe(1);
        const usage = {
            promptTextTokens: total - 1000,
            promptImageTokens: 500,
            promptCachedTokens: 500,
            completionTextTokens: 10,
        };
        const billed = calculateUsageBilling({
            model,
            usage,
            servedBy,
            quotedBy: TEXT_SERVICES[model],
        });
        const base = ((total - 500) * 1.25 + 500 * 0.2 + 10 * 2.5) / 1e6;
        expect(billed.cost.totalCost).toBeCloseTo(
            base * 1.055 * (total >= 200000 ? 2 : 1),
            12,
        );
        expect(billed.price.totalPrice).toBeCloseTo(base * 0.75, 8);
    },
);

it.each([272000, 272001])(
    "prices Luna Decisions cache categories without double counting at %s input tokens",
    (total) => {
        const model = "openai/gpt-6-luna-decisions";
        const primary = TEXT_SERVICES[model];
        const fallback = TEXT_SERVICES[`${model}:openrouter`];
        const usage = {
            promptTextTokens: total - 3000,
            promptCachedTokens: 2000,
            promptCacheWriteTokens: 1000,
        };
        const expected =
            (((total - 3000) * 0.1 + 2000 * 0.01 + 1000 * 0.125) / 1e6) *
            (total > 272000 ? 2 : 1);
        for (const servedBy of [primary, fallback]) {
            const billed = calculateUsageBilling({
                model,
                usage,
                servedBy,
                quotedBy: primary,
            });
            expect(billed.price.totalPrice).toBeCloseTo(expected * 0.75, 8);
            if (servedBy === fallback)
                expect(billed.cost.totalCost).toBeCloseTo(
                    ((total - 3000) * 0.1 * 1.055) / 1e6,
                    12,
                );
        }
    },
);

it("charges Sonar's public search price when Vercel serves a throttled request", () => {
    const model = "perplexity/sonar";
    const route = "perplexity/sonar:vercel";
    expect(TEXT_SERVICES[model].fallbacks).toEqual([route]);
    const bill = calculateUsageBilling({
        model,
        usage: { promptTextTokens: 20, completionTextTokens: 10 },
        servedBy: TEXT_SERVICES[route],
        quotedBy: TEXT_SERVICES[model],
        output: {
            usage: {
                cost: 0.00503,
                server_tool_use_details: { web_search_requests: 1 },
            },
        },
    });
    expect(bill.cost.totalCost).toBeCloseTo(0.00503, 10);
    expect(bill.price.totalPrice).toBeCloseTo(0.00253, 10);
});

it.each([
    [{ max_tokens: 16384 }, true],
    [{ max_tokens: 16385 }, false],
    [{ max_output_tokens: 16385 }, false],
    [{ n: 1 }, true],
    [{ n: 2 }, false],
])("routes Gemma 4 31B's %j to Prime Intellect: %s", (request, expected) => {
    const model = "google/gemma-4-31b-it";
    const route = "google/gemma-4-31b-it:openrouter:primeintellect-fp8";
    expect(TEXT_SERVICES[model].fallbacks).toEqual([route]);
    expect(supportsTextFallbackRequest(TEXT_SERVICES[route], request)).toBe(
        expected,
    );
    expect(supportsTextRouteRequest(TEXT_SERVICES[model], request, true)).toBe(
        true,
    );
});
