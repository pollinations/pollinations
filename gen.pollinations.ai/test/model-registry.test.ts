import {
    createExecutionContext,
    createScheduledController,
    env,
    SELF,
    waitOnExecutionContext,
} from "cloudflare:test";
import { exports } from "cloudflare:workers";
import type { Fetcher as ScheduledFetcher } from "@cloudflare/workers-types/experimental";
import {
    communityModelId,
    PROMPT_AGENT_BASE_URL_PLACEHOLDER,
} from "@shared/community-endpoints.ts";
import { communityEndpoint } from "@shared/db/better-auth.ts";
import {
    calculateUsageBilling,
    getModels,
    getRegistryModelDefinition,
    isFreeModel,
} from "@shared/registry/registry.ts";
import { DEFAULT_TEXT_MODEL } from "@shared/registry/text.ts";
import { priceToEventParams } from "@shared/schemas/generation-event.ts";
import {
    createTestApiKey,
    createTestUser,
} from "@shared/test/fixtures/index.ts";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    COMMUNITY_CATALOG_CACHE_KEY,
    type CommunityModelEnv,
    getCommunityModelSnapshot,
} from "../src/community-models.ts";
import worker from "../src/index.ts";
import { getGenerationModelRegistry } from "../src/model-registry.ts";
import {
    availableModels,
    supportsDirectResponses,
} from "../src/text/availableModels.ts";
import { resetGenerationModelRegistryCache } from "./helpers/catalog-cache.ts";

// Routes retired after their upstream stopped serving them (#21180).
const RETIRED_ROUTES = [
    "meituan/longcat-2.0",
    "poolside/laguna-s-2.1",
    "stepfun/step-3.5-flash",
    "xiaomi/mimo-v2.5",
] as const;

afterEach(async () => {
    vi.restoreAllMocks();
    await resetGenerationModelRegistryCache(env);
});

// A D1 binding that fails the way schema skew fails: the statement prepares,
// then errors on execution. This is what gen sees in the window between a
// migration landing and the Worker that understands it going live.
function skewedDbBinding(): CloudflareBindings["DB"] {
    // Throws synchronously rather than returning a rejected promise: drizzle
    // probes several statement methods, and the ones it discards would leave
    // unhandled rejections behind.
    const fail = () => {
        throw new Error("D1_ERROR: no such column: agent.config");
    };
    const statement = {
        bind: () => statement,
        all: fail,
        run: fail,
        first: fail,
        raw: fail,
    };
    return {
        prepare: () => statement,
        batch: fail,
        dump: fail,
        exec: fail,
        withSession: () => {
            throw new Error("unused");
        },
    } as unknown as CloudflareBindings["DB"];
}

async function insertCatalogAgent(description?: string) {
    const id = crypto.randomUUID();
    const owner = await createTestUser({ githubUsername: "catalog-owner" });
    await drizzle(env.DB)
        .insert(communityEndpoint)
        .values({
            id,
            ownerUserId: owner,
            name: "test-agent",
            title: "Test agent",
            description,
            visibility: "public",
            type: "prompt_agent",
            baseUrl: PROMPT_AGENT_BASE_URL_PLACEHOLDER,
            upstreamModel: id,
            payload: JSON.stringify({
                systemPrompt: "Test",
                baseModel: DEFAULT_TEXT_MODEL,
                mcpServers: [],
            }),
        });
    return { owner, model: communityModelId("catalog-owner", "test-agent") };
}

