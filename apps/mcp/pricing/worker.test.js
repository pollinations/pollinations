import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
    compareCosts,
    estimateCost,
    PRESETS,
    planBudget,
    roundLedger,
    usageFromInput,
} from "./tools/pricing.js";
import worker from "./worker.js";

const TOKEN = "sk_test_pricing_key";
const EXPECTED_TOOLS = [
    "compare_model_costs",
    "estimate_call_cost",
    "plan_budget",
];

const CATALOG = [
    {
        name: "openai/gpt-5.4-nano",
        title: "GPT-5.4 Nano",
        aliases: ["gpt-5.4-nano"],
        category: "text",
        paid_only: false,
        pricing: {
            currency: "pollen",
            promptTextTokens: "0.00000015",
            promptCachedTokens: "0.000000015",
            completionTextTokens: "0.0000009375",
        },
        input_modalities: ["text", "image"],
        output_modalities: ["text"],
        supported_endpoints: ["/v1/chat/completions", "/text"],
    },
    {
        name: "openai/gpt-big",
        title: "GPT Big",
        category: "text",
        paid_only: true,
        pricing: {
            currency: "pollen",
            promptTextTokens: "0.000003",
            completionTextTokens: "0.000012",
        },
        pricing_default_label: "≤272K context",
        pricing_variants: [
            {
                name: "long_context",
                label: "Long context (>272K)",
                description: "More than 272,000 prompt tokens.",
                pricing: {
                    currency: "pollen",
                    promptTextTokens: "0.000006",
                    completionTextTokens: "0.000018",
                },
            },
        ],
        pricing_adjustments: [
            {
                name: "google.gemini_3.search_query.v1",
                kind: "search_query",
                price: "14",
                currency: "pollen",
                label: "Search",
                quantity: 1000,
                unit: "search queries",
            },
        ],
        supported_endpoints: ["/v1/chat/completions"],
        output_modalities: ["text"],
    },
    {
        name: "tongyi-mai/z-image-turbo",
        title: "Z Image Turbo",
        aliases: ["z-image"],
        category: "image",
        paid_only: false,
        flat_rate: true,
        pricing: { currency: "pollen", completionImageTokens: "0.004" },
        supported_endpoints: ["/v1/images/generations", "/image/{prompt}"],
        output_modalities: ["image"],
    },
    {
        name: "qwen/qwen-image-2.1",
        title: "Qwen Image",
        category: "image",
        paid_only: false,
        flat_rate: true,
        pricing: { currency: "pollen", completionImageTokens: "0.00000002" },
        pricing_units: {
            completionImageTokens: { unit: "megapixel", quantity: 1000000 },
        },
        pricing_default_label: "Image generation",
        pricing_variants: [
            {
                name: "edit",
                label: "Image editing",
                description:
                    "Applies when the request includes one or more input images.",
                pricing: {
                    currency: "pollen",
                    completionImageTokens: "0.000000036667",
                },
            },
        ],
        supported_endpoints: ["/v1/images/generations", "/v1/images/edits"],
        output_modalities: ["image"],
    },
    {
        name: "example/token-image",
        title: "Token Image",
        category: "image",
        paid_only: true,
        pricing: { currency: "pollen", completionImageTokens: "0.00003" },
        supported_endpoints: ["/v1/images/generations"],
        output_modalities: ["image"],
    },
    {
        name: "example/paid-flat-image",
        title: "Paid Flat Image",
        category: "image",
        paid_only: true,
        flat_rate: true,
        pricing: { currency: "pollen", completionImageTokens: "0.01" },
        supported_endpoints: ["/v1/images/generations"],
        output_modalities: ["image"],
    },
    {
        name: "example/free-image",
        title: "Free Image",
        category: "image",
        paid_only: false,
        flat_rate: true,
        pricing: { currency: "pollen", completionImageTokens: "0" },
        supported_endpoints: ["/v1/images/generations"],
        output_modalities: ["image"],
    },
    {
        name: "openai/text-embedding-3-small",
        title: "Embedding Small",
        aliases: ["embedding-small"],
        category: "embedding",
        paid_only: false,
        pricing: { currency: "pollen", promptTextTokens: "0.000000015" },
        supported_endpoints: ["/v1/embeddings"],
        output_modalities: ["embedding"],
    },
    {
        name: "microsoft/mai-transcribe-2.5",
        title: "Transcribe",
        category: "audio",
        paid_only: false,
        pricing: {
            currency: "pollen",
            promptAudioSeconds: "0.000027777778",
        },
        supported_endpoints: ["/v1/audio/transcriptions"],
        output_modalities: ["text"],
    },
    {
        name: "sandflow/sand3d-instant-v1",
        title: "Sand 3D",
        category: "3d",
        paid_only: false,
        pricing: { currency: "pollen" },
        supported_endpoints: ["/v1/images/generations"],
        output_modalities: ["3d"],
    },
];

