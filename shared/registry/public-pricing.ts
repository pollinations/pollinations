import type {
    CostDefinition,
    ModelDefinition,
    PriceDefinition,
    UsageType,
} from "./registry";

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

// Image tokens without their own rate bill at the text input rate: the usage
// parser carves them out of the provider's prompt tokens, which it charges as
// input. An explicit image rate, including 0, wins.
export function withImageInputRate(rates: CostDefinition): CostDefinition {
    return rates.promptImageTokens === undefined &&
        rates.promptTextTokens !== undefined
        ? { ...rates, promptImageTokens: rates.promptTextTokens }
        : rates;
}

export function derivePrice(
    costDefinition: CostDefinition,
    priceMultiplier: number,
): PriceDefinition {
    if (priceMultiplier === 1) return costDefinition;
    return Object.fromEntries(
        Object.entries(costDefinition).map(([k, v]) => [
            k,
            (v as number) * priceMultiplier,
        ]),
    ) as PriceDefinition;
}

/** Receipt-only accounting doesn't add a charge when the price comes from token rates. */
export function hasAdditionalBilling(definition: ModelDefinition): boolean {
    const billing = definition.billing;
    return Boolean(
        billing && (!billing.priceFromUsage || billing.adjustments?.length),
    );
}

/** The catalog's flat-rate rule: an explicit `flatRate`, or an image model with no prompt-token rate. */
export const isFlatRateModel = (definition: ModelDefinition): boolean =>
    definition.flatRate ??
    (definition.category === "image" &&
        definition.cost.promptTextTokens === undefined);

export const isVisibleModelDefinition = (
    definition: ModelDefinition,
): boolean => definition.hidden !== true && definition.fallbackOnly !== true;

/** Every cost sheet a model can bill at: its base cost and each variant over it. */
export function getCostSheetsForModel(svc: ModelDefinition): CostDefinition[] {
    return [
        svc.cost,
        ...Object.values(svc.costVariants ?? {}).map((variant) => ({
            ...svc.cost,
            ...variant,
        })),
    ];
}

/** No request can bill: every rate sheet is zero and no billing rule adds a charge. */
export const isFreeModel = (definition: ModelDefinition): boolean =>
    !definition.billing &&
    getCostSheetsForModel(definition).every((sheet) =>
        Object.values(sheet).every((rate) => rate === 0),
    );

// Agents can bill the caller for delegated work even when their own price is zero.
export function sharesFreeModelLimits(
    definition: ModelDefinition,
    agent = false,
): boolean {
    return !agent && isFreeModel(definition);
}

/**
 * True when `target` costs no more than `primary` for every usage type. A
 * usage type the primary does not price counts as free, so a target that
 * charges for it is rejected.
 */
export function isFallbackPricingAllowed(
    primary: PriceDefinition,
    target: PriceDefinition,
): boolean {
    return Object.entries(target).every(
        ([usageType, price]) =>
            (price ?? 0) <= (primary[usageType as UsageType] ?? 0),
    );
}

/** Why the registry refuses this duration for the model, or undefined when it accepts it. */
export function durationError(
    model: string,
    { minDuration, maxDuration, allowedDurations }: ModelDefinition,
    duration: number,
): string | undefined {
    const accepted = allowedDurations
        ? allowedDurations.includes(duration)
        : duration >= (minDuration ?? duration) &&
          duration <= (maxDuration ?? duration);
    if (accepted) return undefined;
    const range =
        allowedDurations?.join(", ") ?? `${minDuration}-${maxDuration}`;
    return `Unsupported duration for ${model}: ${duration}. It accepts ${range} seconds.`;
}
