import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import type { ModelHealthRow } from "@shared/model-health.ts";
import type { ModelInfo } from "@shared/registry/model-info.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { modelListMarkdown } from "../src/routes/model-list-markdown.ts";
import { resetGenerationModelRegistryCache } from "./helpers/catalog-cache.ts";

const ORIGIN = "https://gen.pollinations.ai";

function model(overrides: Partial<ModelInfo> = {}): ModelInfo {
    return {
        name: "tongyi-mai/z-image-turbo",
        aliases: ["z-image", "zimage"],
        category: "image",
        publisher: "Alibaba",
        community: false,
        per_user_rpm: 60,
        pricing: { currency: "pollen", completionImageTokens: "0.005" },
        ...overrides,
    } as ModelInfo;
}

async function fetchWorker(path: string, init: RequestInit = {}) {
    const { default: worker } = await import("../src/index.ts");
    const context = createExecutionContext();
    const response = await worker.fetch(
        new Request(`${ORIGIN}${path}`, init),
        { ...env, ENVIRONMENT: "test" } as CloudflareBindings,
        context,
    );
    await waitOnExecutionContext(context);
    return response;
}

function mockCatalogHealth(rows: ModelHealthRow[] = []) {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = new URL(
            input instanceof Request ? input.url : String(input),
        );
        if (
            url.pathname === "/v0/pipes/model_catalog_health.json" ||
            url.pathname === "/v0/pipes/model_health_24h.json"
        ) {
            return Response.json({ data: rows });
        }
        return new Response("unexpected fetch", { status: 500 });
    });
}

beforeEach(() => {
    mockCatalogHealth();
});

afterEach(async () => {
    await resetGenerationModelRegistryCache(env);
    vi.restoreAllMocks();
});

it("renders one table row per model, grouped by category", () => {
    const markdown = modelListMarkdown(
        [
            model(),
            model({
                name: "openai/gpt-5.4-nano",
                aliases: ["gpt-5.4-nano"],
                category: "text",
                publisher: "OpenAI",
                per_user_rpm: undefined,
                pricing: {
                    currency: "pollen",
                    promptTextTokens: "0.00000015",
                    completionTextTokens: "0.0000006",
                },
            }),
        ],
        ORIGIN,
    );

    expect(markdown).toContain("# Pollinations models");
    expect(markdown).toContain(`The full JSON catalog is at ${ORIGIN}/models`);
    expect(markdown).toContain("## image (1)");
    expect(markdown).toContain("## text (1)");
    expect(markdown).toContain(
        "| tongyi-mai/z-image-turbo | z-image, zimage | Alibaba | 60 | completionImageTokens=0.005 |  |",
    );
    expect(markdown).toContain(
        "| openai/gpt-5.4-nano | gpt-5.4-nano | OpenAI |  | promptTextTokens=0.00000015 completionTextTokens=0.0000006 |  |",
    );
});

it("keeps the table intact when a value holds a pipe or a newline", () => {
    const markdown = modelListMarkdown(
        [model({ publisher: "A|B", name: "line\nbreak" })],
        ORIGIN,
    );

    const row = markdown.split("\n").find((line) => line.includes("line"));
    expect(row).toBe(
        "| line break | z-image, zimage | A\\|B | 60 | completionImageTokens=0.005 |  |",
    );
});

it("says free only for models that bill nothing", () => {
    const priceOf = (overrides: Partial<ModelInfo>) =>
        modelListMarkdown([model(overrides)], ORIGIN)
            .split("\n")
            .find((line) => line.startsWith("| tongyi-mai/"))
            ?.split(" | ")[4];

    expect(priceOf({ pricing: { currency: "pollen" } })).toBe("free");
    // No base rate, but the model still bills through its variants and fees,
    // or through the calls an agent makes.
    expect(
        priceOf({
            pricing: { currency: "pollen" },
            pricing_adjustments: [
                {
                    name: "provider_units",
                    label: "Provider cost",
                    kind: "video",
                    price: "1",
                    currency: "pollen",
                    quantity: 1,
                    unit: "USD",
                },
            ],
        }),
    ).toBe("varies");
    expect(priceOf({ pricing: { currency: "pollen" }, agent: true })).toBe(
        "varies",
    );
    // A declared unit turns the raw field rate into the rate per that unit.
    expect(
        priceOf({
            pricing: {
                currency: "pollen",
                completionImageTokens: "0.00000002",
            },
            pricing_units: {
                completionImageTokens: { unit: "megapixel", quantity: 1000000 },
            },
        }),
    ).toBe("completionImageTokens=0.02/megapixel");
});

it("labels community, paid-only and agent models", () => {
    const markdown = modelListMarkdown(
        [model({ community: true, paid_only: true, agent: true })],
        ORIGIN,
    );

    expect(markdown).toContain("| community, paid-only, agent |");
});

it("says so when nothing matches instead of emitting an empty table", () => {
    const markdown = modelListMarkdown([], ORIGIN);

    expect(markdown).toContain("0 models");
    expect(markdown).toContain("No models matched this request.");
    expect(markdown).not.toContain("| model |");
});

it("answers /models with markdown when the agent asks for it", async () => {
    const response = await fetchWorker("/models", {
        headers: { Accept: "text/markdown" },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/markdown");
    expect(response.headers.get("vary")).toContain("Accept");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.text();
    expect(body).toContain("# Pollinations models");
    expect(body).toContain(
        "| model | aliases | publisher | rpm | pricing | flags |",
    );
});

it("keeps JSON for callers that do not ask for markdown", async () => {
    const response = await fetchWorker("/models", {
        headers: { Accept: "application/json" },
    });

    expect(response.headers.get("content-type")).toContain("application/json");
    // The JSON depends on Accept too, so a shared cache must not hand it to a
    // markdown caller.
    expect(response.headers.get("vary")).toContain("Accept");
    expect(Array.isArray(await response.json())).toBe(true);
});

it("weighs markdown against JSON, not HTML", async () => {
    const prefersJson = await fetchWorker("/models", {
        headers: { Accept: "application/json, text/markdown;q=0.5" },
    });
    expect(prefersJson.headers.get("content-type")).toContain(
        "application/json",
    );

    const refusesJson = await fetchWorker("/models", {
        headers: {
            Accept: "text/markdown;q=0.5, text/*;q=1, application/json;q=0",
        },
    });
    expect(refusesJson.headers.get("content-type")).toContain("text/markdown");
});

it("applies markdown to the per-modality lists too", async () => {
    const response = await fetchWorker("/image/models", {
        headers: { Accept: "text/markdown" },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/markdown");
    expect(await response.text()).toContain("## image (");
});

it("leaves the OpenAI-compatible list as JSON", async () => {
    const response = await fetchWorker("/v1/models", {
        headers: { Accept: "text/markdown" },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = (await response.json()) as { object: string };
    expect(body.object).toBe("list");
});
