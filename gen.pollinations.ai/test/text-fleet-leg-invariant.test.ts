import { mergeFallbacks } from "@shared/registry/merge-fallbacks.ts";
import type { ModelDefinition } from "@shared/registry/registry.ts";
import { TEXT_SERVICES } from "@shared/registry/text.ts";
import { TEXT_FALLBACKS } from "@shared/registry/text-fallbacks.ts";
import { describe, expect, it } from "vitest";

/**
 * Fleet invariant: every usage-type leg a parent text model prices must
 * survive every fallback route's cost replacement.
 *
 * `mergeFallbacks` replaces a route's `cost` wholesale — not per-leg — and
 * `convertUsage` bills a reported usage line whose rate sheet has no rate at
 * $0 ("Missing conversion rate ... billing 0 for this line", registry.ts). A
 * route that drops a parent-priced leg therefore settles that leg at $0
 * whenever its serving provider reports it: a silent cash-ledger and
 * `servedPrice` under-report (the caller quote is protected by `quotedBy`,
 * which bills the parent's sheet).
 *
 * A dropped leg is permitted only when:
 *  - a `convertUsage` fallback bills it: `completionReasoningTokens` at the
 *    `completionTextTokens` rate, or `promptImageTokens` at the
 *    `promptTextTokens` rate via `withImageInputRate` (an explicit image
 *    rate, including 0, wins); or
 *  - it is listed in `KNOWN_DROPS` below. That map is permissive: it records
 *    the rows with fixes in flight on this fork, and once a fix merges and
 *    the route prices the leg again, the entry becomes a no-op that can be
 *    deleted at leisure. Any NEW dropped leg fails this test with the
 *    affected route, leg and parent rate, so the omission gets adjudicated
 *    (priced, fallback-covered, or provably never reported by the route's
 *    provider) instead of silently billing $0.
 */
describe("text fleet leg invariant", () => {
    type Catalog = Record<string, ModelDefinition>;
    const catalog = TEXT_SERVICES as unknown as Catalog;
    const parentLegsOf = (modelId: string): string[] =>
        Object.keys(catalog[modelId]?.cost ?? {});
    const routeLegsOf = (modelId: string): Set<string> =>
        new Set(Object.keys(catalog[modelId]?.cost ?? {}));

    it("keeps every parent-priced usage leg on every cost-replacing route", () => {
        const KNOWN_DROPS: Record<string, Record<string, string>> = {
            // promptCachedTokens: these providers report cached reads on
            // their OpenAI-compatible usage receipts; the route sheets below
            // replace the parent cost without the cached-read rate.
            "qwen/qwen3-coder-30b-a3b-instruct:aws": {
                promptCachedTokens: "Bedrock cached reads — fix in flight",
            },
            "google/gemma-4-31b-it:deepinfra": {
                promptCachedTokens: "DeepInfra cached reads — fix in flight",
            },
            "openai/gpt-oss-20b:openrouter:parasail": {
                promptCachedTokens: "Parasail cached reads — fix in flight",
            },
            "mistralai/mistral-large-3:aws": {
                promptCachedTokens: "Bedrock cached reads — fix in flight",
            },
            // promptCacheWriteTokens: the OpenAI responses receipt reports
            // cache writes as a separate line; this route sheet drops the
            // parent's write rate.
            "openai/gpt-5.3-codex:openai": {
                promptCacheWriteTokens: "OpenAI cache writes — fix in flight",
            },
        };

        const violations: string[] = [];
        for (const [parentId, routes] of Object.entries(TEXT_FALLBACKS)) {
            const parentLegs = parentLegsOf(parentId);
            for (const [routeId, override] of Object.entries(routes)) {
                // Routes without their own `cost` inherit the parent sheet.
                if (!Object.hasOwn(override, "cost")) continue;
                const routeLegs = routeLegsOf(routeId);
                for (const leg of parentLegs) {
                    if (routeLegs.has(leg)) continue;
                    if (
                        leg === "completionReasoningTokens" &&
                        routeLegs.has("completionTextTokens")
                    )
                        continue; // convertUsage bills reasoning at the text rate
                    if (
                        leg === "promptImageTokens" &&
                        routeLegs.has("promptTextTokens")
                    )
                        continue; // withImageInputRate bills image at the text input rate
                    if (KNOWN_DROPS[routeId]?.[leg]) continue;
                    violations.push(
                        `${parentId} -> ${routeId} drops ${leg} (parent rate ${JSON.stringify(
                            catalog[parentId]?.cost?.[leg as never],
                        )})`,
                    );
                }
            }
        }
        expect(violations).toEqual([]);
    });

    it("keeps every parent variant-tier leg on the tiers a route retains", () => {
        // A selected cost variant is merged over the base sheet
        // ({ ...cost, ...costVariants[name] }, registry.ts), so a variant leg
        // is priced when it survives in the route's same-variant sheet or the
        // route's base cost. Routes that drop the variant machinery entirely
        // (costVariants: undefined) bill base rates by design and are exempt.
        const violations: string[] = [];
        for (const [parentId, routes] of Object.entries(TEXT_FALLBACKS)) {
            const parentVariants = catalog[parentId]?.costVariants ?? {};
            for (const [routeId] of Object.entries(routes)) {
                const route = catalog[routeId];
                if (!route?.costVariants) continue; // bills base (or inherited) rates
                const routeLegs = routeLegsOf(routeId);
                for (const [variant, sheet] of Object.entries(parentVariants)) {
                    const routeSheet = route.costVariants[variant];
                    if (!routeSheet) continue; // tier not retained by the route
                    for (const leg of Object.keys(sheet)) {
                        if (routeLegs.has(leg)) continue;
                        if (leg in routeSheet) continue;
                        if (
                            leg === "completionReasoningTokens" &&
                            routeLegs.has("completionTextTokens")
                        )
                            continue;
                        if (
                            leg === "promptImageTokens" &&
                            routeLegs.has("promptTextTokens")
                        )
                            continue;
                        violations.push(
                            `${parentId} -> ${routeId} variant ${variant} drops ${leg}`,
                        );
                    }
                }
            }
        }
        expect(violations).toEqual([]);
    });
});

// The merge must stay in the import graph so this test fails loudly (rather
// than silently skipping) if the registry ever stops exporting it.
void mergeFallbacks;
