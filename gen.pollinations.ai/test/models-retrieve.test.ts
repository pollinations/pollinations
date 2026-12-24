import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { PROMPT_AGENT_BASE_URL_PLACEHOLDER } from "@shared/community-endpoints.ts";
import { communityEndpoint } from "@shared/db/better-auth.ts";
import type { ModelHealthRow } from "@shared/model-health.ts";
import type { ModelInfo } from "@shared/registry/model-info.ts";
import {
    createTestApiKey,
    createTestUser,
    RESTRICTED_TEST_CATEGORIES,
    RESTRICTED_TEXT_TEST_MODEL,
    test,
} from "@shared/test/fixtures/index.ts";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { getGenerationModelRegistry } from "../src/model-registry.ts";
import {
    HIDDEN_COMMUNITY_MODELS_KEY,
    updateHiddenCommunityModels,
} from "../src/routes/model-catalog.ts";
import { resetGenerationModelRegistryCache } from "./helpers/catalog-cache.ts";

async function fetchWorker(path: string, init: RequestInit = {}) {
    const { default: worker } = await import("../src/index.ts");
    const context = createExecutionContext();
    const response = await worker.fetch(
        new Request(`https://gen.pollinations.ai${path}`, init),
        { ...env, ENVIRONMENT: "test" } as CloudflareBindings,
        context,
    );
    await waitOnExecutionContext(context);
    return response;
}

beforeEach(() => {
    mockCatalogHealth([]);
});

afterEach(async () => {
    await resetGenerationModelRegistryCache(env);
    vi.restoreAllMocks();
});

function mockCatalogHealth(
    rows: ModelHealthRow[],
    status = 200,
    officialRows = rows,
) {
    vi.restoreAllMocks();
    const originalFetch = globalThis.fetch;
    return vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input, init) => {
            const url = new URL(
                input instanceof Request ? input.url : String(input),
            );
            if (
                url.pathname === "/v0/pipes/model_catalog_health.json" ||
                url.pathname === "/v0/pipes/model_health_24h.json"
            ) {
                return Response.json(
                    {
                        data:
                            url.pathname ===
                            "/v0/pipes/model_catalog_health.json"
                                ? rows
                                : officialRows,
                    },
                    { status },
                );
            }
            return originalFetch(input, init);
        });
}

test("official models stay discoverable across every list regardless of reliability", async () => {
    const registry = await getGenerationModelRegistry(env);
    const categories = ["text", "image", "video", "3d", "audio", "embedding"];
    const failing = categories.map((category) => {
        const entry = registry
            .visibleEntries()
            .find((entry) => entry.info.category === category);
        if (!entry) throw new Error(`Missing test category ${category}`);
        return entry;
    });
    mockCatalogHealth(
        failing.map((entry) => ({
            model: entry.id,
            event_type: entry.eventType,
            is_rollup: 1,
            status_2xx: 0,
            errors_5xx: 50,
        })),
    );

    for (const path of [
        "/models",
        "/v1/models",
        ...categories.map(
            (category) =>
                `/${category === "embedding" ? "embeddings" : category}/models`,
        ),
    ]) {
        const response = await fetchWorker(path);
        expect(response.status, path).toBe(200);
        const body = (await response.json()) as
            | { data: { id: string }[] }
            | { name: string }[];
        const ids = Array.isArray(body)
            ? body.map((row) => row.name)
            : body.data.map((row) => row.id);
        expect(
            ids.some((id) => failing.some((entry) => entry.id === id)),
            path,
        ).toBe(true);
    }
    for (const [query, headers] of [
        ["?reliability=all", {}],
        ["", { "Pollinations-Model-Reliability": "all" }],
        ["?reliability=all", { "Pollinations-Model-Reliability": "reliable" }],
    ] as const) {
        const response = await fetchWorker(`/models${query}`, {
            headers,
        });
        const models = (await response.json()) as { name: string }[];
        for (const entry of failing)
            expect(models.some((model) => model.name === entry.id)).toBe(true);
    }
    const overridden = await fetchWorker("/models?reliability=reliable", {
        headers: { "Pollinations-Model-Reliability": "all" },
    });
    expect(
        ((await overridden.json()) as { name: string }[]).some(
            (model) => model.name === failing[0].id,
        ),
    ).toBe(true);
    const exact = await fetchWorker(
        `/v1/models/${encodeURIComponent(failing[0].id)}`,
    );
    expect(exact.status).toBe(200);
    expect(await exact.json()).toMatchObject({
        id: failing[0].id,
        health: { success_rate: 0, requests: 50 },
    });
    // Discovery filtering never mutates the registry used for generation/fallbacks.
    expect(registry.resolve(failing[0].id)).toBe(failing[0]);
});

test("counts final fallback rescues, retains unknown models and fails open on unavailable analytics", async () => {
    const id = "openai/gpt-5-nano";
    mockCatalogHealth(
        [
            {
                model: id,
                event_type: "generate.text",
                is_rollup: 1,
                status_2xx: 0,
                errors_5xx: 50,
            },
        ],
        200,
        [
            {
                model: id,
                event_type: "generate.text",
                is_rollup: 0,
                status_2xx: 0,
                errors_5xx: 50,
            },
            {
                model: id,
                event_type: "generate.text",
                is_rollup: 1,
                status_2xx: 46,
                errors_5xx: 4,
            },
        ],
    );
    const response = await fetchWorker("/text/models");
    const models = (await response.json()) as {
        name: string;
        health: { success_rate: number | null };
    }[];
    expect(models.find((model) => model.name === id)?.health.success_rate).toBe(
        92,
    );
    expect(models.some((model) => model.health.success_rate === null)).toBe(
        true,
    );
    vi.restoreAllMocks();
    mockCatalogHealth([], 503);
    const unavailable = await fetchWorker("/text/models");
    expect(unavailable.status).toBe(200);
    const all = (await unavailable.json()) as {
        name: string;
        health: { status: string };
    }[];
    expect(all.some((model) => model.name === id)).toBe(true);
    expect(all.every((model) => model.health.status === "unknown")).toBe(true);
});

test("show all does not bypass key permissions or paid access", async ({
    restrictedApiKey,
    apiKey,
}) => {
    mockCatalogHealth([]);
    const restricted = await fetchWorker("/models?reliability=all", {
        headers: { Authorization: `Bearer ${restrictedApiKey}` },
    });
    expect(
        new Set(
            ((await restricted.json()) as { category: string }[]).map(
                (model) => model.category,
            ),
        ),
    ).toEqual(new Set(RESTRICTED_TEST_CATEGORIES));
    const unpaid = await fetchWorker("/models?reliability=all", {
        headers: { Authorization: `Bearer ${apiKey}` },
    });
    expect(
        ((await unpaid.json()) as { paid_only?: boolean }[]).some(
            (model) => model.paid_only,
        ),
    ).toBe(false);
});

test("every catalog entry states paid_only as a boolean", async () => {
    const response = await fetchWorker("/models?reliability=all");
    const models = (await response.json()) as ModelInfo[];

    expect(models.length).toBeGreaterThan(0);
    for (const model of models) {
        expect(typeof model.paid_only, model.name).toBe("boolean");
    }
});

