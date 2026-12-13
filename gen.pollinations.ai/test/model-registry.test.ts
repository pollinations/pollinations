import {
    createExecutionContext,
    createScheduledController,
    env,
    evictDurableObject,
    runInDurableObject,
    SELF,
    waitOnExecutionContext,
} from "cloudflare:test";
import { exports } from "cloudflare:workers";
import type { Fetcher as ScheduledFetcher } from "@cloudflare/workers-types/experimental";
import {
    communityModelId,
    PROMPT_AGENT_BASE_URL_PLACEHOLDER,
} from "@shared/community-endpoints.ts";
import { communityEndpoint, user } from "@shared/db/better-auth.ts";
import {
    calculateUsageBilling,
    getModels,
    getRegistryModelDefinition,
    getVisibleTextModels,
    isFreeModel,
} from "@shared/registry/registry.ts";
import { DEFAULT_TEXT_MODEL } from "@shared/registry/text.ts";
import { priceToEventParams } from "@shared/schemas/generation-event.ts";
import { createTestUser } from "@shared/test/fixtures/index.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    COMMUNITY_CATALOG_CACHE_KEY,
    type CommunityModelEnv,
    type CommunityModelSnapshot,
    communityCatalog,
    getCommunityModelSnapshot,
} from "../src/community-models.ts";
import worker from "../src/index.ts";
import { getGenerationModelRegistry } from "../src/model-registry.ts";
import {
    availableModels,
    supportsDirectResponses,
} from "../src/text/availableModels.ts";
import {
    resetGenerationModelRegistryCache,
    startCatalogInterval,
} from "./helpers/catalog-cache.ts";

