import { env } from "cloudflare:test";
import {
    calculatePrice,
    getRegistryModelDefinition,
    isFreeModel,
} from "@shared/registry/registry.ts";
import type { Context } from "hono";
import { afterEach, expect, test, vi } from "vitest";
import type { Env } from "@/env.ts";
import {
    callSandflow,
    sandflowBilling,
    sandflowFailure,
    sandflowInput,
    sandflowRetryDelay,
} from "../../src/model3d/models/sandflowModel.ts";
import { chargedError } from "../../src/model3d/modelUtils.ts";
import { Model3dParamsSchema } from "../../src/model3d/params.ts";
import {
    Generate3dRequestBodySchema,
    Generate3dRequestQueryParamsSchema,
} from "../../src/schemas/model3d.ts";

const instant = "sandflow/sand3d-instant-v1";
const paid = "sandflow/sand3d-instant-v1:paid";
const agent = "sandflow/sand3d-object-v1";
function input(model: string, options: Record<string, unknown> = {}) {
    return sandflowInput(
        "lamp",
        Model3dParamsSchema.parse({ model, ...options }),
    ).body;
}
test("free routes cannot request paid effort or combine text with images", () => {
    expect(input(instant).effort).toBe("dust");
    expect(input("sandflow/dust-v1-9b").effort).toBeUndefined();
    expect(input(instant, { image: ["a"] }).prompt).toBeUndefined();
    expect(() => input(instant, { effort: "high" })).toThrow();
    expect(() => input(instant, { image: ["a", "b"] })).toThrow();
    expect(isFreeModel(getRegistryModelDefinition(instant))).toBe(true);
});
test("paid defaults and optional GET/POST effort reach the upstream request", () => {
    expect(input(paid)).toMatchObject({
        model: "sand3d-instant-v1",
        effort: "low",
    });
    expect(input(agent).effort).toBe("high");
    for (const schema of [
        Generate3dRequestBodySchema,
        Generate3dRequestQueryParamsSchema,
    ]) {
        expect(
            input(agent, schema.parse({ model: agent, effort: "max" })).effort,
        ).toBe("max");
        expect(schema.safeParse({ model: paid, effort: "dust" }).success).toBe(
            false,
        );
    }
    expect(() => input(agent, { image: Array(5).fill("a") })).toThrow();
});
test("a blank prompt with an image runs Object and is rejected by paid Instant", () => {
    const blank = (model: string) =>
        sandflowInput(" ", Model3dParamsSchema.parse({ model, image: ["a"] }))
            .body;
    expect(blank(agent).prompt).toBeUndefined();
    expect(() => blank(paid)).toThrow("requires a text prompt");
});
test("actual microdollar charges survive registry pricing", () => {
    expect(isFreeModel(getRegistryModelDefinition(paid))).toBe(false);
    for (const [model, amount] of [
        [instant, 0],
        [paid, 0],
        [paid, 4720],
        [agent, 199040],
    ] as const) {
        const providerBilling = sandflowBilling(amount, model !== instant);
        expect(
            calculatePrice(model, { completionImageTokens: 1 }, undefined, {
                providerBilling,
            }).totalPrice,
        ).toBe(amount / 1e6);
    }
    expect(() => sandflowBilling(1, false)).toThrow();
    for (const n of [undefined, null, -1, 0.2, "10", Number.NaN])
        expect(() => sandflowBilling(n, true)).toThrow();
});

test("a failure after the provider charged still bills that charge", () => {
    const error = chargedError(
        new Error("mesh download failed"),
        sandflowBilling(199040, true),
    );
    expect(error.status).toBe(500);
    expect(
        calculatePrice(
            agent,
            error.billedUsage ?? {},
            undefined,
            error.billedPricingInput,
        ).totalPrice,
    ).toBe(0.19904);
    for (const free of [sandflowBilling(0, false), undefined])
        expect(chargedError(new Error("x"), free).billedUsage).toBeUndefined();
});

afterEach(() => {
    vi.restoreAllMocks();
});

test("Sandflow bills its charge when the finished mesh is not a GLB", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
        String(input).endsWith("/generations")
            ? // A job that finishes at once needs no id to bill its charge.
              Response.json({
                  status: "succeeded",
                  cost: { charged: { usd_micro: 199040 } },
                  files: [
                      { name: "model.glb", url: "https://cdn.example/m.glb" },
                  ],
              })
            : new Response("not a mesh"),
    );
    const c = {
        var: { auth: { user: { id: "charged-user" } } },
        env,
        header: () => {},
    } as unknown as Context<Env>;
    const error = await callSandflow(
        c,
        "lamp",
        Model3dParamsSchema.parse({ model: agent }),
    ).catch((error) => error);
    expect(error).toMatchObject({
        billedUsage: { completionImageTokens: 1 },
        billedPricingInput: {
            providerBilling: { units: 0.19904, unitCost: 1 },
        },
    });
});

test("retries lost responses and transient errors, but never repeats rejected submissions", () => {
    for (const status of [undefined, 500, 502, 503, 504]) {
        expect(sandflowRetryDelay(status, 0, "read")).toBe(2000);
        expect(sandflowRetryDelay(status, 6, "read")).toBe(30000);
        expect(sandflowRetryDelay(status, 1, "submit")).toBe(4000);
        expect(sandflowRetryDelay(status, 2, "submit")).toBeUndefined();
    }
    expect(sandflowRetryDelay(429, 0, "read")).toBeGreaterThan(0);
    for (const status of [400, 403, 429])
        expect(sandflowRetryDelay(status, 0, "submit")).toBeUndefined();
    expect(sandflowRetryDelay(404, 0, "read")).toBeUndefined();
});

test("Sandflow content refusals are client errors without provider details", () => {
    const failure = {
        error: { code: "input_refused", message: "private input" },
    };
    const error = sandflowFailure(failure, "Generation failed.");
    expect(error).toMatchObject({
        status: 422,
        errorCode: "content_policy_violation",
    });
    expect(error.message).not.toContain("private input");
    expect(error.responseBody).toBeUndefined();
});

test("unknown and program failures still count as upstream errors", () => {
    for (const failure of [
        null,
        { error: null },
        { error: { code: "program_failed" } },
    ])
        expect(sandflowFailure(failure, "Generation failed.").status).toBe(502);
});