test("OpenAI-compatible model listings expose required safety checks from primary and fallback models", async () => {
    const owner = `safety-${crypto.randomUUID().slice(0, 8)}`;
    const ownerUserId = await createTestUser({ githubUsername: owner });
    const id = `community/${owner}/safe`;
    const fallbackId = `community/${owner}/safe-fallback`;
    const payload = (fallbacks: string[]) =>
        JSON.stringify({
            paidOnly: false,
            bearerTokenCiphertext: "test-placeholder-not-used-for-generation",
            api: "chat_completions",
            modality: "text",
            imagePricing: "request",
            inputModalities: ["text"],
            perUserRpm: null,
            fallbacks,
            prices: {},
        });
    await drizzle(env.DB)
        .insert(communityEndpoint)
        .values([
            {
                id: crypto.randomUUID(),
                ownerUserId,
                name: "safe",
                title: "safe",
                type: "proxy" as const,
                baseUrl: "https://provider.example/v1/chat/completions",
                upstreamModel: "test",
                requiredSafetyFeatures: ["privacy"],
                visibility: "public" as const,
                payload: payload([fallbackId]),
            },
            {
                id: crypto.randomUUID(),
                ownerUserId,
                name: "safe-fallback",
                title: "safe-fallback",
                type: "proxy" as const,
                baseUrl: "https://provider.example/v1/chat/completions",
                upstreamModel: "test",
                requiredSafetyFeatures: ["secrets"],
                visibility: "public" as const,
                payload: payload([]),
            },
        ]);
    await resetGenerationModelRegistryCache(env);

    const registry = await getGenerationModelRegistry(env);
    expect(registry.resolve(id)?.info.required_safety).toEqual(["privacy"]);
    expect(
        registry
            .resolve(id)
            ?.fallbackEntries?.map((fallback) => fallback.info.required_safety),
    ).toEqual([["secrets"]]);

    const catalog = await fetchWorker("/models?reliability=all");
    expect(await catalog.json()).toContainEqual(
        expect.objectContaining({
            name: id,
            required_safety: ["privacy", "secrets"],
        }),
    );

    const listResponse = await fetchWorker("/v1/models?reliability=all");
    expect(listResponse.status).toBe(200);
    const list = (await listResponse.json()) as {
        data: { id: string; required_safety?: string[] }[];
    };
    expect(list.data.find((model) => model.id === id)?.required_safety).toEqual(
        ["privacy", "secrets"],
    );

    const detailResponse = await fetchWorker(
        `/v1/models/${encodeURIComponent(id)}`,
    );
    expect(detailResponse.status).toBe(200);
    // Check prices live in the Safety catalog, not on each model.
    const detail = (await detailResponse.json()) as ModelInfo;
    expect(detail.required_safety).toEqual(["privacy", "secrets"]);
    expect(detail.pricing_adjustments).toBeUndefined();
});

test("community reliability is discovery-only and legacy hide metadata no longer filters public models", async () => {
    const owner = `catalog-${crypto.randomUUID().slice(0, 8)}`;
    const ownerUserId = await createTestUser({ githubUsername: owner });
    const { key: ownerKey } = await createTestApiKey({ userId: ownerUserId });
    await drizzle(env.DB)
        .insert(communityEndpoint)
        .values(
            ["public", "passing", "private", "hidden", "few-requests"].map(
                (name) => ({
                    id: crypto.randomUUID(),
                    ownerUserId,
                    name,
                    title: name,
                    type: "proxy" as const,
                    baseUrl: "https://provider.example/v1/chat/completions",
                    upstreamModel: "test",
                    visibility:
                        name === "private"
                            ? ("private" as const)
                            : ("public" as const),
                    hiddenAt: name === "hidden" ? new Date() : null,
                    hiddenBy: name === "hidden" ? "owner" : null,
                    payload: JSON.stringify({
                        paidOnly: false,
                        bearerTokenCiphertext:
                            "test-placeholder-not-used-for-generation",
                        api: "chat_completions",
                        modality: "text",
                        imagePricing: "request",
                        inputModalities: ["text"],
                        perUserRpm: null,
                        fallbacks: [],
                        prices: {},
                    }),
                }),
            ),
        );
    await resetGenerationModelRegistryCache(env);
    const id = `community/${owner}/public`;
    const passingId = `community/${owner}/passing`;
    const privateId = `community/${owner}/private`;
    const legacyHiddenId = `community/${owner}/hidden`;
    const fewRequestsId = `community/${owner}/few-requests`;
    mockCatalogHealth([
        {
            model: id,
            event_type: "generate.text",
            is_rollup: 1,
            status_2xx: 40,
            errors_5xx: 10,
        },
        {
            model: passingId,
            event_type: "generate.text",
            is_rollup: 1,
            status_2xx: 41,
            errors_5xx: 9,
        },
        {
            model: privateId,
            event_type: "generate.text",
            is_rollup: 1,
            status_2xx: 0,
            errors_5xx: 10,
        },
        {
            model: fewRequestsId,
            event_type: "generate.text",
            is_rollup: 1,
            status_2xx: 2,
            errors_5xx: 1,
        },
    ]);
    const normal = await fetchWorker("/models?source=community");
    const normalModels = (await normal.json()) as { name: string }[];
    expect(normalModels.some((model) => model.name === id)).toBe(false);
    expect(normalModels.some((model) => model.name === passingId)).toBe(true);
    expect(normalModels.some((model) => model.name === legacyHiddenId)).toBe(
        true,
    );
    expect(normalModels.some((model) => model.name === fewRequestsId)).toBe(
        true,
    );
    const ownerList = await fetchWorker("/models?source=community", {
        headers: { Authorization: `Bearer ${ownerKey}` },
    });
    expect(
        ((await ownerList.json()) as { name: string }[]).some(
            (model) => model.name === privateId,
        ),
    ).toBe(true);
    const unfiltered = await fetchWorker(
        "/models?source=community&reliability=all",
    );
    expect(
        ((await unfiltered.json()) as { name: string }[])
            .filter((model) => model.name.startsWith(`community/${owner}/`))
            .map((model) => model.name)
            .sort(),
    ).toEqual([passingId, id, legacyHiddenId, fewRequestsId].sort());
    // An explicit cutoff replaces the default 80% one and drops unmeasured
    // models, without needing reliability=all.
    const namesAt = async (min: number) =>
        (
            (await (
                await fetchWorker(
                    `/models?source=community&min_success_rate=${min}`,
                )
            ).json()) as { name: string }[]
        )
            .map((model) => model.name)
            .filter((name) => name.startsWith(`community/${owner}/`))
            .sort();
    expect(await namesAt(50)).toEqual([passingId, id, fewRequestsId].sort());
    expect(await namesAt(81)).toEqual([passingId]);
    expect(
        (await fetchWorker(`/v1/models/${encodeURIComponent(id)}`)).status,
    ).toBe(200);
    const registry = await getGenerationModelRegistry(env);
    expect(registry.resolve(id)?.visible).toBe(true);
});

