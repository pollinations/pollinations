/**
 * How a model's public pricing reads: the rate per field and the usage-based
 * adjustments, in dollars with their unit. Enter's model list and the site's
 * model pages both show prices this way.
 */

// The source file, not the package barrel, which would pull React into workers.
import { formatCount } from "../packages/ui/src/lib/format-count.ts";
import type { ModelInfo } from "./registry/model-info.ts";
import type { PublicPriceInfo } from "./registry/public-pricing.ts";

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
    | "image";

export type ModelPriceLine = {
    direction: PriceDirection;
    kind: PriceKind;
    price: string;
    unit: PriceUnit;
};

export type PriceField =
    | "promptTextTokens"
    | "promptCachedTokens"
    | "promptCacheWriteTokens"
    | "promptAudioTokens"
    | "promptAudioSeconds"
    | "promptImageTokens"
    | "promptVideoTokens"
    | "promptVideoSeconds"
    | "completionTextTokens"
    | "completionReasoningTokens"
    | "completionAudioTokens"
    | "completionAudioSeconds"
    | "completionImageTokens"
    | "completionVideoSeconds"
    | "completionVideoTokens";

type PricedModel = Partial<
    Pick<ModelInfo, "pricing" | "pricing_units" | "flat_rate">
>;

export const formatPricePer1M = (price: number): string =>
    formatPriceFlat(Number((price * 1_000_000).toPrecision(15)));

const displayPriceNumber = new Intl.NumberFormat("en", {
    maximumFractionDigits: 4,
});
const smallDisplayPriceNumber = new Intl.NumberFormat("en", {
    maximumSignificantDigits: 6,
});

const PRICE_UNIT_SUFFIX: Record<PriceUnit, string> = {
    token: "/M",
    second: "/sec",
    request: "/gen",
    megapixel: "/MP",
    character: "/K chars",
    byte: "/K bytes",
    image: "/image",
};

export const formatDisplayPrice = (
    price: string,
    unit: PriceUnit = "request",
    audio = false,
): { value: string; suffix: string } => {
    const numericPrice = Number(price);
    const perThousand = unit === "token" && numericPrice >= 100;
    const perHour = unit === "second" && audio && numericPrice < 0.01;
    const scaledPrice = perHour
        ? numericPrice * 3600
        : perThousand
          ? numericPrice / 1000
          : numericPrice;

    return {
        value: Number.isFinite(scaledPrice)
            ? (Math.abs(scaledPrice) < 0.001
                  ? smallDisplayPriceNumber
                  : displayPriceNumber
              ).format(scaledPrice)
            : price,
        suffix: perHour ? "/hr" : perThousand ? "/K" : PRICE_UNIT_SUFFIX[unit],
    };
};

// Preserve small rates through catalog conversion; the ledger handles compact
// display. Fixed decimal places can turn a valid paid rate into zero.
export const formatPriceFlat = (price: number): string => {
    const value = Number(price.toPrecision(12)).toString();
    return Number.isInteger(price) ? `${value}.0` : value;
};

export function priceNumber(
    pricing: PricedModel["pricing"],
    field: PriceField,
): number | undefined {
    const value = Number(pricing?.[field]);
    return Number.isFinite(value) && value > 0 ? value : undefined;
}

// Every billable field gets its own row, including mixed-modality models.
const PRICE_FIELDS: Record<PriceField, [PriceDirection, PriceKind]> = {
    promptTextTokens: ["input", "text"],
    promptCachedTokens: ["input", "cached"],
    promptCacheWriteTokens: ["input", "cacheWrite"],
    promptAudioTokens: ["input", "audioIn"],
    promptAudioSeconds: ["input", "audioIn"],
    promptImageTokens: ["input", "image"],
    promptVideoTokens: ["input", "video"],
    promptVideoSeconds: ["input", "video"],
    completionTextTokens: ["output", "text"],
    completionReasoningTokens: ["output", "reasoning"],
    completionAudioTokens: ["output", "audioOut"],
    completionAudioSeconds: ["output", "audioOut"],
    completionImageTokens: ["output", "image"],
    completionVideoTokens: ["output", "video"],
    completionVideoSeconds: ["output", "video"],
};