// Routes whose configured upstream stopped serving them: still callable for
// pinned clients, but hidden from every discovery listing (#21180).
const RETIRED_ROUTES = [
    "meituan/longcat-2.0",
    "poolside/laguna-s-2.1",
    "qwen/qwen3-vl-235b-a22b-thinking",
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

// Keep the real coordinator, storage, and D1. Bind the test's observed
// services into the object's isolate, as the Azure wake fixtures do.
async function useCatalogBindings(bindings: CloudflareBindings = env) {
    await runInDurableObject(communityCatalog(env), (catalog) => {
        Object.assign(catalog, { env: bindings });
    });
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

describe("getGenerationModelRegistry", () => {
    it("requires paid credit outside Azure and Fireworks except the approved exceptions", () => {
        const exceptions = new Set([
            "tongyi-mai/z-image-turbo",
            "openmoss/moss-image",
            "black-forest-labs/flux.1-schnell",
            "black-forest-labs/flux.2-klein-4b",
            "qwen/qwen3guard-gen-8b",
            "respan/span-01-lite",
            "vllm-sr/d3",
            "openai/whisper-large-v3",
            "lykon/dreamshaper-8-lcm",
        ]);
        const questModels = [];
        for (const id of getModels()) {
            const definition = getRegistryModelDefinition(id);
            // Access follows the requested public model, including its internal fallbacks.
            if (definition.fallbackOnly) continue;
            if (["azure", "fireworks"].includes(definition.provider)) continue;
            expect(definition.paidOnly, id).toBe(!exceptions.has(id));
            if (!definition.paidOnly) questModels.push(id);
        }
        expect(new Set(questModels)).toEqual(exceptions);
    });

    it("keeps retired upstream routes out of discovery while still resolving them", async () => {
        const registry = await getGenerationModelRegistry(env);
        const listed = new Set(registry.visibleEntries().map((e) => e.id));
        const text = new Set<string>(getVisibleTextModels());
        for (const id of RETIRED_ROUTES) {
            expect(listed.has(id), `${id} should not be listed`).toBe(false);
            expect(
                text.has(id),
                `${id} should not be a visible text model`,
            ).toBe(false);
            expect(registry.resolve(id)?.id, `${id} should still resolve`).toBe(
                id,
            );
            expect(
                getRegistryModelDefinition(id).hidden,
                `${id} should stay hidden`,
            ).toBe(true);
        }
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

        for (const id of RETIRED_ROUTES) {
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
            ["qwen/qwen3-vl-235b-a22b-thinking", "response_format", false],
            ["perplexity/sonar", "search_domain_filter", true],
            // Fireworks and the Azure-hosted Fireworks routes serve one choice
            // per request and answer n>1 with "n must be 1 on serverless".
            ["z-ai/glm-5.3", "n", false],
            ["minimax/minimax-m3", "n", false],
            ["nvidia/nemotron-3.5-lightning", "n", false],
            // DeepInfra does honor n.
            ["deepseek/deepseek-v4.1-flash", "n", true],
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
                            provider_metadata: { gateway: { cost: "0.00014" } },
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
        expect(primaryBilling.cost.totalCost).toBeCloseTo(0.00014, 12);
        expect(fallbackBilling.cost.totalCost).toBeCloseTo(0.0002321, 12);
        expect(primaryBilling.price.totalPrice).toBeCloseTo(0.00026, 12);
        expect(fallbackBilling.price.totalPrice).toBeCloseTo(0.00026, 12);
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
            registry.resolve("vllm-sr/d3")?.info.supported_endpoints,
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
        await useCatalogBindings();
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
        expect(secondsUntilExpiry).toBeGreaterThan(60);
        expect(secondsUntilExpiry).toBeLessThanOrEqual(90);
        expect(
            Number(await env.KV.get("heartbeat:community-catalog")),
        ).toBeCloseTo(Date.now(), -4);
    });

    it("dispatches the catalog cron through the Worker service binding", async () => {
        await resetGenerationModelRegistryCache(env);
        await (
            exports as unknown as { default: ScheduledFetcher }
        ).default.scheduled({
            cron: "* * * * *",
        });
        expect(
            (await env.KV.list({ prefix: "community-catalog:" })).keys,
        ).toHaveLength(1);
    });

    it("refreshes the isolate registry within 30 seconds after a cache loss", async () => {
        await resetGenerationModelRegistryCache(env);
        await getGenerationModelRegistry(env);
        const now = Date.now();
        const { keys } = await env.KV.list({ prefix: "community-catalog:" });
        await env.KV.delete(keys[0].name);
        vi.spyOn(Date, "now").mockReturnValue(now + 30_001);
        await startCatalogInterval(env);
        await useCatalogBindings();
        const prepare = vi.spyOn(env.DB, "prepare");

        await getGenerationModelRegistry(env);

        expect(prepare).toHaveBeenCalledTimes(1);
    });

    it("marks a cold reader's publication and preserves it when only the heartbeat write fails", async () => {
        await getCommunityModelSnapshot(env);
        const firstHeartbeat = await env.KV.get("heartbeat:community-catalog");
        expect(Number(firstHeartbeat)).toBeGreaterThan(0);
        await resetGenerationModelRegistryCache(env);
        await useCatalogBindings();
        const put = env.KV.put.bind(env.KV);
        const failure = new Error("heartbeat write unavailable");
        vi.spyOn(env.KV, "put").mockImplementation((key, value, options) =>
            key === "heartbeat:community-catalog"
                ? Promise.reject(failure)
                : put(key, value, options),
        );
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const entries = await getCommunityModelSnapshot(env);
        expect(entries).not.toBeNull();
        expect(
            await getCommunityModelSnapshot({
                ...env,
                DB: skewedDbBinding(),
            }),
        ).toEqual(entries);
        expect(await env.KV.get("heartbeat:community-catalog")).toBe(
            firstHeartbeat,
        );
        expect(log).toHaveBeenCalledWith(
            "Community model catalog heartbeat write failed",
            failure,
        );
    });

    it("serves a fresh D1 snapshot after KV write failure without advancing the heartbeat or extending permissions", async () => {
        const { owner, model } = await insertCatalogAgent();
        await env.KV.put("heartbeat:community-catalog", "123");
        const originalPut = env.KV.put.bind(env.KV);
        const failure = new Error("snapshot too large");
        const put = vi
            .spyOn(env.KV, "put")
            .mockImplementation((key, value, options) =>
                key.startsWith("community-catalog:")
                    ? Promise.reject(failure)
                    : originalPut(key, value, options),
            );
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        await useCatalogBindings();
        const prepare = vi.spyOn(env.DB, "prepare");
        const ctx = createExecutionContext();
        await worker.scheduled(
            createScheduledController({ cron: "* * * * *" }),
            env,
            ctx,
        );
        await waitOnExecutionContext(ctx);

        expect(
            prepare.mock.calls.filter(([sql]) =>
                sql.includes('from "community_endpoint"'),
            ),
        ).toHaveLength(1);
        const snapshot = await getCommunityModelSnapshot(env);
        if (!snapshot) throw new Error("Missing fresh in-memory snapshot");
        expect(snapshot.entries.some((entry) => entry.id === model)).toBe(true);
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(put).toHaveBeenCalledTimes(1);
        expect(await env.KV.get("heartbeat:community-catalog")).toBe("123");
        expect(log).toHaveBeenCalledWith(
            "Community model catalog cache write failed",
            {
                bytes: expect.any(Number),
                error: failure,
            },
        );
        expect(
            (await env.KV.list({ prefix: "community-catalog:" })).keys,
        ).toHaveLength(0);

        await drizzle(env.DB)
            .update(user)
            .set({ banned: true })
            .where(eq(user.id, owner));
        await useCatalogBindings({ ...env, DB: skewedDbBinding() });
        const expiresAt = snapshot.expiresAt;
        const clock = vi.spyOn(Date, "now").mockReturnValue(expiresAt - 1);
        // Even a registry built one millisecond before expiry must drop this
        // permission on time when the new D1 scan cannot complete.
        expect(
            (await getGenerationModelRegistry(env)).resolve(model),
        ).toBeTruthy();
        clock.mockReturnValue(expiresAt);
        const expired = await getGenerationModelRegistry(env);
        expect(expired.resolve(model)).toBeNull();
        expect(expired.resolve(DEFAULT_TEXT_MODEL)).toBeTruthy();
    });

    it("admits one cold rebuild across readers and the scheduled Worker when publication is unavailable", async () => {
        await useCatalogBindings();
        const failedPut = vi
            .spyOn(env.KV, "put")
            .mockRejectedValue(new Error("KV unavailable"));
        vi.spyOn(console, "error").mockImplementation(() => {});
        await useCatalogBindings();
        const prepare = vi.spyOn(env.DB, "prepare");
        const readers = await Promise.all(
            Array.from({ length: 20 }, () => getCommunityModelSnapshot(env)),
        );
        expect(readers.some((entries) => entries !== null)).toBe(true);
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(failedPut).toHaveBeenCalledTimes(1);
        failedPut.mockRestore();

        // The separate scheduled entry point has working KV. After eviction its
        // new Durable Object instance must still honor the consumed permit.
        await evictDurableObject(communityCatalog(env));
        const service = (exports as unknown as { default: ScheduledFetcher })
            .default;
        await service.scheduled({ cron: "* * * * *" });
        expect(
            (await env.KV.list({ prefix: "community-catalog:" })).keys,
        ).toHaveLength(0);
        expect(await env.KV.get("heartbeat:community-catalog")).toBeNull();

        const fallback = await getGenerationModelRegistry(env);
        expect(fallback.visibleEntries().length).toBeGreaterThan(0);
        expect(
            fallback.visibleEntries().every((e) => !e.communityEndpoint),
        ).toBe(true);
        expect(prepare).toHaveBeenCalledTimes(1);

        // Start another recovery interval and confirm all readers use the
        // newly published KV snapshot, even with D1 unavailable to them.
        await startCatalogInterval(env);
        await service.scheduled({ cron: "* * * * *" });
        expect(
            (await env.KV.list({ prefix: "community-catalog:" })).keys,
        ).toHaveLength(1);
        expect(await env.KV.get("heartbeat:community-catalog")).not.toBeNull();
        await Promise.all(
            Array.from({ length: 20 }, () =>
                getCommunityModelSnapshot({
                    ...env,
                    DB: skewedDbBinding(),
                }),
            ),
        );
    });

    it("returns static models at the two-second deadline while one slow rebuild continues and publishes", async () => {
        const { model } = await insertCatalogAgent();
        await useCatalogBindings();
        const statements: { raw(): Promise<unknown[][]> } =
            Object.getPrototypeOf(env.DB.prepare("SELECT 1"));
        const raw = statements.raw;
        const scan = vi
            .spyOn(statements, "raw")
            .mockImplementation(async function (this: D1PreparedStatement) {
                await new Promise((resolve) => setTimeout(resolve, 3_000));
                return raw.call(this);
            });
        const start = Date.now();
        const readers = await Promise.all([
            getGenerationModelRegistry(env),
            getGenerationModelRegistry(env),
        ]);
        const elapsed = Date.now() - start;
        expect(elapsed).toBeGreaterThanOrEqual(1_990);
        expect(elapsed).toBeLessThan(2_500);
        for (const registry of readers) {
            expect(registry.resolve(DEFAULT_TEXT_MODEL)).toBeTruthy();
            expect(registry.resolve(model)).toBeNull();
        }
        expect(scan).toHaveBeenCalledTimes(1);
        expect(await env.KV.get("heartbeat:community-catalog")).toBeNull();
        await communityCatalog(env).refresh();
        const recovered = await getGenerationModelRegistry({
            ...env,
            DB: skewedDbBinding(),
        });
        expect(recovered.resolve(model)).toBeTruthy();
        expect(scan).toHaveBeenCalledTimes(1);
        expect(
            Number(await env.KV.get("heartbeat:community-catalog")),
        ).toBeGreaterThan(0);
    });

    it("publishes a 35-second scan to KV and expires it 90 seconds after the scan started", async () => {
        const { model } = await insertCatalogAgent();
        await useCatalogBindings();
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        const prepare = env.DB.prepare.bind(env.DB);
        vi.spyOn(env.DB, "prepare").mockImplementationOnce((sql) => {
            clock.mockReturnValue(start + 35_000);
            return prepare(sql);
        });
        await communityCatalog(env).refresh();
        const stored = await env.KV.get<CommunityModelSnapshot>(
            COMMUNITY_CATALOG_CACHE_KEY,
            "json",
        );
        expect(stored?.expiresAt).toBe(start + 90_000);
        expect(stored?.entries.some((entry) => entry.id === model)).toBe(true);
        expect(await env.KV.get("heartbeat:community-catalog")).toBe(
            String(start + 35_000),
        );
        await useCatalogBindings({ ...env, DB: skewedDbBinding() });
        vi.spyOn(console, "error").mockImplementation(() => {});
        clock.mockReturnValue(start + 90_000);
        expect(await getCommunityModelSnapshot(env)).toBeNull();
    });

    it("coalesces healthy readers while their location still caches a KV miss", async () => {
        await useCatalogBindings();
        const prepare = vi.spyOn(env.DB, "prepare");
        const reader: { get(key: string): Promise<string | null> } = env.KV;
        vi.spyOn(reader, "get").mockResolvedValue(null);
        const readers = await Promise.all(
            Array.from({ length: 20 }, () => getCommunityModelSnapshot(env)),
        );
        expect(
            readers.every((snapshot) => Array.isArray(snapshot?.entries)),
        ).toBe(true);
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(await getCommunityModelSnapshot(env)).toEqual(readers[0]);
        expect(prepare).toHaveBeenCalledTimes(1);
    });

    it("streams every reader the complete catalog when another reader cancels", async () => {
        // Larger than one 16 KiB chunk.
        await insertCatalogAgent("x".repeat(40_000));
        await useCatalogBindings();
        await communityCatalog(env).refresh();
        const deadline = Date.now() + 2_000;
        const responses = await Promise.all(
            Array.from({ length: 5 }, () =>
                communityCatalog(env).read(deadline),
            ),
        );
        await responses[0]?.body?.cancel();
        const bodies = await Promise.all(
            responses.slice(1).map((response) => response?.text()),
        );
        expect(bodies[0]?.length).toBeGreaterThan(40_000);
        expect(new Set(bodies).size).toBe(1);
        expect(JSON.parse(bodies[0] ?? "")).toEqual(
            await env.KV.get(COMMUNITY_CATALOG_CACHE_KEY, "json"),
        );
    });

    it("serves a fresh snapshot without spending the next cron's interval", async () => {
        await useCatalogBindings();
        const prepare = vi.spyOn(env.DB, "prepare");
        await runInDurableObject(communityCatalog(env), async (catalog) => {
            const start = Date.now();
            const clock = vi.spyOn(Date, "now").mockReturnValue(start);
            try {
                await catalog.refresh();
                // A stray reader 30 s after the cron, as at 17:02:36 on 13 Dec.
                clock.mockReturnValue(start + 30_500);
                const response = await catalog.read(start + 32_500);
                expect(
                    (await response?.json<CommunityModelSnapshot>())?.expiresAt,
                ).toBe(start + 90_000);
                expect(prepare).toHaveBeenCalledTimes(1);
                clock.mockReturnValue(start + 60_000);
                await catalog.refresh();
                expect(prepare).toHaveBeenCalledTimes(2);
            } finally {
                clock.mockRestore();
            }
        });
    });

    it("lets the next cron scan after an evicted reader rebuilds 30 seconds after the cron", async () => {
        await useCatalogBindings();
        const prepare = vi.spyOn(env.DB, "prepare");
        await runInDurableObject(communityCatalog(env), async (catalog) => {
            const start = Date.now();
            const clock = vi.spyOn(Date, "now").mockReturnValue(start);
            try {
                await catalog.refresh();
                // Eviction drops the snapshot and keeps the stored interval.
                Object.assign(catalog, { snapshot: undefined });
                clock.mockReturnValue(start + 30_500);
                const response = await catalog.read(start + 32_500);
                expect(
                    (await response?.json<CommunityModelSnapshot>())?.expiresAt,
                ).toBe(start + 120_500);
                expect(prepare).toHaveBeenCalledTimes(2);
                clock.mockReturnValue(start + 60_000);
                await catalog.refresh();
                expect(prepare).toHaveBeenCalledTimes(3);
            } finally {
                clock.mockRestore();
            }
        });
    });

    it("admits a new D1 scan at 20 seconds and never inside the interval", async () => {
        await useCatalogBindings();
        const prepare = vi.spyOn(env.DB, "prepare");
        await runInDurableObject(communityCatalog(env), async (catalog) => {
            const start = Date.now();
            const clock = vi.spyOn(Date, "now").mockReturnValue(start);
            try {
                await catalog.refresh();
                clock.mockReturnValue(start + 19_999);
                await catalog.refresh();
                expect(prepare).toHaveBeenCalledTimes(1);
                clock.mockReturnValue(start + 20_000);
                await catalog.refresh();
                expect(prepare).toHaveBeenCalledTimes(2);
            } finally {
                clock.mockRestore();
            }
        });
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
        await startCatalogInterval(env);
        await useCatalogBindings(bindings);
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
        const degradedEnv: CommunityModelEnv = {
            ...env,
            DB: skewedDbBinding(),
        };
        await useCatalogBindings({ ...env, DB: degradedEnv.DB });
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

it("bills split-out image tokens at the text input rate unless the sheet rates them", () => {
    const base = getRegistryModelDefinition("openai/gpt-5-nano");
    const textRate = 2e-6;
    const bill = (cost: typeof base.cost) =>
        calculateUsageBilling({
            model: "openai/gpt-5-nano",
            servedBy: { ...base, cost, costVariants: undefined },
            usage: {
                promptTextTokens: 100,
                promptImageTokens: 300,
                promptAudioTokens: 50,
            },
        }).cost;

    const unrated = bill({ promptTextTokens: textRate });
    expect(unrated.promptImageTokens).toBeCloseTo(300 * textRate, 15);
    // The tracked event records the rate the line was billed at.
    expect(
        priceToEventParams({ promptTextTokens: textRate })
            .tokenPricePromptImage,
    ).toBe(textRate);
    // Only image tokens fall back; other media still need their own rate.
    expect(unrated.promptAudioTokens).toBe(0);

    const rated = bill({ promptTextTokens: textRate, promptImageTokens: 5e-6 });
    expect(rated.promptImageTokens).toBeCloseTo(300 * 5e-6, 15);
});