test("a hidden community model is listed again only above 85%", async () => {
    const owner = `relist-${crypto.randomUUID().slice(0, 8)}`;
    const ownerUserId = await createTestUser({ githubUsername: owner });
    const names = ["hidden-83", "hidden-86", "listed-79", "listed-83"];
    await drizzle(env.DB)
        .insert(communityEndpoint)
        .values(
            names.map((name) => ({
                id: crypto.randomUUID(),
                ownerUserId,
                name,
                title: name,
                type: "proxy" as const,
                baseUrl: "https://provider.example/v1/chat/completions",
                upstreamModel: "test",
                visibility: "public" as const,
                payload: JSON.stringify({
                    paidOnly: false,
                    bearerTokenCiphertext:
                        "test-placeholder-not-used-for-generation",
                    api: "chat_completions",
                    modality: "text",
                    imagePricing: "request",
                    inputModalities: ["text"],
                    perUserRpm: null,
                    fallbacks: [],
                    prices: {},
                }),
            })),
        );
    await resetGenerationModelRegistryCache(env);
    const id = (name: string) => `community/${owner}/${name}`;
    mockCatalogHealth(
        names.map((name) => {
            const percent = Number(name.split("-")[1]);
            return {
                model: id(name),
                event_type: "generate.text",
                is_rollup: 1,
                status_2xx: percent,
                errors_5xx: 100 - percent,
            };
        }),
    );
    const listed = async () =>
        (
            (await (await fetchWorker("/models?source=community")).json()) as {
                name: string;
            }[]
        )
            .map((model) => model.name)
            .filter((name) => name.startsWith(`community/${owner}/`))
            .sort();

    // Without listing memory, the stateless 80% rule applies.
    expect(await listed()).toEqual(
        [id("hidden-83"), id("hidden-86"), id("listed-83")].sort(),
    );

    // Once the cron has saved a set, lists follow it until its next run.
    await env.KV.put(
        HIDDEN_COMMUNITY_MODELS_KEY,
        JSON.stringify([id("hidden-83"), id("hidden-86")]),
    );
    expect(await listed()).toEqual([id("listed-79"), id("listed-83")].sort());

    // The cron keeps 83% hidden, relists 86% and hides 79%.
    await updateHiddenCommunityModels(env);
    expect(await env.KV.get(HIDDEN_COMMUNITY_MODELS_KEY, "json")).toEqual(
        [id("hidden-83"), id("listed-79")].sort(),
    );
    expect(await listed()).toEqual([id("hidden-86"), id("listed-83")].sort());
    const retrieved = (await (
        await fetchWorker(`/v1/models/${encodeURIComponent(id("hidden-83"))}`)
    ).json()) as { health: { listed: boolean } };
    expect(retrieved.health.listed).toBe(false);

    // A value that is not a string array fails open and the cron replaces it.
    for (const bad of ["{}", "42", "not json"]) {
        await env.KV.put(HIDDEN_COMMUNITY_MODELS_KEY, bad);
        expect(await listed()).toEqual(
            [id("hidden-83"), id("hidden-86"), id("listed-83")].sort(),
        );
        await updateHiddenCommunityModels(env);
        expect(await env.KV.get(HIDDEN_COMMUNITY_MODELS_KEY, "json")).toEqual([
            id("listed-79"),
        ]);
    }
});

test("agents follow the community reliability rule and a missing base model counts as down", async () => {
    const owner = `agents-${crypto.randomUUID().slice(0, 8)}`;
    const ownerUserId = await createTestUser({ githubUsername: owner });
    const bases = {
        flaky: "openai/gpt-5.4-nano",
        orphan: "community/deleted/base-model",
        fresh: "openai/gpt-5.4-nano",
    };
    await drizzle(env.DB)
        .insert(communityEndpoint)
        .values(
            Object.entries(bases).map(([name, baseModel]) => {
                const id = crypto.randomUUID();
                return {
                    id,
                    ownerUserId,
                    name,
                    title: name,
                    type: "prompt_agent" as const,
                    baseUrl: PROMPT_AGENT_BASE_URL_PLACEHOLDER,
                    upstreamModel: id,
                    visibility: "public" as const,
                    payload: JSON.stringify({
                        systemPrompt: "Test",
                        baseModel,
                        mcpServers: [],
                    }),
                };
            }),
        );
    await resetGenerationModelRegistryCache(env);
    const id = (name: string) => `community/${owner}/${name}`;
    mockCatalogHealth([
        {
            model: id("flaky"),
            event_type: "generate.text",
            is_rollup: 1,
            status_2xx: 25,
            errors_5xx: 25,
        },
    ]);
    const names = async (query: string) =>
        (
            (await (
                await fetchWorker(`/models?agent=true${query}`)
            ).json()) as {
                name: string;
            }[]
        )
            .map((model) => model.name)
            .filter((name) => name.startsWith(`community/${owner}/`))
            .sort();
    expect(await names("")).toEqual([id("fresh")]);
    expect(await names("&reliability=all")).toEqual(
        [id("flaky"), id("fresh"), id("orphan")].sort(),
    );
    expect(await names("&min_success_rate=50")).toEqual([id("flaky")]);
    // The orphan's 0% is synthetic, not measured, so even a zero cutoff drops it.
    expect(await names("&min_success_rate=0")).toEqual([id("flaky")]);
    const orphan = (await (
        await fetchWorker(`/v1/models/${encodeURIComponent(id("orphan"))}`)
    ).json()) as { health: { status: string } };
    expect(orphan.health.status).toBe("down");
});

test("free=true lists only models that cannot cost credits", async () => {
    const owner = `free-${crypto.randomUUID().slice(0, 8)}`;
    const ownerUserId = await createTestUser({ githubUsername: owner });
    const proxy = (
        name: string,
        prices: Record<string, number>,
        paidOnly = false,
    ) => ({
        id: crypto.randomUUID(),
        ownerUserId,
        name,
        title: name,
        type: "proxy" as const,
        baseUrl: "https://provider.example/v1/chat/completions",
        upstreamModel: "test",
        visibility: "public" as const,
        payload: JSON.stringify({
            paidOnly,
            bearerTokenCiphertext: "test-placeholder-not-used-for-generation",
            api: "chat_completions",
            modality: "text",
            imagePricing: "request",
            inputModalities: ["text"],
            perUserRpm: null,
            fallbacks: [],
            prices,
        }),
    });
    const agentId = crypto.randomUUID();
    await drizzle(env.DB)
        .insert(communityEndpoint)
        .values([
            proxy("zero", {}),
            proxy("restricted", {}, true),
            proxy("priced", { promptTextPrice: 0.2 }),
            { ...proxy("scanned", {}), requiredSafetyFeatures: ["privacy"] },
            {
                id: agentId,
                ownerUserId,
                name: "agent",
                title: "agent",
                type: "prompt_agent" as const,
                baseUrl: PROMPT_AGENT_BASE_URL_PLACEHOLDER,
                upstreamModel: agentId,
                visibility: "public" as const,
                payload: JSON.stringify({
                    systemPrompt: "Test",
                    baseModel: "openai/gpt-5.4-nano",
                    mcpServers: [],
                }),
            },
        ]);
    await resetGenerationModelRegistryCache(env);
    const id = (name: string) => `community/${owner}/${name}`;
    const list = async (free: string) =>
        (await (
            await fetchWorker(`/models?source=community&free=${free}`)
        ).json()) as { name: string; pricing: Record<string, unknown> }[];
    const ours = (models: { name: string }[]) =>
        models
            .map((model) => model.name)
            .filter((name) => name.startsWith(`community/${owner}/`))
            .sort();

    const free = await list("true");
    expect(ours(free)).toEqual([id("zero")]);
    // The agent's own price is zero, but its generations bill the caller, and
    // required prompt checks add a scan fee.
    const rest = await list("false");
    expect(ours(rest)).toEqual([
        id("agent"),
        id("priced"),
        id("restricted"),
        id("scanned"),
    ]);
    expect(rest.find((model) => model.name === id("restricted"))).toMatchObject(
        {
            paid_only: true,
            per_user_rpm: 20,
        },
    );
    expect(free.find((model) => model.name === id("zero"))?.pricing).toEqual({
        currency: "pollen",
    });
    // Unlisted cached and cache-write prices are free here, not billed at input.
    expect(
        rest.find((model) => model.name === id("priced"))?.pricing,
    ).toMatchObject({ promptCachedTokens: "0", promptCacheWriteTokens: "0" });
});