function findModel(name) {
    const model = CATALOG.find((entry) => entry.name === name);
    assert.ok(model, `fixture model ${name} missing`);
    return model;
}

// Gen hides paid-only models from a keyed catalog when the key can spend only
// Quest credit; the mock keyed catalog does the same.
const KEYED_CATALOG = CATALOG.filter((model) => !model.paid_only);

function mockCatalog(t, { failPublic = false, failKeyed = false } = {}) {
    const originalFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (input, init = {}) => {
        const url = new URL(typeof input === "string" ? input : input.url);
        const headers = new Headers(init.headers);
        const authorization = headers.get("authorization");
        calls.push({
            pathname: url.pathname,
            reliability: url.searchParams.get("reliability"),
            authorization,
        });
        if (url.pathname !== "/models") {
            return Response.json({ error: "not found" }, { status: 404 });
        }
        if (authorization && failKeyed) {
            return Response.json(
                { error: { message: "keyed catalog is down" } },
                { status: 500 },
            );
        }
        if (!authorization && failPublic) {
            return Response.json(
                { error: { message: "public catalog is down" } },
                { status: 500 },
            );
        }
        return Response.json(authorization ? KEYED_CATALOG : CATALOG);
    };
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    return calls;
}

function localFetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    return worker.fetch(request);
}

async function connectClient(modern = false, token = TOKEN) {
    const client = new Client(
        { name: "pricing-mcp-test", version: "1" },
        modern ? { versionNegotiation: { mode: "auto" } } : {},
    );
    await client.connect(
        new StreamableHTTPClientTransport(
            new URL("https://pricing-mcp.internal/"),
            {
                fetch: localFetch,
                requestInit: {
                    headers: { Authorization: `Bearer ${token}` },
                },
            },
        ),
    );
    return client;
}

async function callTool(client, name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
}

async function callToolError(client, name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, JSON.stringify(result));
    return result.content.map((part) => part.text ?? "").join("\n");
}

test("private deployment has no public routes or preview URLs", () => {
    const config = JSON.parse(
        readFileSync(
            new URL("./wrangler.jsonc", import.meta.url),
            "utf8",
        ).replace(/^\s*\/\/.*$/gm, ""),
    );
    assert.equal(config.name, "pollinations-pricing-mcp");
    assert.equal(config.workers_dev, false);
    assert.equal(config.preview_urls, false);
    assert.deepEqual(config.routes, []);
});

test("serves health, requires bearer auth and leaves other paths to Gen", async () => {
    const health = await worker.fetch(
        new Request("https://pricing-mcp.internal/health"),
    );
    assert.equal(health.status, 200);
    assert.equal((await health.json()).name, "pollinations-pricing-mcp");

    const unauthorized = await worker.fetch(
        new Request("https://pricing-mcp.internal/", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
        }),
    );
    assert.equal(unauthorized.status, 401);
    assert.equal(
        unauthorized.headers.get("www-authenticate"),
        'Bearer realm="gen.pollinations.ai"',
    );

    assert.equal(
        (await worker.fetch(new Request("https://pricing-mcp.internal/mcp")))
            .status,
        404,
    );

    const batch = await worker.fetch(
        new Request("https://pricing-mcp.internal/", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${TOKEN}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify([
                { jsonrpc: "2.0", id: 1, method: "tools/list" },
            ]),
        }),
    );
    assert.equal(batch.status, 400);
});

