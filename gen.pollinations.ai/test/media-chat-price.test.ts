import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { afterEach, expect, it, vi } from "vitest";
import worker from "../src/index.ts";

// The chat and responses protocols reach image and video models through the
// media rewrite; their entry balance check must price the request on its own
// options (here 720p x 4 s = $0.32), not on the model's 7-day average.
afterEach(() => {
    vi.restoreAllMocks();
});

const MODEL_STATS =
    "https://api.europe-west2.gcp.tinybird.co/v0/pipes/public_model_stats.json";

it("refuses an unaffordable chat video request its average would admit", async () => {
    await env.KV.delete("model-stats-v3");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        if (request.url.startsWith(MODEL_STATS)) {
            return Response.json({
                data: [{ model: "google/veo-3.1-fast", avg_cost_usd: 0.1 }],
            });
        }
        throw new Error(`Unexpected fetch: ${request.url}`);
    });

    // $0.15 covers the mocked $0.10 average but not the $0.32 list price.
    const { key } = await createTestApiKey({ user: { packBalance: 0.15 } });
    const context = createExecutionContext();
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/v1/chat/completions", {
            method: "POST",
            headers: {
                authorization: `Bearer ${key}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({
                model: "google/veo-3.1-fast",
                messages: [{ role: "user", content: "a cat at the piano" }],
            }),
        }),
        env,
        context,
    );
    await waitOnExecutionContext(context);
    expect(response.status).toBe(402);
    const error = (await response.json()) as {
        error?: { message?: string };
    };
    expect(error.error?.message).toContain("$0.3200");
});

it("admits an affordable chat video request on its own price", async () => {
    await env.KV.delete("model-stats-v3");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        if (request.url.startsWith(MODEL_STATS)) {
            return Response.json({
                data: [{ model: "google/veo-3.1-fast", avg_cost_usd: 5 }],
            });
        }
        throw new Error(`Unexpected fetch: ${request.url}`);
    });

    // The $5 average would refuse this wallet; the request's own $0.32
    // admits it, and the run then fails in the (unconfigured) executor
    // rather than at the gate.
    const { key } = await createTestApiKey({ user: { packBalance: 0.5 } });
    const context = createExecutionContext();
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/v1/chat/completions", {
            method: "POST",
            headers: {
                authorization: `Bearer ${key}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({
                model: "google/veo-3.1-fast",
                messages: [{ role: "user", content: "a cat at the piano" }],
            }),
        }),
        env,
        context,
    );
    await waitOnExecutionContext(context);
    expect(response.status).not.toBe(402);
});