test("FLUX 3.1 launch pricing refreshes within the warm catalog cache TTL", async () => {
    type CatalogPrice = Pick<ModelInfo, "pricing" | "pricing_variants"> & {
        name?: string;
        id?: string;
    };
    const model = "black-forest-labs/flux-3-1-image";
    const cutoff = Date.parse("2027-01-01T00:00:00Z");
    const now = vi.spyOn(Date, "now").mockReturnValue(cutoff - 1);
    const registry = await getGenerationModelRegistry(env);
    for (const [time, rate, twoK] of [
        [cutoff - 1, 0.01125, 0.03],
        [cutoff, 0.01125, 0.03],
        [cutoff + 60_000, 0.015, 0.04],
    ]) {
        now.mockReturnValue(time);
        const currentRegistry = await getGenerationModelRegistry(env);
        if (time < cutoff + 60_000) {
            expect(currentRegistry).toBe(registry);
        } else {
            expect(currentRegistry).not.toBe(registry);
        }
        for (const path of [
            "/models",
            "/image/models",
            "/v1/models",
            `/v1/models/${encodeURIComponent(model)}`,
        ]) {
            const response = await fetchWorker(path);
            expect(response.status).toBe(200);
            const body = await response.json<
                CatalogPrice[] | CatalogPrice | { data: CatalogPrice[] }
            >();
            const info = Array.isArray(body)
                ? body.find((info) => info.name === model)
                : "data" in body
                  ? body.data.find((info) => info.id === model)
                  : body;
            expect(Number(info?.pricing.completionImageTokens)).toBeCloseTo(
                rate,
                10,
            );
            if (Array.isArray(body)) {
                expect(
                    Number(
                        info?.pricing_variants?.find(
                            (variant) => variant.name === "2k",
                        )?.pricing.completionImageTokens,
                    ),
                ).toBeCloseTo(twoK, 10);
            }
        }
    }
});

test("model listings carry billing units so agents can price a call", async () => {
    type ListedModel = { id: string; pricing_units?: unknown };
    const list = (await (await fetchWorker("/v1/models")).json()) as {
        data: ListedModel[];
    };
    const registry = await getGenerationModelRegistry(env);
    expect(list.data.length).toBeGreaterThan(0);
    for (const model of list.data) {
        expect(model.pricing_units, model.id).toEqual(
            registry.resolve(model.id)?.info.pricing_units,
        );
    }

    const withUnits = list.data.filter((model) => model.pricing_units);
    expect(withUnits.length).toBeGreaterThan(0);
    for (const model of withUnits) {
        const response = await fetchWorker(
            `/v1/models/${encodeURIComponent(model.id)}`,
        );
        expect(response.status, model.id).toBe(200);
        const retrieved = (await response.json()) as ListedModel;
        expect(retrieved.pricing_units, model.id).toEqual(model.pricing_units);
    }
});

test("model listings expose pricing variants so agents can price long-context calls", async () => {
    type ListedModel = {
        id: string;
        pricing?: Record<string, string>;
        pricing_variants?: {
            name: string;
            label: string;
            description: string;
            pricing: Record<string, string>;
        }[];
        pricing_default_label?: string;
        pricing_dimensions?: {
            key: string;
            label: string;
            unit?: string;
            values: Record<string, string>;
        }[];
    };
    const list = (await (await fetchWorker("/v1/models")).json()) as {
        data: ListedModel[];
    };
    const registry = await getGenerationModelRegistry(env);
    expect(list.data.length).toBeGreaterThan(0);
    for (const model of list.data) {
        const info = registry.resolve(model.id)?.info;
        expect(model.pricing_variants, model.id).toEqual(
            info?.pricing_variants,
        );
        expect(model.pricing_default_label, model.id).toEqual(
            info?.pricing_default_label,
        );
        expect(model.pricing_dimensions, model.id).toEqual(
            info?.pricing_dimensions,
        );
    }

    const withVariants = list.data.filter(
        (model) => model.pricing_variants?.length,
    );
    expect(withVariants.length).toBeGreaterThan(0);
    // The variant must actually change the price, or it is noise: Haiku 5.5
    // bills 5x past 100K prompt tokens, so a 150K-token call priced from the
    // base rate alone would underestimate cost 5x.
    const haiku = withVariants.find(
        (model) => model.id === "anthropic/claude-haiku-5.5",
    );
    expect(haiku, "claude-haiku-5.5 listed with variants").toBeDefined();
    expect(haiku?.pricing_default_label).toBe("≤100K context");
    expect(haiku?.pricing_dimensions?.[0]?.key).toBe("context");
    const longContext = haiku?.pricing_variants?.find(
        (variant) => variant.name === "long_context",
    );
    expect(longContext?.label).toBe("Long context (>100K)");
    const baseRate = Number(haiku?.pricing?.promptTextTokens);
    const variantRate = Number(longContext?.pricing.promptTextTokens);
    expect(baseRate).toBeGreaterThan(0);
    expect(variantRate / baseRate).toBeCloseTo(5, 5);

    for (const model of withVariants) {
        const response = await fetchWorker(
            `/v1/models/${encodeURIComponent(model.id)}`,
        );
        expect(response.status, model.id).toBe(200);
        const retrieved = (await response.json()) as ListedModel;
        expect(retrieved.pricing_variants, model.id).toEqual(
            model.pricing_variants,
        );
        expect(retrieved.pricing_default_label, model.id).toEqual(
            model.pricing_default_label,
        );
        expect(retrieved.pricing_dimensions, model.id).toEqual(
            model.pricing_dimensions,
        );
    }
});

test("native catalogs separate video guidance limits from keyframes", async () => {
    for (const path of ["/models", "/image/models", "/video/models"]) {
        const response = await fetchWorker(path);
        expect(response.status, path).toBe(200);
        const models = (await response.json()) as ModelInfo[];
        expect(
            models.find((m) => m.name === "bytedance/seedance-2.0"),
            path,
        ).toMatchObject({
            max_reference_images: 9,
            video_capabilities: expect.arrayContaining([
                "start_frame",
                "end_frame",
            ]),
            max_reference_videos: 3,
            frame_conflicts: "images",
        });
        expect(
            models.find((m) => m.name === "bytedance/seedance-2.5"),
            path,
        ).toMatchObject({
            max_reference_images: 30,
            video_capabilities: expect.arrayContaining([
                "start_frame",
                "end_frame",
            ]),
            max_reference_videos: 10,
            frame_conflicts: "all",
        });
        for (const name of ["alibaba/happywan", "alibaba/happywan-prime"]) {
            expect(
                models.find((m) => m.name === name),
                name,
            ).toMatchObject({
                frame_conflicts: "all",
                video_tasks: ["auto", "reference", "edit", "extend"],
            });
        }
        const framesOnly = models.find((m) => m.name === "google/veo-3.1-fast");
        expect(framesOnly, path).toBeDefined();
        expect(framesOnly).not.toHaveProperty("frame_conflicts");
        expect(framesOnly?.video_capabilities).toEqual(
            expect.arrayContaining(["start_frame", "end_frame"]),
        );
        expect(framesOnly).not.toHaveProperty("max_reference_images");
        expect(framesOnly).not.toHaveProperty("video_tasks");
    }
});