test("stateless protocol lists the three pricing tools", async (t) => {
    mockCatalog(t);
    for (const modern of [false, true]) {
        const client = await connectClient(modern);
        assert.equal(client.getProtocolEra(), modern ? "modern" : "legacy");
        const tools = (await client.listTools()).tools;
        assert.deepEqual(tools.map(({ name }) => name).sort(), EXPECTED_TOOLS);
        for (const tool of tools) {
            assert.equal(tool.annotations?.readOnlyHint, true);
            assert.equal(tool.annotations?.openWorldHint, false);
        }
        await client.close();
    }
});

test("estimate_call_cost prices a text call from the live catalog", async (t) => {
    const calls = mockCatalog(t);
    const client = await connectClient();
    const result = await callTool(client, "estimate_call_cost", {
        model: "openai/gpt-5.4-nano",
        prompt_text_tokens: 1000,
        completion_text_tokens: 300,
    });
    assert.equal(result.model.name, "openai/gpt-5.4-nano");
    assert.equal(result.model.available_with_your_key, true);
    assert.equal(result.model.paid_only, false);
    assert.equal(result.per_call_pollen, 0.00043125);
    assert.equal(result.total_pollen, 0.00043125);
    assert.equal(result.free, false);
    assert.equal(result.line_items.length, 2);
    assert.deepEqual(
        result.line_items.map((line) => line.field),
        ["prompt_text_tokens", "completion_text_tokens"],
    );
    assert.equal(result.line_items[0].rate, 0.00000015);
    assert.equal(result.line_items[0].cost, 0.00015);
    assert.equal(result.line_items[1].cost, 0.00028125);
    // Public catalog without the key, then the keyed catalog with it.
    assert.equal(calls.length, 2);
    assert.ok(calls.every((call) => call.pathname === "/models"));
    assert.ok(calls.every((call) => call.reliability === "all"));
    assert.deepEqual(
        calls.map((call) => call.authorization).sort(),
        [`Bearer ${TOKEN}`, null].map((value) => value ?? null).sort(),
    );
    await client.close();
});

test("estimate_call_cost resolves aliases, presets and requests", async (t) => {
    mockCatalog(t);
    const client = await connectClient();

    const byAlias = await callTool(client, "estimate_call_cost", {
        model: "gpt-5.4-nano",
        preset: "text_short",
        requests: 4,
    });
    assert.equal(byAlias.model.name, "openai/gpt-5.4-nano");
    assert.equal(byAlias.per_call_pollen, 0.00043125);
    assert.equal(byAlias.total_pollen, roundLedger(0.00043125 * 4));

    const explicitWins = await callTool(client, "estimate_call_cost", {
        model: "openai/gpt-5.4-nano",
        preset: "text_short",
        completion_text_tokens: 100,
    });
    assert.equal(
        explicitWins.per_call_pollen,
        roundLedger(0.00015 + 0.00009375),
    );

    const long = await callTool(client, "estimate_call_cost", {
        model: "openai/gpt-5.4-nano",
        preset: "text_long",
    });
    assert.equal(long.per_call_pollen, roundLedger(0.0015 + 0.001875));
    assert.deepEqual(PRESETS.text_long, {
        prompt_text_tokens: 10000,
        completion_text_tokens: 2000,
    });
    await client.close();
});

test("estimate_call_cost bills cached, reasoning and image tokens", async (t) => {
    mockCatalog(t);
    const client = await connectClient();
    const result = await callTool(client, "estimate_call_cost", {
        model: "openai/gpt-5.4-nano",
        cached_tokens: 200,
        completion_text_tokens: 0,
        reasoning_tokens: 100,
    });
    // 200 cached × 1.5e-8 + 100 reasoning × completionTextTokens (9.375e-7)
    const fields = result.line_items.map((line) => line.field);
    assert.deepEqual(fields, ["cached_tokens", "reasoning_tokens"]);
    assert.equal(result.line_items[0].cost, 0.000003);
    assert.equal(result.line_items[1].cost, 0.00009375);
    assert.equal(result.per_call_pollen, 0.00009675);
    await client.close();
});