describe("dead OpenRouter route retirement", () => {
    const modelsLink =
        "See https://gen.pollinations.ai/v1/models for current models.";
    it.each([
        ["meituan/longcat-2.0", modelsLink],
        ["longcat", modelsLink],
        ["poolside/laguna-s-2.1", modelsLink],
        ["laguna", modelsLink],
        ["stepfun/step-3.5-flash", 'Use "stepfun/step-3.7-flash" instead.'],
        ["step-3.5-flash", 'Use "stepfun/step-3.7-flash" instead.'],
        ["xiaomi/mimo-v2.5", 'Use "xiaomi/mimo-v2.6-flash" instead.'],
        ["mimo", 'Use "xiaomi/mimo-v2.6-flash" instead.'],
    ])("returns retirement guidance for %s", async (model, hint) => {
        const { key } = await createTestApiKey({
            user: { tierBalance: 0, packBalance: 0 },
        });
        const headers = {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
        };
        const chat = await SELF.fetch(
            "https://gen.pollinations.ai/v1/chat/completions",
            {
                method: "POST",
                headers,
                body: JSON.stringify({
                    model,
                    messages: [{ role: "user", content: "Hello" }],
                }),
            },
        );
        const metadata = await SELF.fetch(
            `https://gen.pollinations.ai/v1/models/${model}`,
            { headers },
        );
        expect(chat.status).toBe(400);
        expect(metadata.status).toBe(404);
        const error = {
            error: { message: `Model "${model}" has been retired. ${hint}` },
        };
        await expect(chat.json()).resolves.toMatchObject(error);
        await expect(metadata.json()).resolves.toMatchObject(error);
    });
});

describe("Qwen3 VL 235B Thinking retirement", () => {
    it.each([
        "qwen/qwen3-vl-235b-a22b-thinking",
        "qwen3-vl-pro",
        "qwen3-vl-235b",
        "qwen3-vl-235b-a22b-thinking",
        "qwen-vl-pro",
        "qwen-vision-pro",
    ])("returns migration guidance for %s", async (model) => {
        const { key } = await createTestApiKey({
            user: { tierBalance: 0, packBalance: 0 },
        });
        const headers = {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
        };
        const chat = await SELF.fetch(
            "https://gen.pollinations.ai/v1/chat/completions",
            {
                method: "POST",
                headers,
                body: JSON.stringify({
                    model,
                    messages: [{ role: "user", content: "Hello" }],
                }),
            },
        );
        const metadata = await SELF.fetch(
            `https://gen.pollinations.ai/v1/models/${model}`,
            { headers },
        );
        expect(chat.status).toBe(400);
        expect(metadata.status).toBe(404);
        const error = {
            error: {
                message: `Model "${model}" has been retired. Use "qwen/qwen3.7-plus" instead.`,
            },
        };
        await expect(chat.json()).resolves.toMatchObject(error);
        await expect(metadata.json()).resolves.toMatchObject(error);
    });

    it("returns the retirement error on the other text surfaces", async () => {
        const { key } = await createTestApiKey({
            user: { tierBalance: 0, packBalance: 0 },
        });
        const model = "qwen-vision-pro";
        const messages = [{ role: "user", content: "Hello" }];
        const headers = {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
        };
        const requests: [string, RequestInit][] = [
            [`/text/Hello?model=${model}`, { headers }],
            [
                "/text",
                {
                    method: "POST",
                    headers,
                    body: JSON.stringify({ model, messages }),
                },
            ],
            [
                "/v1/responses",
                {
                    method: "POST",
                    headers,
                    body: JSON.stringify({ model, input: "Hello" }),
                },
            ],
            [
                "/v1/messages",
                {
                    method: "POST",
                    headers,
                    body: JSON.stringify({ model, messages, max_tokens: 32 }),
                },
            ],
        ];
        for (const [path, init] of requests) {
            const response = await SELF.fetch(
                `https://gen.pollinations.ai${path}`,
                init,
            );
            expect(response.status, path).toBe(400);
            await expect(response.json(), path).resolves.toMatchObject({
                error: {
                    message: `Model "${model}" has been retired. Use "qwen/qwen3.7-plus" instead.`,
                },
            });
        }
    });
});