/** One line per billable pricing field, with the unit it is billed in. */
export function modelPriceLines(
    model: PricedModel,
    category: string,
): ModelPriceLine[] {
    const pricing = model.pricing;
    if (!pricing) return [];
    const imageIsFlat =
        model.flat_rate ?? !priceNumber(pricing, "promptTextTokens");
    return (
        Object.entries(PRICE_FIELDS) as [
            PriceField,
            [PriceDirection, PriceKind],
        ][]
    ).flatMap(([field, [direction, kind]]) => {
        const rate = priceNumber(pricing, field);
        if (rate === undefined) return [];
        let unit: PriceUnit = "token";
        let quantity = 1;
        if (field.endsWith("Seconds")) {
            unit = "second";
        } else if (
            field.endsWith("ImageTokens") &&
            ((category === "image" && imageIsFlat) ||
                category === "3d" ||
                (category === "video" &&
                    !priceNumber(pricing, "completionVideoTokens")))
        ) {
            unit = direction === "input" ? "image" : "request";
        } else if (category === "audio" && field.endsWith("AudioTokens")) {
            // TTS output is billed per input character; audio input stays in
            // tokens (e.g. transcription).
            unit = model.flat_rate
                ? "request"
                : field === "completionAudioTokens"
                  ? "character"
                  : "token";
        }
        const declared = model.pricing_units?.[field];
        if (declared) {
            unit = declared.unit;
            quantity = declared.quantity ?? 1;
        }
        const scaledRate = rate * quantity;
        const value =
            unit === "token"
                ? formatPricePer1M(scaledRate)
                : unit === "character" || unit === "byte"
                  ? formatPriceFlat(scaledRate * 1000)
                  : formatPriceFlat(scaledRate);
        return [
            {
                direction,
                kind: category === "3d" && kind === "image" ? "3d" : kind,
                price: value,
                unit,
            },
        ];
    });
}

export const PRICE_LINE_LABELS: Record<
    PriceKind,
    Record<PriceDirection, string>
> = {
    text: { input: "Text in", output: "Text out" },
    image: { input: "Image in", output: "Image out" },
    "3d": { input: "3D in", output: "3D out" },
    cached: { input: "Cached input", output: "Cached out" },
    cacheWrite: { input: "Cache write", output: "Cache write" },
    reasoning: { input: "Reasoning in", output: "Reasoning out" },
    video: { input: "Video in", output: "Video out" },
    audioIn: { input: "Audio in", output: "Audio in" },
    audioOut: { input: "Audio out", output: "Audio out" },
};

/** One price line as plain text, e.g. { label: "Text in", value: "$0.15/M" }. */
export const formatPriceLine = ({
    direction,
    kind,
    price,
    unit,
}: ModelPriceLine): { label: string; value: string } => {
    const { value, suffix } = formatDisplayPrice(
        price,
        unit,
        kind === "audioIn" || kind === "audioOut",
    );
    return {
        label: PRICE_LINE_LABELS[kind][direction],
        value: `$${value}${suffix}`,
    };
};

const formatAdjustmentUnit = ({
    kind,
    quantity,
    unit,
}: Pick<PublicPriceInfo, "kind" | "quantity" | "unit">): string => {
    const quantityLabel = formatCount(quantity).replace(/^1(?=[A-Z])/, "");
    if (kind === "search_request") {
        return quantity === 1 ? "req" : `${quantityLabel} req`;
    }
    if (kind === "search_query") return `${quantityLabel} queries`;
    if (kind === "grounded_prompt") return `${quantityLabel} prompts`;
    if (kind === "cache_storage") {
        return `${quantityLabel} tokens`;
    }
    if (quantity === 1) {
        if (unit === "second") return "sec";
        if (unit === "page") return "page";
        if (unit === "generation") return "gen";
        if (unit === "call") return "call";
        return unit;
    }
    return `${quantityLabel} ${unit}`;
};

/** A usage-based price as text, e.g. { value: "$3.51", unit: "/hr" }. */
export function formatAdjustmentPrice(adjustment: PublicPriceInfo): {
    value: string;
    unit: string;
} {
    const price = Number(adjustment.price);
    if (price === 0) return { value: "Free", unit: "" };
    // A sub-cent rate per second reads better per hour, as on the audio rates.
    const perHour =
        adjustment.unit === "second" &&
        adjustment.quantity === 1 &&
        price < 0.01;
    return {
        value: `$${formatDisplayPrice(adjustment.price, perHour ? "second" : undefined, perHour).value}`,
        unit: perHour ? "/hr" : `/${formatAdjustmentUnit(adjustment)}`,
    };
}
