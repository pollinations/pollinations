import { describe, expect, it } from "vitest";
import { calculateUsageBilling } from "./registry/registry";
import { TEXT_SERVICES } from "./registry/text";

// Issue 181 — the four IPAI-3 vision routes (added 2026-12-10) declare
// image input but ship no `promptImageTokens` rate. On split-reporting
// surfaces `openaiUsageToUsage` carves image tokens out of the prompt
// total, and `convertUsage` zero-bills any line without a rate, so every
// image token a caller attaches bills $0 to the caller on paid-only
// routes. Same defect class as issues 46/52/155 (filed fleet sweeps) and
// the maintainers' own kimi-k3 fix (#21759). The fix is a dormant rate
// line at each route's own input-text rate — safe on fold-behavior
// surfaces too, because a line with no reported usage never fires.
const IPAI3_VISION_ROUTES = [
    {
        model: "inferenceport-ai/ipai-3-flash",
        inputRate: 0.4 / 1_000_000,
    },
    {
        model: "inferenceport-ai/ipai-3-pro",
        inputRate: 2 / 1_000_000,
    },
    {
        model: "inferenceport-ai/ipai-3-max",
        inputRate: 3.6 / 1_000_000,
    },
    {
        model: "inferenceport-ai/ipai-3-ultra",
        inputRate: 5.5 / 1_000_000,
    },
] as const;

// Usage an InferencePort receipt reports once image input is attached and
// the provider splits image tokens out of the prompt total.
const VISION_USAGE = {
    promptTextTokens: 15,
    promptImageTokens: 76,
    completionTextTokens: 22,
};

describe("IPAI-3 vision input billing", () => {
    it.each(IPAI3_VISION_ROUTES)(
        "bills image input tokens at its input-text rate (%s)",
        ({ model, inputRate }) => {
            const service =
                TEXT_SERVICES[
                    model as keyof (typeof TEXT_SERVICES)
                ];
            // The route is a paid-only vision route.
            expect(service.inputModalities).toContain("image");
            expect(service.paidOnly).toBe(true);
            // The rate sheet carries the image line (dormant when the
            // provider folds image tokens into the prompt total).
            expect(service.cost.promptImageTokens).toBeDefined();

            const billing = calculateUsageBilling({
                model,
                usage: VISION_USAGE,
                servedBy: service,
            });
            // 76 image tokens bill at the input rate, not 0.
            expect(billing.price.promptImageTokens).toBeCloseTo(
                76 * inputRate,
                12,
            );
            expect(billing.cost.promptImageTokens).toBeCloseTo(
                76 * inputRate,
                12,
            );
        },
    );

    it("keeps the text and completion lines untouched by the fix", () => {
        const service = TEXT_SERVICES["inferenceport-ai/ipai-3-pro"];
        const billing = calculateUsageBilling({
            model: "inferenceport-ai/ipai-3-pro",
            usage: VISION_USAGE,
            servedBy: service,
        });
        expect(billing.price.promptTextTokens).toBeCloseTo(
            15 * (2 / 1_000_000),
            12,
        );
        expect(billing.price.completionTextTokens).toBeCloseTo(
            22 * (5.5 / 1_000_000),
            12,
        );
    });
});
