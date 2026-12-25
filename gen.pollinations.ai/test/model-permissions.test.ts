import { env, SELF } from "cloudflare:test";
import { apikey, user as userTable } from "@shared/db/better-auth.ts";
import { MCP_SERVERS } from "@shared/registry/mcp.ts";
import { getAudioModelsInfo } from "@shared/registry/model-info.ts";
import { isModelCategory } from "@shared/registry/model-permissions.ts";
import {
    calculatePrice,
    getRegistryModelDefinition,
    getVisibleTextModels,
    resolveModelName,
} from "@shared/registry/registry.ts";
import {
    createTestApiKey,
    RESTRICTED_IMAGE_TEST_MODEL,
    RESTRICTED_TEST_CATEGORIES,
    RESTRICTED_TEXT_TEST_MODEL,
    test,
} from "@shared/test/fixtures/index.ts";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { expect } from "vitest";
import { type AuthEnv, authFromSnapshot } from "../src/middleware/auth.ts";
import {
    resolveModel,
    resolveModelDefinition,
} from "../src/middleware/model.ts";
import { TEXT_BALANCE_NOTICE_ENABLED } from "../src/middleware/text-balance-notice.ts";

async function fetchWorker(path: string, init: RequestInit = {}) {
    return SELF.fetch(new Request(`https://gen.pollinations.ai${path}`, init));
}

test("Lipsync requires paid credit and advertises audio and video inputs", async ({
    apiKey,
    paidApiKey,
}) => {
    const model = "prunaai/p-video-2-pro-lipsync";
    const [denied, publicCatalog, paidCatalog] = await Promise.all([
        fetchWorker(
            `/video/lip-sync?model=${model}&reference_videos=https%3A%2F%2Fexample.com%2Fsource.mp4&reference_audios=https%3A%2F%2Fexample.com%2Fspeech.wav`,
            {
                headers: { authorization: `Bearer ${apiKey}` },
            },
        ),
        fetchWorker("/image/models", {
            headers: { authorization: `Bearer ${apiKey}` },
        }),
        fetchWorker("/image/models", {
            headers: { authorization: `Bearer ${paidApiKey}` },
        }),
    ]);
    expect(denied.status).toBe(402);
    const unpaidModels = (await publicCatalog.json()) as { name: string }[];
    const paidModels = (await paidCatalog.json()) as { name: string }[];
    expect(unpaidModels.some((item) => item.name === model)).toBe(false);
    expect(paidModels.find((item) => item.name === model)).toMatchObject({
        paid_only: true,
        input_modalities: ["video", "audio"],
        output_modalities: ["video", "audio"],
    });
});

for (const variant of ["flare", "sunburst"]) {
    const model = `openai/gpt-image-2.6-${variant}`;
    test(`${model} requires paid credit and hides its fallback`, async ({
        apiKey,
        paidApiKey,
    }) => {
        const headers = { Authorization: `Bearer ${apiKey}` };
        const denied = await fetchWorker(
            `/image/paid-only-check?model=${model}`,
            { headers },
        );
        expect(denied.status).toBe(402);
        const internal = await fetchWorker(
            `/image/hidden-route-check?model=${model}:fal`,
            { headers },
        );
        expect(internal.status).toBe(400);
        const unpaidCatalog = await fetchWorker("/image/models", { headers });
        expect(
            ((await unpaidCatalog.json()) as { name: string }[]).some(
                (item) => item.name === model,
            ),
        ).toBe(false);
        const catalog = await fetchWorker("/image/models", {
            headers: { Authorization: `Bearer ${paidApiKey}` },
        });
        const models = (await catalog.json()) as {
            name: string;
            paid_only: boolean;
            aliases: string[];
        }[];
        expect(models.find((item) => item.name === model)).toMatchObject({
            paid_only: true,
            aliases: [],
        });
        expect(models.some((item) => item.name === `${model}:fal`)).toBe(false);
    });
}