test("lists and retrieves video guidance limits separately from frame capabilities on /v1/models", async () => {
    type ListedModel = ModelInfo & { id: string };
    const list = (await (await fetchWorker("/v1/models")).json()) as {
        data: ListedModel[];
    };
    const registry = await getGenerationModelRegistry(env);
    expect(list.data.length).toBeGreaterThan(0);

    for (const model of list.data) {
        const info = registry.resolve(model.id)?.info;
        expect(model).not.toHaveProperty("frame_conflicts");
        expect(model.max_reference_images, model.id).toEqual(
            info?.max_reference_images,
        );
        expect(model.max_reference_videos, model.id).toEqual(
            info?.max_reference_videos,
        );
        if (info?.category !== "video") continue;
        const response = await fetchWorker(
            `/v1/models/${encodeURIComponent(model.id)}`,
        );
        expect(response.status, model.id).toBe(200);
        const retrieved = (await response.json()) as ListedModel;
        expect(model.video_capabilities, model.id).toEqual(
            info.video_capabilities,
        );
        expect(retrieved.video_capabilities, model.id).toEqual(
            model.video_capabilities,
        );
        expect(retrieved.max_reference_images, model.id).toEqual(
            model.max_reference_images,
        );
        expect(retrieved).not.toHaveProperty("frame_conflicts");
    }
    expect(
        list.data.find((m) => m.id === "bytedance/seedance-2.0")
            ?.max_reference_images,
    ).toBe(9);
    expect(
        list.data.find((m) => m.id === "bytedance/seedance-2.5")
            ?.max_reference_images,
    ).toBe(30);
    expect(
        list.data.find((m) => m.id === "google/veo-3.1-fast"),
    ).not.toHaveProperty("max_reference_images");
});

test("lists and retrieves the same image output format contracts", async () => {
    const textAndImage = ["text", "image"];
    const svg = { svg: { mode: "native", input_modalities: textAndImage } };
    const gif = {
        mode: "selectable",
        input_modalities: ["text"],
        frame_defaults: { frame_count: 8, frame_duration_ms: 120 },
    };
    const expected = [
        ["recraft/recraft-v4.1-vector", svg],
        ["ideogram-ai/ideogram-vector-1", svg],
        ["quiverai/arrow-2", svg],
        [
            "recraft/recraft-v4.1-pro-vector",
            { svg: { mode: "native", input_modalities: ["text"] } },
        ],
        [
            "hotshotco/hotshot-xl",
            { gif: { mode: "native", input_modalities: ["text"] } },
        ],
        [
            "openai/gpt-image-2.6-flare",
            {
                png: { mode: "default", input_modalities: textAndImage },
                webp: { mode: "selectable", input_modalities: textAndImage },
                gif,
            },
        ],
        [
            "openai/gpt-image-2.6-sunburst",
            {
                jpeg: { mode: "default", input_modalities: textAndImage },
                gif,
            },
        ],
    ] as const;
    for (const path of ["/models", "/image/models", "/v1/models"]) {
        const response = await fetchWorker(path);
        expect(response.status).toBe(200);
        const body = (await response.json()) as
            | ModelInfo[]
            | { data: (ModelInfo & { id: string })[] };
        const entries = Array.isArray(body) ? body : body.data;
        for (const [id, formats] of expected) {
            expect(
                entries.find((m) => ("id" in m ? m.id : m.name) === id)
                    ?.output_formats,
                path,
            ).toEqual(formats);
        }
    }
    for (const [id, formats] of expected) {
        const response = await fetchWorker(
            `/v1/models/${encodeURIComponent(id)}`,
        );
        expect(response.status).toBe(200);
        expect(((await response.json()) as ModelInfo).output_formats).toEqual(
            formats,
        );
    }
});

test("lists and retrieves the same aspect ratio and size limits", async () => {
    const kling = ["16:9", "9:16", "1:1"];
    const wide = [...kling, "4:3", "3:4", "21:9"];
    const expected = [
        ["alibaba/happywan", { aspect_ratios: wide }],
        ["alibaba/happywan-prime", { aspect_ratios: wide }],
        ["bytedance/seedance-2.0", { aspect_ratios: wide }],
        ["alibaba/happyhorse-1.1", { aspect_ratios: [...wide, "9:21"] }],
        ["mirelo/sfx-2.0", { aspect_ratios: [] }],
        ["heygen/heygen-avatar-6", { aspect_ratios: [] }],
        ["heygen/heygen-avatar-6-turbo", { aspect_ratios: [] }],
        ["kwaivgi/kling-v3.0-std", { aspect_ratios: kling }],
        ["kwaivgi/kling-v3.0-pro", { aspect_ratios: kling }],
        [
            "kwaivgi/kling-v4.0-flash",
            { aspect_ratios: [...kling, "4:3", "3:4", "21:9"] },
        ],
        ["prunaai/p-video-2-pro-replace", { aspect_ratios: [] }],
        ["prunaai/p-video-2-pro-lipsync", { aspect_ratios: [] }],
        ["prunaai/p-video-upscale", { aspect_ratios: [] }],
        ["minimax/minimax-h3", { aspect_ratios: ["16:9"] }],
        ["google/gemini-omni-1.2-flash", { aspect_ratios: ["16:9", "9:16"] }],
        ["hotshotco/hotshot-xl", { sizes: ["512x512"] }],
        ["inferenceport-ai/lightning-image-turbo", { sizes: ["1024x1024"] }],
    ] as const;
    const limits = (model?: ModelInfo) => ({
        aspect_ratios: model?.aspect_ratios,
        sizes: model?.sizes,
    });
    for (const path of ["/models", "/image/models", "/v1/models"]) {
        const response = await fetchWorker(path);
        expect(response.status).toBe(200);
        const body = (await response.json()) as
            | ModelInfo[]
            | { data: (ModelInfo & { id: string })[] };
        const entries = Array.isArray(body) ? body : body.data;
        for (const [id, fields] of expected) {
            expect(
                limits(entries.find((m) => ("id" in m ? m.id : m.name) === id)),
                path,
            ).toEqual({
                aspect_ratios: undefined,
                sizes: undefined,
                ...fields,
            });
        }
    }
    for (const [id, fields] of expected) {
        const response = await fetchWorker(
            `/v1/models/${encodeURIComponent(id)}`,
        );
        expect(response.status).toBe(200);
        expect(limits((await response.json()) as ModelInfo)).toEqual({
            aspect_ratios: undefined,
            sizes: undefined,
            ...fields,
        });
    }
});

