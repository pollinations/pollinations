import { resolveModelName } from "@shared/registry/registry.ts";
import { TEXT_SERVICES } from "@shared/registry/text.ts";
import { describe, expect, it, vi } from "vitest";
import { findModelByName } from "../../../src/text/availableModels.js";
import { resolveModelConfig } from "../../../src/text/utils/modelResolver.js";

const messages = [{ role: "user" as const, content: "Hello" }];

describe("Gemini 4 Hydrogen Vertex route", () => {
    it("uses the global Vertex model ID and keeps Gemini tool transforms", async () => {
        const model = findModelByName("google/gemini-4-hydrogen");
        expect(model).toBeDefined();
        const resolved = resolveModelConfig(messages, {
            model: "google/gemini-4-hydrogen",
        });
        expect(resolved.options.modelConfig).toMatchObject({
            provider: "vertex-ai",
            "vertex-region": "global",
            "vertex-model-id": "gemini-4-hydrogen",
        });
        expect(model?.transform).toBeTypeOf("function");
    });
});

describe("Kimi K3.2 Flash routes", () => {
    const primary = "moonshotai/kimi-k3.2-flash";
    const fallback = "moonshotai/kimi-k3.2-flash:openrouter";

    it("serves from Vercel, then OpenRouter pinned to Moonshot AI", () => {
        expect(TEXT_SERVICES[primary].fallbacks).toEqual([fallback]);
        expect(
            resolveModelConfig(messages, { model: primary }).options
                .modelConfig,
        ).toMatchObject({
            provider: "openai",
            "custom-host": "https://ai-gateway.vercel.sh/v1",
        });
        const resolved = resolveModelConfig(messages, { model: fallback });
        expect(resolved.options.modelConfig).toMatchObject({
            provider: "openrouter",
        });
        expect(resolved.options.provider).toEqual({
            only: ["moonshotai"],
            allow_fallbacks: false,
        });
    });

    it.each([primary, fallback])("maps effort levels on %s", (name) => {
        const model = findModelByName(name);
        expect(model?.reasoningEffortMap).toEqual({
            none: "low",
            minimal: "low",
        });
    });
});

describe("Gemini 4 Neon Vertex route", () => {
    it("uses the global Vertex model ID and keeps Gemini tool transforms", async () => {
        const model = findModelByName("google/gemini-4-neon");
        expect(model).toBeDefined();
        const resolved = resolveModelConfig(messages, {
            model: "google/gemini-4-neon",
        });
        expect(resolved.options.modelConfig).toMatchObject({
            provider: "vertex-ai",
            "vertex-region": "global",
            "vertex-model-id": "gemini-4-neon",
        });
        expect(model?.transform).toBeTypeOf("function");
    });
});

