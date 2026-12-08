import { calculateUsageBilling } from "@shared/registry/registry.ts";
import { TEXT_SERVICES } from "@shared/registry/text.ts";
import { describe, expect, it } from "vitest";

// The new-model fleet of issue 152: image-capable routes added (or newly
// image-enabled) after the issue-46/52 fleet sweeps, whose cost sheets omit
// the promptImageTokens rate on separately-reporting surfaces. The vercel AI
// Gateway and OpenRouter report image input as its own usage dimension
// (prompt_tokens_details.image_tokens), and openaiUsageToUsage carves it out
// of promptTextTokens; convertUsage zero-bills any line without a rate.
const FLEET = [
    "inclusionai/ling-3.2-flash",
    "inclusionai/ling-3.2-air",
    "thinkingmachines/inkling-2-mini",
    "thinkingmachines/inkling-2-small",
    "z-ai/glm-5.4",
    "z-ai/glm-5.4:openrouter:primeintellect",
    "minimax/minimax-m4",
    "minimax/minimax-m4:openrouter",
    "meta/muse-ember",
    "meta/muse-ember:openrouter",
    "stepfun/step-5",
    "stepfun/step-5:openrouter",
    "baseten/bison-1",
    "baseten/bison-1:openrouter:baseten",
    "baseten/groundhog-1",
    "baseten/groundhog-1:openrouter:baseten",
    "liquid/d1.3-ultra",
    "liquid/d1.3-ultra:openrouter",
    "subquadratic/subq-savant-1.4",
    "subquadratic/subq-snap-1.2",
    "qwen/qwen4-35b-a3b:vercel",
    "inferenceport-ai/lightning-text-v2",
    "inferenceport-ai/lightning-text-v2.1",
    "mistralai/mistral-large-4:mistral",
] as const;

// Routes on plain token-line billing where the image line must carry the
// model's own input-text rate (the convention the priced siblings and the
// qwen4-35b-a3b parent document: "one input rate, so image input uses it
// too"; OpenRouter legs at the fee-inclusive rate).
// NB: mistralai/mistral-large-4:mistral also inherits the parent's 0.75
// priceMultiplier (issue 153's fix pins it back to 1); on this branch its
// image line bills at the sheet rate x the inherited multiplier, so its
// exact-value check belongs to the companion branch.
const EXACT_CASES = [
    ["inclusionai/ling-3.2-flash", 0.3 * 1.055],
    ["inclusionai/ling-3.2-air", 0.5 * 1.055],
    ["thinkingmachines/inkling-2-mini", 0.075 * 1.055],
    ["thinkingmachines/inkling-2-small", 0.15 * 1.055],
    ["z-ai/glm-5.4:openrouter:primeintellect", 1.2 * 1.055],
    ["minimax/minimax-m4", 0.8],
    ["minimax/minimax-m4:openrouter", 0.8 * 1.055],
    ["meta/muse-ember", 0.1],
    ["meta/muse-ember:openrouter", 0.1 * 1.055],
    ["stepfun/step-5", 1],
    ["stepfun/step-5:openrouter", 1 * 1.055],
    ["baseten/bison-1", 0.1],
    ["baseten/bison-1:openrouter:baseten", 0.1 * 1.055],
    ["baseten/groundhog-1", 0.035],
    ["baseten/groundhog-1:openrouter:baseten", 0.035 * 1.055],
    ["liquid/d1.3-ultra", 0.042],
    ["liquid/d1.3-ultra:openrouter", 0.042 * 1.055],
    ["subquadratic/subq-savant-1.4", 0.1],
    ["subquadratic/subq-snap-1.2", 0.04],
    ["qwen/qwen4-35b-a3b:vercel", 0.06],
    ["inferenceport-ai/lightning-text-v2", 0.75],
    ["inferenceport-ai/lightning-text-v2.1", 0.75],
] as const;

describe("vision input token billing — new-model fleet (issue 152)", () => {
    it.each(FLEET)(
        "bills provider-reported image input tokens on %s",
        (model) => {
            const definition = TEXT_SERVICES[model];
            expect(definition.inputModalities).toContain("image");
            expect(definition.cost.promptImageTokens).toBeDefined();

            const billing = calculateUsageBilling({
                model,
                usage: {
                    promptTextTokens: 15,
                    promptImageTokens: 76,
                    completionTextTokens: 22,
                },
                servedBy: definition,
            });
            // Pre-fix: the missing rate zero-bills the whole image line.
            expect(billing.price.promptImageTokens ?? 0).toBeGreaterThan(0);
        },
    );

    it.each(EXACT_CASES)(
        "prices image input at the model's own input rate on %s",
        (model, rate) => {
            const definition = TEXT_SERVICES[
                model as (typeof FLEET)[number]
            ];
            const billing = calculateUsageBilling({
                model,
                usage: {
                    promptTextTokens: 15,
                    promptImageTokens: 76,
                    completionTextTokens: 22,
                },
                servedBy: definition,
            });
            expect(billing.price.promptImageTokens ?? 0).toBeCloseTo(
                (76 * rate) / 1_000_000,
                15,
            );
        },
    );

    it("prices glm-5.4 image input above zero on the quoted line", () => {
        // glm-5.4 carries priceFromUsage: true — its quote is usage-derived,
        // so the missing image line made image input free at the price level
        // even though the vercel receipt settles the provider cost.
        const definition = TEXT_SERVICES["z-ai/glm-5.4"];
        const billing = calculateUsageBilling({
            model: "z-ai/glm-5.4",
            usage: {
                promptTextTokens: 15,
                promptImageTokens: 76,
                completionTextTokens: 22,
            },
            servedBy: definition,
        });
        expect(billing.price.promptImageTokens ?? 0).toBeGreaterThan(0);
    });

    it("bills the heygen decision model's image, audio and video input lines", () => {
        const definition = TEXT_SERVICES["heygen/heygen-decision-1"];
        expect(definition.inputModalities).toContain("image");
        expect(definition.cost?.promptImageTokens).toBeDefined();
        expect(definition.cost?.promptAudioTokens).toBeDefined();
        expect(definition.cost?.promptVideoTokens).toBeDefined();

        const billing = calculateUsageBilling({
            model: "heygen/heygen-decision-1",
            usage: {
                promptTextTokens: 15,
                promptImageTokens: 76,
                promptAudioTokens: 40,
                promptVideoTokens: 30,
                completionTextTokens: 22,
            },
            servedBy: definition,
        });
        expect(billing.price.promptImageTokens ?? 0).toBeGreaterThan(0);
        expect(billing.price.promptAudioTokens ?? 0).toBeGreaterThan(0);
        expect(billing.price.promptVideoTokens ?? 0).toBeGreaterThan(0);
    });
});