describe("getGenerationModelRegistry", () => {
    it("requires paid credit outside Azure and Fireworks except the approved exceptions", () => {
        const exceptions = new Set([
            "sandflow/dust-v1-9b",
            "sandflow/sand3d-instant-v1",
            "tongyi-mai/z-image-turbo",
            "openmoss/moss-image",
            "black-forest-labs/flux.1-schnell",
            "black-forest-labs/flux.2-klein-4b",
            "respan/span-01-lite",
            "openai/whisper-large-v3",
            "lykon/dreamshaper-8-lcm",
            "zyphra/zonos3-mini",
        ]);
        const questModels = [];
        for (const id of getModels()) {
            const definition = getRegistryModelDefinition(id);
            // Internal backups have their own access requirements.
            if (definition.fallbackOnly) continue;
            if (["azure", "fireworks"].includes(definition.provider)) continue;
            expect(definition.paidOnly, id).toBe(!exceptions.has(id));
            if (!definition.paidOnly) questModels.push(id);
        }
        expect(new Set(questModels)).toEqual(exceptions);
    });

    it("keeps retired routes out of the advertised catalogs", async () => {
        const [openaiResponse, catalogResponse] = await Promise.all([
            SELF.fetch("https://gen.pollinations.ai/v1/models?source=official"),
            SELF.fetch("https://gen.pollinations.ai/models?source=official"),
        ]);
        expect(openaiResponse.status).toBe(200);
        expect(catalogResponse.status).toBe(200);

        const openaiBody = (await openaiResponse.json()) as {
            data?: { id: string }[];
        };
        const catalog = (await catalogResponse.json()) as { name: string }[];
        const openaiIds = new Set((openaiBody.data ?? []).map(({ id }) => id));
        const catalogNames = new Set(catalog.map(({ name }) => name));

        // A visible route must be present in both catalogs, otherwise the
        // absence checks below pass vacuously.
        const registry = await getGenerationModelRegistry(env);
        const visibleId = registry.visibleEntries()[0]?.id ?? "";
        expect(visibleId).not.toBe("");
        expect(openaiIds.has(visibleId), `${visibleId} should be listed`).toBe(
            true,
        );
        expect(
            catalogNames.has(visibleId),
            `${visibleId} should be listed`,
        ).toBe(true);

        for (const id of [
            ...RETIRED_ROUTES,
            "qwen/qwen3-vl-235b-a22b-thinking",
        ]) {
            expect(openaiIds.has(id), `${id} should not be in /v1/models`).toBe(
                false,
            );
            expect(catalogNames.has(id), `${id} should not be in /models`).toBe(
                false,
            );
        }
    });

    it("declares unique Chat controls for every configured route", async () => {
        const registry = await getGenerationModelRegistry(env);
        for (const model of availableModels) {
            const info = registry.resolve(model.name)?.info;
            const parameters = info?.supported_parameters ?? [];
            expect(parameters.length, model.name).toBeGreaterThan(0);
            expect(new Set(parameters).size, model.name).toBe(
                parameters.length,
            );
            for (const internal of [
                "model",
                "messages",
                "stream_options",
                "thinking",
                "thinking_budget",
                "safe",
                "provider",
            ]) {
                expect(parameters, model.name).not.toContain(internal);
            }
        }
    });

    it("keeps provider-specific controls separate instead of inheriting unsupported ones", async () => {
        const registry = await getGenerationModelRegistry(env);
        for (const [id, parameter, supported] of [
            ["openai/gpt-5.4", "temperature", false],
            ["openai/gpt-5.4", "parallel_tool_calls", true],
            ["openai/gpt-5.4-mini", "parallel_tool_calls", false],
            ["openai/gpt-6-astra", "verbosity", false],
            ["openai/gpt-oss-20b", "top_p", true],
            ["meta/llama-3.3-70b-instruct", "tools", true],
            ["meta/llama-4-maverick", "tool_choice", true],
            ["mistralai/mistral-large-3", "tools", true],
            ["openai/gpt-audio-mini", "stream", true],
            ["openai/gpt-audio-1.5", "max_completion_tokens", true],
            ["x-ai/grok-4.3", "max_tokens", true],
            ["x-ai/grok-4.7", "logprobs", false],
            ["x-ai/grok-4.7", "top_logprobs", false],
            ["anthropic/claude-sonnet-4.6", "response_format", true],
            ["anthropic/claude-sonnet-5", "temperature", false],
            ["anthropic/claude-sonnet-5", "response_format", false],
            ["anthropic/claude-fable-5.1", "tool_choice", false],
            ["google/gemini-2.5-flash-lite:search", "tools", false],
            ["google/gemini-2.5-flash-lite:search", "reasoning_effort", true],
            ["google/gemini-3.7-flash", "temperature", false],
            ["google/gemini-3.7-flash", "stop", true],
            ["google/gemini-3.7-flash:openrouter:vertex-global", "stop", true],
            ["nvidia/nemotron-3.5-lightning", "top_k", true],
            ["nvidia/nemotron-3.5-lightning", "logprobs", true],
            ["nvidia/nemotron-3.5-lightning:deepinfra", "logprobs", false],
            ["nvidia/nemotron-3-ultra", "top_k", true],
            ["nvidia/nemotron-3-ultra", "logprobs", true],
            ["nvidia/nemotron-3-ultra:deepinfra", "logprobs", false],
            ["meta/muse-spark-open", "tools", true],
            ["meta/muse-spark-open", "reasoning_effort", true],
            ["meta/muse-spark-open", "response_format", false],
            ["meta/muse-spark-open", "seed", false],
            ["nvidia/nemotron-3.5-super-vl", "tools", true],
            ["nvidia/nemotron-3.5-super-vl", "top_k", true],
            ["nvidia/nemotron-3.5-super-vl", "seed", false],
            ["nvidia/nemotron-3.5-super-vl", "logprobs", false],
            ["qwen/qwen3-coder-30b-a3b-instruct", "top_k", false],
            ["perplexity/sonar", "search_domain_filter", true],
            // Fireworks and the Azure-hosted Fireworks routes serve one choice
            // per request and answer n>1 with "n must be 1 on serverless".
            ["z-ai/glm-5.3", "n", false],
            ["minimax/minimax-m3", "n", false],
            ["nvidia/nemotron-3.5-lightning", "n", false],
            // DeepInfra does honor n.
            ["openai/gpt-oss-20b", "n", true],
            // Not verified since gpt-oss-20b moved from OVH to DeepInfra.
            ["openai/gpt-oss-20b", "stop", false],
            ["openai/gpt-oss-20b", "parallel_tool_calls", false],
            ["openai/gpt-oss-20b", "temperature", true],
            // DeepInfra returns no logprobs for gpt-oss-20b.
            ["openai/gpt-oss-20b", "logprobs", false],
            ["openai/gpt-oss-20b", "top_logprobs", false],
            // OVH answers top_logprobs above 1 with a 400.
            ["qwen/qwen3guard-gen-8b", "logprobs", true],
            ["qwen/qwen3guard-gen-8b", "top_logprobs", false],
            // Azure's Fireworks and Baseten deployments reject prediction;
            // MiniMax M3.1 Flash on Fireworks honors it.
            ["nvidia/nemotron-3-ultra", "prediction", false],
            ["nvidia/nemotron-3.5-lightning", "prediction", false],
            ["z-ai/glm-5.3-flash", "prediction", false],
            ["z-ai/glm-5.3", "prediction", false],
            // Azure Baseten GLM-5.3-Flash returns no logprobs.
            ["z-ai/glm-5.3-flash", "logprobs", false],
            ["minimax/minimax-m3.1-flash", "prediction", true],
            // Bedrock rejects any Ergo temperature other than 1.
            ["amazon/ergo-1.0", "temperature", false],
            ["amazon/ergo-1.0", "reasoning_effort", true],
            ["moonshotai/kimi-k3", "temperature", true],
        ] as const) {
            const parameters = registry.resolve(id)?.info.supported_parameters;
            expect(parameters?.includes(parameter), `${id}: ${parameter}`).toBe(
                supported,
            );
        }
    });

    it("adapts Responses to Chat for the Azure Llama deployments", async () => {
        // Azure's Responses API ignores their instructions and answers in
        // Llama's tool format, so Responses must go through Chat.
        for (const id of [
            "meta/llama-3.3-70b-instruct",
            "meta/llama-4-maverick",
        ]) {
            expect(supportsDirectResponses(id), id).toBe(false);
        }
    });

    it("routes GLM-5.4 through Vercel with an OpenRouter fallback", async () => {
        const registry = await getGenerationModelRegistry(env);
        const model = registry.resolve("z-ai/glm-5.4");
        expect(model?.definition.provider).toBe("vercel");
        expect(model?.definition.paidOnly).toBe(true);
        expect(model?.definition.fallbacks).toEqual([
            "z-ai/glm-5.4:openrouter:primeintellect",
        ]);
        expect(
            registry.resolve("z-ai/glm-5.4:openrouter:primeintellect")
                ?.definition.provider,
        ).toBe("openrouter");
    });

    it("keeps GLM-5.4 wallet pricing at the listed rate for both provider receipts", async () => {
        const registry = await getGenerationModelRegistry(env);
        const model = "z-ai/glm-5.4";
        const primary = registry.resolve(model)!.definition;
        const fallback = registry.resolve(
            "z-ai/glm-5.4:openrouter:primeintellect",
        )!.definition;
        const usage = { promptCachedTokens: 1_000 };
        const primaryBilling = calculateUsageBilling({
            model,
            usage,
            servedBy: primary,
            output: {
                streamEvents: [
                    {
                        type: "response.completed",
                        response: {
                            provider_metadata: { gateway: { cost: "0.00018" } },
                        },
                    },
                ],
            },
        });
        const fallbackBilling = calculateUsageBilling({
            model,
            usage,
            servedBy: fallback,
            quotedBy: primary,
            output: { usage: { cost: 0.00022 } },
        });
        expect(primaryBilling.cost.totalCost).toBeCloseTo(0.00018, 12);
        expect(fallbackBilling.cost.totalCost).toBeCloseTo(0.0002321, 12);
        expect(primaryBilling.price.totalPrice).toBeCloseTo(0.00018, 12);
        expect(fallbackBilling.price.totalPrice).toBeCloseTo(0.00018, 12);
    });

    it("keeps the coder's catalog aligned with its serving route", async () => {
        const registry = await getGenerationModelRegistry(env);
        const model = registry.resolve("qwen-coder");

        expect(model?.id).toBe("qwen/qwen3-coder-30b-a3b-instruct");
        expect(model?.definition.provider).toBe("openrouter");
        expect(model?.definition.paidOnly).toBe(true);
        expect(model?.definition.fallbacks).toEqual([
            "qwen/qwen3-coder-30b-a3b-instruct:aws",
        ]);
        // Responses runs through its Chat route; there is no native target.
        expect(model?.supportedEndpoints).toContain("/v1/responses");
        expect(supportsDirectResponses(model?.id ?? "")).toBe(false);
        for (const parameter of ["seed", "logprobs", "stop"]) {
            expect(model?.info.supported_parameters).not.toContain(parameter);
        }
    });

    it("lists Guardrails only for moderation alongside Qwen", async () => {
        const registry = await getGenerationModelRegistry(env);
        const guardrails = registry.resolve("guardrails");
        expect(guardrails?.visible).toBe(true);
        expect(guardrails?.info.supported_endpoints).toEqual([
            "/v1/moderations",
        ]);
        expect(guardrails?.info.pricing_adjustments).toMatchObject([
            { name: "safety.content.v1", price: "0.00015" },
        ]);
        expect(
            registry.resolve("qwen-safety")?.info.supported_endpoints,
        ).toContain("/v1/moderations");
        // Safety models are billed, cached and tracked as text.
        for (const entry of [guardrails, registry.resolve("qwen-safety")]) {
            expect(entry?.info.category).toBe("safety");
            expect(entry?.eventType).toBe("generate.text");
        }
    });

    it("advertises Responses on every text model that serves Chat", async () => {
        const registry = await getGenerationModelRegistry(env);
        const text = registry
            .visibleEntries()
            .filter((entry) => entry.eventType === "generate.text");
        const chat = text.filter((entry) =>
            entry.supportedEndpoints.includes("/v1/chat/completions"),
        );

        expect(chat.length).toBeGreaterThan(0);
        for (const entry of chat) {
            expect(entry.info.supported_endpoints).toContain("/v1/responses");
            expect(entry.info.supported_endpoints).toContain("/v1/messages");
        }
        expect(
            registry.resolve("respan/span-01-lite")?.info.supported_endpoints,
        ).toEqual([
            "/alpha/decisions",
            "/v1/chat/completions",
            "/v1/responses",
            "/v1/messages",
        ]);
        // Native Responses targets stay a subset; the rest are adapted.
        const native = chat.filter((entry) =>
            supportsDirectResponses(entry.id),
        );
        expect(native.length).toBeGreaterThan(0);
        expect(native.length).toBeLessThan(chat.length);
    });

    it("advertises image edits only on models that accept image input", async () => {
        const registry = await getGenerationModelRegistry(env);

        // Text-only models cannot consume a source image, so the endpoint must
        // not be listed where clients look up capabilities.
        for (const id of [
            "black-forest-labs/flux.1-schnell",
            "tongyi-mai/z-image-turbo",
        ]) {
            const entry = registry.resolve(id);
            expect(entry?.supportedEndpoints, id).not.toContain(
                "/v1/images/edits",
            );
            expect(entry?.info.supported_endpoints, id).not.toContain(
                "/v1/images/edits",
            );
        }
        expect(
            registry.resolve("black-forest-labs/flux.1-kontext-pro")
                ?.supportedEndpoints,
        ).toContain("/v1/images/edits");

        for (const entry of registry.visibleEntries()) {
            if (entry.definition.inputModalities?.includes("image")) continue;
            expect(entry.supportedEndpoints, entry.id).not.toContain(
                "/v1/images/edits",
            );
        }
    });

    it("advertises the native video and 3D routes on their categories", async () => {
        const registry = await getGenerationModelRegistry(env);
        const visible = registry.visibleEntries();

        const video = visible.filter(
            (entry) => entry.definition.category === "video",
        );
        expect(video.length).toBeGreaterThan(0);
        for (const entry of video) {
            expect(entry.supportedEndpoints, entry.id).toContain(
                "/video/{prompt}",
            );
            expect(entry.info.supported_endpoints, entry.id).toContain(
                "/video/{prompt}",
            );
            // Video generation is not an image edit.
            expect(entry.supportedEndpoints, entry.id).not.toContain(
                "/v1/images/edits",
            );
        }

        const model3d = visible.filter(
            (entry) => entry.definition.category === "3d",
        );
        expect(model3d.length).toBeGreaterThan(0);
        for (const entry of model3d) {
            expect(entry.supportedEndpoints, entry.id).toContain(
                "/3d/{prompt}",
            );
            expect(entry.info.supported_endpoints, entry.id).toContain(
                "/3d/{prompt}",
            );
            expect(entry.supportedEndpoints, entry.id).not.toContain(
                "/v1/images/edits",
            );
        }
    });

    it("serves the community catalog from KV without querying D1", async () => {
        await resetGenerationModelRegistryCache(env);
        const healthy = await getGenerationModelRegistry(env);

        // A different DB binding misses the in-memory cache; the catalog must
        // still come from KV, so the failing D1 is never reached.
        const consoleError = vi
            .spyOn(console, "error")
            .mockImplementation(() => {});
        const fromKv = await getGenerationModelRegistry({
            ...env,
            DB: skewedDbBinding(),
        });
        expect(consoleError).not.toHaveBeenCalled();
        expect(fromKv.visibleEntries().map((e) => e.id)).toEqual(
            healthy.visibleEntries().map((e) => e.id),
        );
    });

    it("refreshes the catalog once on the minute tick before concurrent readers arrive", async () => {
        await resetGenerationModelRegistryCache(env);
        await env.KV.delete(COMMUNITY_CATALOG_CACHE_KEY);
        await env.KV.delete("heartbeat:community-catalog");
        const prepare = vi.spyOn(env.DB, "prepare");
        const context = createExecutionContext();
        await worker.scheduled(
            createScheduledController({ cron: "* * * * *" }),
            env,
            context,
        );
        await waitOnExecutionContext(context);

        // Independent reads bypass the isolate cache, as readers in different
        // locations do. None should fan out another full-catalog D1 query.
        await Promise.all(
            Array.from({ length: 20 }, () => getCommunityModelSnapshot(env)),
        );
        expect(
            prepare.mock.calls.filter(([query]) =>
                query.includes('from "community_endpoint"'),
            ),
        ).toHaveLength(1);
        expect(prepare).toHaveBeenCalledTimes(1);
        const { keys } = await env.KV.list({ prefix: "community-catalog:" });
        expect(keys).toHaveLength(1);
        const secondsUntilExpiry =
            (keys[0].expiration ?? 0) - Math.floor(Date.now() / 1000);
        expect(secondsUntilExpiry).toBeGreaterThan(540);
        expect(secondsUntilExpiry).toBeLessThanOrEqual(600);
        expect(
            Number(await env.KV.get("heartbeat:community-catalog")),
        ).toBeCloseTo(Date.now(), -4);
    });

    it("dispatches the catalog cron through the Worker service binding", async () => {
        await resetGenerationModelRegistryCache(env);
        await env.KV.delete(COMMUNITY_CATALOG_CACHE_KEY);
        await (
            exports as unknown as { default: ScheduledFetcher }
        ).default.scheduled({
            cron: "* * * * *",
        });
        expect(
            (await env.KV.list({ prefix: "community-catalog:" })).keys,
        ).toHaveLength(1);
    });

    it("serves static models without scanning D1 while KV has no catalog", async () => {
        await resetGenerationModelRegistryCache(env);
        await env.KV.delete(COMMUNITY_CATALOG_CACHE_KEY);
        const prepare = vi.spyOn(env.DB, "prepare");

        const snapshots = await Promise.all(
            Array.from({ length: 20 }, () => getCommunityModelSnapshot(env)),
        );
        const registry = await getGenerationModelRegistry(env);

        expect(snapshots.every((snapshot) => snapshot === null)).toBe(true);
        expect(prepare).not.toHaveBeenCalled();
        expect(registry.resolve(DEFAULT_TEXT_MODEL)).toBeTruthy();
        expect(
            registry.visibleEntries().every((e) => !e.communityEndpoint),
        ).toBe(true);
    });

    it("keeps community models when a catalog read stalls", async () => {
        await resetGenerationModelRegistryCache(env);
        const { model } = await insertCatalogAgent();
        const ctx = createExecutionContext();
        await worker.scheduled(
            createScheduledController({ cron: "* * * * *" }),
            env,
            ctx,
        );
        await waitOnExecutionContext(ctx);
        expect(
            (await getGenerationModelRegistry(env)).resolve(model),
        ).toBeTruthy();

        // Past the registry's 30-second cache, KV stops answering in time.
        const now = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
        vi.spyOn(env.KV, "get").mockReturnValue(new Promise(() => {}));
        expect(
            (await getGenerationModelRegistry(env)).resolve(model),
        ).toBeTruthy();

        // Once its snapshot expires, the stalled isolate drops them.
        vi.spyOn(Date, "now").mockReturnValue(now + 11 * 60_000);
        expect(
            (await getGenerationModelRegistry(env)).resolve(model),
        ).toBeFalsy();
    });

    it("keeps the published catalog and heartbeat when the KV write fails", async () => {
        await resetGenerationModelRegistryCache(env);
        const { model } = await insertCatalogAgent();
        await env.KV.put("heartbeat:community-catalog", "123");
        const before = await env.KV.get(COMMUNITY_CATALOG_CACHE_KEY);
        const originalPut = env.KV.put.bind(env.KV);
        const failure = new Error("KV unavailable");
        vi.spyOn(env.KV, "put").mockImplementation((key, value, options) =>
            key === COMMUNITY_CATALOG_CACHE_KEY
                ? Promise.reject(failure)
                : originalPut(key, value, options),
        );
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const ctx = createExecutionContext();
        await worker.scheduled(
            createScheduledController({ cron: "* * * * *" }),
            env,
            ctx,
        );
        await waitOnExecutionContext(ctx);

        expect(log).toHaveBeenCalledWith(
            "Community model catalog refresh failed",
            failure,
        );
        expect(await env.KV.get(COMMUNITY_CATALOG_CACHE_KEY)).toBe(before);
        expect(await env.KV.get("heartbeat:community-catalog")).toBe("123");
        expect(
            (await getCommunityModelSnapshot(env))?.entries.some(
                (entry) => entry.id === model,
            ),
        ).toBe(false);
    });

    it("reports a failed scheduled refresh while preserving the expiring catalog", async () => {
        await resetGenerationModelRegistryCache(env);
        const entries = await getCommunityModelSnapshot(env);
        const before = await env.KV.list({ prefix: "community-catalog:" });
        const consoleError = vi
            .spyOn(console, "error")
            .mockImplementation(() => {});
        const context = createExecutionContext();
        const bindings = { ...env, DB: skewedDbBinding() };
        await env.KV.delete("heartbeat:community-catalog");
        await worker.scheduled(
            createScheduledController({ cron: "* * * * *" }),
            bindings,
            context,
        );
        await waitOnExecutionContext(context);

        expect(consoleError).toHaveBeenCalledWith(
            "Community model catalog refresh failed",
            expect.any(Error),
        );
        expect(await getCommunityModelSnapshot(bindings)).toEqual(entries);
        const { keys } = await env.KV.list({ prefix: "community-catalog:" });
        expect(keys[0].expiration).toBe(before.keys[0].expiration);
        expect(await env.KV.get("heartbeat:community-catalog")).toBeNull();
    });

    it("serves static models when the community catalog query fails", async () => {
        const consoleError = vi
            .spyOn(console, "error")
            .mockImplementation(() => {});

        await resetGenerationModelRegistryCache(env);
        const healthy = await getGenerationModelRegistry(env);
        const healthyCount = healthy.visibleEntries().length;
        expect(healthyCount).toBeGreaterThan(0);

        await resetGenerationModelRegistryCache(env);
        await env.KV.delete(COMMUNITY_CATALOG_CACHE_KEY);
        const degradedEnv: CommunityModelEnv = {
            ...env,
            DB: skewedDbBinding(),
        };
        const ctx = createExecutionContext();
        await worker.scheduled(
            createScheduledController({ cron: "* * * * *" }),
            degradedEnv as CloudflareBindings,
            ctx,
        );
        await waitOnExecutionContext(ctx);
        const degraded = await getGenerationModelRegistry(degradedEnv);

        const entries = degraded.visibleEntries();
        expect(entries.length).toBeGreaterThan(0);
        expect(entries.every((e) => !e.communityEndpoint)).toBe(true);
        expect(consoleError).toHaveBeenCalledWith(
            "Community model catalog refresh failed",
            expect.any(Error),
        );
    });
});

