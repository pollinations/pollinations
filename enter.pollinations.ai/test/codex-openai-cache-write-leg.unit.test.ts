import { describe, expect, it } from "vitest";
import type { ModelName } from "../../shared/registry/registry.ts";
import {
    calculateUsageBilling,
    getRegistryModelDefinition,
} from "../../shared/registry/registry.ts";
import { TEXT_SERVICES } from "../../shared/registry/text.ts";

type BillingArgs = Parameters<typeof calculateUsageBilling>[0];

function bill(servedBy: ModelName, usage: BillingArgs["usage"]) {
    const quotedBy = "openai/gpt-5.3-codex";
    return calculateUsageBilling({
        model: quotedBy,
        usage,
        servedBy: getRegistryModelDefinition(servedBy),
        quotedBy: getRegistryModelDefinition(quotedBy),
    });
}

// The direct-OpenAI fallback route replaces its parent's cost sheet wholesale
// (mergeFallbacks), and a usage line without a rate settles $0 (convertUsage).
// The azure parent prices cache writes for this checkpoint at the input rate
// ($1.75/M) — the route must keep that leg, or every cache write on the
// fallback leg settles $0 on the cost ledger and servedPrice while the caller
// is billed the parent's write rate. Same class as the gpt-6-astra:aws pin in
// static-provider-fallbacks.test.ts ("preserves the Astra quote while
// recording AWS costs").
describe("gpt-5.3-codex:openai keeps the parent's cache-write leg", () => {
    it("the route sheet prices promptCacheWriteTokens at the parent's input rate", () => {
        const parent = TEXT_SERVICES["openai/gpt-5.3-codex"];
        const route = TEXT_SERVICES["openai/gpt-5.3-codex:openai"];
        expect(route.cost.promptCacheWriteTokens).toBe(
            parent.cost.promptCacheWriteTokens,
        );
        expect(route.cost.promptCacheWriteTokens).toBe(1.75 / 1_000_000);
    });

    it("cache writes bill above zero on the fallback route's cost ledger", () => {
        const usage = {
            promptTextTokens: 500,
            promptCacheWriteTokens: 1_000,
            completionTextTokens: 1_000,
        };
        const viaRoute = bill("openai/gpt-5.3-codex:openai", usage);
        expect(viaRoute.cost.promptCacheWriteTokens).toBeCloseTo(0.00175, 12);
        expect(viaRoute.cost.totalCost).toBeCloseTo(0.016625, 12);
    });

    it("the route's cost ledger no longer undercuts the azure parent", () => {
        const usage = {
            promptTextTokens: 500,
            promptCacheWriteTokens: 1_000,
            completionTextTokens: 1_000,
        };
        const viaRoute = bill("openai/gpt-5.3-codex:openai", usage);
        const viaParent = bill("openai/gpt-5.3-codex", usage);
        expect(viaRoute.cost.totalCost).toBe(viaParent.cost.totalCost);
    });

    it("the caller price is quoted on the parent either way", () => {
        const usage = {
            promptTextTokens: 500,
            promptCacheWriteTokens: 1_000,
            completionTextTokens: 1_000,
        };
        const viaRoute = bill("openai/gpt-5.3-codex:openai", usage);
        const viaParent = bill("openai/gpt-5.3-codex", usage);
        expect(viaRoute.price.totalPrice).toBe(viaParent.price.totalPrice);
        expect(viaRoute.price.totalPrice).toBeCloseTo(0.01246875, 12);
    });

    it("write-free receipts bill exactly as before (no overcharge regression)", () => {
        const viaRoute = bill("openai/gpt-5.3-codex:openai", {
            promptTextTokens: 10,
            promptCachedTokens: 4,
            completionTextTokens: 5,
        });
        expect(viaRoute.cost.totalCost).toBeCloseTo(0.0000882, 12);
        expect(viaRoute.price.totalPrice).toBe(0.00006615);
        expect(viaRoute.servedPrice).toBe(0.0000882);
    });
});