describe("resolveModelConfig", () => {
    it("keeps Microsoft Decision-1 backup pins in the native config", () => {
        for (const [suffix, pin] of [
            ["vercel", { providerOptions: { gateway: { only: ["azure"] } } }],
            [
                "openrouter",
                {
                    provider: {
                        only: ["azure"],
                        ignore: ["cloudflare"],
                        allow_fallbacks: false,
                    },
                },
            ],
        ] as const) {
            const result = resolveModelConfig(messages, {
                model: `microsoft/microsoft-decision-1:${suffix}`,
                provider: { only: ["cloudflare"] },
            });
            expect(result.options.modelConfig?.defaultOptions).toMatchObject(
                pin,
            );
        }
    });

    it("routes Hy4.1 Flash to Fireworks, then DeepInfra, at high effort", () => {
        for (const [name, upstream] of [
            ["tencent/hy4.1-flash", "accounts/fireworks/models/hy4p1-flash"],
            ["tencent/hy4.1-flash:deepinfra", "tencent/Hy4.1-flash"],
        ]) {
            const result = resolveModelConfig(messages, {
                model: name,
                reasoning_effort: "low",
            });
            expect(result.options.model).toBe(upstream);
            expect(result.options.reasoning_effort).toBe("high");
            expect(
                resolveModelConfig(messages, {
                    model: name,
                    reasoning_effort: "minimal",
                }).options.reasoning_effort,
            ).toBe("none");
        }
        expect(TEXT_SERVICES["tencent/hy4.1-flash"].fallbacks).toEqual([
            "tencent/hy4.1-flash:deepinfra",
        ]);
    });

    it("routes Hy4 Flash to Fireworks with a DeepInfra fallback", () => {
        const result = resolveModelConfig(messages, {
            model: "tencent/hy4-flash",
        });
        expect(result.options.model).toBe(
            "accounts/fireworks/models/hy4-flash",
        );
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://api.fireworks.ai/inference/v1",
        });
        const fallback = resolveModelConfig(messages, {
            model: "tencent/hy4-flash:deepinfra",
        });
        expect(fallback.options.model).toBe("tencent/Hy4-flash");
        expect(fallback.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://api.deepinfra.com/v1/openai",
        });
    });

    it("routes Qwen 4 35B A3B to Alibaba with a Vercel fallback", () => {
        const primary = resolveModelConfig(messages, {
            model: "qwen/qwen4-35b-a3b",
        });
        expect(primary.options.model).toBe("qwen4-35b-a3b");
        expect(primary.options.modelConfig).toMatchObject({
            provider: "openai",
            directEndpoint:
                "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
        });

        const fallback = resolveModelConfig(messages, {
            model: "qwen/qwen4-35b-a3b:vercel",
        });
        expect(fallback.options.model).toBe("alibaba/qwen4-35b-a3b");
        expect(fallback.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://ai-gateway.vercel.sh/v1",
        });
    });

    it("routes Qwen 4 Max to Fireworks, then Alibaba and Vercel", () => {
        const primary = resolveModelConfig(messages, {
            model: "qwen/qwen4-max",
        });
        expect(primary.options.model).toBe(
            "accounts/fireworks/models/qwen4-max",
        );
        expect(primary.options.max_tokens).toBe(64000);
        expect(primary.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://api.fireworks.ai/inference/v1",
        });
        expect(TEXT_SERVICES["qwen/qwen4-max"].fallbacks).toEqual([
            "qwen/qwen4-max:alibaba",
            "qwen/qwen4-max:vercel",
        ]);
        const alibaba = resolveModelConfig(messages, {
            model: "qwen/qwen4-max:alibaba",
        });
        expect(alibaba.options.model).toBe("qwen4-max");
        expect(alibaba.options.modelConfig).toMatchObject({
            provider: "openai",
            directEndpoint:
                "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
        });

        const fallback = resolveModelConfig(messages, {
            model: "qwen/qwen4-max:vercel",
        });
        expect(fallback.options.model).toBe("alibaba/qwen4-max");
        expect(fallback.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://ai-gateway.vercel.sh/v1",
        });
    });

    it("pins Liquid D1's primary and backup native configs", () => {
        for (const [model, expected] of [
            [
                "liquid/d1",
                { providerOptions: { gateway: { only: ["liquid"] } } },
            ],
            [
                "liquid/d1.2:openrouter",
                {
                    provider: {
                        only: ["liquid"],
                        ignore: ["cloudflare"],
                        allow_fallbacks: false,
                    },
                },
            ],
        ] as const) {
            const result = resolveModelConfig(messages, {
                model,
                provider: { only: ["cloudflare"] },
            });
            expect(result.options.modelConfig?.defaultOptions).toEqual(
                expected,
            );
        }
    });

    it("keeps jaredpalmer/kev-4b's native provider pin", () => {
        const result = resolveModelConfig(messages, {
            model: "jaredpalmer/kev-4b",
            provider: { only: ["cloudflare"] },
        });
        expect(result.options.modelConfig?.defaultOptions).toMatchObject({
            provider: {
                "only": ["siliconflow/fp8"],
                "ignore": ["cloudflare"],
                "allow_fallbacks": false,
            },
        });
    });

    it("keeps respan/span-01-lite's native provider pin", () => {
        const result = resolveModelConfig(messages, {
            model: "respan/span-01-lite",
            provider: { only: ["cloudflare"] },
        });
        expect(result.options.modelConfig?.defaultOptions).toMatchObject({
            provider: {
                "only": ["respan"],
                "ignore": ["cloudflare"],
                "allow_fallbacks": false,
            },
        });
    });

    it("sets Anthropic max_tokens defaults", () => {
        expect(
            resolveModelConfig(messages, {
                model: "anthropic/claude-sonnet-4.6",
            }).options.max_tokens,
        ).toBe(64000);
        expect(
            resolveModelConfig(messages, {
                model: "anthropic/claude-haiku-4.5",
            }).options.max_tokens,
        ).toBe(64000);
        expect(
            resolveModelConfig(messages, { model: "anthropic/claude-opus-5" })
                .options.max_tokens,
        ).toBe(128000);
        expect(
            resolveModelConfig(messages, { model: "anthropic/claude-fable-5" })
                .options.max_tokens,
        ).toBe(128000);
        expect(
            resolveModelConfig(messages, {
                model: "anthropic/claude-fable-5.1",
            }).options.max_tokens,
        ).toBe(128000);
    });

    it("pins PPLX Decider's Vercel route and resolves its direct backup", () => {
        const primary = resolveModelConfig(messages, {
            model: "perplexity/pplx-decider-v1.3",
        });
        expect(primary.options.modelConfig?.defaultOptions).toEqual({
            providerOptions: { gateway: { only: ["perplexity"] } },
        });
        const backup = resolveModelConfig(messages, {
            model: "perplexity/pplx-decider-v1.3:perplexity",
        });
        expect(backup.options.modelConfig).toMatchObject({
            model: "pplx-decider-v1.3",
            directEndpoint: "https://api.perplexity.ai/v1/decisions",
        });
        expect(backup.options.modelConfig?.defaultOptions).toBeUndefined();
    });

    it("lets callers override Anthropic max_tokens", () => {
        const result = resolveModelConfig(messages, {
            model: "anthropic/claude-sonnet-4.6",
            max_tokens: 1024,
        });

        expect(result.options.max_tokens).toBe(1024);
    });

    it("keeps Kimi K2.6 recovery on direct DeepInfra", () => {
        const resolved = resolveModelConfig(messages, {
            model: "moonshotai/kimi-k2.6:deepinfra",
        });
        expect(resolved.options.modelConfig).toMatchObject({
            "custom-host": "https://api.deepinfra.com/v1/openai",
            model: "moonshotai/Kimi-K2.6",
        });
        expect(findModelByName("moonshotai/kimi-k2.6:azure:sweden")).toBeNull();
    });

    it("routes claude-large to direct Anthropic Opus 5", () => {
        const result = resolveModelConfig(messages, {
            model: "anthropic/claude-opus-5",
        });

        expect(result.options.model).toBe("claude-opus-5");
    });

    it("routes Classic to Nemotron 3.5 Lightning on the second Fireworks account with reasoning off", async () => {
        vi.stubEnv("FIREWORKS_NEO_API_KEY", "first-account");
        vi.stubEnv("FIREWORKS_API_KEY_2", "second-account");
        const result = resolveModelConfig(messages, {
            model: "nvidia/nemotron-3.5-lightning:classic",
        });
        vi.unstubAllEnvs();

        expect(result.options.model).toBe(
            "accounts/fireworks/models/nemotron-lightning-3p5-30b-a3b",
        );
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://api.fireworks.ai/inference/v1",
            authKey: "second-account",
        });
        const transformed = await findModelByName(
            "nvidia/nemotron-3.5-lightning:classic",
        )?.transform?.(messages, { reasoning_effort: "none" });
        expect(transformed?.options.reasoning_effort).toBe("none");
    });

    it("routes GPT-OSS 20B to DeepInfra, then Parasail through OpenRouter", () => {
        expect(
            resolveModelConfig(messages, { model: "openai/gpt-oss-20b" })
                .options.modelConfig,
        ).toMatchObject({
            "custom-host": "https://api.deepinfra.com/v1/openai",
            model: "openai/gpt-oss-20b",
        });
        expect(
            findModelByName("openai/gpt-oss-20b:openrouter:parasail")?.config(),
        ).toMatchObject({
            provider: "openrouter",
            model: "openai/gpt-oss-20b",
            defaultOptions: {
                provider: { only: ["parasail"], allow_fallbacks: false },
            },
        });
    });

    it("routes openai/gpt-6-astra to the direct Azure Responses deployment", () => {
        const result = resolveModelConfig(messages, {
            model: "openai/gpt-6-astra",
        });

        expect(result.options.model).toBe("gpt-6-astra");
        expect(result.options.modelConfig).toMatchObject({
            provider: "azure-openai",
            "azure-deployment-id": "gpt-6-astra",
            responsesEndpoint:
                "https://myceli-prod-eastus-b.openai.azure.com/openai/v1/responses",
        });
        expect(result.options.provider).toBeUndefined();
    });

    it("routes Microsoft-Decision-1.1 to Azure with Vercel and OpenRouter fallbacks", () => {
        expect(
            findModelByName("microsoft/microsoft-decision-1.1")?.config(),
        ).toMatchObject({
            provider: "openai",
            directEndpoint:
                "https://myceli-prod-eastus.cognitiveservices.azure.com/providers/microsoft/v1/systemone",
            model: "decision-1.1",
        });
        expect(
            findModelByName(
                "microsoft/microsoft-decision-1.1:vercel",
            )?.config(),
        ).toMatchObject({
            directEndpoint:
                "https://ai-gateway.vercel.sh/typesafe/v1/systemone",
            model: "microsoft/decision-1.1",
        });
        expect(
            findModelByName(
                "microsoft/microsoft-decision-1.1:openrouter",
            )?.config(),
        ).toMatchObject({
            provider: "openrouter",
            directEndpoint: "https://openrouter.ai/api/alpha/decisions",
            model: "microsoft/microsoft-decision-1.1",
        });
    });

    it.each(["gpt-6.2-astra", "gpt-6.2-sol"])(
        "routes openai/%s to Azure Responses with a Bedrock Global Responses fallback",
        (model) => {
            const canonical = `openai/${model}`;
            const result = resolveModelConfig(messages, { model: canonical });

            expect(result.options.model).toBe(model);
            expect(result.options.modelConfig).toMatchObject({
                provider: "azure-openai",
                "azure-resource-name": "myceli-prod-eastus-b",
                "azure-deployment-id": model,
                responsesEndpoint:
                    "https://myceli-prod-eastus-b.openai.azure.com/openai/v1/responses",
            });
            const fallback = resolveModelConfig(messages, {
                model: `${canonical}:aws`,
            });
            expect(fallback.options.model).toBe(`global.openai.${model}`);
            expect(fallback.options.modelConfig?.responsesEndpoint).toMatch(
                /^https:\/\/bedrock-runtime\..+\.amazonaws\.com\/openai\/v1\/responses$/,
            );
        },
    );

    it("keeps GPT-5.3 Codex primary and OpenAI fallback routes distinct", () => {
        const primary = resolveModelConfig(messages, {
            model: "openai/gpt-5.3-codex",
        });
        const fallback = findModelByName("openai/gpt-5.3-codex:openai");

        expect(primary.options.model).toBe("gpt-5.3-codex");
        expect(primary.options.modelConfig).toMatchObject({
            provider: "azure-openai",
            "azure-resource-name": "myceli-prod-eastus-b",
            "azure-deployment-id": "gpt-5.3-codex",
            responsesEndpoint:
                "https://myceli-prod-eastus-b.openai.azure.com/openai/v1/responses",
        });
        expect(fallback?.useResponsesApi).toBe(true);
        expect(fallback?.config()).toMatchObject({
            provider: "openai",
            model: "gpt-5.3-codex",
            responsesEndpoint: "https://api.openai.com/v1/responses",
            serviceTier: "default",
        });
    });

    it("does not expose GPT-5.3 Codex through an alias", () => {
        expect(() =>
            resolveModelConfig(messages, { model: "gpt-5.3-codex" }),
        ).toThrow("Model configuration not found for: gpt-5.3-codex");
    });

    it("routes Scout recovery directly to DeepInfra priority", () => {
        const result = resolveModelConfig(messages, {
            model: "meta/llama-4-scout:deepinfra:priority",
        });
        expect(result.options.model).toBe(
            "meta-llama/Llama-4-Scout-17B-16E-Instruct",
        );
        expect(result.options.service_tier).toBe("priority");
        expect(result.options.max_tokens).toBe(16384);
        expect(result.options.provider).toBeUndefined();
        expect(result.options.modelConfig?.directEndpoint).toBe(
            "https://api.deepinfra.com/v1/openai/chat/completions",
        );
    });

    it("does not expose gpt-6-astra as an alias", () => {
        expect(() =>
            resolveModelConfig(messages, { model: "gpt-6-astra" }),
        ).toThrow("Model configuration not found for: gpt-6-astra");
    });

    it("pins the GPT-5 Nano Chat fallback to OpenRouter Azure Standard", () => {
        const resolved = resolveModelConfig(messages, {
            model: "openai/gpt-5-nano:openrouter:azure",
            service_tier: "priority",
        });
        expect(resolved.options.model).toBe("openai/gpt-5-nano-2025-08-07");
        expect(resolved.options.service_tier).toBe("default");
        expect(resolved.options.provider).toEqual({
            only: ["azure"],
            allow_fallbacks: false,
        });
        expect(resolved.options.modelConfig).toMatchObject({
            provider: "openrouter",
            directEndpoint: "https://openrouter.ai/api/v1/chat/completions",
            supportsMaxCompletionTokens: true,
            supportsStreamOptions: true,
        });
    });

    it.each(["openai/gpt-audio-mini:openai", "openai/gpt-audio-1.5:openai"])(
        "keeps %s on Standard regardless of the caller's processing tier",
        (model) => {
            for (const service_tier of [undefined, "auto", "priority"]) {
                const resolved = resolveModelConfig(messages, {
                    model,
                    service_tier,
                });
                expect(resolved.options.service_tier).toBe("default");
            }
        },
    );

    it.each(["gpt-6-sol", "gpt-6.1-sol", "gpt-6-luna"])(
        "routes %s through Azure with AWS global fallback",
        (model) => {
            const canonical = `openai/${model}`;
            const result = resolveModelConfig(messages, { model: canonical });

            expect(result.options.model).toBe(model);
            expect(result.options.modelConfig).toMatchObject({
                provider: "azure-openai",
                "azure-resource-name": "myceli-prod-eastus-b",
                "azure-deployment-id": model,
                responsesEndpoint:
                    "https://myceli-prod-eastus-b.openai.azure.com/openai/v1/responses",
            });
            expect(findModelByName(canonical)?.useResponsesApi).toBe(true);
            expect(findModelByName(`${canonical}:aws`)?.config()).toMatchObject(
                {
                    provider: "bedrock",
                    model: `global.openai.${model}`,
                    responsesEndpoint:
                        "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses",
                },
            );
            expect(() => resolveModelConfig(messages, { model })).toThrow(
                `Model configuration not found for: ${model}`,
            );
        },
    );

    it("pins gpt-6-astra recovery to exact AWS global Standard", () => {
        const resolved = resolveModelConfig(messages, {
            model: "openai/gpt-6-astra:aws",
            service_tier: "priority",
        });
        expect(resolved.options.model).toBe("global.openai.gpt-6-astra");
        expect(resolved.options.service_tier).toBe("default");
        expect(resolved.options.modelConfig).toMatchObject({
            responsesEndpoint:
                "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses",
            supportsMaxCompletionTokens: true,
            supportsStreamOptions: true,
        });
    });

    it("does not set max_tokens for non-Anthropic models", () => {
        const result = resolveModelConfig(messages, {
            model: "openai/gpt-5.4-nano",
        });

        expect(result.options.max_tokens).toBeUndefined();
    });

    it("pins gpt-5.4-nano recovery to exact OpenAI Standard", () => {
        const resolved = resolveModelConfig(messages, {
            model: "openai/gpt-5.4-nano:openai",
            service_tier: "priority",
        });
        expect(resolved.options.model).toBe("gpt-5.4-nano-2026-03-17");
        expect(resolved.options.service_tier).toBe("default");
        expect(resolved.options.modelDef).toMatchObject({
            useResponsesApi: true,
        });
        expect(resolved.options.modelConfig).toMatchObject({
            directEndpoint: "https://api.openai.com/v1/chat/completions",
            supportsMaxCompletionTokens: true,
            supportsStreamOptions: true,
        });
    });

    it("resolves nova-fast to us.amazon.nova-micro-v1:0", () => {
        const result = resolveModelConfig(messages, {
            model: "amazon/nova-micro-v1",
        });

        expect(result.options.model).toBe("us.amazon.nova-micro-v1:0");
    });

    it("pins Qwen 3.7 Max to the quoted Alibaba endpoint without pricier regions", () => {
        const result = resolveModelConfig(messages, {
            model: "qwen/qwen3.7-max",
        });
        expect(result.options.model).toBe("qwen/qwen3.7-max");
        expect(result.options.max_tokens).toBe(64000);
        expect(result.options.provider).toEqual({
            only: ["alibaba"],
            ignore: ["alibaba/us-east-1", "cloudflare"],
            allow_fallbacks: false,
        });
    });

    it("routes Beam 1.0 through the pinned Vercel endpoint with an OpenRouter fallback", () => {
        const primary = resolveModelConfig(messages, {
            model: "reflection/beam-1.0",
        });
        expect(primary.options.model).toBe("reflection/beam");
        // Portkey drops providerOptions, so the pin needs the direct endpoint.
        expect(primary.options.modelConfig?.directEndpoint).toBe(
            "https://ai-gateway.vercel.sh/v1/chat/completions",
        );
        expect(primary.options.providerOptions).toEqual({
            gateway: { only: ["reflection"] },
        });

        const fallback = resolveModelConfig(messages, {
            model: "reflection/beam-1.0:openrouter",
        });
        expect(fallback.options.model).toBe("reflection/beam-1.0-501b-a23b");
        expect(fallback.options.provider).toEqual({
            only: ["nebius/fp4", "coreweave/nvfp4"],
            allow_fallbacks: false,
        });
    });

    it("pins gpt-5.6-sol recovery to exact AWS global Standard", () => {
        const resolved = resolveModelConfig(messages, {
            model: "openai/gpt-5.6-sol:aws",
            service_tier: "priority",
        });
        expect(resolved.options.model).toBe("global.openai.gpt-5.6-sol");
        expect(resolved.options.service_tier).toBe("default");
        expect(resolved.options.modelConfig).toMatchObject({
            responsesEndpoint:
                "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses",
            supportsMaxCompletionTokens: true,
            supportsStreamOptions: true,
        });
    });

    it("pins Hy4 to Tencent on OpenRouter, also for the Hy4 Preview ID", () => {
        const result = resolveModelConfig(messages, {
            model: "tencent/hy4-preview",
        });

        expect(result.options.model).toBe("tencent/hy4");
        expect(result.options.max_tokens).toBe(64000);
        expect(result.options.provider).toEqual({
            only: ["tencent/fp4"],
            allow_fallbacks: false,
        });
    });

    it("pins Hy3 to Tencent FP8 on OpenRouter without fallback", () => {
        expect(findModelByName("tencent/hy3:openrouter:phala")).toBeNull();
        const result = resolveModelConfig(messages, {
            model: "tencent/hy3",
        });

        expect(result.options.model).toBe("tencent/hy3");
        expect(result.options.provider).toEqual({
            only: ["tencent/fp8"],
            allow_fallbacks: false,
        });
    });

    it("routes Ling 3.1 Flash directly to Novita without gateway routing options", () => {
        const result = resolveModelConfig(messages, {
            model: "inclusionai/ling-3.1-flash",
        });
        expect(result.options.model).toBe("inclusionai/ling-3.1-flash");
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            directEndpoint: "https://api.novita.ai/openai/v1/chat/completions",
        });
        expect(result.options.provider).toBeUndefined();
    });

    it("pins gpt-5.6-luna recovery to exact AWS global Standard", () => {
        const resolved = resolveModelConfig(messages, {
            model: "openai/gpt-5.6-luna:aws",
            service_tier: "priority",
        });
        expect(resolved.options.model).toBe("global.openai.gpt-5.6-luna");
        expect(resolved.options.service_tier).toBe("default");
        expect(resolved.options.modelConfig).toMatchObject({
            responsesEndpoint:
                "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses",
            supportsMaxCompletionTokens: true,
            supportsStreamOptions: true,
        });
    });

    it("pins gpt-5.4 recovery to global AWS Standard on native Chat", () => {
        const resolved = resolveModelConfig(messages, {
            model: "openai/gpt-5.4:aws",
            service_tier: "priority",
        });
        expect(resolved.options.model).toBe("global.openai.gpt-5.4");
        expect(resolved.options.service_tier).toBe("default");
        expect(resolved.options.modelConfig).toMatchObject({
            directEndpoint:
                "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/chat/completions",
            responsesEndpoint:
                "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses",
            supportsMaxCompletionTokens: true,
            supportsStreamOptions: true,
        });
    });

    it("pins gpt-5.4-mini recovery to exact OpenAI Standard", () => {
        const resolved = resolveModelConfig(messages, {
            model: "openai/gpt-5.4-mini:openai",
            service_tier: "priority",
        });
        expect(resolved.options.model).toBe("gpt-5.4-mini-2026-03-17");
        expect(resolved.options.service_tier).toBe("default");
        expect(resolved.options.modelConfig).toMatchObject({
            directEndpoint: "https://api.openai.com/v1/chat/completions",
            supportsMaxCompletionTokens: true,
            supportsStreamOptions: true,
        });
    });

    it("routes Mistral Large 4 to its myceli Azure deployment", () => {
        const result = resolveModelConfig(messages, {
            model: "mistralai/mistral-large-4",
        });

        expect(result.options.modelConfig).toMatchObject({
            provider: "azure-openai",
            "azure-resource-name": "myceli-prod-eastus",
            "azure-deployment-id": "mistral-large-4-latest",
        });
        expect(result.options.modelConfig?.responsesEndpoint).toBeUndefined();
    });

    it("pins Step 5 to StepFun on Vercel and OpenRouter", () => {
        const primary = resolveModelConfig(messages, {
            model: "stepfun/step-5",
        });
        expect(primary.options.model).toBe("stepfun/step-5");
        expect(primary.options.modelConfig?.directEndpoint).toBe(
            "https://ai-gateway.vercel.sh/v1/chat/completions",
        );
        expect(primary.options.providerOptions).toEqual({
            gateway: { only: ["stepfun"] },
        });

        const fallback = resolveModelConfig(messages, {
            model: "stepfun/step-5:openrouter",
        });
        expect(fallback.options.model).toBe("stepfun/step-5");
        expect(fallback.options.provider).toEqual({
            only: ["stepfun/fp8"],
            allow_fallbacks: false,
        });
    });

    it("pins GLM-5.4 to Baseten on Vercel with an OpenRouter fallback", () => {
        const primary = resolveModelConfig(messages, {
            model: "z-ai/glm-5.4",
        });
        expect(primary.options.model).toBe("zai/glm-5.4");
        // Portkey drops providerOptions, so the pin needs the direct endpoint.
        expect(primary.options.modelConfig?.directEndpoint).toBe(
            "https://ai-gateway.vercel.sh/v1/chat/completions",
        );
        expect(primary.options.providerOptions).toEqual({
            gateway: { only: ["baseten"] },
        });

        const fallback = resolveModelConfig(messages, {
            model: "z-ai/glm-5.4:openrouter:primeintellect",
        });
        expect(fallback.options.model).toBe("z-ai/glm-5.4");
        expect(fallback.options.provider).toEqual({
            only: ["primeintellect"],
            allow_fallbacks: false,
        });
    });

    it("sends the Step 5 Preview ID to Step 5 on Vercel", () => {
        const result = resolveModelConfig(messages, {
            model: "stepfun/step-5-preview",
        });
        expect(result.options.model).toBe("stepfun/step-5");
        expect(result.options.providerOptions).toEqual({
            gateway: { only: ["stepfun"] },
        });
    });

    it("routes GPT-6.1 Terra to the myceli Azure deployment without fallback", () => {
        const resolved = resolveModelConfig(messages, {
            model: "openai/gpt-6.1-terra",
        });
        expect(resolved.options.model).toBe("gpt-6.1-terra");
        expect(resolved.options.modelConfig).toMatchObject({
            provider: "azure-openai",
            "azure-resource-name": "myceli-prod-eastus-b",
            "azure-deployment-id": "gpt-6.1-terra",
        });
    });

    it("pins gpt-5.6-terra recovery to exact AWS global Standard", () => {
        const resolved = resolveModelConfig(messages, {
            model: "openai/gpt-5.6-terra:aws",
            service_tier: "priority",
        });
        expect(resolved.options.model).toBe("global.openai.gpt-5.6-terra");
        expect(resolved.options.service_tier).toBe("default");
        expect(resolved.options.modelConfig).toMatchObject({
            responsesEndpoint:
                "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses",
            supportsMaxCompletionTokens: true,
            supportsStreamOptions: true,
        });
    });

    it("routes Ling 3.2 Flash to DeepInfra, then OpenRouter", () => {
        expect(TEXT_SERVICES["inclusionai/ling-3.2-flash"].fallbacks).toEqual([
            "inclusionai/ling-3.2-flash:openrouter",
        ]);
        expect(
            resolveModelConfig(messages, {
                model: "inclusionai/ling-3.2-flash",
            }).options.modelConfig,
        ).toMatchObject({
            "custom-host": "https://api.deepinfra.com/v1/openai",
            model: "inclusionAI/Ling-3.2-flash",
        });
        const result = resolveModelConfig(messages, {
            model: "inclusionai/ling-3.2-flash:openrouter",
        });

        expect(result.options.model).toBe("inclusionai/ling-3.2-flash");
        expect(result.options.modelConfig).toMatchObject({
            provider: "openrouter",
            model: "inclusionai/ling-3.2-flash",
        });
    });

    it("routes SubQ Savant 1.4 directly to Vercel AI Gateway", () => {
        const result = resolveModelConfig(messages, {
            model: "subquadratic/subq-savant-1.4",
        });

        expect(result.options.model).toBe("subquadratic/subq-savant-1.4");
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            model: "subquadratic/subq-savant-1.4",
        });
    });

    it("routes Ergo directly to Bedrock global cross-region inference", () => {
        const result = resolveModelConfig(messages, {
            model: "amazon/ergo-1.0",
        });

        expect(result.options.model).toBe("global.amazon.ergo-1.0");
        expect(result.options.modelConfig).toMatchObject({
            provider: "bedrock",
            model: "global.amazon.ergo-1.0",
        });

        const fallback = resolveModelConfig(messages, {
            model: "amazon/ergo-1.0:vercel",
        });
        expect(fallback.options.model).toBe("amazon/ergo-1.0");
        expect(fallback.options.modelConfig?.directEndpoint).toBe(
            "https://ai-gateway.vercel.sh/v1/chat/completions",
        );
        expect(fallback.options.providerOptions).toEqual({
            gateway: { only: ["bedrock"] },
        });
    });

    it("routes Ling 3.2 Air directly to OpenRouter", () => {
        const result = resolveModelConfig(messages, {
            model: "inclusionai/ling-3.2-air",
        });

        expect(result.options.model).toBe("inclusionai/ling-3.2-air");
        expect(result.options.modelConfig).toMatchObject({
            provider: "openrouter",
            model: "inclusionai/ling-3.2-air",
        });
    });

    it("routes MiniMax M4 through Fireworks, then Vercel and OpenRouter", () => {
        const model = "minimax/minimax-m4";
        const vercel = "minimax/minimax-m4:vercel";
        const openrouter = "minimax/minimax-m4:openrouter";
        expect(resolveModelName("minimax-m4")).toBe(model);
        expect(TEXT_SERVICES[model].fallbacks).toEqual([vercel, openrouter]);
        expect(
            resolveModelConfig(messages, { model }).options.modelConfig,
        ).toMatchObject({
            "custom-host": "https://api.fireworks.ai/inference/v1",
            model: "accounts/fireworks/models/minimax-m4",
        });
        expect(
            resolveModelConfig(messages, { model: vercel }).options.modelConfig,
        ).toMatchObject({
            "custom-host": "https://ai-gateway.vercel.sh/v1",
            model,
        });
        expect(
            resolveModelConfig(messages, { model: openrouter }).options
                .modelConfig,
        ).toMatchObject({
            provider: "openrouter",
            model,
        });
    });

    it("routes LingSante 3.1 Air VL through DeepInfra with a pinned OpenRouter fallback", () => {
        const primary = resolveModelConfig(messages, {
            model: "inclusionai/lingsante-3.1-air-vl",
        });
        expect(primary.options.model).toBe("inclusionAI/LingSante-3.1-air-VL");
        expect(primary.options.modelConfig?.directEndpoint).toBe(
            "https://api.deepinfra.com/v1/openai/chat/completions",
        );

        const fallback = resolveModelConfig(messages, {
            model: "inclusionai/lingsante-3.1-air-vl:openrouter:deepinfra-fp4",
        });
        expect(fallback.options.model).toBe("inclusionai/lingsante-3.1-air-vl");
        expect(fallback.options.provider).toEqual({
            only: ["deepinfra/fp4"],
            allow_fallbacks: false,
        });
    });

    it("routes Ling 3.0 Flash VL directly with a pinned OpenRouter fallback", () => {
        const primary = resolveModelConfig(messages, {
            model: "inclusionai/ling-3.0-flash-vl",
        });
        expect(primary.options.model).toBe("inclusionAI/Ling-3.0-flash-VL");
        expect(primary.options.modelConfig?.directEndpoint).toBe(
            "https://api.deepinfra.com/v1/openai/chat/completions",
        );
        const fallback = resolveModelConfig(messages, {
            model: "inclusionai/ling-3.0-flash-vl:openrouter:deepinfra-fp4",
        });
        expect(fallback.options.model).toBe("inclusionai/ling-3.0-flash-vl");
        expect(fallback.options.provider).toEqual({
            only: ["deepinfra/fp4"],
            allow_fallbacks: false,
        });
    });

    it("pins gpt-5.3-codex recovery to exact OpenAI Standard", () => {
        const resolved = resolveModelConfig(messages, {
            model: "openai/gpt-5.3-codex:openai",
            service_tier: "priority",
        });
        expect(resolved.options.model).toBe("gpt-5.3-codex");
        expect(resolved.options.service_tier).toBe("default");
        expect(resolved.options.modelConfig).toMatchObject({
            directEndpoint: "https://api.openai.com/v1/chat/completions",
            supportsMaxCompletionTokens: true,
            supportsStreamOptions: true,
        });
    });

    it("pins GLM-5.3 FlashX to Z.ai on Vercel, then OpenRouter", () => {
        expect(TEXT_SERVICES["z-ai/glm-5.3-flashx"].fallbacks).toEqual([
            "z-ai/glm-5.3-flashx:openrouter:z-ai-fp8",
        ]);
        const primary = resolveModelConfig(messages, {
            model: "z-ai/glm-5.3-flashx",
        });
        expect(primary.options.model).toBe("zai/glm-5.3-flashx");
        expect(primary.options.modelConfig?.directEndpoint).toBe(
            "https://ai-gateway.vercel.sh/v1/chat/completions",
        );
        expect(primary.options.providerOptions).toEqual({
            gateway: { only: ["zai"] },
        });

        const fallback = resolveModelConfig(messages, {
            model: "z-ai/glm-5.3-flashx:openrouter:z-ai-fp8",
        });
        expect(fallback.options.model).toBe("z-ai/glm-5.3-flashx");
        expect(fallback.options.provider).toEqual({
            only: ["z-ai/fp8"],
            allow_fallbacks: false,
        });
    });

    it("tries Grok 4.7's Azure DataZone route before cash-paid xAI", () => {
        expect(TEXT_SERVICES["x-ai/grok-4.7"].fallbacks).toEqual([
            "x-ai/grok-4.7:azure:datazone",
            "x-ai/grok-4.7:xai",
        ]);
        expect(
            resolveModelConfig(messages, {
                model: "x-ai/grok-4.7:azure:datazone",
            }).options.modelConfig,
        ).toMatchObject({
            directEndpoint:
                "https://myceli-prod-eastus.cognitiveservices.azure.com/openai/deployments/grok-4.7-datazone/chat/completions?api-version=2024-12-01-preview",
            requiresBase64ImageUrls: true,
        });
    });

    it.each([undefined, "auto", "priority"])(
        "routes Grok 4.7 to Azure with Standard xAI recovery (%s)",
        (service_tier) => {
            const primary = resolveModelConfig(messages, {
                model: "x-ai/grok-4.7",
                service_tier,
            });
            const fallback = resolveModelConfig(messages, {
                model: "x-ai/grok-4.7:xai",
                service_tier,
            });

            expect(primary.options.model).toBe("grok-4.7");
            expect(primary.options.provider).toBeUndefined();
            expect(primary.options.modelConfig).toMatchObject({
                provider: "openai",
                directEndpoint:
                    "https://myceli-prod-eastus.cognitiveservices.azure.com/openai/deployments/grok-4.7/chat/completions?api-version=2024-12-01-preview",
                directAuthHeader: "api-key",
                requiresBase64ImageUrls: true,
            });
            expect(fallback.options.model).toBe("grok-4.7");
            expect(fallback.options.provider).toBeUndefined();
            expect(fallback.options.service_tier).toBe("default");
        },
    );

    it.each([
        ["xiaomi/mimo-v2.6-flash", "xiaomimimo/mimo-v2.6-flash"],
        ["xiaomi/mimo-v2.6-pro", "xiaomimimo/mimo-v2.6-pro"],
    ])("routes %s directly to Novita as %s", (model, upstream) => {
        const result = resolveModelConfig(messages, { model });

        expect(result.options.model).toBe(upstream);
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            directEndpoint: "https://api.novita.ai/openai/v1/chat/completions",
            model: upstream,
        });
        expect(result.options.provider).toBeUndefined();
    });

    it("routes Opus 5.5 fast mode through Vercel pinned to Anthropic", () => {
        const result = resolveModelConfig(messages, {
            model: "anthropic/claude-opus-5.5:fast",
        });

        expect(result.options.model).toBe("anthropic/claude-opus-5.5-fast");
        expect(result.options.providerOptions).toEqual({
            gateway: { only: ["anthropic"] },
        });
    });

    it("falls back to OpenRouter's Anthropic fast endpoint for Opus 5.5 fast mode", () => {
        const result = resolveModelConfig(messages, {
            model: "anthropic/claude-opus-5.5:fast:openrouter:anthropic-fast",
        });

        expect(result.options.model).toBe("anthropic/claude-opus-5.5");
        expect(result.options.provider).toEqual({
            only: ["anthropic/fast"],
            allow_fallbacks: false,
        });
    });

    it.each([
        ["anthropic/claude-haiku-5.5", "claude-haiku-5-5", "anthropic"],
        ["anthropic/claude-sonnet-5.5", "claude-sonnet-5-5", "anthropic"],
        ["anthropic/claude-opus-5.5", "claude-opus-5-5", "anthropic"],
        ["anthropic/claude-opus-5.6", "claude-opus-5-6", "anthropic"],
        ["anthropic/claude-sonnet-5.6", "claude-sonnet-5-6", "anthropic"],
        ["anthropic/claude-fable-5.1", "claude-fable-5-1", "anthropic"],
        ["anthropic/claude-fable-5.2", "claude-fable-5-2", "anthropic"],
    ])(
        "resolves the configured primary and fallback for %s",
        (model, upstream, provider) => {
            const awsPrimary = provider === "bedrock";
            const primary = resolveModelConfig(messages, { model });
            expect(primary.options.model).toBe(
                awsPrimary ? `global.anthropic.${upstream}` : upstream,
            );
            expect(primary.options.modelConfig?.provider).toBe(provider);
            expect(primary.options.max_tokens).toBe(128000);

            const fallback = resolveModelConfig(messages, {
                model: `${model}:${awsPrimary ? "anthropic" : "aws"}`,
            });
            expect(fallback.options.model).toBe(
                awsPrimary ? upstream : `global.anthropic.${upstream}`,
            );
            expect(fallback.options.modelConfig?.provider).toBe(
                awsPrimary ? "anthropic" : "bedrock",
            );
            expect(fallback.options.max_tokens).toBe(128000);
        },
    );

    it("routes Grok 4.6 recovery through global AWS", () => {
        const resolved = resolveModelConfig(messages, {
            model: "x-ai/grok-4.6:aws",
        });
        expect(resolved.options.modelConfig).toMatchObject({
            provider: "bedrock",
            model: "global.xai.grok-4.6",
            directEndpoint:
                "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/chat/completions",
        });
        expect(findModelByName("x-ai/grok-4.6:azure:sweden")).toBeNull();
    });

    it("pins Jev's exact Vercel version, long context, and OpenRouter backup", () => {
        const primary = resolveModelConfig(messages, {
            model: "typesafe/jev-1.14",
        });
        expect(primary.options.model).toBe("typesafe-ai/jev-1.14.0");
        expect(primary.options.providerOptions).toEqual({
            gateway: { only: ["typesafe-ai"] },
            typesafe: { longContext: true },
        });
        const backup = resolveModelConfig(messages, {
            model: "typesafe/jev-1.14:openrouter:typesafe",
        });
        expect(backup.options.model).toBe("typesafe/jev-1.14");
        expect(backup.options.provider).toEqual({
            only: ["typesafe"],
            ignore: ["cloudflare"],
            allow_fallbacks: false,
        });
    });

    it("pins Inkling Small to Thinking Machines on Vercel", () => {
        const result = resolveModelConfig(messages, {
            model: "thinkingmachines/inkling-small",
        });

        expect(result.options.model).toBe("thinkingmachines/inkling-small");
        expect(result.options.modelConfig?.directEndpoint).toBe(
            "https://ai-gateway.vercel.sh/v1/chat/completions",
        );
        expect(result.options.providerOptions).toEqual({
            gateway: { only: ["thinkingmachines"] },
        });
    });

    it("routes GPT-4o Mini directly at Standard pricing with a pinned OpenRouter backup", () => {
        const primary = resolveModelConfig(messages, {
            model: "openai/gpt-4o-mini",
            service_tier: "priority",
        });
        expect(primary.options.model).toBe("gpt-4o-mini");
        expect(primary.options.service_tier).toBe("default");
        expect(primary.options.modelConfig?.directEndpoint).toBe(
            "https://api.openai.com/v1/chat/completions",
        );
        const fallback = resolveModelConfig(messages, {
            model: "openai/gpt-4o-mini:openrouter:openai",
        });
        expect(fallback.options.model).toBe("openai/gpt-4o-mini");
        expect(fallback.options.provider).toEqual({
            only: ["openai"],
            ignore: ["cloudflare"],
            allow_fallbacks: false,
        });
    });

    it("routes Kimi K3.1 Pro to its Microsoft Foundry deployment", () => {
        const result = resolveModelConfig(messages, {
            model: "moonshotai/kimi-k3.1-pro",
        });

        expect(result.options.modelConfig).toMatchObject({
            provider: "azure-openai",
            "azure-resource-name": "myceli-prod-eastus",
            "azure-deployment-id": "Kimi-K3.1-Pro",
        });
    });

    it.each([
        ["inception/mercury-2", "mercury-2"],
        ["mercury-2", "mercury-2"],
        ["inception", "mercury-2"],
        ["inception-mercury", "mercury-2"],
        ["mercury", "mercury-2"],
        ["inception/mercury-3", "mercury-3"],
    ])("routes %s directly to Inception", (model, upstream) => {
        const result = resolveModelConfig(messages, { model });
        expect(result.options.model).toBe(upstream);
        expect(result.options.modelConfig?.directEndpoint).toBe(
            "https://api.inceptionlabs.ai/v1/chat/completions",
        );
        expect(result.options.provider).toBeUndefined();
    });

    it("routes Kimi K3.1 Pro Highspeed to the second Fireworks account's Ultra-fast router, then Vercel", () => {
        vi.stubEnv("FIREWORKS_NEO_API_KEY", "first-account");
        vi.stubEnv("FIREWORKS_API_KEY_2", "second-account");
        const result = resolveModelConfig(messages, {
            model: "moonshotai/kimi-k3.1-pro-highspeed",
        });
        vi.unstubAllEnvs();

        expect(result.options.model).toBe(
            "accounts/fireworks/routers/kimi-k3p1-pro-ultrafast",
        );
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://api.fireworks.ai/inference/v1",
            authKey: "second-account",
        });
        expect(
            TEXT_SERVICES["moonshotai/kimi-k3.1-pro-highspeed"].fallbacks,
        ).toEqual(["moonshotai/kimi-k3.1-pro-highspeed:vercel"]);

        const fallback = resolveModelConfig(messages, {
            model: "moonshotai/kimi-k3.1-pro-highspeed:vercel",
        });
        expect(fallback.options.model).toBe(
            "moonshotai/kimi-k3.1-pro-highspeed",
        );
        expect(fallback.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://ai-gateway.vercel.sh/v1",
        });
    });

    it("rejects retired Mercury 2.5 Preview", () => {
        expect(() =>
            resolveModelConfig(messages, {
                model: "inception/mercury-2.5-preview",
            }),
        ).toThrow("Model configuration not found");
    });

    it.each([
        "qwen/qwen3-coder-30b-a3b-instruct",
        "qwen3-coder",
        "qwen3-coder-30b-a3b-instruct",
        "qwen-coder",
    ])("routes %s to the pinned OpenRouter coder", (model) => {
        const result = resolveModelConfig(messages, {
            model,
            stop: ["STOP"],
            reasoning_effort: "high",
        });

        expect(result.options.model).toBe("qwen/qwen3-coder-30b-a3b-instruct");
        expect(result.options.modelConfig).toMatchObject({
            provider: "openrouter",
        });
        expect(result.options.modelConfig?.responsesEndpoint).toBeUndefined();
        expect(result.options.provider).toEqual({
            only: ["siliconflow/fp8"],
            ignore: ["cloudflare"],
            allow_fallbacks: false,
        });
        expect(result.messages).toEqual(messages);
    });

    it("retains the exact Bedrock coder as the backup", () => {
        const result = resolveModelConfig(messages, {
            model: "qwen/qwen3-coder-30b-a3b-instruct:aws",
        });
        expect(result.options.model).toBe("qwen.qwen3-coder-30b-a3b-v1:0");
        expect(result.options.modelConfig).toMatchObject({
            provider: "bedrock",
            "aws-region": "us-east-1",
        });
    });

    it("removes unsupported controls without injecting a coder prompt", async () => {
        const definition = findModelByName("qwen-coder");
        const transformed = await definition?.transform?.(messages, {
            model: "qwen-coder",
            stop: ["STOP"],
            reasoning_effort: "high",
            temperature: 0.2,
        });

        expect(transformed?.messages).toEqual(messages);
        expect(transformed?.options.stop).toBeUndefined();
        expect(transformed?.options.reasoning_effort).toBeUndefined();
        expect(transformed?.options.temperature).toBe(0.2);
    });

    it("routes Nemotron 3 Ultra to its Azure deployment", () => {
        const result = resolveModelConfig(messages, {
            model: "nvidia/nemotron-3-ultra",
        });

        expect(result.options.model).toBe("Nemotron-3-Ultra");
        expect(result.options.modelConfig).toMatchObject({
            provider: "azure-openai",
            "azure-resource-name": "myceli-prod-eastus",
            "azure-deployment-id": "Nemotron-3-Ultra",
        });
        const [first, second] =
            TEXT_SERVICES["nvidia/nemotron-3-ultra"].fallbacks;
        expect(second).toBe("nvidia/nemotron-3-ultra:deepinfra");
        expect(
            resolveModelConfig(messages, { model: first }).options.modelConfig,
        ).toMatchObject({
            "custom-host": "https://api.fireworks.ai/inference/v1",
            model: "accounts/fireworks/models/nemotron-3-ultra-nvfp4",
        });
    });

    it("routes Nemotron 3.5 Lightning to its Azure deployment", () => {
        const result = resolveModelConfig(messages, {
            model: "nemotron-3.5-lightning",
        });

        expect(result.options.model).toBe("Nemotron-3.5-Lightning");
        expect(result.options.modelConfig).toMatchObject({
            provider: "azure-openai",
            "azure-resource-name": "myceli-prod-eastus",
            "azure-deployment-id": "Nemotron-3.5-Lightning",
        });
        const [first, second] =
            TEXT_SERVICES["nvidia/nemotron-3.5-lightning"].fallbacks;
        expect(second).toBe("nvidia/nemotron-3.5-lightning:deepinfra");
        expect(
            resolveModelConfig(messages, { model: first }).options.modelConfig,
        ).toMatchObject({
            "custom-host": "https://api.fireworks.ai/inference/v1",
            model: "accounts/fireworks/models/nemotron-lightning-3p5-30b-a3b",
        });
        expect(result.options.provider).toBeUndefined();
    });

    it.each([
        ["inferenceport-ai/lightning-text-v2", "lightning"],
        ["inferenceport-ai/lightning-text-v2.1", "lightning-text-v2.1"],
    ])(
        "routes %s directly to InferencePort without fallback",
        (model, upstream) => {
            const result = resolveModelConfig(messages, { model });

            expect(result.options.model).toBe(upstream);
            expect(result.options.modelConfig).toMatchObject({
                provider: "openai",
                "custom-host": "https://api.inferenceport.ai/v1",
            });
            expect(result.options.provider).toBeUndefined();
        },
    );

    it("routes Muse Ember through Vercel AI Gateway", () => {
        const result = resolveModelConfig(messages, {
            model: "meta/muse-ember",
        });

        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://ai-gateway.vercel.sh/v1",
        });
    });

    it("routes Step Flash directly to Novita", () => {
        const result = resolveModelConfig(messages, {
            model: "stepfun/step-3.7-flash",
        });

        expect(result.options.model).toBe("stepfun/step-3.7-flash");
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            directEndpoint: "https://api.novita.ai/openai/v1/chat/completions",
        });
        expect(result.options.provider).toBeUndefined();
    });

    it("pins the Qwen3.7 Flash OpenRouter fallback away from Alibaba US", () => {
        const result = resolveModelConfig(messages, {
            model: "qwen/qwen3.7-flash:openrouter:alibaba",
        });

        expect(result.options.model).toBe("qwen/qwen3.7-flash");
        expect(result.options.provider).toEqual({
            only: ["Alibaba"],
            ignore: ["alibaba/us-east-1"],
            allow_fallbacks: false,
        });
    });

    it("routes qwen3.7-flash directly to Alibaba", () => {
        const result = resolveModelConfig(messages, {
            model: "qwen/qwen3.7-flash",
        });
        expect(result.options.model).toBe("qwen3.7-flash");
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            directEndpoint:
                "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
        });
        expect(result.options.provider).toBeUndefined();
    });

    it("routes qwen3.8-max directly to Alibaba", () => {
        const result = resolveModelConfig(messages, {
            model: "qwen/qwen3.8-max",
        });
        expect(result.options.model).toBe("qwen3.8-max");
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            directEndpoint:
                "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
        });
        expect(result.options.provider).toBeUndefined();
    });

    it("routes Qwen3.8 Max 0902 directly to Alibaba", () => {
        const result = resolveModelConfig(messages, {
            model: "qwen/qwen3.8-max-0902",
        });

        expect(result.options.model).toBe("qwen3.8-max-0902");
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            directEndpoint:
                "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
            responsesEndpoint:
                "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/responses",
            responsesApiKeyBinding: "DASHSCOPE_API_KEY",
        });
        expect(result.options.provider).toBeUndefined();
    });

    it.each([
        ["required", "required"],
        [
            "function object",
            {
                type: "function",
                function: { name: "get_weather" },
            },
        ],
    ])(
        "disables Qwen3.8 Max 0902 thinking for %s tool choice",
        async (_label, toolChoice) => {
            const definition = findModelByName("qwen/qwen3.8-max-0902");
            const transformed = await definition?.transform?.(messages, {
                model: "qwen/qwen3.8-max-0902",
                reasoning_effort: "high",
                tool_choice: toolChoice,
            });

            expect(transformed?.options.reasoning_effort).toBe("none");
        },
    );

    it("keeps Qwen3.8 Max 0902 reasoning for automatic tool choice", async () => {
        const definition = findModelByName("qwen/qwen3.8-max-0902");
        const transformed = await definition?.transform?.(messages, {
            model: "qwen/qwen3.8-max-0902",
            reasoning_effort: "high",
            tool_choice: "auto",
        });

        expect(transformed?.options.reasoning_effort).toBe("high");
    });

    it("routes the Qwen3.8 A95B alias directly to Alibaba", () => {
        const result = resolveModelConfig(messages, {
            model: "qwen3.8-2.4t-a95b",
        });

        expect(result.options.model).toBe("qwen3.8-2.4t-a95b");
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            directEndpoint:
                "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
        });
        expect(result.options.provider).toBeUndefined();
    });

    it("pins Qwen3.8 27B to Chutes on OpenRouter without fallback", () => {
        expect(
            findModelByName("qwen/qwen3.8-27b:openrouter:reka-fp8"),
        ).toBeNull();
        const result = resolveModelConfig(messages, {
            model: "qwen3.8-27b",
        });

        expect(result.options.model).toBe("qwen/qwen3.8-27b");
        expect(result.options.modelConfig).toMatchObject({
            provider: "openrouter",
            directEndpoint: "https://openrouter.ai/api/v1/chat/completions",
        });
        expect(result.options.provider).toEqual({
            only: ["Chutes"],
            allow_fallbacks: false,
        });
    });

    it("routes qwen3.8-flash directly to Alibaba", () => {
        const result = resolveModelConfig(messages, {
            model: "qwen/qwen3.8-flash",
        });
        expect(result.options.model).toBe("qwen3.8-flash");
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            directEndpoint:
                "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
        });
        expect(result.options.provider).toBeUndefined();
    });

    it.each([
        ["required", "required"],
        [
            "function object",
            {
                type: "function",
                function: { name: "get_weather" },
            },
        ],
    ])(
        "disables Qwen3.8 Flash thinking for %s tool choice",
        async (_label, toolChoice) => {
            for (const name of [
                "qwen/qwen3.8-flash",
                "qwen/qwen3.8-flash:openrouter:alibaba",
            ]) {
                const definition = findModelByName(name);
                const transformed = await definition?.transform?.(messages, {
                    model: name,
                    reasoning_effort: "high",
                    tool_choice: toolChoice,
                });

                expect(transformed?.options.reasoning_effort).toBe("none");
            }
        },
    );

    it("keeps Qwen3.8 Flash reasoning for automatic tool choice", async () => {
        const definition = findModelByName("qwen/qwen3.8-flash");
        const transformed = await definition?.transform?.(messages, {
            model: "qwen/qwen3.8-flash",
            reasoning_effort: "high",
            tool_choice: "auto",
        });

        expect(transformed?.options.reasoning_effort).toBe("high");
    });

    it("routes Kimi K3 to Baseten on Azure without filtering optional controls", () => {
        const result = resolveModelConfig(messages, {
            model: "moonshotai/kimi-k3",
            presence_penalty: 0.1,
            logprobs: true,
        });

        expect(result.options).toMatchObject({
            presence_penalty: 0.1,
            logprobs: true,
        });
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            directEndpoint:
                "https://polandcentral.api.cognitive.microsoft.com/openai/deployments/b10-kimi-k3-pilot/chat/completions?api-version=2024-12-01-preview",
            directAuthHeader: "api-key",
            requiresBase64ImageUrls: true,
        });
        expect(result.options.provider).toBeUndefined();
        const fallback = resolveModelConfig(messages, {
            model: "moonshotai/kimi-k3:azure:fireworks",
        });
        expect(fallback.options.modelConfig).toMatchObject({
            provider: "azure-openai",
            "azure-resource-name": "myceli-prod-eastus",
            "azure-deployment-id": "FW-Kimi-K3",
        });
    });

    it("routes Nemotron 3.5 Super VL directly to DeepInfra with a Together fallback", () => {
        const primary = resolveModelConfig(messages, {
            model: "nvidia/nemotron-3.5-super-vl",
        });
        const fallback = resolveModelConfig(messages, {
            model: "nvidia/nemotron-3.5-super-vl:openrouter:together",
        });

        expect(primary.options.model).toBe(
            "nvidia/NVIDIA-Nemotron-3.5-Super-VL",
        );
        expect(primary.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://api.deepinfra.com/v1/openai",
        });
        expect(primary.options.provider).toBeUndefined();
        expect(fallback.options.provider).toEqual({
            only: ["together"],
            allow_fallbacks: false,
        });
    });

    it("routes MiniMax M3.1 Flash directly to Fireworks Standard", () => {
        const result = resolveModelConfig(messages, {
            model: "minimax/minimax-m3.1-flash",
            service_tier: "priority",
        });

        expect(result.options.model).toBe(
            "accounts/fireworks/models/minimax-m3p1-flash",
        );
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://api.fireworks.ai/inference/v1",
        });
        expect(result.options.service_tier).toBe("default");
        expect(result.options.provider).toBeUndefined();
    });

    it("routes DeepSeek V4.1 Flash 1214 to Fireworks with a Cloudflare-pinned OpenRouter fallback", () => {
        const primary = resolveModelConfig(messages, {
            model: "deepseek/deepseek-v4.1-flash-1214",
        });
        const fallback = resolveModelConfig(messages, {
            model: "deepseek/deepseek-v4.1-flash-1214:openrouter",
        });

        expect(primary.options.model).toBe(
            "accounts/fireworks/models/deepseek-v4p1-flash-1214",
        );
        expect(primary.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://api.fireworks.ai/inference/v1",
        });
        expect(primary.options.provider).toBeUndefined();
        expect(fallback.options.model).toBe(
            "deepseek/deepseek-v4.1-flash-1214",
        );
        expect(fallback.options.modelConfig).toMatchObject({
            provider: "openrouter",
            directEndpoint: "https://openrouter.ai/api/v1/chat/completions",
        });
        expect(fallback.options.provider).toEqual({
            only: ["cloudflare"],
            allow_fallbacks: false,
        });
    });

    it("routes DeepSeek V4.1 Flash 1017 to its Azure deployment with a Fireworks fallback", () => {
        const primary = resolveModelConfig(messages, {
            model: "deepseek/deepseek-v4.1-flash-1017",
        });
        const fallback = resolveModelConfig(messages, {
            model: "deepseek/deepseek-v4.1-flash-1017:fireworks",
        });

        expect(primary.options.modelConfig).toMatchObject({
            provider: "azure-openai",
            "azure-resource-name": "myceli-prod-swedencentral",
            "azure-deployment-id": "DeepSeek-V4.1-Flash-1017",
        });
        expect(fallback.options.model).toBe(
            "accounts/fireworks/models/deepseek-v4p1-flash-1017",
        );
        expect(fallback.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://api.fireworks.ai/inference/v1",
        });
    });

    it("routes Muse Spark Open directly to Fireworks with a BaseTen fallback on Vercel", () => {
        const primary = resolveModelConfig(messages, {
            model: "meta/muse-spark-open",
        });
        const fallback = resolveModelConfig(messages, {
            model: "meta/muse-spark-open:vercel:baseten",
        });

        expect(primary.options.model).toBe(
            "accounts/fireworks/models/muse-spark-open",
        );
        expect(primary.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://api.fireworks.ai/inference/v1",
        });
        expect(primary.options.provider).toBeUndefined();
        expect(fallback.options.model).toBe("meta/muse-spark-open");
        expect(fallback.options.providerOptions).toEqual({
            gateway: { only: ["baseten"] },
        });
    });

    it("routes Muse Glimmer directly to DeepInfra", () => {
        const result = resolveModelConfig(messages, { model: "muse-glimmer" });

        expect(result.options.model).toBe("meta-models/Muse-Glimmer-30B");
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://api.deepinfra.com/v1/openai",
        });
        expect(result.options.provider).toBeUndefined();
    });

    it("routes Muse Spark 1.2 directly through Vercel without fallback", () => {
        const result = resolveModelConfig(messages, {
            model: "muse-spark-1.2",
        });

        expect(result.options.model).toBe("meta/muse-spark-1.2");
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://ai-gateway.vercel.sh/v1",
        });
        expect(result.options.provider).toBeUndefined();
    });

    it("routes Muse Spark 1.3 directly through Vercel without fallback", () => {
        const result = resolveModelConfig(messages, {
            model: "meta/muse-spark-1.3",
        });

        expect(result.options.model).toBe("meta/muse-spark-1.3");
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://ai-gateway.vercel.sh/v1",
        });
        expect(result.options.provider).toBeUndefined();
    });

    it("pins the Muse Wonder fallback to Meta on OpenRouter", () => {
        const result = resolveModelConfig(messages, {
            model: "meta/muse-wonder-1.0:openrouter:meta",
        });

        expect(result.options.model).toBe("meta/muse-wonder");
        expect(result.options.provider).toEqual({
            only: ["meta"],
            allow_fallbacks: false,
        });
    });

    it("routes Grok 4.6 directly to its Azure deployment", () => {
        const result = resolveModelConfig(messages, { model: "grok-4.6" });

        expect(result.options.model).toBe("grok-4.6");
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            directEndpoint:
                "https://myceli-prod-eastus.cognitiveservices.azure.com/openai/deployments/grok-4.6/chat/completions?api-version=2024-12-01-preview",
            directAuthHeader: "api-key",
            model: "grok-4.6",
        });
        expect(result.options.provider).toBeUndefined();
    });

    it("routes GLM-5.3 to Baseten on Azure Sweden", () => {
        const result = resolveModelConfig(messages, { model: "glm-5.3" });

        expect(result.options.modelConfig).toMatchObject({
            provider: "azure-openai",
            "azure-resource-name": "myceli-prod-swedencentral",
            "azure-deployment-id": "b10-glm-5.3-pilot",
        });
        expect(result.options.provider).toBeUndefined();
        expect(result.options.max_tokens).toBe(64000);
    });

    it("routes GLM-5.3 Flash to Baseten on Azure Poland", () => {
        const result = resolveModelConfig(messages, {
            model: "z-ai/glm-5.3-flash",
        });

        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            directEndpoint:
                "https://polandcentral.api.cognitive.microsoft.com/openai/deployments/b10-glm-5.3-flash-pilot/chat/completions?api-version=2024-12-01-preview",
            requiresBase64ImageUrls: true,
        });
        expect(result.options.provider).toBeUndefined();
        expect(result.options.max_tokens).toBe(64000);
    });

    it.each([
        ["qwen-coder-large", "qwen/qwen3-coder-next", "parasail/bf16"],
        [
            "mistral-small-3.2",
            "mistralai/mistral-small-3.2-24b-instruct",
            "deepinfra/fp8",
        ],
        ["gemma", "google/gemma-4-26b-a4b-it", "chutes/fp4"],
        [
            "google/gemma-4-31b-it:openrouter:primeintellect-fp8",
            "google/gemma-4-31b-it",
            "primeintellect/fp8",
        ],
        ["minimax-m2.7", "minimax/minimax-m2.7", "groq"],
    ])(
        "pins %s to %s through %s without fallback",
        (model, route, provider) => {
            const result = resolveModelConfig(messages, { model });

            expect(result.options.model).toBe(route);
            expect(result.options.provider).toEqual({
                only: [provider],
                allow_fallbacks: false,
            });
        },
    );

    it.each([
        "google/gemma-4-31b-it",
        "google/gemma-4-31b-it:turbo",
        "gemma-4-31b",
    ])("routes %s directly to DeepInfra's Gemma 4 31B turbo host", (model) => {
        expect(resolveModelName(model)).toBe("google/gemma-4-31b-it");
        const result = resolveModelConfig(messages, { model });

        expect(result.options.model).toBe("google/gemma-4-31B-it-turbo");
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://api.deepinfra.com/v1/openai",
        });
        expect(result.options.provider).toBeUndefined();
    });

    it.each([
        [{ reasoning: { effort: "high" } }, "high"],
        [{ reasoning: { enabled: true } }, "medium"],
        [{ reasoning: { enabled: true, effort: "low" } }, "low"],
        [{ reasoning: { enabled: true }, reasoning_effort: "high" }, "high"],
        [{ reasoning: { enabled: false } }, "none"],
        [{}, undefined],
    ])(
        "sends Gemma 4 31B's %j to DeepInfra as effort %s",
        async (options, effort) => {
            const result = await findModelByName(
                "google/gemma-4-31b-it",
            )?.transform?.(messages, options);

            expect(result?.options.reasoning_effort).toBe(effort);
        },
    );

    it("does not resolve the removed MiniMax M2.7 gateway fallback", () => {
        expect(
            findModelByName("minimax/minimax-m2.7:openrouter:minimax"),
        ).toBeNull();
    });

    it("routes Qwen Vision directly to DeepInfra with an exact gateway backup", () => {
        const primary = resolveModelConfig(messages, { model: "qwen-vision" });
        expect(primary.options.model).toBe("Qwen/Qwen3-VL-30B-A3B-Instruct");
        expect(primary.options.modelConfig?.directEndpoint).toBe(
            "https://api.deepinfra.com/v1/openai/chat/completions",
        );
        expect(primary.options.provider).toBeUndefined();
        const fallback = resolveModelConfig(messages, {
            model: "qwen/qwen3-vl-30b-a3b-instruct:openrouter:deepinfra",
        });
        expect(fallback.options.model).toBe("qwen/qwen3-vl-30b-a3b-instruct");
        expect(fallback.options.provider).toEqual({
            only: ["deepinfra/fp8"],
            ignore: ["deepinfra/fp8/priority", "cloudflare"],
            allow_fallbacks: false,
        });
    });

    it("pins Mistral Small 4's backup to its quoted standard ZDR endpoint", () => {
        const result = resolveModelConfig(messages, {
            model: "mistralai/mistral-small-4:openrouter",
        });
        expect(result.options.model).toBe("mistralai/mistral-small-2603");
        expect(result.options.max_tokens).toBe(64000);
        expect(result.options.provider).toEqual({
            only: ["mistral/zdr"],
            ignore: ["mistral/eu", "mistral/us", "cloudflare"],
            allow_fallbacks: false,
        });
    });

    it("routes Mistral Small 4 to Mistral's direct API", () => {
        const result = resolveModelConfig(messages, { model: "mistral" });

        expect(result.options.model).toBe("mistral-small-2603");
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://api.mistral.ai/v1",
        });
        expect(result.options.provider).toBeUndefined();
    });

    it.each([
        "deepseek/deepseek-v4-flash",
        "deepseek/deepseek-v4.1-flash",
        "deepseek",
    ])(
        "routes retired DeepSeek Flash name %s to the 1017 deployment with reasoning on",
        (model) => {
            const result = resolveModelConfig(messages, { model });

            expect(result.options.modelConfig).toMatchObject({
                provider: "azure-openai",
                "azure-deployment-id": "DeepSeek-V4.1-Flash-1017",
            });
            expect(result.options.reasoning_effort).toBe("high");
            expect(
                resolveModelConfig(messages, {
                    model,
                    reasoning_effort: "none",
                }).options.reasoning_effort,
            ).toBe("none");
        },
    );

    it("routes DeepSeek Vision to the exact DeepInfra vision checkpoint", () => {
        const result = resolveModelConfig(messages, {
            model: "deepseek/deepseek-v4-flash-vision-exp",
        });

        expect(result.options.model).toBe(
            "deepseek-ai/DeepSeek-V4-Flash-Vision-Exp",
        );
        expect(result.options.modelConfig).toMatchObject({
            provider: "openai",
            "custom-host": "https://api.deepinfra.com/v1/openai",
        });
        expect(result.options.provider).toBeUndefined();
    });

    it("routes DeepSeek Pro to the exact 0813 checkpoint on DeepInfra, then Alibaba on Vercel", () => {
        const primary = resolveModelConfig(messages, { model: "deepseek-pro" });
        expect(primary.options.model).toBe("deepseek-ai/DeepSeek-V4-Pro-0813");
        expect(primary.options.modelConfig).toMatchObject({
            "custom-host": "https://api.deepinfra.com/v1/openai",
        });

        const fallback = resolveModelConfig(messages, {
            model: "deepseek/deepseek-v4-pro:vercel:alibaba",
        });
        expect(fallback.options.model).toBe("deepseek/deepseek-v4-pro-0813");
        expect(fallback.options.providerOptions).toEqual({
            gateway: { only: ["alibaba"] },
        });
        // Only the direct endpoint receives the provider pin.
        expect(fallback.options.modelConfig?.directEndpoint).toBe(
            "https://ai-gateway.vercel.sh/v1/chat/completions",
        );
        for (const { options } of [primary, fallback]) {
            expect(options.modelConfig?.responsesEndpoint).toBeUndefined();
        }
    });

    it("routes Command A+ to Cohere on OpenRouter without fallback", () => {
        const result = resolveModelConfig(messages, {
            model: "command-a-plus-05-2026",
        });

        expect(result.options.model).toBe("cohere/command-a-plus");
        expect(result.options.modelConfig).toMatchObject({
            provider: "openrouter",
            directEndpoint: "https://openrouter.ai/api/v1/chat/completions",
        });
        expect(result.options.provider).toEqual({
            only: ["Cohere"],
            allow_fallbacks: false,
        });
    });

    it.each([
        "perplexity-high",
        "sonar-deep",
        "perplexity/sonar-pro",
        "sonar-reasoning-pro",
    ])(
        "resolves %s to Sonar with search options on its web_search tool",
        async (modelName) => {
            const model = findModelByName(modelName);
            expect(model?.name).toBe("perplexity/sonar");

            const transformed = await model?.transform?.(messages, {
                model: modelName,
                web_search_options: { search_context_size: "high" },
                search_recency_filter: "day",
                presence_penalty: 1,
            });
            if (!transformed) throw new Error("Sonar transform missing");
            const result = resolveModelConfig(
                transformed.messages,
                transformed.options,
            );
            expect(result.options.model).toBe("perplexity/sonar");
            expect(result.options).not.toHaveProperty("presence_penalty");
            expect(result.options).not.toHaveProperty("web_search_options");
            expect(result.options.modelConfig).toMatchObject({
                responsesEndpoint: "https://api.perplexity.ai/v1/agent",
                responsesDefaults: {
                    tools: [
                        {
                            type: "web_search",
                            search_context_size: "high",
                            filters: { search_recency_filter: "day" },
                        },
                    ],
                },
            });
        },
    );

    it.each([
        ["grok", undefined, "grok-4-20-non-reasoning"],
        ["grok-4-20-reasoning", undefined, "grok-4-20-non-reasoning"],
        ["grok", "high", "grok-4-20-reasoning"],
        ["grok-4-20-reasoning", "none", "grok-4-20-non-reasoning"],
    ] as const)(
        "routes %s with reasoning_effort=%s to %s",
        async (model, reasoningEffort, deployment) => {
            const definition = findModelByName(model);
            const transformed = await definition?.transform?.(messages, {
                model,
                reasoning_effort: reasoningEffort,
            });
            if (!transformed) throw new Error("Grok transform missing");

            const result = resolveModelConfig(messages, transformed.options);
            expect(result.options.model).toBe(deployment);
            if (deployment === "grok-4-20-non-reasoning") {
                expect(result.options.reasoning_effort).toBeUndefined();
            }
        },
    );

    it("marks missing model configs as 404 errors", () => {
        expect(() =>
            resolveModelConfig(messages, { model: "not-a-real-model" }),
        ).toThrow(
            expect.objectContaining({
                name: "ModelResolutionError",
                status: 404,
            }),
        );
    });
});

it("excludes Grok 4.3 backup priority endpoints from the quoted price", () => {
    expect(
        resolveModelConfig(messages, {
            model: "x-ai/grok-4.3:openrouter:xai-zdr",
        }).options.provider,
    ).toEqual({
        only: ["xai/zdr"],
        ignore: ["xai/zdr/priority", "cloudflare"],
        allow_fallbacks: false,
    });
});

it("pins Luna Decisions backup to the quoted OpenAI endpoint", () => {
    const { options } = resolveModelConfig(messages, {
        model: "openai/gpt-6-luna-decisions:openrouter",
    });
    expect(options.provider).toEqual({
        only: ["openai"],
        ignore: ["cloudflare"],
        allow_fallbacks: false,
    });
});