test("retires MiMo V2.5 Pro and its aliases from chat and discovery", async ({
    paidApiKey,
}) => {
    const headers = {
        Authorization: `Bearer ${paidApiKey}`,
        "Content-Type": "application/json",
    };
    const retired = [
        "xiaomi/mimo-v2.5-pro",
        "mimo-pro",
        "mimo-2.5-pro",
        "mimo-v2.5-pro",
    ];
    for (const model of retired) {
        const response = await fetchWorker("/v1/chat/completions", {
            method: "POST",
            headers,
            body: JSON.stringify({
                model,
                messages: [{ role: "user", content: "Hello" }],
            }),
        });
        expect(response.status, model).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
            error: {
                message: expect.stringContaining(
                    `Invalid model or alias: "${model}"`,
                ),
            },
        });
    }

    const catalog = await fetchWorker("/text/models", { headers });
    expect(catalog.status).toBe(200);
    const models = (await catalog.json()) as {
        name: string;
        aliases: string[];
    }[];
    const identifiers = models.flatMap(({ name, aliases }) => [
        name,
        ...aliases,
    ]);
    for (const model of retired) expect(identifiers).not.toContain(model);
    expect(
        models.find(({ name }) => name === "xiaomi/mimo-v2.6-pro"),
    ).toMatchObject({ aliases: [] });
});

test.for([
    [
        "nvidia/nemotron-3.5-lightning:classic",
        "nvidia/nemotron-3.5-lightning:classic",
        "text",
    ],
    // The Classic image API asks for DreamShaper by this alias
    ["lykon/dreamshaper-8-lcm", "sana", "image"],
] as const)(
    "the Classic model %s exists only for its owner",
    async ([model, requested, kind], { apiKey }) => {
        const { ownerUserId } = getRegistryModelDefinition(model);
        expect(ownerUserId).toBeDefined();
        await expect(
            resolveModelDefinition(
                requested,
                `generate.${kind}`,
                env,
                ownerUserId,
            ),
        ).resolves.toMatchObject({ resolved: model });
        const denied = await fetchWorker(
            `/${kind}/owner-check?model=${requested}`,
            { headers: { Authorization: `Bearer ${apiKey}` } },
        );
        expect(denied.status).toBe(400);
        expect(await denied.text()).toContain("Invalid model or alias");
    },
);

test("HEAD and GET validate the same query model before generation", async ({
    apiKey,
    paidApiKey,
}) => {
    const cases = [
        [
            "/image/head-model-check?model=openai/gpt-image-2.6-flare",
            apiKey,
            402,
        ],
        ["/image/head-model-check?model=openai/gpt-5.4-nano", paidApiKey, 400],
        [
            "/audio/head-model-check?model=openai/gpt-image-2.6-flare",
            paidApiKey,
            400,
        ],
        [
            "/text/head-model-check?model=unknown-head-regression-model",
            paidApiKey,
            400,
        ],
        [
            "/image/head-model-check?model=unknown-head-regression-model",
            paidApiKey,
            400,
        ],
        [
            "/audio/head-model-check?model=unknown-head-regression-model",
            paidApiKey,
            400,
        ],
    ] as const;
    for (const [path, key, status] of cases) {
        for (const method of ["GET", "HEAD"]) {
            const response = await fetchWorker(path, {
                method,
                headers: { Authorization: `Bearer ${key}` },
            });
            expect(response.status, `${method} ${path}`).toBe(status);
            if (method === "HEAD") expect(await response.text()).toBe("");
        }
    }
});

test("rejects the retired Grok Imagine Pro ID and aliases", async ({
    paidApiKey,
}) => {
    for (const model of [
        "x-ai/grok-imagine-image-quality",
        "grok-aurora",
        "aurora",
        "grok-imagine-image-quality",
        "grok-imagine-image-pro",
        "grok-imagine-pro",
    ]) {
        const response = await fetchWorker(
            `/image/retired-model-check?model=${encodeURIComponent(model)}`,
            { headers: { Authorization: `Bearer ${paidApiKey}` } },
        );
        expect(response.status, model).toBe(400);
        expect(await response.text()).toContain(`Invalid model or alias`);
    }
});