test("lists and retrieves the same audio input contracts", async () => {
    const audioFields = (model?: ModelInfo) => ({
        max_reference_audios: model?.max_reference_audios,
        audio_input_constraints: model?.audio_input_constraints,
        max_input_chars: model?.max_input_chars,
        transcription_options: model?.transcription_options,
    });
    const musicFields = {
        ...audioFields(),
        max_reference_audios: 1,
        audio_input_constraints: {
            min_seconds: 10,
            max_seconds: 600,
            max_bytes: 20_971_520,
        },
    };
    const referenceAudioFields = {
        ...audioFields(),
        max_reference_audios: 1,
        audio_input_constraints: { max_bytes: 20_971_520 },
    };
    const audioModels = [
        ["elevenlabs/music-v2", musicFields],
        ["elevenlabs/music-v2.5", musicFields],
        // The Voice Changer API accepted a clip over the documented five minutes.
        [
            "elevenlabs/eleven-multilingual-sts-v2",
            {
                ...audioFields(),
                audio_input_constraints: { max_bytes: 52_428_800 },
            },
        ],
        [
            "elevenlabs/voice-isolator",
            {
                ...audioFields(),
                audio_input_constraints: {
                    min_seconds: 4.6,
                    max_bytes: 52_428_800,
                },
            },
        ],
        [
            "elevenlabs/stem-separation",
            {
                ...audioFields(),
                audio_input_constraints: { max_bytes: 52_428_800 },
            },
        ],
        ["stability-ai/stable-audio-3-medium", referenceAudioFields],
        ["stability-ai/stable-audio-3", referenceAudioFields],
        // Rejects language and prompt.
        [
            "microsoft/mai-transcribe-2",
            { ...audioFields(), transcription_options: [] },
        ],
        [
            "openai/gpt-transcribe",
            { ...audioFields(), transcription_options: ["language", "prompt"] },
        ],
        [
            "elevenlabs/scribe-v2",
            { ...audioFields(), transcription_options: ["language"] },
        ],
        ["zyphra/zonos3-mini", referenceAudioFields],
        ["sesame/csm-1b", { ...audioFields(), max_input_chars: 200 }],
        ["hexgrad/kokoro-82m", { ...audioFields(), max_input_chars: 10_000 }],
    ] as const;
    const expected = [
        ...audioModels,
        [
            "bytedance/seedance-2.0",
            {
                ...audioFields(),
                max_reference_audios: 3,
                audio_input_constraints: {
                    max_total_seconds: 15,
                    requires_reference_visual: true,
                },
            },
        ],
        [
            "minimax/minimax-h3-max",
            {
                ...audioFields(),
                max_reference_audios: 3,
                audio_input_constraints: {
                    min_seconds: 2,
                    max_seconds: 15,
                    max_total_seconds: 15,
                },
            },
        ],
    ] as const;
    for (const path of ["/models", "/v1/models", "/audio/models"]) {
        const response = await fetchWorker(path);
        expect(response.status).toBe(200);
        const body = (await response.json()) as
            | ModelInfo[]
            | { data: (ModelInfo & { id: string })[] };
        const entries = Array.isArray(body) ? body : body.data;
        const listed = path === "/audio/models" ? audioModels : expected;
        for (const [id, fields] of listed) {
            const entry = entries.find(
                (m) => ("id" in m ? m.id : m.name) === id,
            );
            expect(entry, `${path} ${id}`).toBeDefined();
            expect(audioFields(entry), `${path} ${id}`).toEqual(fields);
        }
    }
    for (const [id, fields] of expected) {
        const response = await fetchWorker(
            `/v1/models/${encodeURIComponent(id)}`,
        );
        expect(response.status).toBe(200);
        expect(audioFields((await response.json()) as ModelInfo), id).toEqual(
            fields,
        );
    }
});

test("omits unspecified audio input limits", async () => {
    const response = await fetchWorker("/models");
    expect(response.status).toBe(200);
    const models = (await response.json()) as ModelInfo[];
    const model = models.find((entry) => entry.name === "openai/tts-1");
    expect(model?.max_input_chars).toBeUndefined();
    expect(model?.audio_input_constraints).toBeUndefined();
});

test("retrieves a model by canonical ID", async () => {
    const response = await fetchWorker(
        `/v1/models/${encodeURIComponent("openai/gpt-5-nano")}`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.id).toBe("openai/gpt-5-nano");
    expect(body.object).toBe("model");
    expect(typeof body.created).toBe("number");
    // Stable registry metadata, not the request wall clock
    expect(body.created as number).toBeLessThanOrEqual(
        Math.floor(Date.now() / 1000),
    );
    expect(typeof body.owned_by).toBe("string");
    expect(body).toMatchObject({
        aliases: expect.any(Array),
        category: "text",
        community: false,
        tags: [{ name: "text" }],
        title: expect.any(String),
    });
});

test("retrieves a canonical ID with an unencoded slash", async () => {
    const response = await fetchWorker("/v1/models/openai/gpt-5-nano");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { id: string };
    expect(body.id).toBe("openai/gpt-5-nano");
});