test("estimate_call_cost handles flat-rate and per-megapixel image models", async (t) => {
    mockCatalog(t);
    const client = await connectClient();

    const flat = await callTool(client, "estimate_call_cost", {
        model: "z-image",
        requests: 3,
    });
    assert.equal(flat.per_call_pollen, 0.004);
    assert.equal(flat.total_pollen, 0.012);
    assert.equal(flat.line_items[0].kind, "per_generation");
    assert.equal(flat.line_items[0].field, "completionImageTokens");
    assert.ok(flat.notes.some((note) => note.includes("flat-rate")));

    const megapixel = await callTool(client, "estimate_call_cost", {
        model: "qwen/qwen-image-2.1",
        megapixels: 2,
    });
    assert.equal(megapixel.pricing_basis.variant, null);
    assert.equal(megapixel.pricing_basis.label, "Image generation");
    assert.equal(megapixel.line_items[0].kind, "per_megapixel");
    assert.equal(megapixel.line_items[0].quantity, 2);
    assert.equal(megapixel.line_items[0].rate, 0.02);
    assert.equal(megapixel.per_call_pollen, 0.04);
    assert.deepEqual(
        megapixel.variants.map((variant) => variant.name),
        ["edit"],
    );

    const defaultMegapixel = await callTool(client, "estimate_call_cost", {
        model: "qwen/qwen-image-2.1",
    });
    assert.equal(defaultMegapixel.per_call_pollen, 0.02);
    assert.ok(
        defaultMegapixel.notes.some((note) =>
            note.includes("Assumed 1 megapixel"),
        ),
    );

    const edited = await callTool(client, "estimate_call_cost", {
        model: "qwen/qwen-image-2.1",
        variant: "edit",
        megapixels: 2,
    });
    assert.equal(edited.pricing_basis.variant, "edit");
    assert.equal(edited.per_call_pollen, roundLedger(0.000000036667 * 1e6 * 2));

    await client.close();
});

test("estimate_call_cost applies pricing variants and lists adjustments", async (t) => {
    mockCatalog(t);
    const client = await connectClient();
    const base = await callTool(client, "estimate_call_cost", {
        model: "openai/gpt-big",
        prompt_text_tokens: 1000,
        completion_text_tokens: 1000,
    });
    assert.equal(base.model.paid_only, true);
    assert.equal(base.model.available_with_your_key, false);
    assert.equal(base.pricing_basis.label, "≤272K context");
    assert.equal(base.per_call_pollen, roundLedger(0.003 + 0.012));
    assert.equal(base.adjustments.length, 1);
    assert.equal(base.adjustments[0].label, "Search");

    const long = await callTool(client, "estimate_call_cost", {
        model: "openai/gpt-big",
        variant: "long_context",
        prompt_text_tokens: 1000,
        completion_text_tokens: 1000,
    });
    assert.equal(long.pricing_basis.variant, "long_context");
    assert.equal(long.per_call_pollen, roundLedger(0.006 + 0.018));

    const missing = await callToolError(client, "estimate_call_cost", {
        model: "openai/gpt-big",
        variant: "nope",
        prompt_text_tokens: 1,
    });
    assert.match(missing, /no pricing variant "nope"/);
    assert.match(missing, /long_context/);
    await client.close();
});

test("estimate_call_cost prices embeddings, transcription, token-metered images and free models", async (t) => {
    mockCatalog(t);
    const client = await connectClient();

    const embedding = await callTool(client, "estimate_call_cost", {
        model: "embedding-small",
        prompt_text_tokens: 1000,
    });
    assert.equal(embedding.per_call_pollen, 0.000015);

    const transcript = await callTool(client, "estimate_call_cost", {
        model: "microsoft/mai-transcribe-2.5",
        preset: "transcribe_1min",
    });
    assert.equal(transcript.per_call_pollen, roundLedger(60 * 0.000027777778));

    const tokenImage = await callTool(client, "estimate_call_cost", {
        model: "example/token-image",
        completion_image_tokens: 1000,
    });
    assert.equal(tokenImage.model.available_with_your_key, false);
    assert.equal(tokenImage.per_call_pollen, 0.03);

    const freeImage = await callTool(client, "estimate_call_cost", {
        model: "example/free-image",
    });
    assert.equal(freeImage.per_call_pollen, 0);
    assert.equal(freeImage.free, true);

    await client.close();
});