test("banned app owners block direct keys and existing BYOP keys", async () => {
    const owner = await createTestApiKey();
    const caller = await createTestApiKey();
    const db = drizzle(env.DB);
    await db
        .update(apikey)
        .set({ byopClientKeyId: owner.id })
        .where(eq(apikey.id, caller.id));
    await db
        .update(userTable)
        .set({ banned: true })
        .where(eq(userTable.id, owner.userId));
    for (const key of [owner.key, caller.key]) {
        expect(
            (
                await fetchWorker("/v1/models", {
                    headers: { Authorization: `Bearer ${key}` },
                })
            ).status,
        ).toBe(403);
    }
    await db
        .update(userTable)
        .set({ banned: false })
        .where(eq(userTable.id, owner.userId));
    expect(
        (
            await fetchWorker("/v1/models", {
                headers: { Authorization: `Bearer ${caller.key}` },
            })
        ).status,
    ).toBe(200);
});

test("catalog metadata exposes publisher rather than author or brand", async () => {
    const response = await fetchWorker("/models");
    expect(response.status).toBe(200);
    const models = (await response.json()) as Record<string, unknown>[];
    expect(models.length).toBeGreaterThan(0);
    for (const model of models) {
        expect(typeof model.publisher).toBe("string");
        expect(model).not.toHaveProperty("author");
        expect(model).not.toHaveProperty("brand");
    }
});

test("model IDs and aliases are saved as canonical model IDs beside categories", async () => {
    const { id } = await createTestApiKey({
        allowedModels: ["nanobanana2", RESTRICTED_TEXT_TEST_MODEL, "audio"],
    });
    const [stored] = await drizzle(env.DB)
        .select({ permissions: apikey.permissions })
        .from(apikey)
        .where(eq(apikey.id, id));
    expect(JSON.parse(stored.permissions ?? "null")).toEqual({
        models: [
            "audio",
            resolveModelName("nanobanana2"),
            resolveModelName(RESTRICTED_TEXT_TEST_MODEL),
        ],
    });
    await expect(
        createTestApiKey({ allowedModels: ["not-a-model"] }),
    ).rejects.toThrow("is not a model category");
});

function modelAccessApp(models: string[]) {
    const app = new Hono<AuthEnv>();
    app.use(
        "*",
        authFromSnapshot({
            user: { id: "permission-test", tier: "seed" },
            apiKey: { id: "test", permissions: { models } },
        }),
    );
    app.get("/:category/:model", (c) => {
        const model = c.req.param("model");
        const alias = c.req.query("alias");
        c.set("model", {
            requested: model,
            resolved: model,
            definition: {
                category: c.req.param("category") as "image" | "text",
                aliases: alias ? [alias] : [],
            },
        });
        c.var.auth.requireModelAccess();
        return c.text("ok");
    });
    return app;
}

test("a category allows every model in it and nothing else", async () => {
    const app = modelAccessApp(["image"]);
    expect((await app.request("/image/any-image-model")).status).toBe(200);
    const denied = await app.request("/text/openai");
    expect(denied.status).toBe(403);
    expect(await denied.text()).toBe(
        "Model 'openai' is not allowed for this API key, which is limited to image. Allow it at https://enter.pollinations.ai/grant?id=test&category=text&ref=agent_grant",
    );
});

test("a text key lists the safety models and a safety key lists only them", async () => {
    const safetyModels = [
        "amazon/bedrock-guardrails",
        "qwen/qwen3guard-gen-8b",
    ];
    const listed = async (category: string, path: string) => {
        const { key } = await createTestApiKey({
            allowedModels: [category],
            user: { packBalance: 1 },
        });
        const response = await fetchWorker(path, {
            headers: { Authorization: `Bearer ${key}` },
        });
        const models = (await response.json()) as { name: string }[];
        return models.map(({ name }) => name);
    };
    for (const path of ["/models", "/text/models"]) {
        expect(await listed("text", path)).toEqual(
            expect.arrayContaining(safetyModels),
        );
        expect((await listed("safety", path)).sort()).toEqual(safetyModels);
    }
    expect(await listed("image", "/models")).not.toContain(safetyModels[0]);
});

