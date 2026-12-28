import type { ModelInfo } from "./model-info.ts";

/** Values are keyed by rate-sheet name; the empty key selects base pricing. */
export type PricingDimension = {
    key: string;
    label: string;
    unit?: string;
    values: Record<string, string>;
};

export type PublicPricingDefinition = {
    label: string;
    quantity: number;
    unit: string;
    suffix?: string;
    option?: {
        group: string;
        value: string;
        label: string;
        default?: boolean;
        groupLabel?: string;
        valueLabel?: string;
        unit?: string;
    };
};

export type BillingRateDefinition = {
    id: string;
    description: string;
    kind: string;
    unit: string;
    unitCost: number;
    publicPricing: PublicPricingDefinition;
};

export type PublicPriceInfo = PublicPricingDefinition & {
    name: string;
    kind: string;
    price: string;
    currency: "pollen";
};

export function toFixedPoint(value: number): string {
    return value.toFixed(12).replace(/\.?0+$/, "");
}

export function publicPriceInfo(
    rate: BillingRateDefinition,
    priceMultiplier = 1,
): PublicPriceInfo {
    return {
        name: rate.id,
        kind: rate.kind,
        price: toFixedPoint(
            rate.unitCost * rate.publicPricing.quantity * priceMultiplier,
        ),
        currency: "pollen",
        ...rate.publicPricing,
    };
}

type CatalogPricing = Partial<
    Pick<
        ModelInfo,
        | "category"
        | "flat_rate"
        | "agent"
        | "pricing"
        | "pricing_variants"
        | "pricing_adjustments"
        | "capabilities"
    >
> & {
    // Only its length matters; the SDK types the checks as plain strings.
    required_safety?: readonly string[];
};

/** Agents can spend on downstream calls even when their wrapper has no price. */
export function hasFreeGeneration(model: CatalogPricing): boolean {
    const hasRate = (rates: Record<string, string>) =>
        Object.values(rates).some((value) => Number(value) > 0);
    return (
        !model.agent &&
        // Metered 3D models report their charge after generation.
        !(model.category === "3d" && model.flat_rate === false) &&
        model.pricing !== undefined &&
        !hasRate(model.pricing) &&
        !model.pricing_variants?.some(({ pricing }) => hasRate(pricing)) &&
        !model.pricing_adjustments?.some(({ price }) => Number(price) > 0)
    );
}

/** Required prompt checks add a safety fee to an otherwise free model. */
export function hasFreePricing(model: CatalogPricing): boolean {
    return (
        hasFreeGeneration(model) &&
        !model.capabilities?.includes("pollinations_models") &&
        !model.required_safety?.length
    );
}