test("estimate_call_cost reports missing usage, unknown models and unpriced models", async (t) => {
    mockCatalog(t);
    const client = await connectClient();

    const unknown = await callToolError(client, "estimate_call_cost", {
        model: "nobody/no-such-model",
        prompt_text_tokens: 10,
    });
    assert.match(unknown, /Unknown model "nobody\/no-such-model"/);

    const noUsage = await callToolError(client, "estimate_call_cost", {
        model: "openai/gpt-5.4-nano",
    });
    assert.match(noUsage, /No usage units were priced/);
    assert.match(noUsage, /promptTextTokens/);

    const unpriced = await callToolError(client, "estimate_call_cost", {
        model: "sandflow/sand3d-instant-v1",
        prompt_text_tokens: 10,
    });
    assert.match(unpriced, /lists no price in the catalog/);

    const zeroUsage = await callToolError(client, "estimate_call_cost", {
        model: "openai/gpt-5.4-nano",
        prompt_text_tokens: 0,
    });
    assert.match(zeroUsage, /No usage units were priced/);
    await client.close();
});

test("estimate_call_cost bills input images on flat-rate models only", async (t) => {
    mockCatalog(t);
    const client = await connectClient();

    const fallbackRate = await callTool(client, "estimate_call_cost", {
        model: "z-image",
        input_images: 2,
    });
    // dieline: no promptImageTokens rate, flat models with no finish rate
    // cannot be priced for input images; the completion generation still is.
    assert.equal(fallbackRate.per_call_pollen, 0.004);
    assert.ok(
        fallbackRate.notes.some((note) => note.includes("No listed rate")),
    );

    const priced = await callTool(client, "estimate_call_cost", {
        model: "openai/gpt-5.4-nano",
        prompt_text_tokens: 10,
        input_images: 1,
    });
    assert.deepEqual(
        priced.line_items.map((line) => line.field),
        ["prompt_text_tokens"],
    );
    assert.ok(priced.notes.some((note) => note.includes("not flat-rate")));
    await client.close();
});

test("compare_model_costs ranks models cheapest first and filters by quest credit", async (t) => {
    const calls = mockCatalog(t);
    const client = await connectClient();
    const text = await callTool(client, "compare_model_costs", {
        type: "text",
        quest_credit: true,
        prompt_text_tokens: 1000,
        completion_text_tokens: 300,
    });
    assert.equal(text.workload.prompt_text_tokens, 1000);
    assert.deepEqual(
        text.compared.map((entry) => entry.name),
        ["openai/gpt-5.4-nano"],
    );
    assert.equal(text.compared[0].per_call_pollen, 0.00043125);
    assert.equal(text.cheapest.name, "openai/gpt-5.4-nano");
    assert.ok(text.skipped.some((entry) => entry.model === "openai/gpt-big"));
    assert.equal(text.unknown_models.length, 0);
    assert.ok(calls.every((call) => call.pathname === "/models"));

    const images = await callTool(client, "compare_model_costs", {
        type: "image",
        endpoint: "/v1/images/generations",
        megapixels: 2,
        limit: 2,
    });
    assert.equal(images.priced_count, 4);
    assert.deepEqual(
        images.compared.map((entry) => entry.name),
        ["example/free-image", "tongyi-mai/z-image-turbo"],
    );
    assert.equal(images.compared[0].free, true);
    assert.equal(images.compared[0].per_call_pollen, 0);
    assert.equal(images.compared[1].per_call_pollen, 0.004);
    const skippedNames = images.skipped.map((entry) => entry.model);
    assert.ok(skippedNames.includes("example/token-image"));
    assert.ok(skippedNames.includes("qwen/qwen-image-2.1") === false);

    const explicit = await callTool(client, "compare_model_costs", {
        models: ["qwen/qwen-image-2.1", "no-such-model"],
        megapixels: 1,
    });
    assert.deepEqual(
        explicit.compared.map((entry) => entry.name),
        ["qwen/qwen-image-2.1"],
    );
    assert.deepEqual(explicit.unknown_models, ["no-such-model"]);

    const noMatch = await callTool(client, "compare_model_costs", {
        type: "audio",
        prompt_text_tokens: 100,
    });
    assert.equal(noMatch.priced_count, 0);
    assert.equal(noMatch.cheapest, null);
    assert.ok(
        noMatch.skipped.some(
            (entry) => entry.model === "microsoft/mai-transcribe-2.5",
        ),
    );

    await client.close();
});