test("a model ID allows only that model, also after a rename keeps it as an alias", async () => {
    const app = modelAccessApp(["text", "flux"]);
    expect((await app.request("/image/flux")).status).toBe(200);
    expect((await app.request("/text/openai")).status).toBe(200);
    expect((await app.request("/image/flux-2?alias=flux")).status).toBe(200);
    const denied = await app.request("/image/zimage");
    expect(denied.status).toBe(403);
    // A key limited to specific models asks for the one model, not its category.
    expect(await denied.text()).toBe(
        "Model 'zimage' is not allowed for this API key, which is limited to text, flux. Allow it at https://enter.pollinations.ai/grant?id=test&model=zimage&ref=agent_grant",
    );
});

test("a category key that also includes an MCP server ID still requests a category grant link", async () => {
    const app = modelAccessApp(["text", "computer"]);
    expect((await app.request("/text/openai")).status).toBe(200);
    const denied = await app.request("/image/flux");
    expect(denied.status).toBe(403);
    expect(await denied.text()).toBe(
        "Model 'flux' is not allowed for this API key, which is limited to text, computer. Allow it at https://enter.pollinations.ai/grant?id=test&category=image&ref=agent_grant",
    );
});

test("requireModelAccess uses staging host for staging environment", async () => {
    const snapshot = {
        user: { id: "permission-test", tier: "seed" },
        apiKey: {
            id: "staging-key-id",
            permissions: {
                models: ["text"],
                account: ["profile"],
            },
        },
    };
    const app = new Hono<AuthEnv>();
    app.use("*", authFromSnapshot(snapshot));
    app.get("/:model", (c) => {
        const model = c.req.param("model");
        c.set("model", {
            requested: model,
            resolved: model,
            definition: { category: "image", aliases: [] },
        });
        c.var.auth.requireModelAccess();
        return c.json(c.var.auth.apiKey?.permissions);
    });

    const responseEnv = await app.request("/forbidden-model", undefined, {
        ENVIRONMENT: "staging",
    } as CloudflareBindings);
    expect(responseEnv.status).toBe(403);
    expect(await responseEnv.text()).toBe(
        "Model 'forbidden-model' is not allowed for this API key, which is limited to text. Allow it at https://enter.pollinations.dev/grant?id=staging-key-id&category=image&ref=agent_grant",
    );
});

test("filters model lists to the API key's categories", async ({
    restrictedApiKey,
}) => {
    const headers = { Authorization: `Bearer ${restrictedApiKey}` };
    const [catalog, compatible] = await Promise.all([
        fetchWorker("/models", { headers }),
        fetchWorker("/v1/models", { headers }),
    ]);
    expect(catalog.status).toBe(200);
    expect(compatible.status).toBe(200);
    const models = (await catalog.json()) as {
        name: string;
        category: string;
    }[];
    expect(new Set(models.map(({ category }) => category))).toEqual(
        new Set(RESTRICTED_TEST_CATEGORIES),
    );
    expect(models.map(({ name }) => name)).toEqual(
        expect.arrayContaining([
            RESTRICTED_TEXT_TEST_MODEL,
            RESTRICTED_IMAGE_TEST_MODEL,
        ]),
    );
    const { data } = (await compatible.json()) as { data: { id: string }[] };
    expect(data.map(({ id }) => id)).toEqual(models.map(({ name }) => name));
});

test("a key limited to model IDs lists and calls only those models", async () => {
    const { key } = await createTestApiKey({
        allowedModels: [RESTRICTED_IMAGE_TEST_MODEL],
        user: { packBalance: 100 },
    });
    const headers = { Authorization: `Bearer ${key}` };
    const response = await fetchWorker("/v1/models", { headers });
    expect(response.status).toBe(200);
    const { data } = (await response.json()) as { data: { id: string }[] };
    expect(data.map(({ id }) => id)).toEqual([
        resolveModelName(RESTRICTED_IMAGE_TEST_MODEL),
    ]);
    const sameCategory = await fetchWorker("/image/test?model=nanobanana2", {
        headers,
    });
    expect(sameCategory.status).toBe(403);
});