test("retrieves a publisher-qualified canonical ID", async ({ paidApiKey }) => {
    const model = "z-ai/glm-5.3-flash";
    const response = await fetchWorker(
        `/v1/models/${encodeURIComponent(model)}`,
        {
            headers: { Authorization: `Bearer ${paidApiKey}` },
        },
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { id: string };
    expect(body.id).toBe(model);
});

test("resolves an alias to the canonical ID with identical metadata", async () => {
    const byAlias = await fetchWorker("/v1/models/gpt-5-nano");
    expect(byAlias.status).toBe(200);
    const aliasBody = (await byAlias.json()) as {
        id: string;
        created: number;
    };
    expect(aliasBody.id).toBe("openai/gpt-5-nano");

    const byId = await fetchWorker(
        `/v1/models/${encodeURIComponent("openai/gpt-5-nano")}`,
    );
    const idBody = (await byId.json()) as { created: number };
    expect(aliasBody.created).toBe(idBody.created);
});

test("retrieve matches the list entry exactly (shared mapper)", async () => {
    const listResponse = await fetchWorker("/v1/models");
    expect(listResponse.status).toBe(200);
    const list = (await listResponse.json()) as {
        data: Record<string, unknown>[];
    };
    const registry = await getGenerationModelRegistry(env);
    for (const model of list.data) {
        const entry = registry.resolve(String(model.id));
        expect(entry).not.toBeNull();
        expect(model.top_provider).toEqual({
            max_completion_tokens: entry?.info.max_completion_tokens ?? null,
        });
        expect(model).not.toHaveProperty("max_completion_tokens");
    }
    const listed = list.data.find((m) => m.id === "openai/gpt-5-nano");
    expect(listed).toBeDefined();

    const retrieveResponse = await fetchWorker(
        `/v1/models/${encodeURIComponent("openai/gpt-5-nano")}`,
    );
    const retrieved = (await retrieveResponse.json()) as Record<
        string,
        unknown
    >;
    expect(retrieved).toEqual(listed);
});

test("accepts client-safe model filter headers", async () => {
    const response = await fetchWorker("/text/models", {
        headers: { "Pollinations-Model-Source": "official" },
    });

    expect(response.status).toBe(200);
    const models = (await response.json()) as {
        name: string;
        community: boolean;
    }[];
    expect(models.length).toBeGreaterThan(0);
    expect(models.every(({ community }) => community === false)).toBe(true);
});

test("rejects invalid discovery filters", async () => {
    const responses = await Promise.all([
        fetchWorker("/models?source=other"),
        fetchWorker("/models?reliability=other"),
        fetchWorker("/models", {
            headers: { "Pollinations-Model-Reliability": "other" },
        }),
        fetchWorker("/models", {
            headers: { "Pollinations-Model-Source": "other" },
        }),
    ]);

    expect(responses.every(({ status }) => status === 400)).toBe(true);
});

test("exposes supported Chat parameters across rich listings", async () => {
    const responses = await Promise.all([
        fetchWorker("/models"),
        fetchWorker("/text/models"),
    ]);
    const listings = await Promise.all(
        responses.map(async (response) => {
            expect(response.status).toBe(200);
            return (await response.json()) as Record<string, unknown>[];
        }),
    );

    for (const models of listings) {
        for (const model of models.filter(
            (m) => m.category === "text" && !m.community,
        )) {
            expect(model.supported_parameters, String(model.name)).toEqual(
                expect.any(Array),
            );
            expect(model, String(model.name)).not.toHaveProperty(
                "default_parameters",
            );
        }
        const byName = (name: string) =>
            models.find((model) => model.name === name);
        expect(byName("openai/gpt-5.4")).toMatchObject({
            supported_parameters: expect.not.arrayContaining([
                "temperature",
                "top_p",
            ]),
        });
        expect(byName("openai/gpt-oss-20b")).toMatchObject({
            supported_parameters: expect.arrayContaining([
                "temperature",
                "top_p",
            ]),
        });
        expect(byName("anthropic/claude-sonnet-4.6")).toMatchObject({
            supported_parameters: expect.arrayContaining([
                "temperature",
                "top_p",
                "reasoning_effort",
            ]),
        });
    }
});

test("keeps supported Chat parameters identical for aliases and list entries", async () => {
    const listResponse = await fetchWorker("/v1/models");
    expect(listResponse.status).toBe(200);
    const list = (await listResponse.json()) as {
        data: Record<string, unknown>[];
    };
    const listed = list.data.find((model) => model.id === "openai/gpt-5.4");
    expect(listed).toBeDefined();
    expect(listed).not.toHaveProperty("default_parameters");

    const aliasResponse = await fetchWorker("/v1/models/gpt-5.4");
    expect(aliasResponse.status).toBe(200);
    const alias = (await aliasResponse.json()) as Record<string, unknown>;
    expect(alias.id).toBe("openai/gpt-5.4");
    expect(alias.supported_parameters).toEqual(listed?.supported_parameters);
    expect(alias).not.toHaveProperty("default_parameters");
});

test("advertises Responses for native and Chat-adapted text models", async () => {
    for (const model of ["qwen-large", "claude"]) {
        const response = await fetchWorker(`/v1/models/${model}`);
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
            supported_endpoints: expect.arrayContaining([
                "/v1/chat/completions",
                "/v1/responses",
            ]),
        });
    }
});

test("returns 404 for an unknown model", async () => {
    const response = await fetchWorker("/v1/models/does-not-exist-xyz");
    expect(response.status).toBe(404);
});

test("retired Nova models and aliases disappear from catalogs and cannot generate", async ({
    paidApiKey,
}) => {
    const retiredModels = [
        {
            category: "image",
            ids: ["amazon/nova-canvas-v1", "amazon-nova-canvas", "nova-canvas"],
        },
        {
            category: "video",
            ids: ["amazon/nova-reel-v1", "amazon-nova-reel", "nova-reel"],
        },
    ] as const;

    for (const path of [
        "/models",
        "/image/models",
        "/video/models",
        "/v1/models",
    ]) {
        const response = await fetchWorker(path);
        expect(response.status, path).toBe(200);
        const body = (await response.json()) as
            | { data: { id: string }[] }
            | { name: string }[];
        const ids = Array.isArray(body)
            ? body.map((model) => model.name)
            : body.data.map((model) => model.id);
        for (const retired of retiredModels) {
            for (const id of retired.ids) {
                expect(ids, path).not.toContain(id);
            }
        }
    }

    for (const retired of retiredModels) {
        for (const id of retired.ids) {
            const lookup = await fetchWorker(
                `/v1/models/${encodeURIComponent(id)}`,
            );
            expect(lookup.status, id).toBe(404);

            const generation = await fetchWorker(
                `/${retired.category}/retired-model?model=${encodeURIComponent(id)}`,
                { headers: { Authorization: `Bearer ${paidApiKey}` } },
            );
            expect(generation.status, id).toBe(400);
            expect(await generation.text()).toContain("Invalid model or alias");

            const compatible = await fetchWorker("/v1/images/generations", {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${paidApiKey}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ model: id, prompt: "retired model" }),
            });
            expect(compatible.status, id).toBe(400);
            expect(await compatible.text()).toContain("Invalid model or alias");
        }
    }
});

test("returns 404 when API key permissions exclude the model", async ({
    restrictedApiKey,
}) => {
    const excluded = await fetchWorker("/v1/models/whisper-1", {
        headers: { Authorization: `Bearer ${restrictedApiKey}` },
    });
    expect(excluded.status).toBe(404);

    const allowed = await fetchWorker(
        `/v1/models/${encodeURIComponent(RESTRICTED_TEXT_TEST_MODEL)}`,
        {
            headers: { Authorization: `Bearer ${restrictedApiKey}` },
        },
    );
    expect(allowed.status).toBe(200);
});

test.for([
    ["krea", "krea/krea-2-medium"],
    ["gpt-5-nano", "openai/gpt-5-nano"],
] as const)(
    "hides paid-only model %s from callers without paid balance",
    async ([alias, model], { apiKey, paidApiKey }) => {
        const path = `/v1/models/${alias}`;
        const withoutBalance = await fetchWorker(path, {
            headers: { Authorization: `Bearer ${apiKey}` },
        });
        expect(withoutBalance.status).toBe(404);

        const withBalance = await fetchWorker(path, {
            headers: { Authorization: `Bearer ${paidApiKey}` },
        });
        expect(withBalance.status).toBe(200);
        const body = (await withBalance.json()) as { id: string };
        expect(body.id).toBe(model);
    },
);