test("plan_budget computes affordable calls, spend and leftover", async (t) => {
    mockCatalog(t);
    const client = await connectClient();
    const plan = await callTool(client, "plan_budget", {
        budget_pollen: 1,
        models: [
            "tongyi-mai/z-image-turbo",
            "openai/gpt-5.4-nano",
            "example/free-image",
        ],
        preset: "text_short",
    });
    assert.equal(plan.budget_pollen, 1);
    const byName = Object.fromEntries(
        plan.plans.map((entry) => [entry.name, entry]),
    );
    assert.equal(byName["example/free-image"].calls_affordable, null);
    assert.equal(byName["example/free-image"].leftover_pollen, 1);
    assert.equal(byName["tongyi-mai/z-image-turbo"].calls_affordable, 250);
    assert.equal(byName["tongyi-mai/z-image-turbo"].spend_pollen, 1);
    assert.equal(byName["tongyi-mai/z-image-turbo"].leftover_pollen, 0);
    assert.equal(byName["openai/gpt-5.4-nano"].calls_affordable, 2318);
    assert.equal(
        byName["openai/gpt-5.4-nano"].spend_pollen,
        roundLedger(2318 * 0.00043125),
    );
    assert.equal(
        byName["openai/gpt-5.4-nano"].leftover_pollen,
        roundLedger(1 - 2318 * 0.00043125),
    );
    assert.equal(plan.best_value.name, "example/free-image");
    // Free models first, then the most calls for the budget.
    assert.deepEqual(
        plan.plans.map((entry) => entry.name),
        [
            "example/free-image",
            "openai/gpt-5.4-nano",
            "tongyi-mai/z-image-turbo",
        ],
    );

    const empty = await callToolError(client, "plan_budget", {
        budget_pollen: 0,
        preset: "text_short",
    });
    assert.match(empty, /budget_pollen/);
    await client.close();
});

test("catalog failures fall back to whichever list loaded", async (t) => {
    mockCatalog(t, { failPublic: true });
    let client = await connectClient();
    const fromKeyed = await callTool(client, "estimate_call_cost", {
        model: "openai/gpt-5.4-nano",
        prompt_text_tokens: 1000,
        completion_text_tokens: 300,
    });
    assert.equal(fromKeyed.per_call_pollen, 0.00043125);
    assert.equal(fromKeyed.model.available_with_your_key, true);
    await client.close();

    mockCatalog(t, { failKeyed: true });
    client = await connectClient();
    const fromPublic = await callTool(client, "estimate_call_cost", {
        model: "openai/gpt-big",
        prompt_text_tokens: 1000,
        completion_text_tokens: 1000,
    });
    assert.equal(fromPublic.per_call_pollen, roundLedger(0.003 + 0.012));
    assert.equal(fromPublic.model.available_with_your_key, null);
    await client.close();

    mockCatalog(t, { failPublic: true, failKeyed: true });
    client = await connectClient();
    const failed = await callToolError(client, "estimate_call_cost", {
        model: "openai/gpt-5.4-nano",
        prompt_text_tokens: 1,
    });
    assert.match(failed, /Could not load the Pollinations model catalog/);
    await client.close();
});

test("pure helpers keep exact ledger rounding", () => {
    assert.equal(roundLedger(0.00043125 + 1e-15), 0.00043125);
    assert.equal(roundLedger(-0.000000000001), 0);
    assert.equal(roundLedger(1.005), 1.005);
    assert.deepEqual(
        usageFromInput({ preset: "text_short", completion_text_tokens: 7 }),
        { prompt_text_tokens: 1000, completion_text_tokens: 7 },
    );
    assert.throws(
        () =>
            estimateCost(findModel("openai/gpt-5.4-nano"), { preset: "nope" }),
        /Unknown preset/,
    );
    assert.throws(
        () =>
            estimateCost(findModel("openai/gpt-5.4-nano"), {
                prompt_text_tokens: -1,
            }),
        /must not be negative/,
    );
    const compare = compareCosts(CATALOG, {
        models: ["openai/gpt-5.4-nano", "openai/gpt-5.4-nano"],
        prompt_text_tokens: 100,
    });
    assert.equal(compare.compared.length, 1);
    const planned = planBudget(CATALOG, {
        budget_pollen: 0.0005,
        models: ["example/token-image"],
        completion_image_tokens: 1000,
    });
    assert.equal(planned.plans[0].calls_affordable, 0);
    assert.equal(planned.plans[0].leftover_pollen, 0.0005);
});