test("applies the model list limit after API key permissions", async ({
    restrictedApiKey,
}) => {
    const response = await fetchWorker("/models?limit=1", {
        headers: { Authorization: `Bearer ${restrictedApiKey}` },
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { category: string }[];
    expect(body).toHaveLength(1);
    expect(RESTRICTED_TEST_CATEGORIES).toContain(body[0].category);
});

test("empty model permissions deny access and return an empty catalog", async () => {
    const { key } = await createTestApiKey({
        allowedModels: [],
        user: { tierBalance: 100 },
    });
    const headers = { Authorization: `Bearer ${key}` };

    const modelsResponse = await fetchWorker("/v1/models", { headers });
    expect(modelsResponse.status).toBe(200);
    expect(await modelsResponse.json()).toEqual({
        object: "list",
        data: [],
    });

    const generationResponse = await fetchWorker(
        `/text/test?model=${RESTRICTED_TEXT_TEST_MODEL}&json=true`,
        { headers },
    );
    expect(generationResponse.status).toBe(403);
});

test("media routes own their endpoint-specific model defaults", async () => {
    const { key } = await createTestApiKey({
        allowedModels: ["image"],
        user: { packBalance: 100 },
    });

    const videoResponse = await fetchWorker("/video/test", {
        headers: { Authorization: `Bearer ${key}` },
    });

    expect(videoResponse.status).toBe(403);
});

// #17703: a key with only Quest balance gets a JSON 402, not a raw TypeError.
test("paid-only video models refuse Quest-only balances with a JSON 402", async ({
    apiKey,
}) => {
    const response = await fetchWorker(
        "/video/a%20lighthouse?model=alibaba/wan-2.2-fast",
        { headers: { Authorization: `Bearer ${apiKey}` } },
    );

    expect(response.status).toBe(402);
    const body = (await response.json()) as {
        error: { code: string; message: string };
    };
    expect(body.error.code).toBe("INSUFFICIENT_BALANCE");
    expect(body.error.message).toContain("paid balance");
    expect(JSON.stringify(body)).not.toContain("TypeError");
});

test("filters paid-only text models by paid balance", async ({
    apiKey,
    paidApiKey,
}) => {
    const [freeResponse, paidResponse, generation, deepseekGeneration] =
        await Promise.all([
            fetchWorker("/v1/models", {
                headers: { Authorization: `Bearer ${apiKey}` },
            }),
            fetchWorker("/v1/models", {
                headers: { Authorization: `Bearer ${paidApiKey}` },
            }),
            fetchWorker("/text/paid-only-check?model=mistral", {
                headers: { Authorization: `Bearer ${apiKey}` },
            }),
            fetchWorker(
                "/text/paid-only-check?model=deepseek/deepseek-v4.1-flash-1214",
                {
                    headers: { Authorization: `Bearer ${apiKey}` },
                },
            ),
        ]);

    expect(freeResponse.status).toBe(200);
    expect(paidResponse.status).toBe(200);

    const freeModels = (await freeResponse.json()) as {
        data: { id: string }[];
    };
    const paidModels = (await paidResponse.json()) as {
        data: { id: string }[];
    };
    // Approved quest credit exceptions outside Azure and Fireworks.
    const questExceptions = ["respan/span-01-lite"];
    const paidProviderModelNames = getVisibleTextModels().filter((model) => {
        const definition = getRegistryModelDefinition(model);
        return (
            !["azure", "fireworks"].includes(definition.provider) &&
            !questExceptions.includes(model)
        );
    });
    const freeModelNames = new Set(freeModels.data.map((model) => model.id));
    const paidModelNames = new Set(paidModels.data.map((model) => model.id));

    for (const model of questExceptions) {
        expect(freeModelNames.has(model), model).toBe(true);
    }
    expect(paidProviderModelNames.length).toBeGreaterThan(0);
    expect(
        paidProviderModelNames.every((model) => !freeModelNames.has(model)),
    ).toBe(true);
    expect(
        paidProviderModelNames.every((model) => paidModelNames.has(model)),
    ).toBe(true);

    const deepseek = "deepseek/deepseek-v4.1-flash-1214";
    expect(freeModelNames.has(deepseek)).toBe(false);
    expect(paidModelNames.has(deepseek)).toBe(true);
    expect(freeModelNames.has("deepseek/deepseek-v4.1-flash-1017")).toBe(true);

    for (const response of [generation, deepseekGeneration]) {
        expect(response.status).toBe(TEXT_BALANCE_NOTICE_ENABLED ? 200 : 402);
        if (TEXT_BALANCE_NOTICE_ENABLED) {
            expect(await response.text()).toContain(
                "?ref=agent_low_balance_topup",
            );
            expect(response.headers.get("cache-control")).toBe(
                "private, no-store",
            );
        }
    }
}, 15_000);

test("makes Azure GPT-6 models available to quest credit accounts", async ({
    apiKey,
    paidApiKey,
}) => {
    const models = [
        "openai/gpt-6-sol",
        "openai/gpt-6.1-sol",
        "openai/gpt-6-luna",
    ] as const;
    const [freeResponse, paidResponse] = await Promise.all([
        fetchWorker("/v1/models", {
            headers: { Authorization: `Bearer ${apiKey}` },
        }),
        fetchWorker("/v1/models", {
            headers: { Authorization: `Bearer ${paidApiKey}` },
        }),
    ]);
    const freeModels = (await freeResponse.json()) as {
        data: { id: string }[];
    };
    const paidModels = (await paidResponse.json()) as {
        data: { id: string }[];
    };
    const freeNames = new Set(freeModels.data.map((model) => model.id));
    const paidNames = new Set(paidModels.data.map((model) => model.id));

    for (const model of models) {
        expect(freeNames.has(model)).toBe(true);
        expect(paidNames.has(model)).toBe(true);
        expect(getRegistryModelDefinition(model).paidOnly).toBe(false);
    }
}, 15_000);

test("filters paid-only audio models by paid balance", async ({
    apiKey,
    paidApiKey,
}) => {
    const freeResponse = await fetchWorker("/audio/models", {
        headers: { Authorization: `Bearer ${apiKey}` },
    });
    const paidResponse = await fetchWorker("/audio/models", {
        headers: { Authorization: `Bearer ${paidApiKey}` },
    });

    expect(freeResponse.status).toBe(200);
    expect(paidResponse.status).toBe(200);

    const freeModels = (await freeResponse.json()) as {
        name: string;
        paid_only?: boolean;
    }[];
    const paidModels = (await paidResponse.json()) as {
        name: string;
        paid_only?: boolean;
    }[];
    const expectedFreeModelNames = getAudioModelsInfo()
        .filter((model) => !model.paid_only)
        .map((model) => model.name);
    const expectedPaidModelNames = getAudioModelsInfo().map(
        (model) => model.name,
    );
    const expectedPaidOnlyModelNames = getAudioModelsInfo()
        .filter((model) => model.paid_only)
        .map((model) => model.name);

    expect(expectedFreeModelNames.length).toBeGreaterThan(0);
    expect(expectedPaidOnlyModelNames.length).toBeGreaterThan(0);
    expect(new Set(freeModels.map((model) => model.name))).toEqual(
        new Set(expectedFreeModelNames),
    );
    expect(new Set(paidModels.map((model) => model.name))).toEqual(
        new Set(expectedPaidModelNames),
    );
    expect(freeModels.some((model) => model.paid_only)).toBe(false);
    expect(paidModels.some((model) => model.paid_only)).toBe(true);
    expect(
        freeModels.some(
            (model) => model.name === "assemblyai/universal-3.5-pro",
        ),
    ).toBe(false);
    expect(
        paidModels.some(
            (model) => model.name === "assemblyai/universal-3.5-pro",
        ),
    ).toBe(true);
});

test("requires paid balance for Recraft vector", async ({
    apiKey,
    paidApiKey,
}) => {
    const [freeCatalog, paidCatalog, generation] = await Promise.all([
        fetchWorker("/image/models", {
            headers: { Authorization: `Bearer ${apiKey}` },
        }),
        fetchWorker("/image/models", {
            headers: { Authorization: `Bearer ${paidApiKey}` },
        }),
        fetchWorker(
            "/image/paid-only-check?model=recraft-v4.1-vector&seed=24072499",
            { headers: { Authorization: `Bearer ${apiKey}` } },
        ),
    ]);
    const freeModels = (await freeCatalog.json()) as { name: string }[];
    const paidModels = (await paidCatalog.json()) as { name: string }[];

    expect(
        freeModels.some(
            (model) => model.name === "recraft/recraft-v4.1-vector",
        ),
    ).toBe(false);
    expect(
        paidModels.some(
            (model) => model.name === "recraft/recraft-v4.1-vector",
        ),
    ).toBe(true);

    expect(generation.status).toBe(402);
}, 15_000);

test("refuses a media request the balance cannot cover at its own price", async () => {
    const { key } = await createTestApiKey({ user: { packBalance: 0.05 } });
    const headers = {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
    };
    const usd = (price: number) => `$${price.toFixed(4)}`;

    const video = await fetchWorker(
        "/video/own-price-check?model=veo&duration=8&resolution=1080p&audio=true&seed=24072511",
        { headers },
    );
    expect(video.status).toBe(402);
    expect(await video.text()).toContain(
        usd(
            calculatePrice(
                "google/veo-3.1-fast",
                { completionVideoSeconds: 8, completionAudioSeconds: 8 },
                undefined,
                { resolution: "1080p" },
            ).totalPrice,
        ),
    );

    const image = await fetchWorker("/v1/images/generations", {
        method: "POST",
        headers,
        body: JSON.stringify({
            model: "x-ai/grok-imagine-image-2.0",
            prompt: "own price check 24072511",
            resolution: "2k",
        }),
    });
    expect(image.status).toBe(402);
    expect(await image.text()).toContain(
        usd(
            calculatePrice(
                "x-ai/grok-imagine-image-2.0",
                { completionImageTokens: 1 },
                undefined,
                { resolution: "2k" },
            ).totalPrice,
        ),
    );
}, 15_000);

test("Scout catalog exposes its enforced output capabilities", async () => {
    const response = await fetchWorker("/models");
    const models = (await response.json()) as Record<string, unknown>[];
    expect(
        models.find((model) => model.name === "meta/llama-4-scout"),
    ).toMatchObject({
        tools: false,
        supports_structured_output: false,
        max_completion_tokens: 16384,
        context_length: 131072,
    });
});

test("MAI transcription is not paid-only and hides its fallback route", async ({
    paidApiKey: apiKey,
}) => {
    const modelDefinition = getRegistryModelDefinition(
        "microsoft/mai-transcribe-2",
    );
    expect(modelDefinition.paidOnly).toBe(false);
    expect(modelDefinition.priceMultiplier).toBe(0.75);
    for (const [model, status] of [
        ["microsoft/mai-transcribe-2", 400],
        ["microsoft/mai-transcribe-2:vercel", 400],
    ] as const) {
        const form = new FormData();
        form.set("model", model);
        form.set("response_format", "srt");
        form.set(
            "file",
            new File(["audio"], "test.wav", { type: "audio/wav" }),
        );
        const response = await fetchWorker("/v1/audio/transcriptions", {
            method: "POST",
            headers: { Authorization: `Bearer ${apiKey}` },
            body: form,
        });
        expect(response.status, model).toBe(status);
        if (model === "microsoft/mai-transcribe-2:vercel") {
            const body = (await response.json()) as {
                error: { message: string };
            };
            expect(body.error.message).toContain("Invalid model or alias");
        } else {
            const body = (await response.json()) as {
                error: { message: string };
            };
            expect(body.error.message).toContain("response_format");
        }
    }
});

test("a caller's list skips every model the key may not use, the first one too", async () => {
    const app = new Hono<AuthEnv>();
    app.use(
        "*",
        authFromSnapshot({
            user: { id: "permission-test", tier: "seed" },
            apiKey: {
                id: "test",
                permissions: { models: ["openai/gpt-5-nano"] },
            },
        }),
    );
    app.get("/text", resolveModel("generate.text"), (c) => {
        c.var.auth.requireModelAccess();
        return c.text(c.var.model?.resolved ?? "");
    });
    const get = (path: string) => app.request(path, {}, env);

    const listed = await get("/text?model=perplexity/sonar,openai-fast");
    expect(await listed.text()).toBe("openai/gpt-5-nano");
    expect((await get("/text?model=perplexity/sonar,openai")).status).toBe(403);
});

test("MCP server IDs do not collide with model categories or registry model IDs/aliases", () => {
    for (const server of MCP_SERVERS) {
        expect(isModelCategory(server.id)).toBe(false);
        expect(() => resolveModelName(server.id)).toThrow();
    }
});