test("shows Grok 4.6 to callers without paid balance", async ({ apiKey }) => {
    const response = await fetchWorker("/v1/models/grok-4.6", {
        headers: { Authorization: `Bearer ${apiKey}` },
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { id: string };
    expect(body.id).toBe("x-ai/grok-4.6");
});

test("applies the same 404 rule to aliases of hidden models", async ({
    apiKey,
}) => {
    const response = await fetchWorker("/v1/models/krea-2", {
        headers: { Authorization: `Bearer ${apiKey}` },
    });
    expect(response.status).toBe(404);
});

test("advertises reasoning capability for Azure GPT models that accept reasoning_effort", async () => {
    const response = await fetchWorker("/v1/models");
    expect(response.status).toBe(200);
    const list = (await response.json()) as {
        data: { id: string; capabilities?: string[] }[];
    };
    for (const id of [
        "openai/gpt-5.4-nano",
        "openai/gpt-5-nano",
        "openai/gpt-5.4-mini",
    ]) {
        const entry = list.data.find((model) => model.id === id);
        expect(entry, id).toBeDefined();
        expect(entry?.capabilities, id).toEqual(
            expect.arrayContaining(["reasoning"]),
        );
    }
});

test("video models advertise the durations they accept", async () => {
    type ListedModel = {
        id: string;
        category: string;
        video_capabilities?: string[];
        min_duration?: number;
        max_duration?: number;
        default_duration?: number;
        allowed_durations?: number[];
    };
    const list = (await (await fetchWorker("/v1/models")).json()) as {
        data: ListedModel[];
    };
    const registry = await getGenerationModelRegistry(env);
    const videos = list.data.filter((model) => model.category === "video");
    expect(videos.length).toBeGreaterThan(0);
    for (const model of videos) {
        const info = registry.resolve(model.id)?.info;
        expect(model.video_capabilities, model.id).toEqual(
            info?.video_capabilities,
        );
        expect(model.min_duration, model.id).toBe(info?.min_duration);
        expect(model.max_duration, model.id).toBe(info?.max_duration);
        expect(model.default_duration, model.id).toBe(info?.default_duration);
        expect(model.allowed_durations, model.id).toEqual(
            info?.allowed_durations,
        );
    }
});

test("speech models advertise the voices they accept", async () => {
    type ListedModel = { id: string; category: string; voices?: string[] };
    const list = (await (await fetchWorker("/v1/models")).json()) as {
        data: ListedModel[];
    };
    const registry = await getGenerationModelRegistry(env);
    const audio = list.data.filter((model) => model.category === "audio");
    expect(audio.some((model) => model.voices?.length)).toBe(true);
    for (const model of audio) {
        expect(model.voices, model.id).toEqual(
            registry.resolve(model.id)?.info?.voices,
        );
    }
});

test("media models advertise the resolutions they accept", async () => {
    type ListedModel = { id: string; resolutions?: string[] };
    const list = (await (await fetchWorker("/v1/models")).json()) as {
        data: ListedModel[];
    };
    const registry = await getGenerationModelRegistry(env);
    expect(list.data.length).toBeGreaterThan(0);
    for (const model of list.data) {
        expect(model.resolutions, model.id).toEqual(
            registry.resolve(model.id)?.info.resolutions,
        );
    }
    const withResolutions = list.data.filter(
        (model) => model.resolutions?.length,
    );
    expect(withResolutions.length).toBeGreaterThan(0);
    for (const model of withResolutions) {
        const response = await fetchWorker(
            `/v1/models/${encodeURIComponent(model.id)}`,
        );
        expect(response.status, model.id).toBe(200);
        const retrieved = (await response.json()) as ListedModel;
        expect(retrieved.resolutions, model.id).toEqual(model.resolutions);
    }
});

test("model listings expose pricing adjustments so agents can see Gemini surcharges", async () => {
    type Adjustment = {
        name: string;
        price: string;
        quantity: number;
        unit: string;
    };
    type ListedModel = { id: string; pricing_adjustments?: Adjustment[] };
    const list = (await (await fetchWorker("/v1/models")).json()) as {
        data: ListedModel[];
    };
    const registry = await getGenerationModelRegistry(env);
    expect(list.data.length).toBeGreaterThan(0);
    for (const model of list.data) {
        expect(model.pricing_adjustments, model.id).toEqual(
            registry.resolve(model.id)?.info.pricing_adjustments,
        );
    }
    const withAdjustments = list.data.filter(
        (model) => model.pricing_adjustments,
    );
    expect(withAdjustments.length).toBeGreaterThan(0);
    // Gemini search grounding carries a per-query surcharge on top of the
    // token price; an agent must see it before choosing the model.
    const search = withAdjustments.find((model) =>
        model.pricing_adjustments?.some(
            (adjustment) =>
                adjustment.name === "google.gemini_3.search_query.v1",
        ),
    );
    expect(
        search,
        "a listed model carries the Gemini search surcharge",
    ).toBeDefined();
    const searchCharge = search?.pricing_adjustments?.find(
        (adjustment) => adjustment.name === "google.gemini_3.search_query.v1",
    );
    expect(searchCharge?.price).toBe("14");
    expect(searchCharge?.quantity).toBe(1000);
    expect(searchCharge?.unit).toBe("search queries");
    for (const model of withAdjustments) {
        const response = await fetchWorker(
            `/v1/models/${encodeURIComponent(model.id)}`,
        );
        expect(response.status, model.id).toBe(200);
        const retrieved = (await response.json()) as ListedModel;
        expect(retrieved.pricing_adjustments, model.id).toEqual(
            model.pricing_adjustments,
        );
    }
});

test("model listings expose is_specialized so agents can tell specialist models from general-purpose ones", async () => {
    type ListedModel = { id: string; is_specialized?: boolean };
    const list = (await (await fetchWorker("/v1/models")).json()) as {
        data: ListedModel[];
    };
    const registry = await getGenerationModelRegistry(env);
    expect(list.data.length).toBeGreaterThan(0);
    for (const model of list.data) {
        expect(model.is_specialized, model.id).toEqual(
            registry.resolve(model.id)?.info.is_specialized || undefined,
        );
    }
    const specializedModels = list.data.filter((model) => model.is_specialized);
    expect(specializedModels.length).toBeGreaterThan(0);
    // A decision model answers with choices, not free text — it must be flagged.
    const decisionModel = specializedModels.find(
        (model) => model.id === "typesafe/jev-1.14",
    );
    expect(decisionModel?.is_specialized, "typesafe/jev-1.14").toBe(true);
    // A general-purpose model and an unmarked model both omit the field.
    const generalModel = list.data.find(
        (model) => model.id === "openai/gpt-5.4-nano",
    );
    expect(generalModel?.is_specialized, "openai/gpt-5.4-nano").toBeUndefined();
    const unmarkedModel = list.data.find(
        (model) => model.id === "tongyi-mai/z-image-turbo",
    );
    expect(
        unmarkedModel?.is_specialized,
        "tongyi-mai/z-image-turbo",
    ).toBeUndefined();
    const response = await fetchWorker("/v1/models/typesafe%2Fjev-1.14");
    expect(response.status, "typesafe/jev-1.14").toBe(200);
    const retrieved = (await response.json()) as ListedModel;
    expect(retrieved.is_specialized, "typesafe/jev-1.14").toBe(true);
});
test("experimental models advertise that they are alpha", async () => {
    type ListedModel = { id: string; alpha?: boolean };
    const list = (await (await fetchWorker("/v1/models")).json()) as {
        data: ListedModel[];
    };
    const registry = await getGenerationModelRegistry(env);
    expect(list.data.length).toBeGreaterThan(0);
    for (const model of list.data) {
        expect(model.alpha, model.id).toEqual(
            registry.resolve(model.id)?.info.alpha || undefined,
        );
    }
    const alphaModels = list.data.filter((model) => model.alpha);
    expect(alphaModels.length).toBeGreaterThan(0);
    const first = alphaModels[0];
    const response = await fetchWorker(
        `/v1/models/${encodeURIComponent(first.id)}`,
    );
    expect(response.status, first.id).toBe(200);
    const retrieved = (await response.json()) as ListedModel;
    expect(retrieved.alpha, first.id).toBe(true);
});
