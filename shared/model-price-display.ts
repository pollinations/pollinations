/**
 * Balance calculation utilities
 *
 * Uses explicit free pricing or real usage data from Tinybird (rolling 7-day
 * median). Returns "—" when no data is available—no theoretical estimates.
 */

import { formatCount } from "@pollinations/ui";
import type { ModelInfo } from "./registry/model-info.ts";

type CatalogPricing = Partial<
    Pick<
        ModelInfo,
        | "agent"
        | "pricing"
        | "pricing_variants"
        | "pricing_adjustments"
        | "capabilities"
    >
>;

/** Agents can spend on downstream calls even when their wrapper has no price. */
export function hasFreeGeneration(model: CatalogPricing): boolean {
    const hasRate = (rates: Record<string, string>) =>
        Object.values(rates).some((value) => Number(value) > 0);
    return (
        !model.agent &&
        model.pricing !== undefined &&
        !hasRate(model.pricing) &&
        !model.pricing_variants?.some(({ pricing }) => hasRate(pricing)) &&
        !model.pricing_adjustments?.some(
            ({ kind, price }) => kind !== "safety" && Number(price) > 0,
        )
    );
}

export function hasFreePricing(model: CatalogPricing): boolean {
    return (
        hasFreeGeneration(model) &&
        !model.capabilities?.includes("pollinations_models") &&
        !model.pricing_adjustments?.some(
            ({ kind, price }) => kind === "safety" && Number(price) > 0,
        )
    );
}

/** Format a rolling median-derived estimate as a coarse count. */
function formatEstimate(num: number): string {
    if (num < 1) return "<1";
    if (num < 10) return Math.round(num).toString();
    if (num < 100) return (Math.round(num / 5) * 5).toString();
    const rounded = Math.round(num / 50) * 50;
    if (rounded < 1000) return rounded.toString();
    return formatCount(Math.round(num / 100) * 100);
}

// Measured cost wins over the declared price. An agent lists as free because it
// charges no wrapper price, but it spends the caller's balance on the models and
// tools it calls — "∞" would be a lie. A genuinely free model never clears the
// stats pipe's priced-request floor, so it has no measured cost and still
// reads "∞".
type ModelCost = { realAvgCost?: number | null; free?: boolean };

export function typicalRequestCost(model: ModelCost): number | undefined {
    if (model.realAvgCost != null && model.realAvgCost > 0)
        return model.realAvgCost;
    return model.free ? 0 : undefined;
}

export function calculatePerPollen(model: ModelCost): string {
    const cost = typicalRequestCost(model);
    if (cost === undefined) return "—";
    return cost === 0 ? "∞" : formatEstimate(1 / cost);
}
