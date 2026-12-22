import type { ModelHealth } from "@shared/registry/model-info.ts";
import type {
    PricingDimension,
    PublicPriceInfo,
} from "@shared/registry/public-pricing.ts";
import type { SafetyFeature } from "@shared/schemas/safety.ts";

export type ModelCategory =
    | "text"
    | "image"
    | "audio"
    | "video"
    | "3d"
    | "embedding"
    | "realtime"
    | "decision"
    | "ocr";

export type ModelCapability =
    | "tool_calling"
    | "reasoning"
    | "web_search"
    | "code_execution"
    | "pollinations_models";

export type PriceKind =
    | "text"
    | "image"
    | "3d"
    | "cached"
    | "cacheWrite"
    | "reasoning"
    | "video"
    | "audioIn"
    | "audioOut";

export type PriceDirection = "input" | "output";

export type PriceUnit =
    | "token"
    | "second"
    | "request"
    | "megapixel"
    | "character"
    | "byte"
    | "image"
    | "page";

export type ModelPriceLine = {
    direction: PriceDirection;
    kind: PriceKind;
    price: string;
    unit: PriceUnit;
};

export type ModelPriceVariant = {
    name: string;
    label: string;
    description: string;
    prices: ModelPriceLine[];
};

export type ModelPriceAdjustment = PublicPriceInfo;

export type ModelPrice = {
    name: string;
    aliases?: string[];
    type: ModelCategory;
    community?: boolean;
    health?: ModelHealth;
    agent?: boolean;
    verified?: boolean;
    baseModel?: string;
    perUserRpm?: number | null;
    displayName?: string;
    description?: string;
    publisher?: string;
    brandUrl?: string;
    brandIconUrl?: string;
    inputModalities?: string[];
    outputModalities?: string[];
    supportedEndpoints?: string[];
    capabilities: ModelCapability[];
    paidOnly?: boolean;
    free?: boolean;
    freeGeneration?: boolean;
    /** Prompt checks the model runs on every request. */
    requiredSafety?: SafetyFeature[];
    alpha?: boolean;
    addedDate?: number;
    inputSortPrice?: number;
    outputSortPrice?: number;
    prices: ModelPriceLine[];
    priceVariants?: ModelPriceVariant[];
    priceDefaultLabel?: string;
    pricingDimensions?: PricingDimension[];
    priceAdjustments?: ModelPriceAdjustment[];
    // Real usage data from Tinybird (rolling 7-day average)
    realAvgCost?: number;
    users7d?: number;
    contextLength?: number;
    minDuration?: number;
    maxDuration?: number;
    allowedDurations?: number[];
};