it("treats a model as free only when no rate or billing rule can charge", () => {
    const paid = getRegistryModelDefinition("openai/gpt-5-nano");
    const free = {
        ...paid,
        cost: { promptTextTokens: 0, completionTextTokens: 0 },
    };
    expect(isFreeModel(paid)).toBe(false);
    expect(isFreeModel(free)).toBe(true);
    expect(
        isFreeModel({
            ...free,
            costVariants: { long: { promptTextTokens: 1e-6 } },
        }),
    ).toBe(false);
    expect(
        isFreeModel({ ...free, billing: { resolveTotalCost: () => 0.01 } }),
    ).toBe(false);
});

it("bills split-out cached, cache-write and image tokens at the text input rate unless the sheet rates them", () => {
    const base = getRegistryModelDefinition("openai/gpt-5-nano");
    const textRate = 2e-6;
    const bill = (cost: typeof base.cost) =>
        calculateUsageBilling({
            model: "openai/gpt-5-nano",
            servedBy: { ...base, cost, costVariants: undefined },
            usage: {
                promptTextTokens: 100,
                promptCachedTokens: 200,
                promptCacheWriteTokens: 400,
                promptImageTokens: 300,
                promptAudioTokens: 50,
            },
        }).cost;

    const unrated = bill({ promptTextTokens: textRate });
    expect(unrated.promptCachedTokens).toBeCloseTo(200 * textRate, 15);
    expect(unrated.promptCacheWriteTokens).toBeCloseTo(400 * textRate, 15);
    expect(unrated.promptImageTokens).toBeCloseTo(300 * textRate, 15);
    // The tracked event records the rate each line was billed at.
    expect(priceToEventParams({ promptTextTokens: textRate })).toMatchObject({
        tokenPricePromptCached: textRate,
        tokenPricePromptCacheWrite: textRate,
        tokenPricePromptImage: textRate,
    });
    // Other media still need their own rate.
    expect(unrated.promptAudioTokens).toBe(0);

    const rated = bill({
        promptTextTokens: textRate,
        promptCachedTokens: 0,
        promptCacheWriteTokens: 3e-6,
        promptImageTokens: 5e-6,
    });
    expect(rated.promptCachedTokens).toBe(0);
    expect(rated.promptCacheWriteTokens).toBeCloseTo(400 * 3e-6, 15);
    expect(rated.promptImageTokens).toBeCloseTo(300 * 5e-6, 15);
    expect(
        priceToEventParams({
            promptTextTokens: textRate,
            promptCachedTokens: 0,
        }).tokenPricePromptCached,
    ).toBe(0);
});
