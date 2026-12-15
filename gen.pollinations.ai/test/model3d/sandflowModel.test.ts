import {
    calculatePrice,
    getRegistryModelDefinition,
    isFreeModel,
} from "@shared/registry/registry.ts";
import { expect, test } from "vitest";
import {
    sandflowBilling,
    sandflowInput,
} from "../../src/model3d/models/sandflowModel.ts";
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
test("actual microdollar charges survive registry pricing", () => {
    expect(isFreeModel(getRegistryModelDefinition(paid))).toBe(false);
    for (const [model, amount] of [
        [instant, 0],
        [paid, 4720],
        [agent, 199040],
    ] as const) {
        const providerBilling = sandflowBilling(amount, amount > 0);
        expect(
            calculatePrice(model, { completionImageTokens: 1 }, undefined, {
                providerBilling,
            }).totalPrice,
        ).toBe(amount / 1e6);
    }
    expect(() => sandflowBilling(1, false)).toThrow();
    for (const n of [undefined, 0, -1, 0.2, "10"])
        expect(() => sandflowBilling(n, true)).toThrow();
});
