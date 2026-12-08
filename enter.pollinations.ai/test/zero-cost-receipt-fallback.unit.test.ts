import { describe, expect, it } from "vitest";
import {
    calculateUsageBilling,
    getRegistryModelDefinition,
} from "../../shared/registry/registry.ts";

/**
 * Issue 153 — zero-cost provider receipts must not settle a paid generation
 * at $0. Every text route that reports a provider receipt is paidOnly, so a
 * `cost: 0` receipt is always anomalous (provider cost-computation failure,
 * promotional window, free variant reached through a paid listing). The
 * image fleet already fails closed on zero receipts (openRouterImageModel
 * rejects providerCost <= 0 as an invalid receipt); text settlement must
 * treat it as a missing receipt and fall back to the registry rate sheet.
 */

type BillingArgs = Parameters<typeof calculateUsageBilling>[0];

function bill(
    model: BillingArgs["model"],
    usage: BillingArgs["usage"],
    output?: BillingArgs["output"],
) {
    return calculateUsageBilling({
        model,
        usage,
        servedBy: getRegistryModelDefinition(model),
        output,
    });
}

describe("zero-cost provider receipts (issue 153)", () => {
    it("falls back to registry rates when a JSON receipt reports cost: 0 (solar-mini-4-5)", () => {
        const billing = bill("upstage/solar-mini-4-5", {
            promptTextTokens: 100_000,
            completionTextTokens: 10_000,
        }, {
            usage: {
                cost: 0,
                prompt_tokens: 100_000,
                completion_tokens: 10_000,
            },
        });
        // 100K * $0.01 * 1.055 / 1M + 10K * $0.04 * 1.055 / 1M
        expect(billing.cost.totalCost).toBeCloseTo(0.001477, 9);
        expect(billing.price.totalPrice).toBeGreaterThan(0);
    });

    it("falls back to registry rates when a streamed receipt reports cost: 0 (inkling-2-mini)", () => {
        const billing = bill("thinkingmachines/inkling-2-mini", {
            promptTextTokens: 200_000,
            completionTextTokens: 20_000,
        }, {
            streamEvents: [
                {
                    choices: [
                        {
                            delta: { content: "streamed answer" },
                        },
                    ],
                },
                {
                    usage: {
                        cost: 0,
                        prompt_tokens: 200_000,
                        completion_tokens: 20_000,
                    },
                },
            ],
        });
        // 200K * $0.075 * 1.055 / 1M + 20K * $0.3 * 1.055 / 1M
        expect(billing.cost.totalCost).toBeCloseTo(0.022155, 9);
        expect(billing.price.totalPrice).toBeGreaterThan(0);
    });

    it("keeps the grounded-search fee when the receipt reports cost: 0 (gemini-2.5-flash-lite:search)", () => {
        const billing = bill("google/gemini-2.5-flash-lite:search", {
            promptTextTokens: 10_000,
            completionTextTokens: 1_000,
        }, {
            usage: {
                cost: 0,
                prompt_tokens: 10_000,
                completion_tokens: 1_000,
                server_tool_use_details: { web_search_requests: 20 },
            },
        });
        // 20 searches * $7.385 / 1K = 0.1477 must survive the receipt.
        expect(billing.price.totalPrice).toBeGreaterThan(0.147);
    });

    it("falls back to the cost sheet on priceFromUsage models (deepseek-v4-pro)", () => {
        const billing = bill("deepseek/deepseek-v4-pro", {
            promptTextTokens: 100_000,
            completionTextTokens: 10_000,
        }, {
            usage: {
                cost: 0,
                prompt_tokens: 100_000,
                completion_tokens: 10_000,
            },
        });
        expect(billing.cost.totalCost).toBeGreaterThan(0);
        expect(billing.price.totalPrice).toBeGreaterThan(0);
    });

    it("still trusts a positive receipt (control)", () => {
        const billing = bill("upstage/solar-mini-4-5", {
            promptTextTokens: 100_000,
            completionTextTokens: 10_000,
        }, {
            usage: {
                cost: 0.123,
                prompt_tokens: 100_000,
                completion_tokens: 10_000,
            },
        });
        expect(billing.cost.totalCost).toBeCloseTo(0.123 * 1.055, 12);
    });
});
